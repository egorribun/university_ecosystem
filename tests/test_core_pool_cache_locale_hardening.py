"""Wave 2 Backend Core TDD regression suite ([BE-CORE-019..031], [PERF-007], [PERF-011])."""

from __future__ import annotations

import datetime as dt
import time
import uuid
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock

import pytest
from pydantic import ValidationError
from redis.exceptions import ResponseError
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncEngine
from starlette.requests import Request
from starlette.responses import JSONResponse

# ---------------------------------------------------------------------------
# [BE-CORE-019] DB pool monitoring & read-replica defects
# ---------------------------------------------------------------------------


def test_be_core_019_pool_overflow_clamped_to_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import database as db_mod
    from app.core import metrics as metrics_mod

    fake_pool = SimpleNamespace(
        size=lambda: 10,
        checkedout=lambda: 0,
        overflow=lambda: -10,
        dispatch=SimpleNamespace(),
    )
    fake_sync_engine = SimpleNamespace(pool=fake_pool)
    fake_async_engine = cast(Any, SimpleNamespace(sync_engine=fake_sync_engine))

    logged: list[tuple[object, ...]] = []
    monkeypatch.setattr(db_mod.event, "listen", lambda *a, **kw: None)
    monkeypatch.setattr(db_mod.logger, "info", lambda msg, *args: logged.append(args))
    db_mod._setup_pool_health_monitoring(fake_async_engine)
    assert logged and logged[0][1] == 0

    overflow_gauge = MagicMock()
    monkeypatch.setattr(metrics_mod, "engine", fake_async_engine)
    monkeypatch.setattr(metrics_mod, "_DB_POOL_OVERFLOW", overflow_gauge)
    monkeypatch.setattr(metrics_mod, "_DB_POOL_SIZE", MagicMock())
    monkeypatch.setattr(metrics_mod, "_DB_POOL_CHECKEDOUT", MagicMock())
    monkeypatch.setattr(metrics_mod, "_DB_POOL_CHECKEDIN", MagicMock())
    metrics_mod._record_pool_metrics()
    overflow_gauge.set.assert_called_once_with(0.0)


def test_be_core_019_replica_gets_slow_query_logging_and_init_disposes_old(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import database as db_mod

    slow_engines: list[object] = []
    disposed_sync_engines: list[object] = []

    def _make_engine(url: str, **kwargs: object) -> Any:
        sync_e = SimpleNamespace(
            pool=SimpleNamespace(
                size=lambda: 5,
                overflow=lambda: -5,
                dispatch=SimpleNamespace(),
            ),
            dispose=lambda: disposed_sync_engines.append(url),
        )
        return SimpleNamespace(url=url, sync_engine=sync_e)

    monkeypatch.setattr(db_mod, "create_async_engine", _make_engine)
    monkeypatch.setattr(
        db_mod,
        "_setup_slow_query_logging",
        lambda eng, _s: slow_engines.append(eng.url),
    )
    monkeypatch.setattr(db_mod, "_setup_pool_health_monitoring", lambda _e: None)

    fake_settings = cast(
        Any,
        SimpleNamespace(
            database_url="postgresql+asyncpg://u:p@primary/db",
            database_read_replica_url="postgresql+asyncpg://u:p@replica/db",
            database_pool_size=5,
            database_max_overflow=5,
            database_pool_timeout=30.0,
            database_pool_recycle=540,
            database_statement_cache_size=0,
            environment="testing",
            slow_query_logging_enabled=True,
            slow_query_threshold_ms=250.0,
        ),
    )
    primary, _factory, replica = db_mod.create_session_factory(fake_settings)
    assert replica is not None
    assert cast(Any, primary).url in slow_engines
    assert cast(Any, replica).url in slow_engines

    old_primary = db_mod._engine
    old_replica = db_mod._read_replica_engine
    old_session = db_mod._async_session
    old_read_session = db_mod._read_session_factory
    try:
        prev_p = _make_engine("old-primary")
        prev_r = _make_engine("old-replica")
        db_mod._engine = prev_p
        db_mod._read_replica_engine = prev_r
        monkeypatch.setattr(
            "app.core.db.listeners.register_tenant_listeners", lambda: None
        )
        db_mod.init_database(current_settings=fake_settings)
        assert "old-primary" in disposed_sync_engines
        assert "old-replica" in disposed_sync_engines
    finally:
        db_mod._engine = old_primary
        db_mod._read_replica_engine = old_replica
        db_mod._async_session = old_session
        db_mod._read_session_factory = old_read_session


def test_be_core_019_get_read_engine_initializes_lazily(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import database as db_mod

    old_p = db_mod._engine
    old_r = db_mod._read_replica_engine
    sentinel = MagicMock(spec=AsyncEngine)
    try:
        db_mod._engine = None
        db_mod._read_replica_engine = None

        def _fake_init(_settings: object = None) -> None:
            db_mod._engine = sentinel

        monkeypatch.setattr(db_mod, "init_database", _fake_init)
        assert db_mod.get_read_engine() is sentinel
    finally:
        db_mod._engine = old_p
        db_mod._read_replica_engine = old_r


@pytest.mark.asyncio
async def test_be_core_019_check_replication_lag_catches_sqlalchemy_and_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import database as db_mod

    class _FailingConn:
        def __init__(self, exc: Exception) -> None:
            self._exc = exc

        async def __aenter__(self) -> _FailingConn:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def execute(self, _stmt: object) -> object:
            raise self._exc

    old_replica = db_mod._read_replica_engine
    try:
        for err in (
            OperationalError("SELECT 1", {}, RuntimeError("boom")),
            TimeoutError("replica timeout"),
        ):
            db_mod._read_replica_engine = cast(
                Any,
                SimpleNamespace(connect=lambda e=err: _FailingConn(e)),
            )
            assert await db_mod.check_replication_lag() is None
    finally:
        db_mod._read_replica_engine = old_replica


# ---------------------------------------------------------------------------
# [BE-CORE-020] Rate-limit circuit breaker wiring & strategy reuse
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_be_core_020_memory_strategy_bypasses_redis_circuit_breaker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.ratelimit import logic as rl_logic
    from app.core.ratelimit.strategies.memory import MemorySlidingWindowStrategy

    fake_cb = MagicMock()
    monkeypatch.setattr(rl_logic, "get_circuit_breaker", lambda: fake_cb)
    monkeypatch.setattr(rl_logic.settings, "rate_limit_enabled", True)

    strategy = MemorySlidingWindowStrategy(f"test-mem-{uuid.uuid4().hex}")
    info = await rl_logic.enforce_rate_limit(
        identifier="user:1",
        limit=10,
        window_seconds=60,
        strategy=strategy,
    )
    assert info.allowed is True
    assert info.remaining == 9
    fake_cb.admit_request.assert_not_called()
    fake_cb.record_success.assert_not_called()


@pytest.mark.asyncio
async def test_be_core_020_middleware_consults_circuit_breaker_when_open(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.ratelimit import middleware as rl_mw
    from app.core.ratelimit.circuit_breaker import CircuitState

    admission = SimpleNamespace(allowed=False)
    fake_cb = MagicMock()
    fake_cb.admit_request.return_value = admission
    fake_cb.state = CircuitState.OPEN
    monkeypatch.setattr(rl_mw, "get_circuit_breaker", lambda: fake_cb, raising=False)

    called_downstream = False

    async def _app(scope: Any, receive: Any, send: Any) -> None:
        nonlocal called_downstream
        called_downstream = True
        resp = JSONResponse({"ok": True})
        await resp(scope, receive, send)

    mw = rl_mw.RateLimitMiddleware(
        _app,
        redis_url="redis://127.0.0.1:6379/0",
        limit=4,
        window_seconds=60,
        storage_backend="redis",
    )
    check_mock = AsyncMock(side_effect=AssertionError("Redis should be skipped"))
    monkeypatch.setattr(mw, "_check_limit", check_mock)

    scope: dict[str, Any] = {
        "type": "http",
        "method": "GET",
        "path": "/api/v1/news",
        "raw_path": b"/api/v1/news",
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "scheme": "http",
        "server": ("testserver", 80),
    }

    async def _receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    sent: list[dict[str, Any]] = []

    async def _send(msg: Any) -> None:
        sent.append(msg)

    await mw(scope, _receive, _send)
    assert called_downstream is True
    check_mock.assert_not_awaited()
    fake_cb.admit_request.assert_called_once()


@pytest.mark.asyncio
async def test_be_core_020_sensitive_route_limit_reuses_redis_strategy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.ratelimit import fastapi as rl_fastapi
    from app.core.ratelimit.models import RateLimitInfo

    seen_strategies: list[object] = []

    async def _fake_enforce(**kwargs: Any) -> RateLimitInfo:
        seen_strategies.append(kwargs["strategy"])
        return RateLimitInfo(allowed=True, remaining=4, retry_after=0)

    monkeypatch.setattr(rl_fastapi.settings, "rate_limit_enabled", True)
    monkeypatch.setattr(rl_fastapi.settings, "rate_limit_storage_backend", "redis")
    monkeypatch.setattr(
        rl_fastapi.settings, "rate_limit_storage_uri", "redis://127.0.0.1:6379/0"
    )
    monkeypatch.setattr(rl_fastapi, "enforce_rate_limit", _fake_enforce)

    dep = rl_fastapi.sensitive_route_limit(limit=5, window_sec=60)
    scope: dict[str, Any] = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/auth/login",
        "headers": [],
        "query_string": b"",
        "client": ("127.0.0.1", 1000),
    }
    req = Request(scope)
    await dep(req)
    await dep(req)
    assert len(seen_strategies) == 2
    assert seen_strategies[0] is seen_strategies[1]


# ---------------------------------------------------------------------------
# [BE-CORE-021] & [PERF-011] Caching correctness & lifecycle defects
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_be_core_021_cache_version_uses_passed_redis_cache() -> None:
    from app.core.cache_versioning import CacheVersionManager
    from app.deps.cache import RedisCache

    passed_client = AsyncMock()
    passed_client.get = AsyncMock(return_value="7")
    passed_client.incr = AsyncMock(return_value=8)
    passed_client.set = AsyncMock(return_value=True)

    passed_cache = RedisCache(url="redis://127.0.0.1:6379/0", default_ttl=60)
    passed_cache._client = passed_client

    mgr = CacheVersionManager(prefix="events:test")
    assert await mgr.get_version(cache=passed_cache) == "7"
    await mgr.increment(cache=passed_cache)
    passed_client.incr.assert_awaited_once_with("events:test:version")
    await mgr.reset(cache=passed_cache)
    passed_client.set.assert_awaited_once_with("events:test:version", "0")


@pytest.mark.asyncio
async def test_be_core_021_multilayer_cache_propagates_response_error_and_omits_zero_ttl() -> (
    None
):
    from redis.exceptions import ConnectionError as RedisConnectionError

    from app.core.cache import MultiLayerCache

    fake_redis = AsyncMock()
    fake_redis.set = AsyncMock(side_effect=RedisConnectionError("down"))
    fake_redis.get = AsyncMock(side_effect=RedisConnectionError("down"))
    cache = MultiLayerCache(l1_ttl=10.0, l2_ttl=0.0, redis_client=fake_redis)

    await cache.set("k1", {"a": 1})
    assert fake_redis.set.await_args is not None
    assert "ex" not in fake_redis.set.await_args.kwargs

    cache.l1.clear()
    assert await cache.get("k1") is None

    fake_redis.set = AsyncMock(side_effect=ResponseError("WRONGTYPE"))
    with pytest.raises(ResponseError):
        await cache.set("k2", {"a": 2})


@pytest.mark.asyncio
async def test_be_core_021_nats_kv_cache_enforces_per_key_ttl() -> None:
    from app.core import json_codec
    from app.deps.cache import NatsKVCache

    kv_cache = NatsKVCache(bucket="test", default_ttl=10)
    expired_payload = json_codec.dumps(
        {
            "etag": "abc",
            "payload": {"v": 1},
            "stored_at": time.time() - 120.0,
            "ttl_seconds": 60.0,
        }
    )
    fake_kv = AsyncMock()
    fake_kv.get = AsyncMock(return_value=SimpleNamespace(value=expired_payload))
    kv_cache._kv = fake_kv

    assert await kv_cache.get("k:expired") is None


@pytest.mark.asyncio
async def test_be_core_021_shutdown_cache_closes_tiered_l2_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.deps import cache as cache_mod

    l1 = cache_mod.MemoryCache(default_ttl=10)
    l2 = cache_mod.RedisCache(url="redis://127.0.0.1:6379/0", default_ttl=60)
    l2_close = AsyncMock()
    monkeypatch.setattr(l2, "close", l2_close)
    tiered = cache_mod.TieredCache(l1, l2)

    prev = cache_mod._cache_backend
    try:
        cache_mod.set_cache_backend(tiered)
        await cache_mod.shutdown_cache()
        assert l2_close.await_count == 1
    finally:
        cache_mod.set_cache_backend(prev)


def test_perf_011_memory_cache_promote_isolates_nested_payload() -> None:
    from app.deps import cache as cache_mod

    mem = cache_mod.MemoryCache(default_ttl=60)
    entry = cache_mod.CacheEntry(
        etag="e1",
        payload={"nested": [1, 2]},
        stored_at=time.time(),
        ttl_seconds=60.0,
    )
    mem._promote("k", entry, time.time() + 60.0)
    stored = mem._entries["k"][0]
    assert stored.payload == {"nested": [1, 2]}
    assert stored.payload is not entry.payload
    assert stored.payload["nested"] is not entry.payload["nested"]


# ---------------------------------------------------------------------------
# [BE-CORE-022] normalize_locale region-tagged locales
# ---------------------------------------------------------------------------


def test_be_core_022_normalize_locale_preserves_region_tagged_locales() -> None:
    from app.core.localization.core import localized_text, normalize_locale

    assert normalize_locale("ru-RU") == "ru"
    assert normalize_locale("ru_RU") == "ru"
    assert normalize_locale("en-US") == "en"
    assert localized_text("ru-RU", ru="Привет", en="Hello") == "Привет"


# ---------------------------------------------------------------------------
# [BE-CORE-023] CSRF segment boundary & tenant cookie deletion attributes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_be_core_023_csrf_exempt_prefix_enforces_segment_boundary() -> None:
    from app.core.csrf import CSRFMiddleware

    async def _ok_app(scope: Any, receive: Any, send: Any) -> None:
        resp = JSONResponse({"ok": True})
        await resp(scope, receive, send)

    mw = CSRFMiddleware(
        _ok_app,
        csrf_hmac_secret="a" * 32,
        exempt_prefixes=("/api/v1/auth/login",),
    )

    async def _send_post(path: str) -> int:
        status_holder: list[int] = []
        scope: dict[str, Any] = {
            "type": "http",
            "method": "POST",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "headers": [(b"cookie", b"access_token_v2=abc")],
            "client": ("127.0.0.1", 1234),
            "scheme": "http",
            "server": ("testserver", 80),
        }

        async def _recv() -> dict[str, Any]:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def _send(msg: Any) -> None:
            if msg["type"] == "http.response.start":
                status_holder.append(int(msg["status"]))

        await mw(scope, _recv, _send)
        return status_holder[0]

    assert await _send_post("/api/v1/auth/login") == 200
    assert await _send_post("/api/v1/auth/login/callback") == 200
    assert await _send_post("/api/v1/auth/login-settings") == 403


@pytest.mark.asyncio
async def test_be_core_023_tenant_cookie_deletion_includes_httponly_and_samesite() -> (
    None
):
    from app.core.middleware.tenant import TenantContextMiddleware

    async def _ok_app(scope: Any, receive: Any, send: Any) -> None:
        resp = JSONResponse({"ok": True})
        await resp(scope, receive, send)

    mw = TenantContextMiddleware(
        _ok_app,
        internal_hmac_secret="s" * 32,
        mvp_tenant_id=uuid.uuid4(),
    )
    scope: dict[str, Any] = {
        "type": "http",
        "method": "GET",
        "path": "/api/v1/users/me",
        "raw_path": b"/api/v1/users/me",
        "query_string": b"",
        "headers": [(b"cookie", b"access_token_v2=invalid.jwt.token")],
        "client": ("127.0.0.1", 1234),
        "scheme": "http",
        "server": ("testserver", 80),
    }
    captured_headers: list[tuple[bytes, bytes]] = []

    async def _recv() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(msg: Any) -> None:
        if msg["type"] == "http.response.start":
            captured_headers.extend(msg.get("headers", []))

    await mw(scope, _recv, _send)
    set_cookies = [
        v.decode("latin-1").lower()
        for k, v in captured_headers
        if k.lower() == b"set-cookie"
    ]
    assert any(
        "access_token_v2=" in c and "httponly" in c and "samesite=" in c
        for c in set_cookies
    )


# ---------------------------------------------------------------------------
# [BE-CORE-024] Consistent environment allowlists
# ---------------------------------------------------------------------------


def test_be_core_024_environment_helpers_and_staging_ci_guard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import settings
    from app.core.settings_sources import should_allow_development_defaults

    assert hasattr(settings, "is_development_environment")
    assert hasattr(settings, "is_testing_environment")
    assert hasattr(settings, "is_production_like")

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("CI", "true")
    assert should_allow_development_defaults(env_file=None) is False


# ---------------------------------------------------------------------------
# [BE-CORE-025] User.spotify_* setters guard persisted unloaded User
# ---------------------------------------------------------------------------


def test_be_core_025_spotify_setter_rejects_persisted_unloaded_user(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.models import users as users_mod

    dummy_hash = "h" * 16
    user = users_mod.User(email="a@example.com", hashed_password=dummy_hash)
    user.spotify_is_connected = True
    assert user.spotify_is_connected is True

    persisted_like = users_mod.User(email="b@example.com", hashed_password=dummy_hash)
    monkeypatch.setattr(
        users_mod,
        "sa_inspect",
        lambda _obj: SimpleNamespace(has_identity=True),
        raising=False,
    )
    with pytest.raises(RuntimeError):
        persisted_like.spotify_is_connected = True
    with pytest.raises(RuntimeError):
        persisted_like.spotify_display_name = "Name"


# ---------------------------------------------------------------------------
# [BE-CORE-026] JWT algorithm validation & database_max_overflow=0
# ---------------------------------------------------------------------------


def test_be_core_026_jwt_alg_allowlist_and_overflow_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import Settings

    monkeypatch.setenv("ENVIRONMENT", "testing")
    dummy_key = "x" * 64
    with pytest.raises(ValidationError):
        Settings(
            environment="testing",
            database_url="sqlite+aiosqlite:///:memory:",
            secret_key=dummy_key,
            algorithm="NONE",
        )
    with pytest.raises(ValidationError):
        Settings(
            environment="production",
            database_url="sqlite+aiosqlite:///:memory:",
            secret_key=dummy_key,
            algorithm="HS256",
            spotify_token_secret="y" * 44,
            nats_auth_token="z" * 32,
            event_file_scanner_enabled=True,
            cache_redis_url="redis://cache.internal:6379/0",
            revocation_redis_url="redis://revocation.internal:6380/0",
        )


def test_be_core_026_database_max_overflow_zero_not_coerced(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import config as cfg_mod

    warnings_logged: list[tuple[object, ...]] = []
    monkeypatch.setattr(
        cfg_mod._logger,
        "warning",
        lambda msg, *args: warnings_logged.append((msg, *args)),
    )

    dummy = cast(
        Any,
        SimpleNamespace(
            environment="production",
            event_file_scanner_enabled=True,
            app_process_role="api",
            revocation_redis_access_enabled=True,
            cache_backend="redis",
            cache_redis_url="redis://cache.internal:6379/0",
            revocation_redis_url="redis://revocation.internal:6380/0",
            database_pool_size=2,
            database_max_overflow=0,
            database_read_replica_url=None,
            database_url="postgresql+asyncpg://u:p@db/app",
        ),
    )
    cfg_mod.Settings._validate_dependent_settings(dummy)
    assert any(
        "max_overflow=%d" in str(item[0]) and item[2] == 0 for item in warnings_logged
    )


# ---------------------------------------------------------------------------
# [BE-CORE-027] _NamespaceView.__dir__, dedup mixin fields, CPU cap
# ---------------------------------------------------------------------------


def test_be_core_027_namespace_view_dir_and_cpu_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import app_gen as gen_cfg
    from app.core.config import database as db_cfg
    from app.core.config import security as sec_cfg
    from app.core.config import settings

    db_dir = dir(settings.db)
    assert "database_url" in db_dir
    assert "jwt_signing_keys" not in db_dir

    assert "api_v2_prefix" not in sec_cfg.SecuritySettings.model_fields
    assert "monitoring_heavy_probe_enabled" not in sec_cfg.SecuritySettings.model_fields
    assert "health_storage_probe_enabled" not in gen_cfg.AppGeneralSettings.model_fields

    monkeypatch.setattr(
        "builtins.open",
        lambda *_a, **_kw: (_ for _ in ()).throw(FileNotFoundError()),
    )
    monkeypatch.setattr(
        db_cfg.os, "sched_getaffinity", lambda _pid: set(range(128)), raising=False
    )
    assert db_cfg._cgroup_aware_cpu_count() == 32

    monkeypatch.setattr(db_cfg.os, "sched_getaffinity", None, raising=False)
    monkeypatch.setattr(db_cfg.os, "cpu_count", lambda: 128)
    assert db_cfg._cgroup_aware_cpu_count() == 32


# ---------------------------------------------------------------------------
# [BE-CORE-028] PolicyViolation handler mapping
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_be_core_028_policy_violation_mapped_to_403() -> None:
    from app.core.exceptions.domain import PolicyViolation
    from app.core.exceptions.handlers import domain_exception_handler

    scope: dict[str, Any] = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/resource",
        "headers": [],
        "query_string": b"",
    }
    req = Request(scope)
    resp = await domain_exception_handler(req, PolicyViolation("errors.forbidden"))
    assert resp.status_code == 403
    assert resp.media_type == "application/problem+json"


# ---------------------------------------------------------------------------
# [BE-CORE-029] Quarantine created_at Python UTC callable & News dead constant
# ---------------------------------------------------------------------------


def test_be_core_029_quarantine_defaults_and_news_cleanup() -> None:
    from app.models import news as news_mod
    from app.models.quarantine import QuarantineReservation, QuarantineStorageScope

    for model in (QuarantineStorageScope, QuarantineReservation):
        col = model.__table__.c["created_at"]
        assert col.default is not None
        assert col.default.is_callable
        val = col.default.arg(None)
        assert isinstance(val, dt.datetime) and val.tzinfo == dt.UTC

    assert not hasattr(news_mod, "USERS_ID_FK")


# ---------------------------------------------------------------------------
# [BE-CORE-030] Dynamic TOTP window
# ---------------------------------------------------------------------------


def test_be_core_030_totp_window_reads_settings_dynamically(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import pyotp

    from app.auth.mfa import totp as totp_mod

    secret = pyotp.random_base32()
    past_code = pyotp.TOTP(secret).at(int(time.time()) - 60)

    monkeypatch.setattr(totp_mod.settings, "mfa_totp_initial_skew_windows", 0)
    assert totp_mod.verify_totp(secret, past_code) is False

    monkeypatch.setattr(totp_mod.settings, "mfa_totp_initial_skew_windows", 2)
    assert totp_mod.verify_totp(secret, past_code) is True


# ---------------------------------------------------------------------------
# [BE-CORE-031] Non-mutating DomainEvent.from_dict & idempotent listener reg
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_be_core_031_domain_event_from_dict_non_mutating_and_listeners_idempotent() -> (
    None
):
    from sqlalchemy import event as sa_event
    from sqlalchemy.orm import Session

    from app.core.events import (
        ChatDeleted,
        ChatParticipantCacheInvalidation,
        capture_domain_events,
        register_event_listeners,
    )

    raw: dict[str, Any] = {
        "_schema_version": 1,
        "chat_id": str(uuid.uuid4()),
        "participant_ids": [],
    }
    expected_remaining = {k: v for k, v in raw.items() if k != "_schema_version"}
    ev = ChatParticipantCacheInvalidation.from_dict(raw)
    assert raw == expected_remaining
    assert ev.chat_id == expected_remaining["chat_id"]

    raw2: dict[str, Any] = {"_schema_version": 1, "chat_id": None}
    expected_remaining2 = {"chat_id": None}
    ChatDeleted.from_dict(raw2)
    assert raw2 == expected_remaining2

    await register_event_listeners()
    await register_event_listeners()
    assert sa_event.contains(Session, "after_flush", capture_domain_events)


# ---------------------------------------------------------------------------
# [PERF-007] require_mvp_tenant TTL caching & invalidation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_perf_007_require_mvp_tenant_caches_active_lookup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import settings
    from app.core.tenant import (
        invalidate_mvp_tenant_cache,
        require_mvp_tenant,
        tenant_id_ctx,
    )

    tenant_id = uuid.uuid4()
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant_id)
    invalidate_mvp_tenant_cache()

    res = MagicMock()
    res.scalar_one_or_none.return_value = tenant_id
    db = MagicMock()
    db.bind = SimpleNamespace(url="postgresql+asyncpg://test/db")
    db.execute = AsyncMock(return_value=res)

    tok = tenant_id_ctx.set(str(tenant_id))
    try:
        assert await require_mvp_tenant(db, use_cache=True) == tenant_id
        assert await require_mvp_tenant(db, use_cache=True) == tenant_id
        assert db.execute.await_count == 1

        invalidate_mvp_tenant_cache(tenant_id)
        assert await require_mvp_tenant(db, use_cache=True) == tenant_id
        assert db.execute.await_count == 2
    finally:
        tenant_id_ctx.reset(tok)
        invalidate_mvp_tenant_cache()


# ---------------------------------------------------------------------------
# Additional branch coverage for RateLimitMiddleware Redis circuit breaker,
# tenant cache hit/expiry, and RedisClusterCache.get_client
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_be_core_020_middleware_redis_circuit_breaker_paths(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from redis.exceptions import RedisError

    from app.core.ratelimit import middleware as rl_mw
    from app.core.ratelimit.models import RateLimitInfo

    sent_messages: list[dict[str, Any]] = []

    async def _ok_app(_scope: Any, _receive: Any, send: Any) -> None:
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    async def _receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(msg: dict[str, Any]) -> None:
        sent_messages.append(msg)

    scope: dict[str, Any] = {
        "type": "http",
        "method": "GET",
        "path": "/api/v1/news",
        "headers": [],
        "query_string": b"",
        "client": ("127.0.0.1", 12345),
    }

    mw = rl_mw.RateLimitMiddleware(
        _ok_app,
        storage_backend="redis",
        redis_url="redis://localhost:6379/0",
        limit=10,
        window_seconds=60,
        enabled=True,
    )

    # 1. Circuit breaker open -> fallback immediately without calling _check_limit
    open_cb = SimpleNamespace(
        state=SimpleNamespace(name="OPEN"),
        admit_request=MagicMock(return_value=SimpleNamespace(allowed=False)),
        record_success=MagicMock(),
        record_failure=MagicMock(),
        abandon_request=MagicMock(),
    )
    monkeypatch.setattr(rl_mw, "get_circuit_breaker", lambda: open_cb)
    check_mock = AsyncMock(side_effect=AssertionError("must skip Redis when OPEN"))
    monkeypatch.setattr(mw, "_check_limit", check_mock)
    await mw(scope, _receive, _send)
    check_mock.assert_not_awaited()

    # 2. Circuit breaker closed + Redis check succeeds -> record_success + abandon_request
    closed_cb = SimpleNamespace(
        state=SimpleNamespace(name="CLOSED"),
        admit_request=MagicMock(return_value=SimpleNamespace(allowed=True)),
        record_success=MagicMock(),
        record_failure=MagicMock(),
        abandon_request=MagicMock(),
    )
    monkeypatch.setattr(rl_mw, "get_circuit_breaker", lambda: closed_cb)
    monkeypatch.setattr(
        mw,
        "_check_limit",
        AsyncMock(return_value=RateLimitInfo(allowed=True, remaining=9, retry_after=0)),
    )
    await mw(scope, _receive, _send)
    closed_cb.record_success.assert_called_once()
    closed_cb.abandon_request.assert_called_once()

    # 3. Circuit breaker closed + RedisError -> record_failure + fallback
    err_cb = SimpleNamespace(
        state=SimpleNamespace(name="CLOSED"),
        admit_request=MagicMock(return_value=SimpleNamespace(allowed=True)),
        record_success=MagicMock(),
        record_failure=MagicMock(),
        abandon_request=MagicMock(),
    )
    monkeypatch.setattr(rl_mw, "get_circuit_breaker", lambda: err_cb)
    monkeypatch.setattr(
        mw, "_check_limit", AsyncMock(side_effect=RedisError("redis down"))
    )
    await mw(scope, _receive, _send)
    err_cb.record_failure.assert_called_once()
    err_cb.abandon_request.assert_called_once()


@pytest.mark.asyncio
async def test_be_core_021_redis_cluster_get_client_and_cache_ttl_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.cache import MultiLayerCache
    from app.deps.cache import RedisClusterCache

    cluster = RedisClusterCache(url="redis://localhost:6379/0", default_ttl=60)
    sentinel = object()
    monkeypatch.setattr(cluster, "_get_client", AsyncMock(return_value=sentinel))
    assert await cluster.get_client() is sentinel

    # MultiLayerCache.set with l2_ttl <= 0 omits ex= kwarg
    fake_redis = MagicMock()
    fake_redis.set = AsyncMock()
    ml = MultiLayerCache(l2_ttl=0, redis_client=fake_redis)
    await ml.set("k", {"v": 1})
    assert "ex" not in fake_redis.set.await_args.kwargs


@pytest.mark.asyncio
async def test_core_redis_session_backend_fail_closed_and_read_engine_guard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.auth import redis_session as auth_rs
    from app.core import database as db_mod
    from app.deps.cache import MemoryCache

    monkeypatch.setattr(auth_rs.settings, "session_storage_backend", "redis")
    monkeypatch.setattr(auth_rs.settings, "environment", "production")
    monkeypatch.setattr(auth_rs, "get_cache", lambda: MemoryCache())
    with pytest.raises(RuntimeError, match="Redis cache is unavailable"):
        await auth_rs.get_session_backend()

    monkeypatch.setattr(db_mod, "_engine", None)
    monkeypatch.setattr(db_mod, "_read_replica_engine", None)
    monkeypatch.setattr(db_mod, "init_database", lambda *a, **kw: None)
    with pytest.raises(RuntimeError, match="could not be initialized"):
        db_mod.get_read_engine()
