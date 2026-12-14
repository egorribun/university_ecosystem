"""Permanent regression tests for Gate 2 Challenger C1 and C3 backend findings."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import sys
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient, Response
from sqlalchemy.exc import IntegrityError
from starlette.requests import Request

from app.api import dlq as dlq_api
from app.api import sessions as sessions_api
from app.api import spotify as spotify_api
from app.api.deps import auth as deps_auth
from app.api.deps import (
    get_current_admin_user_from_dishka,
    get_current_user_from_dishka,
)
from app.auth.security import _mint_pure_jwt
from app.core.database import get_db
from app.core.middleware.content_size import ContentSizeLimitMiddleware
from app.core.middleware.tenant import TenantContextMiddleware
from app.core.ssrf import (
    is_blocked_ip,
    validate_and_resolve,
    validate_public_https_url,
    validate_url_not_internal,
)
from app.graphql import extensions as gql_extensions
from app.models import SpotifyIntegration
from app.models.domain_events import StoredEvent
from app.services import audit_service as audit_module
from app.services import image_proxy, webpush
from app.services.auth.token_service import AuthTokenService
from app.services.storage import StorageBackend
from app.workers import outbox as outbox_module
from app.workers.dead_letter_queue import DeadLetterQueue
from app.workers.outbox import OutboxWorker, PermanentOutboxError
from tests.conftest import build_dishka_app, call_injected, dishka_overrides


def _spotify_test_settings() -> SimpleNamespace:
    return SimpleNamespace(
        frontend_origin="https://frontend.example",
        spotify_client_id="cid",
        spotify_client_secret="",
        spotify_redirect_uri="https://api.example/callback",
    )


# ---------------------------------------------------------------------------
# C1-01: ContentSizeLimitMiddleware smuggling & header parsing regressions
# ---------------------------------------------------------------------------


def _build_content_size_app(max_bytes: int = 8) -> FastAPI:
    app = FastAPI()
    app.add_middleware(ContentSizeLimitMiddleware, max_bytes=max_bytes)

    @app.post("/echo")
    async def echo_post(request: Request) -> dict[str, int]:
        return {"len": len(await request.body())}

    @app.get("/echo")
    async def echo_get(request: Request) -> dict[str, int]:
        return {"len": len(await request.body())}

    return app


async def _raw_asgi_dispatch(
    middleware: ContentSizeLimitMiddleware,
    *,
    method: str = "POST",
    headers: list[tuple[bytes, bytes]],
    body: bytes = b"",
) -> tuple[int, list[dict[str, object]]]:
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": "/echo",
        "raw_path": b"/echo",
        "query_string": b"",
        "headers": headers,
        "client": ("127.0.0.1", 1234),
        "server": ("testserver", 80),
    }
    sent_body = False

    async def receive() -> dict[str, object]:
        nonlocal sent_body
        if not sent_body:
            sent_body = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    await middleware(scope, receive, send)
    raw_status = sent[0]["status"]
    assert isinstance(raw_status, int)
    return raw_status, sent


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "headers",
    [
        [(b"content-length", b"4"), (b"content-length", b"4")],
        [(b"content-length", b"4"), (b"content-length", b"100")],
        [(b"content-length", b"4"), (b"transfer-encoding", b"chunked")],
        [(b"content-length", b"+5")],
        [(b"content-length", b"1_0")],
        [(b"content-length", b"-1")],
        [(b"content-length", "²".encode())],
    ],
)
async def test_c1_01_rejects_smuggled_or_non_rfc_content_length(
    headers: list[tuple[bytes, bytes]],
) -> None:
    app_mock = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app_mock, max_bytes=8)
    status_code, _ = await _raw_asgi_dispatch(
        middleware, headers=headers, body=b"x" * 100
    )
    assert status_code == 400
    app_mock.assert_not_awaited()


@pytest.mark.asyncio
async def test_c1_01_enforces_transfer_encoding_on_get_requests() -> None:
    async def _gen(raw: bytes):
        yield raw

    transport = ASGITransport(app=_build_content_size_app(max_bytes=8))
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        ok = await client.request(
            "GET",
            "/echo",
            content=_gen(b"1234"),
            headers={"transfer-encoding": "chunked"},
        )
        assert ok.status_code == 200
        assert ok.json() == {"len": 4}

        too_large = await client.request(
            "GET",
            "/echo",
            content=_gen(b"x" * 20),
            headers={"transfer-encoding": "chunked"},
        )
        assert too_large.status_code == 413


# ---------------------------------------------------------------------------
# C1-02 + C3-1: Cookie-vs-Bearer precedence & HMAC hardening
# ---------------------------------------------------------------------------


def test_c1_02_cookie_takes_precedence_over_bearer_in_token_service() -> None:
    user_a = str(uuid4())
    user_b = str(uuid4())
    jwt_a = _mint_pure_jwt(user_a)
    jwt_b = _mint_pure_jwt(user_b)
    req = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/probe",
            "headers": [(b"cookie", f"access_token_v2={jwt_a}".encode())],
            "query_string": b"",
        }
    )
    payload = AuthTokenService.extract_and_decode_token(req, jwt_b, "en")
    assert payload["sub"] == user_a

    bad_cookie_req = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/probe",
            "headers": [(b"cookie", b"access_token_v2=invalid.jwt.value")],
            "query_string": b"",
        }
    )
    with pytest.raises(HTTPException) as exc:
        AuthTokenService.extract_and_decode_token(bad_cookie_req, jwt_b, "en")
    assert exc.value.status_code == 401


def test_c1_02_tenant_middleware_cookie_precedence_and_empty_cookie() -> None:
    tenant_a = uuid4()
    tenant_b = uuid4()
    jwt_a = _mint_pure_jwt(str(uuid4()), extra_claims={"tenant_id": str(tenant_a)})
    jwt_b = _mint_pure_jwt(str(uuid4()), extra_claims={"tenant_id": str(tenant_b)})

    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=tenant_a)

    @app.get("/probe")
    async def probe() -> dict[str, bool]:
        return {"ok": True}

    with TestClient(app) as client:
        # Valid cookie (tenant_a) + foreign/malformed Bearer -> cookie wins (200)
        ok = client.get(
            "/probe",
            headers={
                "cookie": f"access_token_v2={jwt_a}",
                "authorization": f"Bearer {jwt_b}",
            },
        )
        assert ok.status_code == 200

        # Invalid cookie + valid Bearer (tenant_a) -> cookie wins and fails (401)
        bad = client.get(
            "/probe",
            headers={
                "cookie": "access_token_v2=invalid",
                "authorization": f"Bearer {jwt_a}",
            },
        )
        assert bad.status_code == 401

        # Empty cookie + no authorization -> fails closed (401)
        empty_cookie = client.get(
            "/probe",
            headers={"cookie": "access_token_v2="},
        )
        assert empty_cookie.status_code == 401

        # Empty cookie + valid Bearer -> falls back to Bearer (200)
        fallback_bearer = client.get(
            "/probe",
            headers={
                "cookie": "access_token_v2=",
                "authorization": f"Bearer {jwt_a}",
            },
        )
        assert fallback_bearer.status_code == 200


def test_c1_02_tenant_middleware_rejects_colon_in_signed_headers() -> None:
    tenant = uuid4()
    signing_key = uuid4().hex
    middleware = TenantContextMiddleware(
        AsyncMock(), internal_hmac_secret=signing_key, mvp_tenant_id=tenant
    )
    user_id = str(uuid4())
    session_id = "sess:injected"
    sig = hmac.new(
        signing_key.encode(),
        f"{user_id}:{session_id}:{tenant}".encode(),
        hashlib.sha256,
    ).hexdigest()
    req = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/probe",
            "headers": [
                (b"x-user-id", user_id.encode()),
                (b"x-session-id", session_id.encode()),
                (b"x-tenant-id", str(tenant).encode()),
                (b"x-internal-signature", sig.encode()),
            ],
            "query_string": b"",
        }
    )
    assert middleware._resolve_trusted_tenant(req) == ""


def test_c3_1_sessions_extract_token_prefers_cookie_over_bearer() -> None:
    req = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/auth/sessions",
            "headers": [
                (b"cookie", b"access_token_v2=cookie-jwt"),
                (b"authorization", b"Bearer bearer-jwt"),
            ],
            "query_string": b"",
        }
    )
    assert sessions_api._extract_token(req) == "cookie-jwt"


@pytest.mark.asyncio
async def test_c1_02_deps_auth_rejects_colon_session_id_and_non_dev_missing_secret() -> (
    None
):
    user_id = str(uuid4())
    req = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/users/me",
            "headers": [
                (b"x-user-id", user_id.encode()),
                (b"x-session-id", b"sess:colon"),
            ],
            "query_string": b"",
        }
    )
    with patch.object(
        deps_auth,
        "settings",
        SimpleNamespace(
            internal_hmac_secret=uuid4().hex,
            environment="testing",
            mvp_tenant_id=None,
        ),
    ):
        with pytest.raises(HTTPException) as exc:
            await deps_auth._resolve_current_user(req, None, AsyncMock(), AsyncMock())
        assert exc.value.status_code == 401

    req_no_colon = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/users/me",
            "headers": [
                (b"x-user-id", user_id.encode()),
                (b"x-session-id", b"valid-session"),
            ],
            "query_string": b"",
        }
    )
    for env in ("staging", "PRODUCTION", "Staging"):
        with patch.object(
            deps_auth,
            "settings",
            SimpleNamespace(
                internal_hmac_secret="", environment=env, mvp_tenant_id=None
            ),
        ):
            with pytest.raises(HTTPException) as exc:
                await deps_auth._resolve_current_user(
                    req_no_colon, None, AsyncMock(), AsyncMock()
                )
            assert exc.value.status_code == 401


# ---------------------------------------------------------------------------
# C1-03: SSRF IPv4-compatible / NAT64 / Multicast / 6to4 / Teredo blocking
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_url",
    [
        "https://[::127.0.0.1]/push",
        "https://[::169.254.169.254]/push",
        "https://[64:ff9b::127.0.0.1]/push",
        "https://[64:ff9b::169.254.169.254]/push",
        "https://[64:ff9b:1::10.0.0.1]/push",
        "https://[ff02::1]/push",
        "https://224.0.0.1/push",
        "https://[fec0::1]/push",
        "https://198.18.0.1/push",
        "https://240.0.0.1/push",
        "https://[2002:7f00:1::1]/push",  # 6to4 -> 127.0.0.1
        "https://[2001:0000:4136:e378:8000:63bf:80ff:fffe]/push",  # Teredo client 127.0.0.1
    ],
)
def test_c1_03_blocks_bypass_prefixes_across_ssrf_and_webpush(bad_url: str) -> None:
    with pytest.raises(ValueError):
        validate_public_https_url(bad_url)
    with pytest.raises(ValueError):
        validate_url_not_internal(bad_url)
    with pytest.raises(ValueError):
        validate_and_resolve(bad_url)
    with pytest.raises(ValueError):
        webpush._reject_non_global_endpoint_host(bad_url)

    host = bad_url.split("://", 1)[1].split("/", 1)[0].strip("[]")
    with pytest.raises(ValueError):
        webpush._reject_non_global_resolved_addresses([(host, 443)])


def test_c1_03_allows_doc_testnet_and_public_6to4_teredo_in_ssrf() -> None:
    import ipaddress

    for url in (
        "https://[2001:db8::1]/push",
        "https://203.0.113.7/push",
        "https://198.51.100.1/push",
        "https://192.0.2.1/push",
    ):
        validate_public_https_url(url)
        validate_and_resolve(url)

    # 6to4 embedding public 93.184.216.34 (0x5db8d822)
    assert is_blocked_ip(ipaddress.ip_address("2002:5db8:d822::1")) is False
    # Teredo embedding public server 65.54.227.120 and public client 93.184.216.34 (~0x5db8d822 = 0xa24727dd)
    assert (
        is_blocked_ip(ipaddress.ip_address("2001:0000:4136:e378:8000:63bf:a247:27dd"))
        is False
    )


# ---------------------------------------------------------------------------
# C1-04: OutboxWorker poison-pill isolation, status, and dlq_entry.id
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_c1_04_move_to_dlq_populates_id_and_failed_status_without_flush() -> None:
    event = SimpleNamespace(
        id=uuid4(),
        event_type="system.release",
        aggregate_type="Release",
        aggregate_id="rel-1",
        payload={"version": "1.0"},
        error_count=5,
        processed_at=None,
        status="pending",
    )
    db = MagicMock()
    db.flush = AsyncMock()

    with patch.object(outbox_module.logger, "error") as log_err:
        await OutboxWorker(max_retries=5)._move_to_dlq(db, event, "boom")

    db.flush.assert_not_awaited()
    dlq_entry = db.add.call_args.args[0]
    assert dlq_entry.id is not None
    assert event.status == "failed"
    assert log_err.call_args.kwargs["extra"]["dlq_entry_id"] == str(dlq_entry.id)


@pytest.mark.asyncio
async def test_c1_04_process_batch_isolates_invalid_mfa_dlq_and_preserves_batch() -> (
    None
):
    good_event = StoredEvent(
        id=uuid4(),
        event_type="system.release",
        aggregate_type="Release",
        aggregate_id="rel-good",
        payload={},
        metadata_={},
        error_count=0,
        status="pending",
        created_at=datetime.now(UTC),
    )
    poison_mfa = StoredEvent(
        id=uuid4(),
        event_type="auth.mfa_email.requested",
        aggregate_type="MfaChallenge",
        aggregate_id="mfa-bad",
        payload={"delivery_id": "not-a-uuid"},
        metadata_={},
        error_count=0,
        status="pending",
        created_at=datetime.now(UTC),
    )

    events_result = MagicMock()
    events_result.scalars.return_value.all.return_value = [good_event, poison_mfa]
    count_result = MagicMock()
    count_result.scalar_one.return_value = 2
    good_row_result = MagicMock()
    good_row_result.scalar_one_or_none.return_value = good_event
    poison_row_result = MagicMock()
    poison_row_result.scalar_one_or_none.return_value = poison_mfa

    db = MagicMock()
    db.execute = AsyncMock(
        side_effect=[events_result, count_result, good_row_result, poison_row_result]
    )
    db.commit = AsyncMock()
    db.add = MagicMock()

    @asynccontextmanager
    async def _fake_session():
        yield db

    worker = OutboxWorker(batch_size=10, max_retries=5)

    async def fake_dispatch(se: object) -> None:
        if getattr(se, "id", None) == poison_mfa.id:
            raise PermanentOutboxError("bad delivery")

    with (
        patch.object(outbox_module, "async_session", _fake_session),
        patch.object(worker, "_dispatch_event", side_effect=fake_dispatch),
    ):
        processed = await worker.process_batch()

    assert processed == 1
    assert good_event.status == "processed"
    assert good_event.processed_at is not None
    assert poison_mfa.error_count == 5
    assert poison_mfa.processed_at is None
    assert db.commit.await_count == 2


# ---------------------------------------------------------------------------
# C1-05: GraphQL extensions memory bound, clock skew, and per-user cost isolation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_c1_05_token_bucket_memory_bounded_and_clock_skew_safe() -> None:
    gql_extensions._memory_token_buckets.clear()
    try:
        for idx in range(10_050):
            allowed, _ = await gql_extensions._consume_token_bucket_memory(
                f"ip:{idx}", 1, 1000, 50.0, 1000.0
            )
            assert allowed is True
        assert len(gql_extensions._memory_token_buckets) == 10_000
        assert "ip:0" not in gql_extensions._memory_token_buckets

        # Backward clock skew must not roll back last_updated or grant extra tokens
        gql_extensions._memory_token_buckets.clear()
        await gql_extensions._consume_token_bucket_memory(
            "skew", 500, 1000, 50.0, 1000.0
        )
        await gql_extensions._consume_token_bucket_memory("skew", 0, 1000, 50.0, 900.0)
        assert gql_extensions._memory_token_buckets["skew"][1] == 1000.0
        _, remaining = await gql_extensions._consume_token_bucket_memory(
            "skew", 0, 1000, 50.0, 1000.0
        )
        assert remaining == 500
        assert "if now > last_updated then" in gql_extensions._BUCKET_LUA_SCRIPT
        lock_a = gql_extensions._get_loop_lock(
            gql_extensions._memory_token_bucket_locks
        )
        lock_b = gql_extensions._get_loop_lock(
            gql_extensions._memory_token_bucket_locks
        )
        assert lock_a is lock_b
    finally:
        gql_extensions._memory_token_buckets.clear()


@pytest.mark.asyncio
async def test_c1_05_increment_user_cost_does_not_wipe_other_users_in_current_minute(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client",
        AsyncMock(side_effect=ConnectionError),
    )
    gql_extensions._user_cost_memory.clear()
    try:
        await gql_extensions._increment_user_cost("userA", 900, 100)
        await gql_extensions._increment_user_cost("userB", 950, 101)
        # userA rolls from minute 100 -> 101; userB in minute 101 MUST NOT be wiped
        await gql_extensions._increment_user_cost("userA", 10, 101)
        total_b = await gql_extensions._increment_user_cost("userB", 100, 101)
        assert total_b == 1050
    finally:
        gql_extensions._user_cost_memory.clear()


# ---------------------------------------------------------------------------
# C1-06: Spotify callback malformed payload, concurrent refresh, callback race
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "token_response",
    [
        Response(200, content=b"<html>oops</html>"),
        Response(200, json=[]),
        Response(200, json={"token_type": "Bearer"}),
        Response(200, json={"access_token": "   "}),
    ],
)
async def test_c1_06_spotify_callback_rejects_malformed_token_payload(
    token_response: Response, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = SimpleNamespace(id=uuid4(), spotify=None)
    db = AsyncMock()
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/spotify/callback",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
        }
    )
    monkeypatch.setattr(spotify_api, "settings", _spotify_test_settings())
    monkeypatch.setattr(spotify_api, "_consume_oauth_state", AsyncMock())
    monkeypatch.setattr(
        spotify_api,
        "_spotify_http_client",
        SimpleNamespace(post=AsyncMock(return_value=token_response)),
    )
    with pytest.raises(HTTPException) as exc:
        await call_injected(
            spotify_api.spotify_callback,
            request,
            user=user,
            code="code",
            state="state",
            provides={"AsyncDatabaseSession": db},
        )
    assert exc.value.status_code == 503


@pytest.mark.asyncio
@pytest.mark.parametrize("expires_in", [None, "not-an-int"])
async def test_c1_06_spotify_callback_tolerates_null_or_nonint_expires_in(
    expires_in: object, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = SimpleNamespace(id=uuid4(), spotify=None)
    db = AsyncMock()
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/spotify/callback",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
        }
    )
    monkeypatch.setattr(spotify_api, "settings", _spotify_test_settings())
    monkeypatch.setattr(spotify_api, "_consume_oauth_state", AsyncMock())
    monkeypatch.setattr(
        spotify_api,
        "_spotify_http_client",
        SimpleNamespace(
            post=AsyncMock(
                return_value=Response(
                    200, json={"access_token": "tok", "expires_in": expires_in}
                )
            ),
            get=AsyncMock(return_value=Response(503)),
        ),
    )
    resp = await call_injected(
        spotify_api.spotify_callback,
        request,
        user=user,
        code="code",
        state="state",
        provides={"AsyncDatabaseSession": db},
    )
    assert resp.status_code == 302
    assert resp.headers["location"].endswith("/profile?spotify=connected")


@pytest.mark.asyncio
async def test_c1_06_concurrent_refresh_serializes_and_skips_duplicate_post(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    uid = uuid4()
    exp_past = datetime.now(UTC) - timedelta(minutes=5)
    user_a = SimpleNamespace(
        id=uid,
        spotify=SimpleNamespace(
            access_token="expired",
            refresh_token="refresh-1",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    user_b = SimpleNamespace(
        id=uid,
        spotify=SimpleNamespace(
            access_token="expired",
            refresh_token="refresh-1",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    db_a = AsyncMock()
    db_b = AsyncMock()
    db_b.scalar.return_value = SpotifyIntegration(
        user_id=uid,
        access_token="fresh-token",
        refresh_token="refresh-2",
        token_expires_at=datetime.now(UTC) + timedelta(hours=1),
        scope="",
        is_connected=True,
    )

    entered = asyncio.Event()
    release = asyncio.Event()
    post_calls = 0

    async def fake_post(*_args: object, **_kwargs: object) -> Response:
        nonlocal post_calls
        post_calls += 1
        entered.set()
        await release.wait()
        return Response(
            200,
            json={
                "access_token": "fresh-token",
                "refresh_token": "refresh-2",
                "expires_in": 3600,
            },
        )

    monkeypatch.setattr(spotify_api, "settings", _spotify_test_settings())
    monkeypatch.setattr(
        spotify_api, "_spotify_http_client", SimpleNamespace(post=fake_post)
    )

    task_a = asyncio.create_task(spotify_api._ensure_access_token(db_a, user_a))
    await entered.wait()
    task_b = asyncio.create_task(spotify_api._ensure_access_token(db_b, user_b))
    await asyncio.sleep(0)
    release.set()

    tok_a, tok_b = await asyncio.gather(task_a, task_b)
    assert tok_a == "fresh-token"
    assert tok_b == "fresh-token"
    assert post_calls == 1


@pytest.mark.asyncio
async def test_c1_06_ensure_access_token_branch_edges_and_cross_process_invalid_grant(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    uid = uuid4()
    exp_past = datetime.now(UTC) - timedelta(minutes=5)
    monkeypatch.setattr(spotify_api, "settings", _spotify_test_settings())

    # 1. Cross-process invalid_grant where DB already holds a rotated refresh token
    user = SimpleNamespace(
        id=uid,
        spotify=SimpleNamespace(
            access_token="expired",
            refresh_token="old-refresh",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    db = AsyncMock()
    db.scalar.return_value = SpotifyIntegration(
        user_id=uid,
        access_token="rotated-access",
        refresh_token="rotated-refresh",
        token_expires_at=datetime.now(UTC) + timedelta(hours=1),
        scope="",
        is_connected=True,
    )
    monkeypatch.setattr(
        spotify_api,
        "_spotify_http_client",
        SimpleNamespace(
            post=AsyncMock(return_value=Response(400, json={"error": "invalid_grant"}))
        ),
    )
    assert await spotify_api._ensure_access_token(db, user) == "rotated-access"
    db.commit.assert_not_awaited()

    # Cross-process invalid_grant where DB holds rotated refresh_token without access_token
    user_no_access = SimpleNamespace(
        id=uid,
        spotify=SimpleNamespace(
            access_token="expired",
            refresh_token="old-refresh",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    db_no_access = AsyncMock()
    db_no_access.scalar.return_value = SpotifyIntegration(
        user_id=uid,
        access_token=None,
        refresh_token="rotated-refresh",
        token_expires_at=exp_past,
        scope="",
        is_connected=True,
    )
    with pytest.raises(HTTPException) as exc_rotated_no_access:
        await spotify_api._ensure_access_token(db_no_access, user_no_access)
    assert exc_rotated_no_access.value.status_code == 401
    db_no_access.commit.assert_awaited_once()

    # 2. Connected=True without refresh_token raises 401 inside lock
    user_no_refresh = SimpleNamespace(
        id=uuid4(),
        spotify=SimpleNamespace(
            access_token=None,
            refresh_token=None,
            token_expires_at=None,
            scope="",
            is_connected=True,
        ),
    )
    with pytest.raises(HTTPException) as exc:
        await spotify_api._ensure_access_token(AsyncMock(), user_no_refresh)
    assert exc.value.status_code == 401

    # 3. Shared user refreshed while second caller waited on lock
    uid2 = uuid4()
    shared = SimpleNamespace(
        id=uid2,
        spotify=SimpleNamespace(
            access_token="old",
            refresh_token="r1",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    entered = asyncio.Event()
    release = asyncio.Event()

    async def slow_post(*_a: object, **_k: object) -> Response:
        entered.set()
        await release.wait()
        return Response(200, json={"access_token": "shared-new", "expires_in": 3600})

    monkeypatch.setattr(
        spotify_api, "_spotify_http_client", SimpleNamespace(post=slow_post)
    )
    t1 = asyncio.create_task(spotify_api._ensure_access_token(AsyncMock(), shared))
    await entered.wait()
    t2 = asyncio.create_task(spotify_api._ensure_access_token(AsyncMock(), shared))
    await asyncio.sleep(0)
    release.set()
    assert await asyncio.gather(t1, t2) == ["shared-new", "shared-new"]

    # 4. Contended lock where DB row is still expired -> proceeds to POST
    uid3 = uuid4()
    u_a = SimpleNamespace(
        id=uid3,
        spotify=SimpleNamespace(
            access_token="old",
            refresh_token="r1",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    u_b = SimpleNamespace(
        id=uid3,
        spotify=SimpleNamespace(
            access_token="old",
            refresh_token="r1",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    db_b = AsyncMock()
    db_b.scalar.return_value = SpotifyIntegration(
        user_id=uid3,
        access_token="still-expired",
        refresh_token="r2",
        token_expires_at=exp_past,
        scope="",
        is_connected=True,
    )
    entered2 = asyncio.Event()
    release2 = asyncio.Event()
    calls2 = 0

    async def post_twice(*_a: object, **_k: object) -> Response:
        nonlocal calls2
        calls2 += 1
        if calls2 == 1:
            entered2.set()
            await release2.wait()
        return Response(200, json={"access_token": f"tok-{calls2}", "expires_in": 3600})

    monkeypatch.setattr(
        spotify_api, "_spotify_http_client", SimpleNamespace(post=post_twice)
    )
    t3 = asyncio.create_task(spotify_api._ensure_access_token(AsyncMock(), u_a))
    await entered2.wait()
    t4 = asyncio.create_task(spotify_api._ensure_access_token(db_b, u_b))
    await asyncio.sleep(0)
    release2.set()
    res3, res4 = await asyncio.gather(t3, t4)
    assert (res3, res4) == ("tok-1", "tok-2")

    # 5. Contended lock where DB row is missing -> falls through to POST
    uid4 = uuid4()
    u_c = SimpleNamespace(
        id=uid4,
        spotify=SimpleNamespace(
            access_token="old",
            refresh_token="r1",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    u_d = SimpleNamespace(
        id=uid4,
        spotify=SimpleNamespace(
            access_token="old",
            refresh_token="r1",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    db_d = AsyncMock()
    db_d.scalar.return_value = None
    entered3 = asyncio.Event()
    release3 = asyncio.Event()
    calls3 = 0

    async def post_none(*_a: object, **_k: object) -> Response:
        nonlocal calls3
        calls3 += 1
        if calls3 == 1:
            entered3.set()
            await release3.wait()
        return Response(200, json={"access_token": f"t-{calls3}", "expires_in": 3600})

    monkeypatch.setattr(
        spotify_api, "_spotify_http_client", SimpleNamespace(post=post_none)
    )
    t5 = asyncio.create_task(spotify_api._ensure_access_token(AsyncMock(), u_c))
    await entered3.wait()
    t6 = asyncio.create_task(spotify_api._ensure_access_token(db_d, u_d))
    await asyncio.sleep(0)
    release3.set()
    assert await asyncio.gather(t5, t6) == ["t-1", "t-2"]

    # 6. Contended lock where first caller failed leaving is_connected=False, refresh_token=None
    uid5 = uuid4()
    u_e = SimpleNamespace(
        id=uid5,
        spotify=SimpleNamespace(
            access_token="old",
            refresh_token="r1",
            token_expires_at=exp_past,
            scope="",
            is_connected=True,
        ),
    )
    entered4 = asyncio.Event()
    release4 = asyncio.Event()

    async def post_fail(*_a: object, **_k: object) -> Response:
        entered4.set()
        await release4.wait()
        return Response(400, json={"error": "invalid_grant"})

    monkeypatch.setattr(
        spotify_api, "_spotify_http_client", SimpleNamespace(post=post_fail)
    )
    db_e = AsyncMock()
    db_e.scalar.return_value = None
    t7 = asyncio.create_task(spotify_api._ensure_access_token(db_e, u_e))
    await entered4.wait()
    t8 = asyncio.create_task(spotify_api._ensure_access_token(db_e, u_e))
    await asyncio.sleep(0)
    release4.set()
    r7, r8 = await asyncio.gather(t7, t8, return_exceptions=True)
    assert isinstance(r7, HTTPException) and r7.status_code == 401
    assert r8 is None

    # 7. Fast-path when access_token=None, refresh_token=None, is_connected=True
    u_f = SimpleNamespace(
        id=uuid4(),
        spotify=SimpleNamespace(
            access_token=None,
            refresh_token=None,
            token_expires_at=None,
            scope="",
            is_connected=True,
        ),
    )
    with pytest.raises(HTTPException) as exc_f:
        await spotify_api._ensure_access_token(AsyncMock(), u_f)
    assert exc_f.value.status_code == 401


@pytest.mark.asyncio
async def test_c1_06_same_user_concurrent_callback_integrity_error_recovers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    uid = uuid4()
    existing = SpotifyIntegration(user_id=uid)
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/spotify/callback",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
        }
    )
    monkeypatch.setattr(spotify_api, "settings", _spotify_test_settings())
    monkeypatch.setattr(spotify_api, "_consume_oauth_state", AsyncMock())

    # Case 1: me returns 200 -> updates existing row with profile + commits
    user = SimpleNamespace(id=uid, spotify=None)
    db = AsyncMock()
    db.commit.side_effect = [IntegrityError("dup", {}, Exception("pk")), None]
    db.scalar.side_effect = [uid, existing]
    monkeypatch.setattr(
        spotify_api,
        "_spotify_http_client",
        SimpleNamespace(
            post=AsyncMock(return_value=Response(200, json={"access_token": "tok"})),
            get=AsyncMock(
                return_value=Response(
                    200, json={"id": "sp-1", "display_name": "Display"}
                )
            ),
        ),
    )
    resp = await call_injected(
        spotify_api.spotify_callback,
        request,
        user=user,
        code="code",
        state="state",
        provides={"AsyncDatabaseSession": db},
    )
    assert resp.status_code == 302
    assert existing.access_token == "tok"
    assert existing.spotify_user_id == "sp-1"

    # Case 2: me returns 503 and existing is None -> re-raises IntegrityError
    user2 = SimpleNamespace(id=uid, spotify=None)
    db2 = AsyncMock()
    err = IntegrityError("other", {}, Exception("other"))
    db2.commit.side_effect = err
    db2.scalar.return_value = None
    monkeypatch.setattr(
        spotify_api,
        "_spotify_http_client",
        SimpleNamespace(
            post=AsyncMock(return_value=Response(200, json={"access_token": "tok"})),
            get=AsyncMock(return_value=Response(503)),
        ),
    )
    with pytest.raises(IntegrityError):
        await call_injected(
            spotify_api.spotify_callback,
            request,
            user=user2,
            code="code",
            state="state",
            provides={"AsyncDatabaseSession": db2},
        )

    # Case 3: me returns 503 and existing is found -> updates tokens without profile fields
    existing3 = SpotifyIntegration(user_id=uid)
    user3 = SimpleNamespace(id=uid, spotify=None)
    db3 = AsyncMock()
    db3.commit.side_effect = [IntegrityError("dup", {}, Exception("pk")), None]
    db3.scalar.return_value = existing3
    monkeypatch.setattr(
        spotify_api,
        "_spotify_http_client",
        SimpleNamespace(
            post=AsyncMock(return_value=Response(200, json={"access_token": "tok3"})),
            get=AsyncMock(return_value=Response(503)),
        ),
    )
    resp3 = await call_injected(
        spotify_api.spotify_callback,
        request,
        user=user3,
        code="code",
        state="state",
        provides={"AsyncDatabaseSession": db3},
    )
    assert resp3.status_code == 302
    assert existing3.access_token == "tok3"


# ---------------------------------------------------------------------------
# C1-07: image_proxy corrupt cache fallback, max_bytes, original slot, backslash
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "corrupt_payload",
    [b"not-json", b"{}", b"[]", b'{"d":"!!!not-base64!!!","m":"image/png"}'],
)
async def test_c1_07_corrupt_redis_cache_falls_back_to_source(
    corrupt_payload: bytes,
) -> None:
    redis = AsyncMock()
    redis.get.return_value = corrupt_payload
    backend = AsyncMock(spec=StorageBackend)
    backend.exists.return_value = True
    backend.read_file.return_value = b"fresh-bytes"

    with patch("app.deps.cache.get_cache_client", return_value=redis):
        data, mime = await image_proxy.get_transformed_image(
            backend, "/static/avatar.png", width=None, format_preference="original"
        )
    assert data == b"fresh-bytes"
    assert mime == "image/png"
    redis.delete.assert_awaited_once()


@pytest.mark.asyncio
async def test_c1_07_corrupt_redis_cache_delete_error_still_falls_back() -> None:
    redis = AsyncMock()
    redis.get.return_value = b"not-json"
    redis.delete.side_effect = ConnectionError("redis down")
    backend = AsyncMock(spec=StorageBackend)
    backend.exists.return_value = True
    backend.read_file.return_value = b"fresh-bytes"

    with patch("app.deps.cache.get_cache_client", return_value=redis):
        data, _ = await image_proxy.get_transformed_image(
            backend, "/static/avatar.png", width=None, format_preference="original"
        )
    assert data == b"fresh-bytes"


@pytest.mark.asyncio
async def test_c1_07_fetch_source_bytes_enforces_max_bytes() -> None:
    backend = AsyncMock(spec=StorageBackend)
    backend.read_file.return_value = b"x" * 11
    with pytest.raises(ValueError, match="exceeds maximum size"):
        await image_proxy._fetch_source_bytes(
            backend, "/static/avatar.png", max_bytes=10
        )


def test_c1_07_sanitize_path_input_rejects_backslash_and_excess_unquote() -> None:
    with pytest.raises(ValueError, match="Backslash"):
        image_proxy._sanitize_path_input("..\\..\\etc\\passwd")
    with pytest.raises(ValueError, match="Backslash"):
        image_proxy._sanitize_path_input("avatars%5c..%5csecret.png")
    with pytest.raises(ValueError, match="encoding depth exceeded"):
        image_proxy._sanitize_path_input("avatars%" + "25" * 9 + "2Fpic.png")
    # Exactly 8 iterations converging on the 8th pass is allowed
    encoded_8 = "avatars%252525252525252Fpic.png"
    assert image_proxy._sanitize_path_input(encoded_8) == "avatars/pic.png"


# ---------------------------------------------------------------------------
# C1-08: DLQ bounded cleanup, query bounds, loop-safe replay lock
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_c1_08_cleanup_completed_jobs_validates_and_batches() -> None:
    session = AsyncMock()
    session.flush = AsyncMock()
    r1 = MagicMock(rowcount=2)
    r2 = MagicMock(rowcount=2)
    r3 = MagicMock(rowcount=1)
    session.execute.side_effect = [r1, r2, r3]

    dlq = DeadLetterQueue(session)
    with pytest.raises(ValueError, match="older_than_days"):
        await dlq.cleanup_completed_jobs(older_than_days=10**9)
    with pytest.raises(ValueError, match="older_than_days"):
        await dlq.cleanup_completed_jobs(older_than_days=-1)
    with pytest.raises(ValueError, match="batch_size"):
        await dlq.cleanup_completed_jobs(older_than_days=7, batch_size=0)

    deleted = await dlq.cleanup_completed_jobs(older_than_days=7, batch_size=2)
    assert deleted == 5
    assert session.execute.await_count == 3


@pytest.mark.asyncio
async def test_c1_08_api_bounds_older_than_days_and_batch_size() -> None:
    db = AsyncMock()
    test_app = build_dishka_app(dlq_api.router)
    test_app.dependency_overrides[get_db] = lambda: db
    admin = SimpleNamespace(id="admin")
    # The locale dependency authenticates through the user dependency the admin
    # gate builds on, so both resolve to the one test administrator.
    test_app.dependency_overrides[get_current_user_from_dishka] = lambda: admin
    test_app.dependency_overrides[get_current_admin_user_from_dishka] = lambda: admin
    with dishka_overrides(test_app):
        async with AsyncClient(
            transport=ASGITransport(app=test_app), base_url="http://testserver"
        ) as client:
            too_old = await client.delete(
                "/admin/dlq/cleanup", params={"older_than_days": 36501}
            )
            assert too_old.status_code == 422

            too_big_batch = await client.post(
                "/admin/dlq/replay",
                json={"batch_size": 501, "target": "in_memory"},
            )
            assert too_big_batch.status_code == 422


@pytest.mark.asyncio
async def test_c1_08_replay_lock_cross_loop_and_force_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Simulate lock bound to a different loop while unlocked
    stale_lock = asyncio.Lock()
    stale_lock._loop = object()
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", stale_lock)
    fresh_lock = DeadLetterQueue._get_replay_lock()
    assert fresh_lock is not stale_lock

    # Force=True with held lock times out cleanly instead of hanging forever
    from app.workers import dead_letter_queue as dlq_mod

    monkeypatch.setattr(dlq_mod, "_REPLAY_LOCK_WAIT_SECONDS", 0.01)
    await fresh_lock.acquire()
    try:
        queue = DeadLetterQueue(AsyncMock())
        assert await queue.auto_replay_jobs(handler=AsyncMock(), force=True) == (0, 0)
    finally:
        fresh_lock.release()


# ---------------------------------------------------------------------------
# C1-09: audit_service catches ValueError from rust_ext.verify_event_chain
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_c1_09_audit_service_falls_back_when_rust_raises_value_error() -> None:
    service = audit_module.AuditService()
    assert service is not None
    secure = audit_module.SecureAuditService(signing_key=b"test-key")
    now = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)
    canonical = secure.canonicalize_event_payload("Agg", "1", "EV", {"k": "v"}, 1)
    prev_hash = "0" * 64
    ev_hash = secure.compute_event_hash(prev_hash, canonical, now.isoformat())
    event = SimpleNamespace(
        id=uuid4(),
        aggregate_type="Agg",
        aggregate_id="1",
        event_type="EV",
        payload={"k": "v"},
        version=1,
        sequence_number=1,
        metadata_={},
        created_at=now,
        prev_hash=prev_hash,
        hash=ev_hash,
    )
    res = MagicMock()
    res.scalars.return_value.all.return_value = [event]
    db = MagicMock(execute=AsyncMock(return_value=res))

    rust_mock = MagicMock()
    rust_mock.verify_event_chain.side_effect = ValueError("surrogate or empty key")
    with patch.dict(sys.modules, {"rust_ext": rust_mock}):
        valid, failed_id, err = await secure.verify_chain_integrity(db)

    assert valid is True
    assert failed_id is None
    assert err is None


# ---------------------------------------------------------------------------
# C1-10: StoredEvent ORM nullable=False parity
# ---------------------------------------------------------------------------


def test_c1_10_stored_event_columns_are_non_nullable() -> None:
    cols = StoredEvent.__table__.c
    assert cols.version.nullable is False
    assert cols.created_at.nullable is False
    assert cols.error_count.nullable is False
