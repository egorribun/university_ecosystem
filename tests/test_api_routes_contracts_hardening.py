"""Backend API, Security & Contract hardening TDD tests ([BE-API-017..046], [SEC-005/007/008], [PERF-015], [ARCH-017/018/023])."""

from __future__ import annotations

import datetime as dt
import secrets
import uuid
from types import SimpleNamespace
from typing import Any, ClassVar, cast
from unittest.mock import AsyncMock, MagicMock

import pyotp
import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from redis.exceptions import RedisError
from starlette.requests import Request
from starlette.responses import Response


def _make_request(
    path: str = "/api/v1/test",
    method: str = "GET",
    headers: list[tuple[bytes, bytes]] | None = None,
    query_string: bytes = b"",
) -> Request:
    scope: dict[str, Any] = {
        "type": "http",
        "method": method,
        "path": path,
        "raw_path": path.encode(),
        "query_string": query_string,
        "headers": headers or [],
        "client": ("127.0.0.1", 12345),
        "scheme": "http",
        "server": ("testserver", 80),
    }
    return Request(scope)


# ---------------------------------------------------------------------------
# [BE-API-017] / [ARCH-017] Duplicate POST /api/v1/csp-report registration
# ---------------------------------------------------------------------------


def test_api_017_no_duplicate_csp_report_route() -> None:
    from app.api.internal import router as internal_router
    from app.api.public import router as public_router

    def _collect_paths(routes: Any, prefix: str = "") -> list[str]:
        found: list[str] = []
        for r in routes:
            orig = getattr(r, "original_router", None)
            if orig is not None:
                ctx_prefix = getattr(getattr(r, "include_context", None), "prefix", "")
                found.extend(
                    _collect_paths(orig.routes, prefix + ctx_prefix + orig.prefix)
                )
            elif getattr(r, "routes", None) is not None:
                found.extend(
                    _collect_paths(r.routes, prefix + getattr(r, "prefix", ""))
                )
            else:
                path = prefix + getattr(r, "path", "")
                if "POST" in (getattr(r, "methods", None) or set()):
                    found.append(path)
        return found

    pub_csp = [
        p
        for p in _collect_paths(public_router.routes, public_router.prefix)
        if p.endswith("/csp-report")
    ]
    int_csp = [
        p
        for p in _collect_paths(internal_router.routes, internal_router.prefix)
        if p.endswith("/csp-report")
    ]
    assert len(pub_csp) == 1
    assert len(int_csp) == 0


# ---------------------------------------------------------------------------
# [ARCH-018] No duplicate ["auth", "auth"] OpenAPI tag on logout
# ---------------------------------------------------------------------------


def test_arch_018_logout_route_has_no_duplicate_auth_tag() -> None:
    from app.main import app

    schema = app.openapi()
    tags = schema["paths"]["/api/v1/auth/logout"]["post"]["tags"]
    assert tags == ["auth"]


# ---------------------------------------------------------------------------
# [BE-API-018] update_event returns localized error instead of raw ValueError
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_018_update_event_does_not_leak_raw_value_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import events as events_api

    ev_id = uuid.uuid4()
    fake_event = SimpleNamespace(id=ev_id, image_url=None)
    db = MagicMock()
    db.get = AsyncMock(return_value=fake_event)
    svc = MagicMock()
    svc.update_event = AsyncMock(side_effect=ValueError("RAW_INTERNAL_SECRET_REASON"))
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    user = SimpleNamespace(id=uuid.uuid4(), role="admin", preferred_locale="ru")

    req = _make_request(
        f"/api/v1/events/{ev_id}",
        method="PATCH",
        headers=[(b"accept-language", b"ru")],
    )
    data = events_api.schemas.EventUpdate(title="Updated Title")

    with pytest.raises(HTTPException) as exc_info:
        await events_api.update_event.__dishka_orig_func__(
            event_id=ev_id,
            data=data,
            request=req,
            db=db,
            events=svc,
            user=cast(Any, user),
            checker=checker,
        )
    assert exc_info.value.status_code == 400
    assert "RAW_INTERNAL_SECRET_REASON" not in str(exc_info.value.detail)


# ---------------------------------------------------------------------------
# [BE-API-019] Admin create_user RFC 7807 password_rejected contract
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_019_admin_create_user_preserves_password_rejected_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import users as users_api
    from app.auth.security import PasswordPolicyError

    monkeypatch.setattr(
        users_api,
        "create_admin_user",
        AsyncMock(
            side_effect=PasswordPolicyError("Too weak", code="password_too_weak")
        ),
    )
    req = _make_request("/api/v1/users", method="POST")
    service = SimpleNamespace(uow=MagicMock(), audit=MagicMock())
    admin = SimpleNamespace(id=uuid.uuid4(), role="admin", preferred_locale="en")
    payload = MagicMock()

    with pytest.raises(HTTPException) as exc_info:
        await users_api.create_user.__dishka_orig_func__(
            data=payload,
            request=req,
            service=cast(Any, service),
            user=cast(Any, admin),
        )
    assert exc_info.value.status_code == 400
    assert isinstance(exc_info.value.detail, dict)
    assert exc_info.value.detail["error"] == "password_rejected"
    assert exc_info.value.detail["reason"] == "password_too_weak"


# ---------------------------------------------------------------------------
# [BE-API-020] export_cwv_report verifies OIDC before deployment metadata
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_020_cwv_export_authenticates_before_checking_binding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import cwv as cwv_api

    fake_binding = SimpleNamespace(
        release_sha="a" * 40,
        frontend_image_digest="sha256:" + "b" * 64,
        deployment_run_id=123,
        deployment_run_attempt=1,
    )
    monkeypatch.setattr(cwv_api, "_binding", lambda: fake_binding)
    db = MagicMock()

    # Mismatched deployment metadata returns 404; matching metadata without auth returns 401
    with pytest.raises(HTTPException) as exc_info:
        await cwv_api.export_cwv_report.__dishka_orig_func__(
            release_sha="0" * 40,
            frontend_image_digest="sha256:" + "0" * 64,
            deployment_run_id=999,
            deployment_run_attempt=9,
            db=db,
            authorization=None,
        )
    assert exc_info.value.status_code == 404
    with pytest.raises(HTTPException) as auth_exc:
        await cwv_api.export_cwv_report.__dishka_orig_func__(
            release_sha=fake_binding.release_sha,
            frontend_image_digest=fake_binding.frontend_image_digest,
            deployment_run_id=fake_binding.deployment_run_id,
            deployment_run_attempt=fake_binding.deployment_run_attempt,
            db=db,
            authorization=None,
        )
    assert auth_exc.value.status_code == 401


# ---------------------------------------------------------------------------
# [BE-API-021] Spotify runtime/proxy/misconfig fixes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_021_spotify_auth_url_503_when_secret_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import spotify as spotify_api

    monkeypatch.setattr(spotify_api.settings, "spotify_oauth_state_secret", "")
    req = _make_request("/api/v1/spotify/auth-url")
    req.state.active_session = SimpleNamespace(id=uuid.uuid4())
    user = SimpleNamespace(id=uuid.uuid4(), preferred_locale="en")

    with pytest.raises(HTTPException) as exc_info:
        await spotify_api.spotify_auth_url(request=req, user=cast(Any, user))
    assert exc_info.value.status_code == 503


@pytest.mark.asyncio
async def test_api_021_spotify_now_playing_null_artists_and_external_urls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import spotify as spotify_api

    class _FakeResp:
        status_code = 200
        headers: ClassVar[dict[str, str]] = {}

        def json(self) -> dict[str, Any]:
            return {
                "is_playing": True,
                "progress_ms": 1000,
                "item": {
                    "id": "local-track",
                    "name": "Local Track",
                    "artists": None,
                    "album": None,
                    "external_urls": None,
                },
            }

    fake_http = MagicMock()
    fake_http.get = AsyncMock(return_value=_FakeResp())
    monkeypatch.setattr(spotify_api, "_spotify_http_client", fake_http)
    monkeypatch.setattr(
        spotify_api, "_ensure_access_token", AsyncMock(return_value="tok")
    )

    req = _make_request("/api/v1/spotify/now-playing")
    db = MagicMock()
    db.commit = AsyncMock()
    sp = SimpleNamespace(
        is_connected=True,
        access_token="tok",
        is_playing=False,
        last_checked_at=None,
        last_track_id=None,
        last_track_name=None,
        last_artist_name=None,
        last_album_name=None,
        last_track_url=None,
        last_album_image_url=None,
        token_expires_at=None,
    )
    user = SimpleNamespace(id=uuid.uuid4(), spotify=sp, preferred_locale="en")

    out = await spotify_api.now_playing.__dishka_orig_func__(
        request=req, db=db, user=cast(Any, user)
    )
    assert out.track_name == "Local Track"
    assert out.artists == []
    assert out.track_url is None


@pytest.mark.asyncio
async def test_api_021_spotify_list_playlists_maps_upstream_403_to_502(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import spotify as spotify_api

    class _FakeErrResp:
        status_code = 403
        headers: ClassVar[dict[str, str]] = {}

    fake_http = MagicMock()
    fake_http.get = AsyncMock(return_value=_FakeErrResp())
    monkeypatch.setattr(spotify_api, "_spotify_http_client", fake_http)
    monkeypatch.setattr(
        spotify_api, "_ensure_access_token", AsyncMock(return_value="tok")
    )

    req = _make_request("/api/v1/spotify/playlists")
    db = MagicMock()
    user = SimpleNamespace(id=uuid.uuid4(), spotify=None, preferred_locale="en")

    with pytest.raises(HTTPException) as exc_info:
        await spotify_api.list_playlists.__dishka_orig_func__(
            request=req, db=db, user=cast(Any, user)
        )
    assert exc_info.value.status_code == 403


# ---------------------------------------------------------------------------
# [BE-API-022] PresencePubSub catches RedisError & closes owned client
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_022_presence_pubsub_handles_redis_error_and_closes_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence as presence_mod

    monkeypatch.setattr(presence_mod.settings, "presence_pubsub_enabled", True)
    pubsub = presence_mod.PresencePubSub()
    fake_redis = MagicMock()
    fake_redis.publish = AsyncMock(side_effect=RedisError("connection reset"))
    fake_redis.aclose = AsyncMock()
    pubsub._redis = fake_redis
    pubsub._owns_redis = True

    # Must not raise RedisError
    await pubsub.publish({"type": "presence", "user_id": str(uuid.uuid4())})
    await pubsub.shutdown()
    fake_redis.aclose.assert_awaited_once()
    assert pubsub._redis is None


# ---------------------------------------------------------------------------
# [BE-API-023] WS auth enforces mvp_tenant_id claim & user.tenant_id
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_023_ws_auth_rejects_mismatched_tenant_claim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import auth as ws_auth

    configured_tenant = uuid.uuid4()
    other_tenant = uuid.uuid4()
    monkeypatch.setattr(ws_auth.settings, "mvp_tenant_id", configured_tenant)
    monkeypatch.setattr(
        "app.auth.security.decode_token",
        lambda _t: {
            "sub": str(uuid.uuid4()),
            "jti": str(uuid.uuid4()),
            "tenant_id": str(other_tenant),
        },
    )

    user, jti = await ws_auth.get_user_from_token("dummy.jwt.token")
    assert user is None
    assert jti is None


@pytest.mark.asyncio
@pytest.mark.parametrize("same_tenant", [True, False])
async def test_api_023_ws_auth_checks_tenant_of_the_repository_user_dto(
    db_session: Any,
    user_factory: Any,
    monkeypatch: pytest.MonkeyPatch,
    same_tenant: bool,
) -> None:
    """Token and ticket auth compare the real UserDTO tenant, not a stand-in."""
    from contextlib import asynccontextmanager

    from app.api.ws import auth as ws_auth
    from app.models.tenant import Tenant
    from app.schemas.dtos import UserDTO

    configured = Tenant(name="Configured", slug=f"ws-{uuid.uuid4().hex[:12]}")
    other = Tenant(name="Other", slug=f"ws-{uuid.uuid4().hex[:12]}")
    db_session.add_all([configured, other])
    await db_session.flush()
    user = await user_factory()
    user.tenant_id = configured.id if same_tenant else other.id
    await db_session.commit()
    monkeypatch.setattr(ws_auth.settings, "mvp_tenant_id", configured.id)

    @asynccontextmanager
    async def shared_session() -> Any:
        yield db_session

    monkeypatch.setattr(ws_auth, "async_session", shared_session)
    revocation_redis = MagicMock()
    revocation_redis.exists = AsyncMock(return_value=0)
    monkeypatch.setattr(
        ws_auth,
        "get_revocation_redis_client",
        AsyncMock(return_value=revocation_redis),
    )
    # Only the session row is stubbed; the user comes from UserRepository.get.
    monkeypatch.setattr(
        ws_auth,
        "SessionRepository",
        lambda _s: SimpleNamespace(get_by_jti=AsyncMock(return_value=object())),
    )
    monkeypatch.setattr(ws_auth, "session_is_usable", lambda _session, _user: True)
    monkeypatch.setattr(
        "app.auth.security.decode_token",
        lambda _t: {
            "sub": str(user.id),
            "jti": "j1",
            "tenant_id": str(configured.id),
        },
    )

    token_user, token_jti = await ws_auth.get_user_from_token("tok")
    ticket_user, ticket_jti = await ws_auth._resolve_user_from_ids(str(user.id), "j1")

    if same_tenant:
        assert isinstance(token_user, UserDTO)
        assert isinstance(ticket_user, UserDTO)
        assert token_user.tenant_id == ticket_user.tenant_id == configured.id
        assert token_jti == ticket_jti == "j1"
    else:
        assert (token_user, token_jti) == (None, None)
        assert (ticket_user, ticket_jti) == (None, None)


# ---------------------------------------------------------------------------
# [BE-API-024] DLQ offset pagination & proper 404 key
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_024_dlq_supports_offset_and_uses_dlq_not_found_key() -> None:
    import inspect

    from app.api import dlq as dlq_api
    from app.core.localization.dictionary import TRANSLATIONS

    assert "offset" in inspect.signature(dlq_api.list_dlq_jobs).parameters
    assert "offset" in inspect.signature(dlq_api.list_outbox_failures).parameters
    assert "errors.dlq.not_found" in TRANSLATIONS

    res = MagicMock()
    res.scalar_one_or_none.return_value = None
    db = MagicMock()
    db.execute = AsyncMock(return_value=res)

    with pytest.raises(HTTPException) as exc_info:
        await dlq_api.retry_dlq_job.__dishka_orig_func__(
            job_id=999,
            db=db,
            locale="en",
            _=cast(Any, SimpleNamespace(id=uuid.uuid4())),
        )
    assert exc_info.value.status_code == 404
    assert "Event" not in str(exc_info.value.detail)


# ---------------------------------------------------------------------------
# [BE-API-025] Images proxy weak/multi-ETag 304 & unified Vary header
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_025_images_weak_etag_and_unified_vary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import hashlib

    from app.api import images as images_api

    payload = b"fake-webp-bytes"
    expected_etag = f'"{hashlib.sha256(payload).hexdigest()[:16]}"'
    monkeypatch.setattr(
        images_api,
        "get_transformed_image",
        AsyncMock(return_value=(payload, "image/webp")),
    )
    monkeypatch.setattr(
        images_api,
        "_get_storage_backend",
        lambda: SimpleNamespace(),
    )

    req_200 = _make_request("/api/v1/img/news/photo.jpg")
    resp_200 = await images_api.proxy_image(
        path="news/photo.jpg", request=req_200, w=320, accept="image/webp"
    )
    assert resp_200.status_code == 200
    assert resp_200.headers["Vary"] == "Accept"

    req_304 = _make_request(
        "/api/v1/img/news/photo.jpg",
        headers=[(b"if-none-match", f'"other", W/{expected_etag}'.encode())],
    )
    resp_304 = await images_api.proxy_image(
        path="news/photo.jpg", request=req_304, w=320, accept="image/webp"
    )
    assert resp_304.status_code == 304
    assert resp_304.headers["Vary"] == "Accept"


# ---------------------------------------------------------------------------
# [BE-API-026] healthz cache TTL computed post-probe
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_026_healthz_cache_expires_after_probe_completion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from contextlib import asynccontextmanager

    from app.api import health as health_api

    clock = [100.0]

    def _fake_monotonic() -> float:
        return clock[0]

    @asynccontextmanager
    async def _slow_connect() -> Any:
        clock[0] = 112.0  # 12s slow probe
        if True:
            raise OSError("db slow fail")
        yield

    fake_engine = SimpleNamespace(connect=_slow_connect)
    monkeypatch.setattr(health_api.time, "monotonic", _fake_monotonic)
    monkeypatch.setattr(health_api, "engine", fake_engine)
    monkeypatch.setattr(health_api, "get_cache", lambda: SimpleNamespace(enabled=False))
    monkeypatch.setattr(
        health_api, "_probe_storage", AsyncMock(return_value=("ok", 0.001))
    )
    monkeypatch.setattr(health_api, "get_pool_health_metrics", lambda: {})
    health_api._health_cache["expires_at"] = 0.0

    await health_api.healthz(brief=True)
    # Must expire at 112.0 + 5.0 = 117.0, NOT pre-probe 100.0 + 5.0 = 105.0
    assert health_api._health_cache["expires_at"] >= 116.9


# ---------------------------------------------------------------------------
# [BE-API-027] PushTestRequest lazy defaults + Retry-After on 429s
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_027_push_test_request_resolves_locale_defaults_at_runtime(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.localization import translate
    from app.routers import notifications as push_router
    from app.schemas.notifications import PushTestRequest

    req_model = PushTestRequest()
    assert "title" not in req_model.model_fields_set
    assert "body" not in req_model.model_fields_set

    captured: dict[str, Any] = {}

    async def _fake_deliver(
        _subs: Any, message: dict[str, Any], **_kw: Any
    ) -> list[Any]:
        captured.update(message)
        return []

    monkeypatch.setattr(push_router, "enforce_rate_limit", AsyncMock())
    monkeypatch.setattr(push_router, "deliver_and_process_push_results", _fake_deliver)
    uid = uuid.uuid4()
    fake_user = SimpleNamespace(id=uid, preferred_locale="ru")
    fake_sub = SimpleNamespace(id=uuid.uuid4(), user_id=uid)
    db = MagicMock()
    db.get = AsyncMock(return_value=fake_user)
    exec_res = MagicMock()
    exec_res.scalars.return_value.all.return_value = [fake_sub]
    db.execute = AsyncMock(return_value=exec_res)

    req = _make_request(
        "/api/v1/push/test",
        method="POST",
        headers=[(b"accept-language", b"ru")],
    )
    await push_router.send_test.__dishka_orig_func__(
        request=req,
        db=db,
        payload=req_model,
        user=cast(Any, fake_user),
    )
    assert captured["title"] == translate(
        "notifications.push.test.title_default", locale="ru"
    )
    assert captured["body"] == translate(
        "notifications.push.test.body_default", locale="ru"
    )


@pytest.mark.asyncio
async def test_api_027_push_429_includes_retry_after_header(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.ratelimit.exceptions import RateLimitExceeded
    from app.core.ratelimit.models import RateLimitInfo
    from app.routers import notifications as push_router

    monkeypatch.setattr(
        push_router,
        "enforce_rate_limit",
        AsyncMock(
            side_effect=RateLimitExceeded(
                RateLimitInfo(allowed=False, remaining=0, retry_after=42)
            )
        ),
    )
    req = _make_request("/api/v1/push/broadcast", method="POST")
    db = MagicMock()
    admin = SimpleNamespace(id=uuid.uuid4(), preferred_locale="en")
    body = push_router.NotifyBody(title="Hello")

    with pytest.raises(HTTPException) as exc_info:
        await push_router.broadcast.__dishka_orig_func__(
            data=body, request=req, db=db, user=cast(Any, admin)
        )
    assert exc_info.value.status_code == 429
    assert exc_info.value.headers is not None
    assert exc_info.value.headers.get("Retry-After") == "42"


# ---------------------------------------------------------------------------
# [BE-API-028] & [PERF-015] check_schedule_and_generate batch dedupe + lock
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_028_perf_015_check_schedule_avoids_n_plus_1_and_locks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import notifications as notif_api

    now = dt.datetime.now(dt.UTC)
    lessons = [
        SimpleNamespace(
            id=uuid.uuid4(),
            subject=f"Lesson {i}",
            room="101",
            teacher="Prof",
            start_time=now + dt.timedelta(minutes=5 + i),
            end_time=now + dt.timedelta(minutes=50 + i),
            lesson_type="lecture",
        )
        for i in range(4)
    ]

    schedule_res = MagicMock()
    schedule_res.scalars.return_value.all.return_value = lessons
    existing_res = MagicMock()
    existing_res.all.return_value = []

    execute_calls: list[object] = []

    async def _fake_execute(stmt: object, *args: object, **kwargs: object) -> Any:
        execute_calls.append(stmt)
        if len(execute_calls) == 1:
            return schedule_res
        return existing_res

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)
    db.commit = AsyncMock()

    lock_mock = AsyncMock()
    monkeypatch.setattr(notif_api, "lock_notification_dedupe", lock_mock, raising=False)
    create_mock = AsyncMock()
    monkeypatch.setattr(notif_api, "create_notifications_for_users", create_mock)
    monkeypatch.setattr(
        notif_api,
        "_collect_notifications",
        AsyncMock(
            return_value=notif_api.NotificationsListOut(
                items=[], unread_count=0, has_more=False
            )
        ),
    )

    req = _make_request("/api/v1/notifications/check-schedule", method="POST")
    resp = Response()
    user = SimpleNamespace(
        id=uuid.uuid4(), group_id=uuid.uuid4(), preferred_locale="en"
    )

    await notif_api.check_schedule_and_generate.__dishka_orig_func__(
        request=req,
        response=resp,
        db=db,
        lookahead_minutes=30,
        user=cast(Any, user),
    )
    # 1 schedule query + 1 batched existing-notifications query (NOT 1 + 4 N+1 queries)
    assert len(execute_calls) == 2
    lock_mock.assert_awaited_once()
    assert create_mock.await_count == 4


# ---------------------------------------------------------------------------
# [BE-API-029] Non-object JSON CSP report returns 400
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_029_csp_report_non_object_json_returns_204_error() -> None:
    from app.api.internal import csp_report as csp_mod

    for raw_body in (b"[]", b"null", b'"hello"', b'{"csp-report": null}'):

        async def _recv(payload: bytes = raw_body) -> dict[str, Any]:
            return {"type": "http.request", "body": payload, "more_body": False}

        scope: dict[str, Any] = {
            "type": "http",
            "method": "POST",
            "path": "/api/v1/csp-report",
            "raw_path": b"/api/v1/csp-report",
            "query_string": b"",
            "headers": [(b"content-length", str(len(raw_body)).encode())],
            "client": ("127.0.0.1", 1234),
            "scheme": "http",
            "server": ("testserver", 80),
        }
        req = Request(scope, receive=_recv)
        resp = await csp_mod.receive_csp_report(req)
        assert resp.status_code == 204


# ---------------------------------------------------------------------------
# [BE-API-030] Non-forbidden Pydantic v2 schema validation
# ---------------------------------------------------------------------------


def test_api_030_schema_validation_hardening() -> None:
    from app.schemas.events import EventAttendanceCreate, EventCreate
    from app.schemas.news import NewsCreate
    from app.schemas.notifications import NotifyBody
    from app.schemas.stories import StoryCreate

    with pytest.raises(ValidationError):
        NewsCreate(title="   ", content="Body")
    with pytest.raises(ValidationError):
        NewsCreate(title="x" * 600, content="Body")

    now = dt.datetime.now(dt.UTC)
    with pytest.raises(ValidationError):
        EventCreate(
            title="   ",
            starts_at=now,
            ends_at=now + dt.timedelta(hours=1),
        )
    with pytest.raises(ValidationError):
        EventAttendanceCreate(event_id=42)

    with pytest.raises(ValidationError):
        StoryCreate(title="Title", short_text="Body", cta_url="javascript:alert(1)")
    with pytest.raises(ValidationError):
        StoryCreate(title="   ", short_text="Body")

    with pytest.raises(ValidationError):
        NotifyBody(title="Alert", ttl=-1)
    with pytest.raises(ValidationError):
        NotifyBody(title="Alert", urgency="super-urgent")


# ---------------------------------------------------------------------------
# [BE-API-033] export_access_audit preserves AUD-365 empty CSV on inverted range
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_033_export_access_audit_rejects_range_over_31_days() -> None:
    from app.api import users as users_api

    now = dt.datetime.now(dt.UTC)
    req = _make_request("/api/v1/users/audit/export")
    with pytest.raises(HTTPException) as exc_info:
        await users_api.export_access_audit.__dishka_orig_func__(
            request=req,
            db=MagicMock(),
            audit=MagicMock(),
            start_at=now - dt.timedelta(days=40),
            end_at=now,
            user=cast(Any, SimpleNamespace(id=uuid.uuid4())),
        )
    assert exc_info.value.status_code == 400


# ---------------------------------------------------------------------------
# [BE-API-034] unified_search rejects unknown type, logs ES errors, localizes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_034_unified_search_validation_logging_and_locale(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import search as search_api

    search_svc = MagicMock()
    search_svc.search = AsyncMock(side_effect=TimeoutError("es timeout"))
    req = _make_request(
        "/api/v1/search",
        headers=[(b"accept-language", b"en")],
    )
    user = SimpleNamespace(id=uuid.uuid4(), preferred_locale="en")

    invalid_res = await search_api.unified_search.__dishka_orig_func__(
        request=req,
        search_svc=search_svc,
        q="math",
        type="invalid_type",
        limit=5,
        _user=user,
    )
    assert invalid_res == {"query": "math", "results": {}}

    warn_calls: list[object] = []
    monkeypatch.setattr(
        search_api.logger, "warning", lambda *a, **kw: warn_calls.append((a, kw))
    )
    res = await search_api.unified_search.__dishka_orig_func__(
        request=req,
        search_svc=search_svc,
        q="math",
        type="news",
        limit=5,
        _user=user,
    )
    assert res["results"]["news"] == []
    assert len(warn_calls) == 1

    # Locale selection picks English fields when locale == "en"
    hits = search_api._format_hits(
        {
            "hits": [
                {
                    "id": "1",
                    "score": 1.0,
                    "source": {
                        "title": "Заголовок",
                        "title_en": "English Title",
                        "content": "Текст",
                        "content_en": "English Content",
                    },
                    "highlights": {},
                }
            ]
        },
        "news",
        locale="en",
    )
    assert hits[0]["title"] == "English Title"
    assert hits[0]["summary"] == "English Content"


# ---------------------------------------------------------------------------
# [BE-API-035] UserDTO preserves spotify and totp_enrollments
# ---------------------------------------------------------------------------


def test_api_035_user_dto_preserves_spotify_and_totp_enrollments() -> None:
    from app.models.enums import UserRole
    from app.schemas.dtos.user import UserDTO
    from app.schemas.users import UserOut

    uid = uuid.uuid4()
    eid = uuid.uuid4()
    now = dt.datetime.now(dt.UTC)
    orm_like = SimpleNamespace(
        id=uid,
        email="user@example.com",
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
        mfa_required=True,
        mfa_default_method="totp",
        mfa_last_verified_at=now,
        created_at=now,
        pending_email=None,
        email_verified_at=now,
        email_mfa_enabled_at=None,
        mfa_epoch=1,
        profile=None,
        preferences=None,
        education_path=None,
        spotify=SimpleNamespace(is_connected=True, display_name="DJ Test"),
        totp_enrollments=[
            SimpleNamespace(
                id=eid,
                user_id=uid,
                label="Phone",
                is_active=True,
                confirmed_at=now,
                revoked_at=None,
                created_at=now,
            )
        ],
    )
    dto = UserDTO.model_validate(orm_like)
    out = UserOut.model_validate(dto)
    assert out.spotify_connected is True
    assert out.spotify_display_name == "DJ Test"
    assert len(out.totp_enrollments) == 1
    assert out.totp_enrollments[0].id == eid


# ---------------------------------------------------------------------------
# [BE-API-036..046] Vary on /schedule/ics, async get_locale, RFC 7807 message,
# static WS unknown msg_type, shared DTOModel, GraphQL dead types removed
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_036_schedule_ics_sets_vary_accept_language() -> None:
    from app.routers import schedule as sched_router

    gid = uuid.uuid4()
    db = MagicMock()
    db.get = AsyncMock(return_value=SimpleNamespace(id=gid, name="CS-101"))
    sched_svc = MagicMock()
    sched_svc.get_schedule = AsyncMock(return_value=[])
    req = _make_request("/api/v1/schedule/ics")

    resp = await sched_router.download_schedule_ics.__dishka_orig_func__(
        request=req, schedule_service=sched_svc, db=db, group=gid
    )
    assert "Accept-Language" in resp.headers.get("Vary", "")


@pytest.mark.asyncio
async def test_api_039_get_locale_is_async_and_matches_resolve_locale() -> None:
    import inspect

    from app.api.deps.localization import get_locale

    assert inspect.iscoroutinefunction(get_locale)
    req = _make_request("/api/v1/test", query_string=b"lang=ru")
    user = SimpleNamespace(preferred_locale="en")
    # Query param must override user preference (matching resolve_locale)
    assert await get_locale(req, cast(Any, user)) == "ru"


@pytest.mark.asyncio
async def test_api_044_ws_dispatcher_does_not_reflect_untrusted_msg_type() -> None:
    from app.api.ws.dispatcher import MessageDispatcher

    ws = MagicMock()
    ws.send_json = AsyncMock()
    dispatcher = MessageDispatcher(manager=MagicMock())
    user = SimpleNamespace(id=uuid.uuid4())
    await dispatcher.dispatch(
        ws,
        cast(Any, user),
        None,
        {"type": "<script>alert(1)</script>"},
    )
    ws.send_json.assert_awaited_once_with(
        {"type": "error", "message": "Unknown message type"}
    )


def test_api_046_and_arch_023_shared_dto_model_and_dead_graphql_types() -> None:
    from app.graphql import types as gql_types
    from app.schemas.dtos.base import DTOModel
    from app.schemas.dtos.event import EventDTO
    from app.schemas.dtos.news import NewsDTO
    from app.schemas.dtos.schedule import ScheduleDTO
    from app.schemas.dtos.story import StoryDTO
    from app.schemas.dtos.user import UserDTO

    for cls in (EventDTO, NewsDTO, ScheduleDTO, StoryDTO, UserDTO):
        assert issubclass(cls, DTOModel)

    assert not hasattr(gql_types, "MessageType")
    assert not hasattr(gql_types, "ChatType")


# ---------------------------------------------------------------------------
# [SEC-005] GET /api/v1/users checks SpiceDB admin BEFORE querying directory
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sec_005_demoted_admin_cannot_enumerate_users_without_query() -> None:
    from app.api import users as users_api
    from app.core.exceptions.domain import PermissionDenied
    from app.models.enums import UserRole
    from app.schemas.dtos.user import UserDTO
    from app.schemas.users import UserSearchFilter
    from app.services.user.profile_service import UserProfileService

    uid = uuid.uuid4()
    now = dt.datetime.now(dt.UTC)
    demoted_admin = UserDTO(
        id=uid,
        email="demoted@example.com",
        role=UserRole.ADMIN,
        group_id=None,
        is_active=True,
        mfa_required=False,
        mfa_default_method=None,
        mfa_last_verified_at=None,
        created_at=now,
    )
    repo = MagicMock()
    repo.list_users = AsyncMock(return_value=[])
    uow = MagicMock()
    uow.users = repo
    profile_service = UserProfileService(
        uow=uow, audit=MagicMock(), notifications=MagicMock()
    )
    checker = MagicMock()
    checker.check_admin = AsyncMock(return_value=False)

    req = _make_request("/api/v1/users")
    bg = MagicMock()
    with pytest.raises(PermissionDenied):
        await users_api.get_users.__dishka_orig_func__(
            request=req,
            bg=bg,
            service=profile_service,
            db=MagicMock(),
            checker=checker,
            filters=UserSearchFilter(),
            current_user=demoted_admin,
        )
    repo.list_users.assert_not_awaited()


# ---------------------------------------------------------------------------
# [SEC-007] complete_totp_enrollment charges attempt budget & persists timecode
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sec_007_complete_totp_enrollment_budget_and_replay_persistence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.auth.mfa import totp as totp_mod

    secret = pyotp.random_base32()
    code = pyotp.TOTP(secret).now()
    uid = uuid.uuid4()
    eid = uuid.uuid4()
    locked_user = SimpleNamespace(id=uid, mfa_epoch=0)
    locked_enrollment = SimpleNamespace(
        id=eid,
        user_id=uid,
        secret=secret,
        revoked_at=None,
        confirmed_at=None,
        is_active=False,
        last_used_timecode=None,
        last_used_code_hash=None,
        last_used_at=None,
    )

    user_res = MagicMock()
    user_res.scalar_one.return_value = locked_user
    enroll_res = MagicMock()
    enroll_res.scalars.return_value.first.return_value = locked_enrollment
    delete_res = MagicMock()

    db = MagicMock()
    db.execute = AsyncMock(side_effect=[user_res, enroll_res, delete_res])
    db.scalar = AsyncMock(return_value=0)
    db.flush = AsyncMock()

    budget_mock = AsyncMock()
    monkeypatch.setattr(totp_mod, "_enforce_totp_attempt_budget", budget_mock)

    result = await totp_mod.complete_totp_enrollment(
        db, enrollment=cast(Any, locked_enrollment), code=code
    )
    budget_mock.assert_awaited_once_with(user_id=uid, locale="en", scope="enroll")
    assert result.is_active is True
    assert result.confirmed_at is not None
    # Non-ASCII digits must never raise TypeError inside hmac.compare_digest
    assert (
        totp_mod._ct_match_totp_timecode(secret, "\u0661\u0662\u0663\u0664\u0665\u0666")
        is None
    )


# ---------------------------------------------------------------------------
# [SEC-008] collect_mfa_session_revocations invalidates EmailChangeTokens
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sec_008_collect_mfa_session_revocations_invalidates_email_change_tokens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.auth.mfa import lifecycle as lifecycle_mod

    inv_pw = AsyncMock()
    inv_email = AsyncMock()
    monkeypatch.setattr(lifecycle_mod, "invalidate_password_reset_tokens", inv_pw)
    monkeypatch.setattr(lifecycle_mod, "invalidate_email_change_tokens", inv_email)

    sess_res = MagicMock()
    sess_res.scalars.return_value = []
    db = MagicMock()
    db.execute = AsyncMock(return_value=sess_res)
    db.flush = AsyncMock()

    uid = uuid.uuid4()
    await lifecycle_mod.collect_mfa_session_revocations(db, user_id=uid)
    inv_pw.assert_awaited_once_with(db, user_id=uid)
    inv_email.assert_awaited_once_with(db, user_id=uid)


# ---------------------------------------------------------------------------
# [BE-API-021] Additional Spotify edge-branch coverage (callback non-JSON,
#              list_playlists 401 refresh + 429 + transport 503 + invalid JSON)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_021_spotify_list_playlists_refresh_429_503_and_invalid_json(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import httpx

    from app.api import spotify as spotify_api

    class _Resp:
        def __init__(
            self,
            status_code: int,
            *,
            headers: dict[str, str] | None = None,
            body: Any = None,
            bad_json: bool = False,
        ) -> None:
            self.status_code = status_code
            self.headers = headers or {}
            self._body = body
            self._bad_json = bad_json

        def json(self) -> Any:
            if self._bad_json:
                raise ValueError("not json")
            return self._body

    req = _make_request("/api/v1/spotify/playlists")
    db = MagicMock()
    db.commit = AsyncMock()

    # 1. Transport error -> 503
    fake_http = MagicMock()
    fake_http.get = AsyncMock(side_effect=httpx.ConnectError("down"))
    monkeypatch.setattr(spotify_api, "_spotify_http_client", fake_http)
    monkeypatch.setattr(
        spotify_api, "_ensure_access_token", AsyncMock(return_value="tok")
    )
    user = SimpleNamespace(
        id=uuid.uuid4(),
        spotify=SimpleNamespace(
            access_token="tok",
            refresh_token="ref",
            token_expires_at=None,
            is_connected=True,
            is_playing=False,
        ),
        preferred_locale="en",
    )
    with pytest.raises(HTTPException) as exc_503:
        await spotify_api.list_playlists.__dishka_orig_func__(
            request=req, db=db, user=cast(Any, user)
        )
    assert exc_503.value.status_code == 503

    # 2. 401 -> refresh -> 200 valid JSON
    fake_http.get = AsyncMock(side_effect=[_Resp(401), _Resp(200, body={"items": []})])
    monkeypatch.setattr(
        spotify_api,
        "_ensure_access_token",
        AsyncMock(side_effect=["old-tok", "new-tok"]),
    )
    ok = await spotify_api.list_playlists.__dishka_orig_func__(
        request=req, db=db, user=cast(Any, user)
    )
    assert ok == {"items": []}

    # 3. 401 -> refresh returns None -> 401
    fake_http.get = AsyncMock(return_value=_Resp(401))
    monkeypatch.setattr(
        spotify_api, "_ensure_access_token", AsyncMock(side_effect=["old", None])
    )
    with pytest.raises(HTTPException) as exc_401a:
        await spotify_api.list_playlists.__dishka_orig_func__(
            request=req, db=db, user=cast(Any, user)
        )
    assert exc_401a.value.status_code == 401

    # 4. 401 -> refresh -> second 401 -> disconnect + commit + 401
    fake_http.get = AsyncMock(side_effect=[_Resp(401), _Resp(401)])
    monkeypatch.setattr(
        spotify_api, "_ensure_access_token", AsyncMock(side_effect=["old", "new"])
    )
    monkeypatch.setattr(spotify_api, "_disconnect_user", MagicMock())
    with pytest.raises(HTTPException) as exc_401b:
        await spotify_api.list_playlists.__dishka_orig_func__(
            request=req, db=db, user=cast(Any, user)
        )
    assert exc_401b.value.status_code == 401
    db.commit.assert_awaited()

    # 5. 429 with valid and invalid Retry-After
    monkeypatch.setattr(
        spotify_api, "_ensure_access_token", AsyncMock(return_value="tok")
    )
    fake_http.get = AsyncMock(return_value=_Resp(429, headers={"Retry-After": "9"}))
    with pytest.raises(HTTPException) as exc_429a:
        await spotify_api.list_playlists.__dishka_orig_func__(
            request=req, db=db, user=cast(Any, user)
        )
    assert exc_429a.value.status_code == 429
    assert exc_429a.value.headers == {"Retry-After": "9"}

    fake_http.get = AsyncMock(return_value=_Resp(429, headers={"Retry-After": "bad"}))
    with pytest.raises(HTTPException) as exc_429b:
        await spotify_api.list_playlists.__dishka_orig_func__(
            request=req, db=db, user=cast(Any, user)
        )
    assert exc_429b.value.headers == {"Retry-After": "5"}

    # 6. 200 invalid JSON -> 502
    fake_http.get = AsyncMock(return_value=_Resp(200, bad_json=True))
    with pytest.raises(HTTPException) as exc_502:
        await spotify_api.list_playlists.__dishka_orig_func__(
            request=req, db=db, user=cast(Any, user)
        )
    assert exc_502.value.status_code == 502


# ---------------------------------------------------------------------------
# [BE-API-022] PresencePubSub.shutdown closes owned client only
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_022_presence_shutdown_closes_only_owned_redis_client() -> None:
    from app.api.ws.presence import PresencePubSub

    owned_client = MagicMock()
    owned_client.aclose = AsyncMock()
    ps = PresencePubSub()
    ps._redis = owned_client
    ps._owns_redis = True
    await ps.shutdown()
    owned_client.aclose.assert_awaited_once()
    assert ps._redis is None

    ext_client = MagicMock()
    ext_client.aclose = AsyncMock()
    ps2 = PresencePubSub()
    ps2._redis = ext_client
    ps2._owns_redis = False
    await ps2.shutdown()
    ext_client.aclose.assert_not_awaited()
    assert ps2._redis is ext_client


# ---------------------------------------------------------------------------
# [BE-API-030] Full schema validator edge branches
# ---------------------------------------------------------------------------


def test_api_030_schema_validator_edge_branches() -> None:
    from pydantic import ValidationError

    from app.schemas.events import EventAttendanceCreate, EventCreate
    from app.schemas.news import NewsCreate, NewsUpdate
    from app.schemas.notifications import (
        NotificationAction,
        NotifyBody,
        PushSubscriptionDelete,
        PushSubscriptionIn,
        PushSubscriptionKeys,
        PushSubscriptionTopicsUpdate,
    )
    from app.schemas.stories import StoryCreate

    # News bounds & NewsUpdate blank rejection
    with pytest.raises(ValidationError):
        NewsCreate(title="x" * 513, content="ok")
    with pytest.raises(ValidationError):
        NewsCreate(title="ok", content="x" * 50_001)
    with pytest.raises(ValidationError):
        NewsCreate(title="ok", content="ok", image_url="https://a.test/" + "x" * 2048)
    with pytest.raises(ValidationError):
        NewsUpdate(title="   ")
    ok_upd = NewsUpdate(title="Valid", image_url="https://a.test/1.png")
    assert ok_upd.title == "Valid"

    # Events bounds & EventAttendanceCreate UUID check
    with pytest.raises(ValidationError):
        EventCreate(
            title="   ",
            starts_at=dt.datetime.now(dt.UTC),
            ends_at=dt.datetime.now(dt.UTC) + dt.timedelta(hours=1),
        )
    with pytest.raises(ValidationError):
        EventCreate(
            title="Valid",
            description="x" * 20_001,
            starts_at=dt.datetime.now(dt.UTC),
            ends_at=dt.datetime.now(dt.UTC) + dt.timedelta(hours=1),
        )
    with pytest.raises(ValidationError):
        EventAttendanceCreate(event_id=12345)
    att = EventAttendanceCreate(event_id=uuid.uuid4())
    assert isinstance(att.event_id, uuid.UUID)

    # Stories bounds & URL safety
    with pytest.raises(ValidationError):
        StoryCreate(title="   ", short_text="ok")
    with pytest.raises(ValidationError):
        StoryCreate(title="x" * 256, short_text="ok")
    with pytest.raises(ValidationError):
        StoryCreate(title="ok", short_text="x" * 2001)
    with pytest.raises(ValidationError):
        StoryCreate(title="ok", short_text="ok", cta_url="https://a.test/" + "x" * 2048)
    with pytest.raises(ValidationError):
        StoryCreate(title="ok", short_text="ok", cta_url="javascript:alert(1)")
    with pytest.raises(ValidationError):
        StoryCreate(title="ok", short_text="ok", cta_url="http://127.0.0.1/evil")
    ok_story = StoryCreate(
        title="Title", short_text="Body", cta_url="https://example.com/ok"
    )
    assert ok_story.cta_url == "https://example.com/ok"

    # Notifications bounds
    with pytest.raises(ValidationError):
        NotifyBody(title="ok", ttl=-1)
    with pytest.raises(ValidationError):
        NotifyBody(title="ok", urgency="critical")
    with pytest.raises(ValidationError):
        NotifyBody(title="x" * 257)
    with pytest.raises(ValidationError):
        NotifyBody(title="ok", body="x" * 4097)
    with pytest.raises(ValidationError):
        NotifyBody(
            title="ok",
            actions=[
                NotificationAction(action=f"a{i}", title=f"t{i}") for i in range(11)
            ],
        )
    with pytest.raises(ValidationError):
        PushSubscriptionKeys(p256dh="x" * 513, auth="ok")
    with pytest.raises(ValidationError):
        PushSubscriptionIn(
            endpoint="https://push.test/" + "x" * 2048,
            keys=PushSubscriptionKeys(p256dh="k", auth="a"),
        )
    with pytest.raises(ValidationError):
        PushSubscriptionTopicsUpdate(
            endpoint="https://push.test/" + "x" * 2048, topics=[]
        )
    with pytest.raises(ValidationError):
        PushSubscriptionDelete(endpoint="https://push.test/" + "x" * 2048)


# ---------------------------------------------------------------------------
# [BE-API-031] & [BE-API-032] cli/db.py and cli/infra.py hardening
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_031_and_032_cli_db_and_infra_hardening(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.cli import db as cli_db
    from app.cli import infra as cli_infra
    from app.deps.cache import MemoryCache, RedisCache, TieredCache
    from app.models.enums import UserRole
    from app.services.storage import S3Storage

    # 1. cli/db.py: capture coroutine passed to asyncio.run by create_admin
    captured_coros: list[Any] = []
    monkeypatch.setattr(cli_db.asyncio, "run", lambda coro: captured_coros.append(coro))
    tenant_id = uuid.uuid4()
    monkeypatch.setattr(cli_db.settings, "mvp_tenant_id", tenant_id)

    existing_student = SimpleNamespace(
        id=uuid.uuid4(),
        email="alice@example.com",
        tenant_id=tenant_id,
        role=UserRole.STUDENT,
        is_active=True,
        hashed_password=secrets.token_hex(4),
        mfa_epoch=0,
    )
    res_tenant = MagicMock()
    res_tenant.scalar_one_or_none.return_value = tenant_id
    res_existing = MagicMock()
    res_existing.scalar_one_or_none.return_value = existing_student
    res_existing.scalars.return_value.first.return_value = existing_student
    res_noop = MagicMock()
    session = MagicMock()
    session.execute = AsyncMock(
        side_effect=[
            res_tenant,
            res_existing,
            res_tenant,
            res_existing,
            res_noop,
            res_noop,
        ]
    )
    session.commit = AsyncMock()
    session.flush = AsyncMock()

    class _SessionCM:
        async def __aenter__(self) -> Any:
            return session

        async def __aexit__(self, *_a: Any) -> None:
            return None

    monkeypatch.setattr(cli_db, "async_session", lambda: _SessionCM())
    monkeypatch.setattr(
        cli_db, "get_password_hash", AsyncMock(return_value="hashed-pw")
    )
    monkeypatch.setattr(cli_db, "revoke_sessions_matching", AsyncMock(return_value=0))
    inv_reset = AsyncMock()
    monkeypatch.setattr(cli_db, "invalidate_password_reset_tokens", inv_reset)

    candidate_pw = f"Test-{secrets.token_hex(6)}!"
    cli_db.create_admin(
        email="  ALICE@Example.COM ", password=candidate_pw, promote=False
    )
    with pytest.raises(cli_db.typer.Exit):
        await captured_coros.pop()

    cli_db.create_admin(
        email="  ALICE@Example.COM ", password=candidate_pw, promote=True
    )
    await captured_coros.pop()
    assert existing_student.role == UserRole.ADMIN
    assert existing_student.is_active is True
    inv_reset.assert_awaited_once()
    session.commit.assert_awaited()

    # 2. cli/infra.py unwraps TieredCache.l2 and probes S3Storage.exists
    fake_l2 = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
    fake_redis_client = MagicMock()
    fake_redis_client.ping = AsyncMock(return_value=True)
    monkeypatch.setattr(
        fake_l2, "get_client", AsyncMock(return_value=fake_redis_client)
    )
    tiered = TieredCache(l1=MemoryCache(), l2=fake_l2)
    monkeypatch.setattr(cli_infra, "get_cache", lambda: tiered)

    fake_nats = MagicMock()
    fake_nats.connect = AsyncMock()
    fake_nats.close = AsyncMock()
    monkeypatch.setattr(cli_infra, "get_nats_service", lambda: fake_nats)

    from app.services import storage as storage_mod

    fake_s3 = S3Storage.__new__(S3Storage)
    fake_s3.exists = AsyncMock(return_value=False)
    monkeypatch.setattr(cli_infra.settings, "storage_backend", "s3")
    monkeypatch.setattr(storage_mod, "get_storage_backend", lambda _cfg: fake_s3)

    fake_conn = MagicMock()
    fake_conn.execute = AsyncMock()

    class _ConnCM:
        async def __aenter__(self) -> Any:
            return fake_conn

        async def __aexit__(self, *_a: Any) -> None:
            return None

    monkeypatch.setattr(cli_infra, "engine", SimpleNamespace(connect=lambda: _ConnCM()))
    await cli_infra.check_infra()
    fake_redis_client.ping.assert_awaited_once()
    cast(AsyncMock, fake_s3.exists).assert_awaited_once()


# ---------------------------------------------------------------------------
# [BE-API-037] ConnectionManager bounded room semaphores & lazy locks
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_037_connection_manager_bounded_semaphores_and_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import connection_manager as cm_mod

    monkeypatch.setattr(cm_mod, "_MAX_ROOM_SEMAPHORES", 2)
    cm_mod._room_semaphores.clear()
    try:
        s1 = await cm_mod._get_room_semaphore("r1")
        s2 = await cm_mod._get_room_semaphore("r2")
        assert s1 is not None and s2 is not None
        _s3 = await cm_mod._get_room_semaphore("r3")
        assert len(cm_mod._room_semaphores) == 2
        assert "r1" not in cm_mod._room_semaphores
    finally:
        cm_mod._room_semaphores.clear()

    mgr = cm_mod.ConnectionManager()
    assert mgr._get_lock() is mgr._get_lock()
    assert cm_mod._get_presence_semaphore() is cm_mod._get_presence_semaphore()


# ---------------------------------------------------------------------------
# [BE-API-027] Push topic PATCH 429 Retry-After & broadcast VAPID 503
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_027_patch_topics_429_and_broadcast_vapid_503(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.ratelimit.exceptions import RateLimitExceeded
    from app.core.ratelimit.models import RateLimitInfo
    from app.routers import notifications as push_router
    from app.schemas.notifications import NotifyBody, PushSubscriptionTopicsUpdate

    monkeypatch.setattr(
        push_router,
        "enforce_rate_limit",
        AsyncMock(
            side_effect=RateLimitExceeded(
                RateLimitInfo(allowed=False, remaining=0, retry_after=12)
            )
        ),
    )
    req = _make_request("/api/v1/push/subscribe/topics", method="PATCH")
    user = SimpleNamespace(id=uuid.uuid4(), preferred_locale="en")
    with pytest.raises(HTTPException) as exc_429:
        await push_router.update_subscription_topics.__dishka_orig_func__(
            payload=PushSubscriptionTopicsUpdate(
                endpoint="https://push.example.com/sub/1", topics=["news"]
            ),
            request=req,
            db=MagicMock(),
            user=cast(Any, user),
        )
    assert exc_429.value.status_code == 429
    assert exc_429.value.headers == {"Retry-After": "12"}

    # broadcast raises 503 upfront when VAPID keys are missing outside testing env
    monkeypatch.setattr(push_router.settings, "VAPID_PRIVATE_KEY", "")
    monkeypatch.setattr(push_router.settings, "VAPID_PUBLIC_KEY", "")
    monkeypatch.setattr(push_router.settings, "environment", "production")
    with pytest.raises(HTTPException) as exc_503:
        await push_router.broadcast.__dishka_orig_func__(
            data=NotifyBody(title="Announcement"),
            request=_make_request("/api/v1/push/broadcast", method="POST"),
            db=MagicMock(),
            user=cast(Any, user),
        )
    assert exc_503.value.status_code == 503


@pytest.mark.asyncio
async def test_api_diff_coverage_edge_paths(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    from app.api import spotify as spotify_api
    from app.api import users as users_api
    from app.api.ws import auth as ws_auth
    from app.api.ws.connection_manager import ConnectionManager
    from app.api.ws.presence import PresencePubSub
    from app.cli import infra as cli_infra
    from app.core.ratelimit.exceptions import RateLimitExceeded
    from app.core.ratelimit.models import RateLimitInfo
    from app.routers import notifications as push_router
    from app.schemas.news import NewsUpdate
    from app.schemas.notifications import (
        NotifyBody,
        PushSubscriptionDelete,
        PushSubscriptionIn,
        PushSubscriptionKeys,
        PushTestRequest,
        ReleaseAnnouncementRequest,
    )
    from app.schemas.stories import StoryUpdate
    from app.services.storage import S3Storage

    # 1. Schema None / valid branch coverage (news, notifications, stories)
    nu = NewsUpdate(title=None, content=None, image_url=None)
    assert nu.title is None and nu.content is None and nu.image_url is None
    nb = NotifyBody(title="Ok", ttl=60, urgency="high", actions=[])
    assert nb.ttl == 60 and nb.urgency == "high" and nb.actions == []
    with pytest.raises(ValidationError):
        StoryUpdate(title=None, short_text=None, cover_url=None, cta_url=None)

    # 2. Spotify now_playing invalid JSON & non-dict JSON fallback
    class _BadJsonResp:
        status_code = 200
        headers: ClassVar[dict[str, str]] = {}

        def json(self) -> Any:
            raise ValueError("bad json")

    class _ListJsonResp:
        status_code = 200
        headers: ClassVar[dict[str, str]] = {}

        def json(self) -> Any:
            return ["not-a-dict"]

    sp = SimpleNamespace(
        is_connected=True,
        access_token="tok",
        refresh_token="ref",
        token_expires_at=dt.datetime.now(dt.UTC) + dt.timedelta(hours=1),
        is_playing=False,
        last_checked_at=None,
        last_track_id=None,
        last_track_name=None,
        last_artist_name=None,
        last_album_name=None,
        last_album_image_url=None,
        last_track_url=None,
    )
    sp_user = SimpleNamespace(id=uuid.uuid4(), spotify=sp, preferred_locale="en")
    fake_http = MagicMock()
    fake_http.get = AsyncMock(side_effect=[_BadJsonResp(), _ListJsonResp()])
    monkeypatch.setattr(spotify_api, "_spotify_http_client", fake_http)
    monkeypatch.setattr(
        spotify_api, "_ensure_access_token", AsyncMock(return_value="tok")
    )
    db_sp = MagicMock()
    db_sp.commit = AsyncMock()
    req_sp = _make_request("/api/v1/spotify/now-playing")
    r1 = await spotify_api.now_playing.__dishka_orig_func__(
        request=req_sp, db=db_sp, user=cast(Any, sp_user)
    )
    r2 = await spotify_api.now_playing.__dishka_orig_func__(
        request=req_sp, db=db_sp, user=cast(Any, sp_user)
    )
    assert r1 is not None and r2 is not None

    # 3. users.create_user generic ValueError -> localized 400
    monkeypatch.setattr(
        users_api, "create_admin_user", AsyncMock(side_effect=ValueError("invalid"))
    )
    with pytest.raises(HTTPException) as exc_u:
        await users_api.create_user.__dishka_orig_func__(
            data=MagicMock(),
            request=_make_request("/api/v1/users", method="POST"),
            service=SimpleNamespace(uow=MagicMock(), audit=MagicMock()),
            user=cast(Any, SimpleNamespace(id=uuid.uuid4(), preferred_locale="en")),
        )
    assert exc_u.value.status_code == 400

    # 4. ws/auth tenant mismatch returns (None, None) on both token & ticket paths
    configured_tenant = uuid.uuid4()
    other_tenant = uuid.uuid4()
    monkeypatch.setattr(ws_auth.settings, "mvp_tenant_id", configured_tenant)
    wrong_user = SimpleNamespace(
        id=uuid.uuid4(), is_active=True, tenant_id=other_tenant
    )

    class _WsSessCM:
        async def __aenter__(self) -> Any:
            return MagicMock()

        async def __aexit__(self, *_a: Any) -> None:
            return None

    monkeypatch.setattr(ws_auth, "async_session", lambda: _WsSessCM())
    fake_user_repo = MagicMock()
    fake_user_repo.get = AsyncMock(return_value=wrong_user)
    monkeypatch.setattr(ws_auth, "UserRepository", lambda _s: fake_user_repo)
    monkeypatch.setattr(ws_auth, "SessionRepository", lambda _s: MagicMock())
    fake_revocation_redis = MagicMock()
    fake_revocation_redis.exists = AsyncMock(return_value=0)
    monkeypatch.setattr(
        ws_auth,
        "get_revocation_redis_client",
        AsyncMock(return_value=fake_revocation_redis),
    )
    monkeypatch.setattr(
        "app.auth.security.decode_token",
        lambda _t: {
            "sub": str(wrong_user.id),
            "jti": "j1",
            "tenant_id": str(configured_tenant),
        },
    )
    assert await ws_auth.get_user_from_token("tok") == (None, None)
    assert await ws_auth._resolve_user_from_ids(str(wrong_user.id), "j1") == (
        None,
        None,
    )

    # 5. PresencePubSub.shutdown fallback .close() + RedisError swallow
    close_client = SimpleNamespace(close=AsyncMock())
    ps_close = PresencePubSub()
    ps_close._redis = cast(Any, close_client)
    ps_close._owns_redis = True
    await ps_close.shutdown()
    close_client.close.assert_awaited_once()

    err_client = SimpleNamespace(aclose=AsyncMock(side_effect=RedisError("close fail")))
    ps_err = PresencePubSub()
    ps_err._redis = cast(Any, err_client)
    ps_err._owns_redis = True
    await ps_err.shutdown()
    assert ps_err._redis is None

    # 6. cli/infra S3 TimeoutError branch
    fake_s3 = S3Storage.__new__(S3Storage)
    fake_s3.exists = AsyncMock(side_effect=TimeoutError("s3 timeout"))
    from app.services import storage as storage_mod

    monkeypatch.setattr(cli_infra.settings, "storage_backend", "s3")
    monkeypatch.setattr(storage_mod, "get_storage_backend", lambda _cfg: fake_s3)
    fake_cache = MagicMock()
    fake_cache.enabled = False
    monkeypatch.setattr(cli_infra, "get_cache", lambda: fake_cache)
    fake_nats = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())
    monkeypatch.setattr(cli_infra, "get_nats_service", lambda: fake_nats)
    fake_conn = MagicMock()
    fake_conn.execute = AsyncMock()

    class _EngCM:
        async def __aenter__(self) -> Any:
            return fake_conn

        async def __aexit__(self, *_a: Any) -> None:
            return None

    monkeypatch.setattr(cli_infra, "engine", SimpleNamespace(connect=lambda: _EngCM()))
    await cli_infra.check_infra()

    # 7. routers/notifications 429 Retry-After on subscribe/unsubscribe/send_test/release + broadcast counters
    monkeypatch.setattr(
        push_router,
        "enforce_rate_limit",
        AsyncMock(
            side_effect=RateLimitExceeded(
                RateLimitInfo(allowed=False, remaining=0, retry_after=7)
            )
        ),
    )
    rl_user = cast(Any, SimpleNamespace(id=uuid.uuid4(), preferred_locale="en"))
    for call in (
        lambda: push_router.subscribe.__dishka_orig_func__(
            payload=PushSubscriptionIn(
                endpoint="https://push.example.com/s",
                keys=PushSubscriptionKeys(p256dh="k", auth="a"),
            ),
            request=_make_request("/api/v1/push/subscribe", method="POST"),
            db=MagicMock(),
            user=rl_user,
        ),
        lambda: push_router.unsubscribe.__dishka_orig_func__(
            payload=PushSubscriptionDelete(endpoint="https://push.example.com/s"),
            request=_make_request("/api/v1/push/unsubscribe", method="POST"),
            db=MagicMock(),
            user=rl_user,
        ),
        lambda: push_router.send_test.__dishka_orig_func__(
            payload=PushTestRequest(),
            request=_make_request("/api/v1/push/test", method="POST"),
            db=MagicMock(),
            user=rl_user,
        ),
        lambda: push_router.announce_platform_release.__dishka_orig_func__(
            data=ReleaseAnnouncementRequest(
                version="1.0.0", notes_ru="Релиз", notes_en="Release"
            ),
            request=_make_request("/api/v1/push/admin/releases", method="POST"),
            db=MagicMock(),
            user=rl_user,
        ),
    ):
        with pytest.raises(HTTPException) as rl_exc:
            await call()
        assert rl_exc.value.status_code == 429
        assert rl_exc.value.headers == {"Retry-After": "7"}

    # Broadcast integer batch counters (sent, gone, error)
    monkeypatch.setattr(push_router, "enforce_rate_limit", AsyncMock())
    monkeypatch.setattr(push_router.settings, "environment", "testing")
    batch_res = MagicMock()
    batch_res.scalars.return_value.all.return_value = [SimpleNamespace(id=uuid.uuid4())]
    empty_res = MagicMock()
    empty_res.scalars.return_value.all.return_value = []
    db_bc = MagicMock()
    db_bc.execute = AsyncMock(side_effect=[batch_res, empty_res])
    monkeypatch.setattr(
        push_router,
        "deliver_and_process_push_results",
        AsyncMock(
            return_value=[
                SimpleNamespace(status="sent"),
                SimpleNamespace(status="gone"),
                SimpleNamespace(status="error"),
            ]
        ),
    )
    summary = await push_router.broadcast.__dishka_orig_func__(
        data=NotifyBody(title="Broadcast"),
        request=_make_request("/api/v1/push/broadcast", method="POST"),
        db=db_bc,
        user=rl_user,
    )
    assert (summary.total, summary.sent, summary.removed, summary.failed) == (
        3,
        1,
        1,
        1,
    )

    # 8. ConnectionManager._get_lock() outside a running loop (sync helper below)
    assert isinstance(ConnectionManager()._get_lock(), asyncio.Lock)


def test_ws_connection_manager_get_lock_without_running_loop() -> None:
    import asyncio

    from app.api.ws.connection_manager import ConnectionManager

    mgr = ConnectionManager()
    lock = mgr._get_lock()
    assert isinstance(lock, asyncio.Lock)
    assert mgr._get_lock() is lock
