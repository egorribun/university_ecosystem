"""Behaviour tests for TenantContextMiddleware HTTP and WebSocket scoping."""

from __future__ import annotations

import hashlib
import hmac
from collections.abc import Awaitable, Callable, Iterator
from uuid import uuid4

import pytest
import structlog
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app.core.middleware.tenant import TenantContextMiddleware
from app.core.tenant import (
    bypass_rls_ctx,
    get_bypass_rls,
    get_current_tenant,
    tenant_id_ctx,
)

SendFn = Callable[[dict[str, object]], Awaitable[None]]
ReceiveFn = Callable[[], Awaitable[dict[str, object]]]


def _sign_gateway_headers(
    secret: str,
    user_id: str,
    session_id: str,
    tenant_id: str,
    *,
    signature_override: bytes | None = None,
) -> list[tuple[bytes, bytes]]:
    digest = hmac.new(
        secret.encode("utf-8"),
        f"{user_id}:{session_id}:{tenant_id}".encode(),
        hashlib.sha256,
    ).hexdigest()
    sig_bytes = (
        signature_override if signature_override is not None else digest.encode("ascii")
    )
    return [
        (b"x-user-id", user_id.encode("utf-8")),
        (b"x-session-id", session_id.encode("utf-8")),
        (b"x-tenant-id", tenant_id.encode("utf-8")),
        (b"x-internal-signature", sig_bytes),
    ]


def _http_scope(
    path: str = "/probe",
    method: str = "GET",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> dict[str, object]:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": headers or [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }


def _ws_scope(
    path: str = "/ws",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> dict[str, object]:
    return {
        "type": "websocket",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "scheme": "ws",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": headers or [],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }


@pytest.fixture(autouse=True)
def _reset_tenant_context() -> Iterator[None]:
    t_token = tenant_id_ctx.set("")
    b_token = bypass_rls_ctx.set(False)
    structlog.contextvars.clear_contextvars()
    yield
    structlog.contextvars.clear_contextvars()
    tenant_id_ctx.reset(t_token)
    bypass_rls_ctx.reset(b_token)


@pytest.mark.asyncio
async def test_lifespan_scope_passes_through_without_tenant_binding() -> None:
    seen: list[tuple[object, object, object]] = []

    async def inner(scope: object, receive: object, send: object) -> None:
        seen.append((scope, receive, send))

    middleware = TenantContextMiddleware(inner, mvp_tenant_id=uuid4())
    scope: dict[str, object] = {"type": "lifespan"}

    async def receive() -> dict[str, object]:
        return {"type": "lifespan.startup"}

    async def send(_message: dict[str, object]) -> None:
        return None

    await middleware(scope, receive, send)

    assert seen == [(scope, receive, send)]
    assert "state" not in scope
    assert get_current_tenant() == ""


@pytest.mark.asyncio
async def test_signed_http_request_sets_context_header_and_restores_on_error() -> None:
    signing_key = f"unit-key-{uuid4().hex[:12]}"
    tenant = str(uuid4())
    user = str(uuid4())
    session = str(uuid4())
    observed: dict[str, object] = {}
    sent: list[dict[str, object]] = []

    async def receive() -> dict[str, object]:
        return {"type": "http.request", "body": b"ping", "more_body": False}

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    async def inner(scope: dict[str, object], recv: ReceiveFn, snd: SendFn) -> None:
        state = scope.get("state")
        assert isinstance(state, dict)
        observed["receive_same"] = recv is receive
        observed["state_tenant"] = state["tenant_id"]
        observed["ctx_tenant"] = get_current_tenant()
        observed["bypass"] = get_bypass_rls()
        observed["log_ctx"] = dict(structlog.contextvars.get_contextvars())
        await snd({"type": "http.response.start", "status": 200, "headers": []})
        await snd({"type": "http.response.body", "body": b"ok"})

    middleware = TenantContextMiddleware(inner, internal_hmac_secret=signing_key)
    outer_t = tenant_id_ctx.set("outer-tenant")
    outer_b = bypass_rls_ctx.set(True)
    try:
        headers = _sign_gateway_headers(signing_key, user, session, tenant)
        await middleware(_http_scope(headers=headers), receive, send)
        assert get_current_tenant() == "outer-tenant"
        assert get_bypass_rls() is True
        assert "tenant_id" not in structlog.contextvars.get_contextvars()
    finally:
        tenant_id_ctx.reset(outer_t)
        bypass_rls_ctx.reset(outer_b)

    assert observed["receive_same"] is True
    assert observed["state_tenant"] == tenant
    assert observed["ctx_tenant"] == tenant
    assert observed["bypass"] is False
    assert observed["log_ctx"] == {"tenant_id": tenant}
    assert sent[0]["headers"] == [(b"x-tenant-id", tenant.encode("ascii"))]
    assert "headers" not in sent[1]

    async def failing_inner(
        _scope: dict[str, object], _recv: ReceiveFn, _snd: SendFn
    ) -> None:
        raise RuntimeError("boom")

    failing_mw = TenantContextMiddleware(
        failing_inner, internal_hmac_secret=signing_key
    )
    outer_t2 = tenant_id_ctx.set("keep-tenant")
    outer_b2 = bypass_rls_ctx.set(True)
    try:
        with pytest.raises(RuntimeError, match="boom"):
            await failing_mw(_http_scope(headers=headers), receive, send)
        assert get_current_tenant() == "keep-tenant"
        assert get_bypass_rls() is True
        assert "tenant_id" not in structlog.contextvars.get_contextvars()
    finally:
        tenant_id_ctx.reset(outer_t2)
        bypass_rls_ctx.reset(outer_b2)


@pytest.mark.asyncio
async def test_resolve_trusted_tenant_rejects_invalid_and_non_ascii_signatures() -> (
    None
):
    signing_key = f"unit-key-{uuid4().hex[:12]}"
    tenant = str(uuid4())
    user = str(uuid4())
    session = str(uuid4())

    async def run_with_headers(
        secret: str | None, headers: list[tuple[bytes, bytes]]
    ) -> tuple[str, list[object]]:
        captured: dict[str, str] = {}
        sent: list[dict[str, object]] = []

        async def recv() -> dict[str, object]:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def snd(message: dict[str, object]) -> None:
            sent.append(message)

        async def inner(
            scope: dict[str, object], _recv: ReceiveFn, out: SendFn
        ) -> None:
            state = scope.get("state")
            assert isinstance(state, dict)
            captured["tenant"] = str(state["tenant_id"])
            await out({"type": "http.response.start", "status": 200, "headers": []})

        mw = TenantContextMiddleware(inner, internal_hmac_secret=secret)
        await mw(_http_scope(headers=headers), recv, snd)
        raw_headers = sent[0]["headers"]
        assert isinstance(raw_headers, list)
        return captured["tenant"], raw_headers

    for bad_secret in ("", "XXXX"):
        headers = _sign_gateway_headers(bad_secret, user, session, tenant)
        resolved, out_headers = await run_with_headers(None, headers)
        assert resolved == ""
        assert out_headers == []

    cases = [
        [],
        _sign_gateway_headers(signing_key, user, session, "not-a-uuid"),
        _sign_gateway_headers(signing_key, user, session, ("-" * 33) + ("0" * 32)),
        [
            h
            for h in _sign_gateway_headers(signing_key, "", session, tenant)
            if h[0] != b"x-user-id"
        ],
        [
            h
            for h in _sign_gateway_headers(signing_key, user, "", tenant)
            if h[0] != b"x-session-id"
        ],
        [
            h
            for h in _sign_gateway_headers(signing_key, user, "XXXX", tenant)
            if h[0] != b"x-session-id"
        ],
        [
            h
            for h in _sign_gateway_headers(signing_key, user, session, tenant)
            if h[0] != b"x-internal-signature"
        ],
        _sign_gateway_headers(signing_key, f"{user}:extra", session, tenant),
        _sign_gateway_headers(signing_key, user, f"{session}:extra", tenant),
        _sign_gateway_headers(
            signing_key, user, session, tenant, signature_override=b"a" * 63
        ),
        _sign_gateway_headers(
            signing_key, user, session, tenant, signature_override=b"a" * 65
        ),
        _sign_gateway_headers(
            signing_key,
            user,
            session,
            tenant,
            signature_override=("a" * 63 + "\xe9").encode("latin-1"),
        ),
        _sign_gateway_headers(
            signing_key, user, session, tenant, signature_override=b"0" * 64
        ),
    ]
    for bad_headers in cases:
        resolved, out_headers = await run_with_headers(signing_key, bad_headers)
        assert resolved == ""
        assert out_headers == []


def test_mvp_mode_accepts_valid_identities_and_rejects_invalid_ones(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant = uuid4()
    other_tenant = uuid4()
    signing_key = f"unit-key-{uuid4().hex[:12]}"
    user = str(uuid4())
    session = str(uuid4())

    app = FastAPI()
    app.add_middleware(
        TenantContextMiddleware,
        internal_hmac_secret=signing_key,
        mvp_tenant_id=tenant,
    )

    @app.get("/probe")
    async def probe(request: Request) -> dict[str, str]:
        return {"tenant": request.state.tenant_id, "ctx": get_current_tenant()}

    @app.api_route("/metrics", methods=["GET", "POST"])
    async def metrics_stub() -> dict[str, bool]:
        return {"ok": True}

    def fake_decode(token: str) -> dict[str, str] | None:
        if token == "mvp-token":
            return {"sub": user, "jti": session, "tenant_id": str(tenant)}
        if token == "foreign-token":
            return {"sub": user, "jti": session, "tenant_id": str(other_tenant)}
        if token == "incomplete-token":
            return {"tenant_id": str(tenant)}
        return None

    monkeypatch.setattr("app.services.auth.token_service.decode_token", fake_decode)

    with TestClient(app) as client:
        anon = client.get("/probe")
        assert anon.status_code == 200
        assert anon.json() == {"tenant": str(tenant), "ctx": str(tenant)}
        assert anon.headers["x-tenant-id"] == str(tenant)

        signed_ok = client.get(
            "/probe",
            headers={
                "x-user-id": user,
                "x-session-id": session,
                "x-tenant-id": str(tenant),
                "x-internal-signature": hmac.new(
                    signing_key.encode("utf-8"),
                    f"{user}:{session}:{tenant}".encode(),
                    hashlib.sha256,
                ).hexdigest(),
            },
        )
        assert signed_ok.status_code == 200

        signed_foreign = client.get(
            "/probe",
            headers={
                "x-user-id": user,
                "x-session-id": session,
                "x-tenant-id": str(other_tenant),
                "x-internal-signature": hmac.new(
                    signing_key.encode("utf-8"),
                    f"{user}:{session}:{other_tenant}".encode(),
                    hashlib.sha256,
                ).hexdigest(),
            },
        )
        assert signed_foreign.status_code == 401
        assert signed_foreign.json() == {"detail": "credentials_invalid"}
        assert "set-cookie" not in signed_foreign.headers

        for partial_header in (
            {"x-user-id": user},
            {"x-session-id": session},
            {"x-internal-signature": "invalid"},
            {"authorization": "Bearer"},
            {"authorization": "Bearer   "},
        ):
            partial_resp = client.get("/probe", headers=partial_header)
            assert partial_resp.status_code == 401
            assert partial_resp.json() == {"detail": "credentials_invalid"}

        cookie_only = client.get(
            "/probe", headers={"cookie": "access_token_v2=mvp-token"}
        )
        assert cookie_only.status_code == 200
        assert cookie_only.json() == {"tenant": str(tenant), "ctx": str(tenant)}

        bearer_spaces = client.get(
            "/probe", headers={"authorization": "Bearer   mvp-token"}
        )
        assert bearer_spaces.status_code == 200

        basic_probe = client.get("/probe", headers={"authorization": "Basic mvp-token"})
        assert basic_probe.status_code == 401
        assert basic_probe.json() == {"detail": "credentials_invalid"}

        basic_metrics_get = client.get(
            "/metrics", headers={"authorization": "Basic service-token"}
        )
        assert basic_metrics_get.status_code == 200

        basic_metrics_post = client.post(
            "/metrics", headers={"authorization": "Basic service-token"}
        )
        assert basic_metrics_post.status_code == 401

        incomplete = client.get(
            "/probe", headers={"authorization": "Bearer incomplete-token"}
        )
        assert incomplete.status_code == 401

        foreign = client.get(
            "/probe", headers={"authorization": "Bearer foreign-token"}
        )
        assert foreign.status_code == 401

        cookie_precedence = client.get(
            "/probe",
            headers={
                "authorization": "Bearer foreign-token",
                "cookie": "access_token_v2=mvp-token",
            },
        )
        assert cookie_precedence.status_code == 200

        bad_cookie = client.get(
            "/probe", headers={"cookie": "access_token_v2=foreign-token"}
        )
        assert bad_cookie.status_code == 401
        assert bad_cookie.json() == {"detail": "credentials_invalid"}
        assert "Max-Age=0" in bad_cookie.headers["set-cookie"]

        multi_app = FastAPI()
        multi_app.add_middleware(TenantContextMiddleware, mvp_tenant_id=None)

        @multi_app.get("/probe")
        async def multi_probe() -> dict[str, bool]:
            return {"ok": True}

        with TestClient(multi_app) as multi_client:
            assert (
                multi_client.get(
                    "/probe", headers={"authorization": "Basic anything"}
                ).status_code
                == 200
            )


@pytest.mark.asyncio
async def test_websocket_scoping_and_cookie_validation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant = uuid4()
    other_tenant = uuid4()
    calls: list[tuple[dict[str, object], object, object, str, bool]] = []
    sent: list[dict[str, object]] = []

    async def recv() -> dict[str, object]:
        return {"type": "websocket.connect"}

    async def snd(message: dict[str, object]) -> None:
        sent.append(message)

    async def inner(scope: dict[str, object], r: ReceiveFn, s: SendFn) -> None:
        calls.append((scope, r, s, get_current_tenant(), get_bypass_rls()))

    monkeypatch.setattr(
        "app.auth.security.decode_token",
        lambda token: (
            {"tenant_id": str(tenant)}
            if token == "good-cookie"
            else {"tenant_id": str(other_tenant)}
            if token == "other-cookie"
            else None
        ),
    )

    passthrough = TenantContextMiddleware(inner, mvp_tenant_id=None)
    raw_scope = _ws_scope()
    await passthrough(raw_scope, recv, snd)
    assert len(calls) == 1
    assert calls[0][0] is raw_scope
    assert calls[0][1] is recv
    assert calls[0][2] is snd
    assert "state" not in raw_scope

    calls.clear()
    mvp_mw = TenantContextMiddleware(inner, mvp_tenant_id=tenant)
    outer_t = tenant_id_ctx.set("outer")
    outer_b = bypass_rls_ctx.set(True)
    try:
        ticket_scope = _ws_scope()
        await mvp_mw(ticket_scope, recv, snd)
        assert get_current_tenant() == "outer"
        assert get_bypass_rls() is True
    finally:
        tenant_id_ctx.reset(outer_t)
        bypass_rls_ctx.reset(outer_b)

    assert len(calls) == 1
    assert ticket_scope["state"] == {"tenant_id": str(tenant)}
    assert calls[0][3] == str(tenant)
    assert calls[0][4] is False

    calls.clear()
    good_scope = _ws_scope(headers=[(b"cookie", b"access_token_v2=good-cookie")])
    await mvp_mw(good_scope, recv, snd)
    assert len(calls) == 1
    assert good_scope["state"] == {"tenant_id": str(tenant)}

    for bad_cookie in (b"access_token_v2=other-cookie", b"access_token_v2=broken"):
        calls.clear()
        sent.clear()
        await mvp_mw(_ws_scope(headers=[(b"cookie", bad_cookie)]), recv, snd)
        assert calls == []
        assert sent == [{"type": "websocket.close", "code": 1008}]
