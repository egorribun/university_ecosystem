"""Behaviour tests for health probe endpoints, caching, timeouts, and metrics."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from prometheus_client import REGISTRY

from app.api import health
from app.core.config import settings
from app.core.database import get_pool_health_metrics
from app.deps.cache import BaseCache, CacheEntry, MemoryCache, NullCache, TieredCache
from app.services.storage import S3Storage, StaticFSStorage
from app.utils import migrations


class _FakeS3Client:
    """In-memory async S3 client for storage probe checks."""

    def __init__(
        self,
        *,
        fail_delete: bool = False,
        fail_head: bool = False,
        hide_after_put: bool = False,
        keep_after_delete: bool = False,
    ) -> None:
        self.objects: dict[str, bytes] = {}
        self.put_calls: list[dict[str, object]] = []
        self.delete_calls: list[dict[str, object]] = []
        self.fail_delete = fail_delete
        self.fail_head = fail_head
        self.hide_after_put = hide_after_put
        self.keep_after_delete = keep_after_delete

    async def put_object(self, **kwargs: object) -> dict[str, object]:
        self.put_calls.append(dict(kwargs))
        key = str(kwargs["Key"])
        body = kwargs["Body"]
        assert isinstance(body, bytes)
        self.objects[key] = body
        return {"ETag": "probe-etag"}

    async def head_object(self, **kwargs: object) -> dict[str, object]:
        if self.fail_head:
            raise RuntimeError("head unavailable")
        key = str(kwargs["Key"])
        if self.hide_after_put or key not in self.objects:
            from botocore.exceptions import ClientError

            raise ClientError(
                {"Error": {"Code": "404", "Message": "Not Found"}}, "HeadObject"
            )
        return {"ContentLength": len(self.objects[key])}

    async def head_bucket(self, **_kwargs: object) -> dict[str, object]:
        if self.fail_head:
            raise RuntimeError("bucket unavailable")
        return {}

    async def delete_object(self, **kwargs: object) -> dict[str, object]:
        self.delete_calls.append(dict(kwargs))
        if self.fail_delete:
            raise RuntimeError("delete unavailable")
        if not self.keep_after_delete:
            self.objects.pop(str(kwargs["Key"]), None)
        return {}


class _HealthyConnection:
    """Minimal async DB connection recording executed statements."""

    def __init__(self, *, fail_queue: bool = False) -> None:
        self.fail_queue = fail_queue
        self.executions = 0

    async def execute(self, statement: object) -> None:
        self.executions += 1
        if self.fail_queue and self.executions >= 2:
            raise RuntimeError("queue table unavailable")


class _FakeEngine:
    """Minimal async engine yielding a controlled connection."""

    def __init__(
        self, *, conn: _HealthyConnection | None = None, fail_connect: bool = False
    ) -> None:
        self.conn = conn or _HealthyConnection()
        self.fail_connect = fail_connect
        self.connect_calls = 0

    @asynccontextmanager
    async def connect(self) -> Iterator[_HealthyConnection]:
        self.connect_calls += 1
        if self.fail_connect:
            raise RuntimeError("database offline")
        yield self.conn


class _DuckEnabledCache:
    """Non-BaseCache object matching the runtime enabled cache surface."""

    enabled = True

    def __init__(self, *, fail_invalidate: bool = False) -> None:
        self.fail_invalidate = fail_invalidate
        self.stored: dict[str, object] = {}
        self.invalidated: list[str] = []
        self.ttls: list[int | None] = []

    async def set(self, key: str, payload: object, ttl: int | None = None) -> None:
        self.stored[key] = payload
        self.ttls.append(ttl)

    async def get(self, key: str) -> SimpleNamespace | None:
        if key not in self.stored:
            return None
        return SimpleNamespace(payload=self.stored[key])

    async def invalidate(self, key: str) -> None:
        self.invalidated.append(key)
        if self.fail_invalidate:
            raise RuntimeError("invalidate failed")
        self.stored.pop(key, None)


class _StrictFailCache(BaseCache):
    """BaseCache subclass whose strict invalidation fails."""

    enabled = True

    def __init__(self) -> None:
        self.stored: dict[str, object] = {}

    async def set(
        self, key: str, payload: object, ttl: int | None = None
    ) -> CacheEntry:
        self.stored[key] = payload
        return CacheEntry(etag="e", payload=payload, stored_at=0.0, ttl_seconds=5.0)

    async def get(self, key: str) -> CacheEntry | None:
        if key not in self.stored:
            return None
        return CacheEntry(
            etag="e", payload=self.stored[key], stored_at=0.0, ttl_seconds=5.0
        )

    async def invalidate_strict(self, *keys: str) -> str:
        raise RuntimeError("strict invalidate failed")


class _MismatchCache(BaseCache):
    """BaseCache subclass returning a mismatched readback value."""

    enabled = True

    async def set(
        self, key: str, payload: object, ttl: int | None = None
    ) -> CacheEntry:
        return CacheEntry(etag="e", payload=payload, stored_at=0.0, ttl_seconds=5.0)

    async def get(self, key: str) -> CacheEntry | None:
        return CacheEntry(etag="e", payload="wrong", stored_at=0.0, ttl_seconds=5.0)

    async def invalidate_strict(self, *keys: str) -> str:
        return "shared"


class _ReadOnlyStorage:
    """Custom StorageBackend matching the protocol via exists()."""

    def __init__(self, result: bool) -> None:
        self.result = result
        self.checked_paths: list[str] = []

    async def save_file(
        self,
        relative_path: str,
        data: bytes,
        *,
        content_type: str | None = None,
        cache_control: str | None = None,
    ) -> str:
        return f"/{relative_path}"

    async def delete_file(self, file_url: str) -> None:
        return None

    async def exists(self, file_url_or_path: str) -> bool:
        self.checked_paths.append(file_url_or_path)
        return self.result

    async def read_file(
        self, file_url_or_path: str, *, max_bytes: int | None = None
    ) -> bytes:
        return b""


class _Clock:
    """Deterministic monotonic/perf_counter clock helper."""

    def __init__(self, now: float = 100.0, step: float = 0.0) -> None:
        self.now = now
        self.perf = 1000.0
        self.step = step

    def monotonic(self) -> float:
        return self.now

    def perf_counter(self) -> float:
        current = self.perf
        self.perf += self.step
        return current


def _make_asyncio_proxy(
    *,
    recorded_timeouts: list[float | None] | None = None,
    timeout_on_calls: set[int] | None = None,
) -> SimpleNamespace:
    call_counter = [0]

    @asynccontextmanager
    async def _timeout(delay: float | None) -> Iterator[None]:
        call_counter[0] += 1
        if recorded_timeouts is not None:
            recorded_timeouts.append(delay)
        if timeout_on_calls is not None and call_counter[0] in timeout_on_calls:
            raise TimeoutError("probe deadline exceeded")
        yield

    return SimpleNamespace(
        timeout=_timeout,
        to_thread=asyncio.to_thread,
        Lock=asyncio.Lock,
        Event=asyncio.Event,
        get_running_loop=asyncio.get_running_loop,
    )


def _metric_sample(name: str, labels: dict[str, str]) -> float:
    value = REGISTRY.get_sample_value(name, labels)
    return float(value) if value is not None else 0.0


def _snapshot_probe_metrics(
    components: tuple[str, ...],
) -> dict[str, tuple[float, float, float, float, float]]:
    return {
        component: (
            _metric_sample(
                "healthcheck_status_total", {"component": component, "status": "ok"}
            ),
            _metric_sample(
                "healthcheck_status_total", {"component": component, "status": "error"}
            ),
            _metric_sample(
                "healthcheck_status_total",
                {"component": component, "status": "disabled"},
            ),
            _metric_sample(
                "healthcheck_duration_seconds_sum", {"component": component}
            ),
            _metric_sample(
                "healthcheck_duration_seconds_count", {"component": component}
            ),
        )
        for component in components
    }


def _configure_healthy_dependencies(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    clock: _Clock | None = None,
    engine: _FakeEngine | None = None,
    cache: object | None = None,
    storage: object | None = None,
    spicedb_result: tuple[str, float] = ("ok", 12.5),
) -> _FakeEngine:
    fake_engine = engine or _FakeEngine()
    monkeypatch.setattr(health, "engine", fake_engine)
    monkeypatch.setattr(
        health, "get_cache", lambda: MemoryCache() if cache is None else cache
    )
    if storage is None:
        storage = StaticFSStorage(tmp_path)
    monkeypatch.setattr(health, "_get_storage_backend", lambda: storage)
    monkeypatch.setattr(settings, "health_storage_probe_enabled", False)
    monkeypatch.setattr(settings, "health_storage_probe_min_interval_seconds", 0.0)
    monkeypatch.setattr(settings, "event_file_scanner_enabled", False)
    monkeypatch.setattr(settings, "notifications_queue_in_memory_only", False)
    monkeypatch.setattr(
        "app.core.health.check_spicedb_health",
        AsyncMock(return_value=spicedb_result),
    )
    if clock is not None:
        monkeypatch.setattr(health, "time", clock)
    return fake_engine


@pytest.fixture(autouse=True)
def _reset_health_state(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    health.reset_storage_probe_cache()
    health.reset_health_cache()
    health.reset_shutdown_flag()
    migrations.reset_migration_cache()
    monkeypatch.setattr(settings, "environment", settings.environment)
    monkeypatch.setattr(
        settings, "health_storage_probe_enabled", settings.health_storage_probe_enabled
    )
    monkeypatch.setattr(
        settings,
        "health_storage_probe_min_interval_seconds",
        settings.health_storage_probe_min_interval_seconds,
    )
    monkeypatch.setattr(
        settings, "event_file_scanner_enabled", settings.event_file_scanner_enabled
    )
    monkeypatch.setattr(
        settings,
        "notifications_queue_in_memory_only",
        settings.notifications_queue_in_memory_only,
    )
    yield
    health.reset_storage_probe_cache()
    health.reset_health_cache()
    health.reset_shutdown_flag()
    migrations.reset_migration_cache()


@pytest.mark.asyncio
async def test_liveness_and_shutdown_flag_and_ready_guards(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert await health.liveness() == {"status": "alive"}

    monkeypatch.setattr(settings, "environment", "testing")
    health.set_shutdown_flag()
    monkeypatch.setattr(health, "jwt_signing_key_available", lambda: True)
    wait_db_mock = AsyncMock(return_value=None)
    monkeypatch.setattr(health, "wait_db", wait_db_mock)
    recorded_timeouts: list[float | None] = []
    monkeypatch.setattr(
        health, "asyncio", _make_asyncio_proxy(recorded_timeouts=recorded_timeouts)
    )
    assert await health.ready() == {"status": "ready"}
    wait_db_mock.assert_awaited_once_with(max_attempts=1)
    assert recorded_timeouts == [5.0]

    monkeypatch.setattr(settings, "environment", "production")
    health.set_shutdown_flag()
    with pytest.raises(HTTPException) as shutting_down_exc:
        await health.ready()
    assert shutting_down_exc.value.status_code == 503
    assert shutting_down_exc.value.detail == "Shutting down"

    health.reset_shutdown_flag()
    monkeypatch.setattr(health, "jwt_signing_key_available", lambda: False)
    with pytest.raises(HTTPException) as no_key_exc:
        await health.ready()
    assert no_key_exc.value.status_code == 503
    assert no_key_exc.value.detail == "JWT signing key unavailable"

    monkeypatch.setattr(health, "jwt_signing_key_available", lambda: True)
    for error in (RuntimeError("down"), TimeoutError("slow"), OSError("refused")):
        monkeypatch.setattr(health, "wait_db", AsyncMock(side_effect=error))
        with pytest.raises(HTTPException) as db_exc:
            await health.ready()
        assert db_exc.value.status_code == 503
        assert db_exc.value.detail == "Database unavailable"


@pytest.mark.asyncio
async def test_healthz_full_brief_public_and_cache_expiry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    clock = _Clock(now=100.0, step=0.0005)
    recorded_timeouts: list[float | None] = []
    monkeypatch.setattr(
        health, "asyncio", _make_asyncio_proxy(recorded_timeouts=recorded_timeouts)
    )
    engine = _configure_healthy_dependencies(monkeypatch, tmp_path, clock=clock)
    components = (
        "notification_queue",
        "db",
        "cache",
        "storage",
        "file_scanner",
        "spicedb",
    )
    before = _snapshot_probe_metrics(components)

    response = await health.healthz()
    after = _snapshot_probe_metrics(components)

    assert response.status_code == 200
    body = json.loads(response.body)
    assert body["status"] == "ok"
    assert body["db"] == "ok"
    assert body["db_migrations"] == "skipped"
    assert body["notification_queue"] == "ok"
    assert body["cache"] == "ok"
    assert body["storage"] == "ok"
    assert body["file_scanner"] == "disabled"
    assert body["spicedb"] == "ok"
    assert body["notification_queue_latency_ms"] == pytest.approx(0.5)
    assert body["db_latency_ms"] == pytest.approx(1.5)
    assert body["cache_latency_ms"] == pytest.approx(0.5)
    assert body["storage_latency_ms"] == pytest.approx(0.5)
    assert body["file_scanner_latency_ms"] == pytest.approx(0.5)
    assert body["spicedb_latency_ms"] == 12.5
    assert body["pool"] == get_pool_health_metrics()
    assert recorded_timeouts == [5.0, 5.0, 5.0, 5.0, 5.0]
    assert engine.connect_calls == 1

    assert after["notification_queue"][0] - before["notification_queue"][0] == 1.0
    assert after["notification_queue"][3] - before["notification_queue"][
        3
    ] == pytest.approx(0.0005)
    assert after["notification_queue"][4] - before["notification_queue"][4] == 1.0
    assert after["db"][0] - before["db"][0] == 1.0
    assert after["db"][3] - before["db"][3] == pytest.approx(0.0015)
    assert after["db"][4] - before["db"][4] == 1.0
    assert after["cache"][0] - before["cache"][0] == 1.0
    assert after["cache"][3] - before["cache"][3] == pytest.approx(0.0005)
    assert after["cache"][4] - before["cache"][4] == 1.0
    assert after["storage"][0] - before["storage"][0] == 1.0
    assert after["storage"][3] - before["storage"][3] == pytest.approx(0.0005)
    assert after["storage"][4] - before["storage"][4] == 1.0
    assert after["file_scanner"][2] - before["file_scanner"][2] == 1.0
    assert after["file_scanner"][3] - before["file_scanner"][3] == pytest.approx(0.0005)
    assert after["file_scanner"][4] - before["file_scanner"][4] == 1.0
    assert after["spicedb"][0] - before["spicedb"][0] == 1.0
    assert after["spicedb"][3] - before["spicedb"][3] == pytest.approx(0.0125)
    assert after["spicedb"][4] - before["spicedb"][4] == 1.0

    clock.now = 104.999
    cached_full = await health.healthz(brief=False)
    cached_brief = await health.public_healthz(brief=False)
    assert engine.connect_calls == 1
    assert cached_full.status_code == 200
    assert cached_brief.status_code == 200
    brief_body = json.loads(cached_brief.body)
    assert brief_body["status"] == "ok"
    assert "pool" not in brief_body
    assert "db_migrations_current" not in brief_body
    assert "db_migrations_expected" not in brief_body
    assert not any(key.endswith("_latency_ms") for key in brief_body)

    clock.now = 105.0
    refreshed = await health.healthz()
    assert refreshed.status_code == 200
    assert engine.connect_calls == 2

    clock.now = 0.5
    health.reset_health_cache()
    after_reset = await health.healthz(brief=True)
    assert after_reset.status_code == 200
    after_reset_body = json.loads(after_reset.body)
    assert after_reset_body["status"] == "ok"
    assert "pool" not in after_reset_body
    assert not any(key.endswith("_latency_ms") for key in after_reset_body)
    assert engine.connect_calls == 3

    health.reset_health_cache()
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, clock=clock, engine=_FakeEngine(fail_connect=True)
    )
    first_err = await health.healthz()
    assert first_err.status_code == 503
    clock.now = 4.0
    cached_err = await health.healthz()
    assert cached_err.status_code == 503
    assert json.loads(cached_err.body)["db"] == "error"


@pytest.mark.asyncio
async def test_healthz_migrations_environments_db_and_queue_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    monkeypatch.setattr(settings, "environment", "test")
    _configure_healthy_dependencies(monkeypatch, tmp_path)
    test_env_resp = await health.healthz()
    assert test_env_resp.status_code == 200
    assert json.loads(test_env_resp.body)["db_migrations"] == "skipped"

    health.reset_health_cache()
    monkeypatch.setattr(settings, "environment", "production")
    seen_conns: list[object] = []

    async def _current_ok(*, conn: object = None) -> tuple[bool, set[str], set[str]]:
        seen_conns.append(conn)
        return True, {"a"}, {"a"}

    monkeypatch.setattr(health, "migrations_are_current", _current_ok)
    prod_ok = await health.healthz()
    assert prod_ok.status_code == 200
    assert json.loads(prod_ok.body)["db_migrations"] == "ok"
    assert seen_conns and seen_conns[0] is not None

    health.reset_health_cache()

    async def _current_drift(*, conn: object = None) -> tuple[bool, set[str], set[str]]:
        return False, {"b", "a"}, {"c", "a"}

    monkeypatch.setattr(health, "migrations_are_current", _current_drift)
    drift_resp = await health.healthz(brief=False)
    drift_body = json.loads(drift_resp.body)
    assert drift_resp.status_code == 503
    assert drift_body["status"] == "error"
    assert drift_body["db"] == "error"
    assert drift_body["db_migrations"] == "error"
    assert drift_body["db_migrations_current"] == ["a", "b"]
    assert drift_body["db_migrations_expected"] == ["a", "c"]
    assert set(drift_body.keys()) == {
        "status",
        "db",
        "db_migrations",
        "db_migrations_current",
        "db_migrations_expected",
        "notification_queue",
        "cache",
        "storage",
        "file_scanner",
        "spicedb",
        "db_latency_ms",
        "notification_queue_latency_ms",
        "cache_latency_ms",
        "storage_latency_ms",
        "file_scanner_latency_ms",
        "spicedb_latency_ms",
        "pool",
    }

    health.reset_health_cache()
    drift_brief = await health.healthz(brief=True)
    drift_brief_body = json.loads(drift_brief.body)
    assert drift_brief.status_code == 503
    assert "db_migrations_current" not in drift_brief_body
    assert "db_migrations_expected" not in drift_brief_body

    health.reset_health_cache()
    monkeypatch.setattr(
        health,
        "migrations_are_current",
        AsyncMock(side_effect=RuntimeError("migration error")),
    )
    mig_err = json.loads((await health.healthz()).body)
    assert mig_err["db"] == "error"
    assert mig_err["db_migrations"] == "error"
    assert set(mig_err.keys()) == {
        "status",
        "db",
        "db_migrations",
        "notification_queue",
        "cache",
        "storage",
        "file_scanner",
        "spicedb",
        "db_latency_ms",
        "notification_queue_latency_ms",
        "cache_latency_ms",
        "storage_latency_ms",
        "file_scanner_latency_ms",
        "spicedb_latency_ms",
        "pool",
    }

    from app.core.database import engine as real_engine

    health.reset_health_cache()
    monkeypatch.setattr(settings, "environment", "testing")
    monkeypatch.setattr(health, "engine", real_engine)
    monkeypatch.setattr(health, "get_cache", lambda: MemoryCache())
    monkeypatch.setattr(
        health, "_get_storage_backend", lambda: StaticFSStorage(tmp_path)
    )
    monkeypatch.setattr(settings, "notifications_queue_in_memory_only", True)
    real_db_resp = await health.healthz()
    assert real_db_resp.status_code == 200
    assert json.loads(real_db_resp.body)["db"] == "ok"

    health.reset_health_cache()
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, engine=_FakeEngine(fail_connect=True)
    )
    db_fail = await health.healthz()
    db_fail_body = json.loads(db_fail.body)
    assert db_fail.status_code == 503
    assert db_fail_body["db"] == "error"
    assert db_fail_body["db_migrations"] == "error"

    health.reset_health_cache()
    monkeypatch.setattr(settings, "environment", "testing")
    queue_conn = _HealthyConnection(fail_queue=True)
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, engine=_FakeEngine(conn=queue_conn)
    )
    queue_fail = await health.healthz()
    assert queue_fail.status_code == 503
    assert json.loads(queue_fail.body)["notification_queue"] == "error"

    health.reset_health_cache()
    queue_conn_mem = _HealthyConnection(fail_queue=True)
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, engine=_FakeEngine(conn=queue_conn_mem)
    )
    monkeypatch.setattr(settings, "notifications_queue_in_memory_only", True)
    queue_mem = await health.healthz()
    assert queue_mem.status_code == 200
    assert json.loads(queue_mem.body)["notification_queue"] == "ok"
    assert queue_conn_mem.executions == 1


class _SetFailCache(BaseCache):
    """BaseCache subclass failing on set() and returning None on get()."""

    enabled = True

    async def set(
        self, key: str, payload: object, ttl: int | None = None
    ) -> CacheEntry:
        raise RuntimeError("set failed")

    async def get(self, key: str) -> CacheEntry | None:
        return None

    async def invalidate_strict(self, *keys: str) -> str:
        return "shared"


class _MissingReadbackCache(BaseCache):
    """BaseCache subclass returning None on readback."""

    enabled = True

    async def set(
        self, key: str, payload: object, ttl: int | None = None
    ) -> CacheEntry:
        return CacheEntry(etag="e", payload=payload, stored_at=0.0, ttl_seconds=5.0)

    async def get(self, key: str) -> CacheEntry | None:
        return None

    async def invalidate_strict(self, *keys: str) -> str:
        return "shared"


class _NonePayloadCache(BaseCache):
    """BaseCache subclass returning a None payload on readback."""

    enabled = True

    async def set(
        self, key: str, payload: object, ttl: int | None = None
    ) -> CacheEntry:
        return CacheEntry(etag="e", payload=payload, stored_at=0.0, ttl_seconds=5.0)

    async def get(self, key: str) -> CacheEntry | None:
        return CacheEntry(etag="e", payload=None, stored_at=0.0, ttl_seconds=5.0)

    async def invalidate_strict(self, *keys: str) -> str:
        return "shared"


@pytest.mark.asyncio
async def test_healthz_cache_variants_and_timeouts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    for disabled_cache in (NullCache(), object()):
        health.reset_health_cache()
        _configure_healthy_dependencies(monkeypatch, tmp_path, cache=disabled_cache)
        resp = await health.healthz()
        assert resp.status_code == 200
        assert json.loads(resp.body)["cache"] == "disabled"

    health.reset_health_cache()
    duck_ok = _DuckEnabledCache(fail_invalidate=False)
    _configure_healthy_dependencies(monkeypatch, tmp_path, cache=duck_ok)
    assert json.loads((await health.healthz()).body)["cache"] == "ok"
    assert duck_ok.ttls == [5]
    assert len(duck_ok.invalidated) == 1 and duck_ok.invalidated[0].startswith(
        "healthz:"
    )

    health.reset_health_cache()
    duck_fail = _DuckEnabledCache(fail_invalidate=True)
    _configure_healthy_dependencies(monkeypatch, tmp_path, cache=duck_fail)
    assert (await health.healthz()).status_code == 503

    health.reset_health_cache()
    _configure_healthy_dependencies(monkeypatch, tmp_path, cache=_StrictFailCache())
    assert json.loads((await health.healthz()).body)["cache"] == "error"

    health.reset_health_cache()
    _configure_healthy_dependencies(monkeypatch, tmp_path, cache=_MismatchCache())
    assert json.loads((await health.healthz()).body)["cache"] == "error"

    health.reset_health_cache()
    _configure_healthy_dependencies(monkeypatch, tmp_path, cache=_NonePayloadCache())
    assert json.loads((await health.healthz()).body)["cache"] == "error"

    health.reset_health_cache()
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, cache=_MissingReadbackCache()
    )
    assert json.loads((await health.healthz()).body)["cache"] == "error"

    health.reset_health_cache()
    _configure_healthy_dependencies(monkeypatch, tmp_path, cache=_SetFailCache())
    assert json.loads((await health.healthz()).body)["cache"] == "error"

    health.reset_health_cache()
    _configure_healthy_dependencies(monkeypatch, tmp_path)
    monkeypatch.setattr(
        health,
        "get_cache",
        lambda: (_ for _ in ()).throw(RuntimeError("cache factory offline")),
    )
    get_cache_fail = await health.healthz()
    assert get_cache_fail.status_code == 503
    assert json.loads(get_cache_fail.body)["cache"] == "error"

    health.reset_health_cache()
    _configure_healthy_dependencies(
        monkeypatch,
        tmp_path,
        cache=TieredCache(MemoryCache(), _StrictFailCache()),
    )
    assert json.loads((await health.healthz()).body)["cache"] == "error"

    health.reset_health_cache()
    _configure_healthy_dependencies(
        monkeypatch,
        tmp_path,
        cache=TieredCache(_SetFailCache(), MemoryCache()),
    )
    tiered_ok = await health.healthz()
    assert tiered_ok.status_code == 200
    assert json.loads(tiered_ok.body)["cache"] == "ok"

    health.reset_health_cache()
    clock = _Clock(now=200.0, step=0.002)
    _configure_healthy_dependencies(monkeypatch, tmp_path, clock=clock)
    monkeypatch.setattr(
        health,
        "asyncio",
        _make_asyncio_proxy(timeout_on_calls={1, 2, 3, 4, 5}),
    )
    timeout_resp = await health.healthz()
    timeout_body = json.loads(timeout_resp.body)
    assert timeout_resp.status_code == 503
    assert timeout_body["db"] == "error"
    assert timeout_body["db_migrations"] == "error"
    assert timeout_body["cache"] == "error"
    assert timeout_body["storage"] == "error"
    assert timeout_body["storage_latency_ms"] == pytest.approx(2.0)
    assert timeout_body["file_scanner"] == "error"
    assert timeout_body["spicedb"] == "error"
    assert timeout_body["spicedb_latency_ms"] == 5000.0


@pytest.mark.asyncio
async def test_healthz_negative_elapsed_clamps_latency_to_zero(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    clock = _Clock(now=50.0, step=-0.01)
    _configure_healthy_dependencies(monkeypatch, tmp_path, clock=clock)
    body = json.loads((await health.healthz()).body)
    assert body["notification_queue_latency_ms"] == 0.0
    assert body["db_latency_ms"] == 0.0
    assert body["cache_latency_ms"] == 0.0
    assert body["storage_latency_ms"] == 0.0
    assert body["file_scanner_latency_ms"] == 0.0


@pytest.mark.asyncio
async def test_healthz_storage_write_delete_lightweight_and_s3(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    s3_client = _FakeS3Client()
    s3_backend = S3Storage(bucket="probe-bucket", client=s3_client)
    _configure_healthy_dependencies(monkeypatch, tmp_path, storage=s3_backend)
    monkeypatch.setattr(settings, "health_storage_probe_enabled", True)
    ok_resp = await health.healthz()
    assert ok_resp.status_code == 200
    assert json.loads(ok_resp.body)["storage"] == "ok"
    assert len(s3_client.put_calls) == 1
    assert s3_client.put_calls[0]["ContentType"] == "text/plain"
    assert len(s3_client.delete_calls) == 1
    assert s3_client.objects == {}

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(
        monkeypatch,
        tmp_path,
        storage=S3Storage(
            bucket="probe-bucket", client=_FakeS3Client(fail_delete=True)
        ),
    )
    monkeypatch.setattr(settings, "health_storage_probe_enabled", True)
    assert json.loads((await health.healthz()).body)["storage"] == "error"

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(
        monkeypatch,
        tmp_path,
        storage=S3Storage(
            bucket="probe-bucket", client=_FakeS3Client(hide_after_put=True)
        ),
    )
    monkeypatch.setattr(settings, "health_storage_probe_enabled", True)
    assert json.loads((await health.healthz()).body)["storage"] == "error"

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(
        monkeypatch,
        tmp_path,
        storage=S3Storage(
            bucket="probe-bucket", client=_FakeS3Client(keep_after_delete=True)
        ),
    )
    monkeypatch.setattr(settings, "health_storage_probe_enabled", True)
    assert json.loads((await health.healthz()).body)["storage"] == "error"

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(
        monkeypatch,
        tmp_path,
        storage=S3Storage(bucket="probe-bucket", client=_FakeS3Client()),
    )
    assert json.loads((await health.healthz()).body)["storage"] == "ok"

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(
        monkeypatch,
        tmp_path,
        storage=S3Storage(bucket="probe-bucket", client=_FakeS3Client(fail_head=True)),
    )
    assert json.loads((await health.healthz()).body)["storage"] == "error"

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, storage=StaticFSStorage(tmp_path / "missing")
    )
    assert json.loads((await health.healthz()).body)["storage"] == "error"

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    ro_ok = _ReadOnlyStorage(True)
    _configure_healthy_dependencies(monkeypatch, tmp_path, storage=ro_ok)
    assert json.loads((await health.healthz()).body)["storage"] == "ok"
    assert ro_ok.checked_paths == ["/"]

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, storage=_ReadOnlyStorage(False)
    )
    assert json.loads((await health.healthz()).body)["storage"] == "error"

    class _ExplodingStorage(_ReadOnlyStorage):
        async def exists(self, file_url_or_path: str) -> bool:
            raise RuntimeError("storage error")

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, storage=_ExplodingStorage(True)
    )
    assert json.loads((await health.healthz()).body)["storage"] == "error"

    health.reset_health_cache()
    health.reset_storage_probe_cache()
    _configure_healthy_dependencies(monkeypatch, tmp_path, storage=object())
    non_backend_resp = await health.healthz()
    assert non_backend_resp.status_code == 200
    assert json.loads(non_backend_resp.body)["storage"] == "disabled"


@pytest.mark.asyncio
async def test_healthz_storage_cache_latency_and_coalescing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    clock = _Clock(now=100.0, step=0.25)
    calls = [0]

    class _CountingStorage(_ReadOnlyStorage):
        async def exists(self, file_url_or_path: str) -> bool:
            calls[0] += 1
            return await super().exists(file_url_or_path)

    _configure_healthy_dependencies(
        monkeypatch, tmp_path, clock=clock, storage=_CountingStorage(True)
    )
    monkeypatch.setattr(settings, "health_storage_probe_min_interval_seconds", 60.0)

    first = json.loads((await health.healthz()).body)
    assert first["storage"] == "ok"
    assert first["storage_latency_ms"] == pytest.approx(250.0)
    assert calls[0] == 1

    health.reset_health_cache()
    clock.now = 110.0
    second = json.loads((await health.healthz()).body)
    assert second["storage"] == "ok"
    assert second["storage_latency_ms"] == pytest.approx(250.0)
    assert calls[0] == 1

    health.reset_health_cache()
    clock.now = 0.5
    health.reset_storage_probe_cache()
    clock.step = 0.0
    third = json.loads((await health.healthz()).body)
    assert third["storage"] == "ok"
    assert third["storage_latency_ms"] == 0.0
    assert calls[0] == 2

    health.reset_health_cache()
    fourth = json.loads((await health.healthz()).body)
    assert fourth["storage_latency_ms"] == 0.0
    assert calls[0] == 2


async def _yield_loop_turns(turns: int = 5) -> None:
    loop = asyncio.get_running_loop()
    for _ in range(turns):
        future: asyncio.Future[None] = loop.create_future()
        loop.call_soon(future.set_result, None)
        await future


@pytest.mark.asyncio
async def test_healthz_storage_probe_coalesces_concurrent_calls_and_resets(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    started = asyncio.Event()
    release = asyncio.Event()
    probe_count = [0]

    class _GateStorage(_ReadOnlyStorage):
        async def exists(self, file_url_or_path: str) -> bool:
            probe_count[0] += 1
            if probe_count[0] in (2, 4):
                started.set()
                await release.wait()
            return True

    _configure_healthy_dependencies(monkeypatch, tmp_path, storage=_GateStorage(True))
    monkeypatch.setattr(settings, "health_storage_probe_min_interval_seconds", 0.0)

    assert json.loads((await health.healthz()).body)["storage"] == "ok"
    assert probe_count[0] == 1

    health.reset_health_cache()
    task_c = asyncio.create_task(health.healthz())
    await started.wait()
    task_d = asyncio.create_task(health.healthz())
    await _yield_loop_turns(20)
    health.reset_storage_probe_cache()
    release.set()
    res_c, res_d = await asyncio.gather(task_c, task_d)
    assert res_c.status_code == 200 and res_d.status_code == 200
    assert probe_count[0] == 3

    started.clear()
    release.clear()
    health.reset_health_cache()
    task_a = asyncio.create_task(health.healthz())
    await started.wait()
    task_b = asyncio.create_task(health.healthz())
    await _yield_loop_turns(20)
    release.set()
    res_a, res_b = await asyncio.gather(task_a, task_b)
    assert res_a.status_code == 200 and res_b.status_code == 200
    assert probe_count[0] == 4


@pytest.mark.asyncio
async def test_healthz_file_scanner_and_spicedb_statuses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    _configure_healthy_dependencies(
        monkeypatch, tmp_path, spicedb_result=("disabled", 0.0)
    )
    monkeypatch.setattr(settings, "event_file_scanner_enabled", True)
    monkeypatch.setattr(
        health, "check_file_scanner_health", AsyncMock(return_value=None)
    )
    ok_body = json.loads((await health.healthz()).body)
    assert ok_body["file_scanner"] == "ok"
    assert ok_body["spicedb"] == "disabled"

    health.reset_health_cache()
    monkeypatch.setattr(
        health,
        "check_file_scanner_health",
        AsyncMock(side_effect=RuntimeError("clamd down")),
    )
    err_resp = await health.healthz()
    assert err_resp.status_code == 503
    assert json.loads(err_resp.body)["file_scanner"] == "error"

    health.reset_health_cache()
    _configure_healthy_dependencies(
        monkeypatch, tmp_path, spicedb_result=("error", 10.0)
    )
    spice_err = await health.healthz()
    assert spice_err.status_code == 503
    assert json.loads(spice_err.body)["spicedb"] == "error"


def test_storage_probe_lock_is_scoped_per_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_healthy_dependencies(monkeypatch, tmp_path)
    gate_entered = [False]
    release_holder: list[asyncio.Event] = []

    class _LoopStorage(_ReadOnlyStorage):
        async def exists(self, file_url_or_path: str) -> bool:
            if not gate_entered[0]:
                gate_entered[0] = True
                event = asyncio.Event()
                release_holder.append(event)
                await event.wait()
            return True

    monkeypatch.setattr(health, "_get_storage_backend", lambda: _LoopStorage(True))
    loop1 = asyncio.new_event_loop()
    loop2 = asyncio.new_event_loop()
    try:
        task1 = loop1.create_task(health.healthz())
        for _ in range(20):
            if gate_entered[0]:
                break
            loop1.call_soon(loop1.stop)
            loop1.run_forever()
        assert gate_entered[0]

        task2 = loop2.create_task(health.healthz())
        for _ in range(20):
            if task2.done():
                break
            loop2.call_soon(loop2.stop)
            loop2.run_forever()
        assert task2.done()
        assert task2.result().status_code == 200

        release_holder[0].set()
        result1 = loop1.run_until_complete(task1)
        assert result1.status_code == 200
    finally:
        loop1.close()
        loop2.close()
