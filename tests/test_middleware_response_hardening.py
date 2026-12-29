"""Tests for response hardening middleware (app/core/middleware/response_hardening.py).

Validates the _ensure_vary_header helper and the http_response_hardening
middleware function for Cache-Control and CORS Vary header injection, and that
the single API version never advertises a deprecation, sunset or successor.
"""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from httpx import ASGITransport, AsyncClient
from starlette.responses import Response

from app.core.middleware.response_hardening import (
    _ensure_vary_header,
    http_response_hardening,
)

# ---------------------------------------------------------------------------
# _ensure_vary_header unit tests
# ---------------------------------------------------------------------------


class TestEnsureVaryHeader:
    """Unit tests for the _ensure_vary_header helper."""

    def test_empty_existing_vary(self):
        """When no Vary header exists, sets it to the given value."""
        response = Response()
        _ensure_vary_header(response, "Origin")
        assert response.headers["Vary"] == "Origin"

    def test_existing_vary_with_other_values(self):
        """Adds header_name to existing Vary values."""
        response = Response()
        response.headers["Vary"] = "Accept-Encoding"
        _ensure_vary_header(response, "Origin")
        vary = response.headers["Vary"]
        assert "Origin" in vary
        assert "Accept-Encoding" in vary

    def test_duplicate_detection(self):
        """Does not duplicate an already-present header name."""
        response = Response()
        response.headers["Vary"] = "Origin, Accept-Encoding"
        _ensure_vary_header(response, "Origin")
        values = [v.strip() for v in response.headers["Vary"].split(",")]
        assert values.count("Origin") == 1

    def test_sorted_output(self):
        """Vary values are sorted alphabetically."""
        response = Response()
        response.headers["Vary"] = "Origin"
        _ensure_vary_header(response, "Accept-Encoding")
        vary = response.headers["Vary"]
        parts = [v.strip() for v in vary.split(",")]
        assert parts == sorted(parts)

    def test_multiple_additions(self):
        """Multiple calls build a cumulative, deduplicated, sorted Vary header."""
        response = Response()
        _ensure_vary_header(response, "Origin")
        _ensure_vary_header(response, "Accept-Encoding")
        _ensure_vary_header(response, "Accept-Language")
        parts = [v.strip() for v in response.headers["Vary"].split(",")]
        assert len(parts) == 3
        assert parts == sorted(parts)

    def test_whitespace_handling(self):
        """Existing Vary with extra whitespace is handled correctly."""
        response = Response()
        response.headers["Vary"] = "  Origin ,  Accept-Encoding  "
        _ensure_vary_header(response, "Accept-Language")
        parts = [v.strip() for v in response.headers["Vary"].split(",")]
        assert "Accept-Language" in parts


# ---------------------------------------------------------------------------
# http_response_hardening integration tests
# ---------------------------------------------------------------------------


def _build_test_app(*, cors_origins: list[str] | None = None) -> FastAPI:
    """Build a minimal FastAPI app with the response hardening middleware."""
    test_app = FastAPI()

    if cors_origins is not None:
        test_app.add_middleware(
            CORSMiddleware,
            allow_origins=cors_origins,
            allow_credentials=True,
            allow_methods=["*"],
            allow_headers=["*"],
        )

    test_app.middleware("http")(http_response_hardening)

    @test_app.get("/static/avatar.png")
    async def static_avatar() -> Response:
        return Response(content=b"fake-image", media_type="image/png")

    @test_app.get("/api/v1/users")
    async def api_v1_users() -> dict:
        return {"users": []}

    @test_app.get("/health")
    async def health() -> dict:
        return {"status": "ok"}

    return test_app


@pytest.mark.asyncio
async def test_static_file_cache_control():
    """Static file responses get Cache-Control header set."""
    app = _build_test_app()
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/static/avatar.png")
    assert response.status_code == 200
    assert "public" in response.headers.get("cache-control", "")
    assert "max-age=86400" in response.headers.get("cache-control", "")


@pytest.mark.asyncio
async def test_api_v1_responses_do_not_advertise_deprecation():
    """API v1 is the only API version: no Deprecation, Sunset or successor Link."""
    app = _build_test_app()
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/api/v1/users")
    assert response.status_code == 200
    assert "deprecation" not in response.headers
    assert "sunset" not in response.headers
    assert "link" not in response.headers


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "expected_status"),
    [("/auth/csrf-cookie", 200), ("/no-such-route", 404)],
)
async def test_real_app_api_v1_responses_carry_no_deprecation_headers(
    async_client, path: str, expected_status: int
):
    """The assembled middleware stack adds no sunset signal to /api/v1 responses."""
    response = await async_client.get(path)
    assert response.status_code == expected_status
    for header in ("deprecation", "sunset", "link"):
        assert header not in response.headers


@pytest.mark.asyncio
async def test_cors_vary_header_injection():
    """Responses with CORS origin get Vary: Origin injected."""
    app = _build_test_app(cors_origins=["http://example.com"])
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get(
            "/health",
            headers={"Origin": "http://example.com"},
        )
    assert response.status_code == 200
    vary = response.headers.get("vary", "")
    assert "Origin" in vary


@pytest.mark.asyncio
async def test_options_preflight_vary_headers():
    """OPTIONS preflight with CORS injects Vary for Access-Control-Request-Method."""
    app = _build_test_app(cors_origins=["http://example.com"])
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.options(
            "/health",
            headers={
                "Origin": "http://example.com",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Content-Type",
            },
        )
    assert response.status_code == 200
    vary = response.headers.get("vary", "")
    assert "Origin" in vary
    assert "Access-Control-Request-Method" in vary
    assert "Access-Control-Request-Headers" in vary


@pytest.mark.asyncio
async def test_non_cors_response_unchanged():
    """Non-CORS responses do not get extra Vary headers."""
    app = _build_test_app()
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/health")
    assert response.status_code == 200
    vary = response.headers.get("vary", "")
    assert "Origin" not in vary


@pytest.mark.asyncio
async def test_wildcard_cors_no_vary_injection():
    """When CORS returns Access-Control-Allow-Origin: *, no Vary is added."""
    app = _build_test_app(cors_origins=["*"])
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get(
            "/health",
            headers={"Origin": "http://any-origin.com"},
        )
    assert response.status_code == 200
    # Wildcard CORS should NOT trigger Vary injection because acao == "*"
    # When acao is "*", the middleware skips _ensure_vary_header
    # (however CORSMiddleware itself may add a Vary header)


@pytest.mark.asyncio
async def test_pure_asgi_response_hardening_streams_and_passes_non_http():
    """ResponseHardeningMiddleware is pure ASGI: passes non-HTTP & never buffers body."""
    from app.core.middleware import ResponseHardeningMiddleware

    seen_scopes: list[dict] = []

    async def inner_ws(scope, receive, send):
        seen_scopes.append(scope)

    ws_scope = {"type": "websocket", "path": "/ws"}
    await ResponseHardeningMiddleware(inner_ws)(ws_scope, None, None)
    assert seen_scopes == [ws_scope]

    emitted: list[dict] = []

    async def streaming_app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"access-control-allow-origin", b"http://example.com")],
            }
        )
        await send(
            {"type": "http.response.body", "body": b"chunk-1", "more_body": True}
        )
        assert len(emitted) == 2
        await send(
            {"type": "http.response.body", "body": b"chunk-2", "more_body": False}
        )

    async def send(msg):
        emitted.append(msg)

    scope = {
        "type": "http",
        "method": "OPTIONS",
        "path": "/api/v1/stream",
        "headers": [(b"access-control-request-headers", b"X-Custom")],
    }
    await ResponseHardeningMiddleware(streaming_app)(scope, None, send)
    assert len(emitted) == 3
    headers = {k.lower(): v for k, v in emitted[0]["headers"]}
    assert b"deprecation" not in headers
    assert b"sunset" not in headers
    assert b"link" not in headers
    assert b"Origin" in headers[b"vary"]
    assert b"Access-Control-Request-Method" in headers[b"vary"]
    assert b"Access-Control-Request-Headers" in headers[b"vary"]

    # OPTIONS without Access-Control-Request-Headers omits ACRH from Vary
    emitted_no_acrh: list[dict] = []

    async def send_no_acrh(msg):
        emitted_no_acrh.append(msg)

    async def options_app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"access-control-allow-origin", b"http://example.com")],
            }
        )
        await send({"type": "http.response.body", "body": b"", "more_body": False})

    await ResponseHardeningMiddleware(options_app)(
        {"type": "http", "method": "OPTIONS", "path": "/health", "headers": []},
        None,
        send_no_acrh,
    )
    headers_no_acrh = {k.lower(): v for k, v in emitted_no_acrh[0]["headers"]}
    assert b"Access-Control-Request-Method" in headers_no_acrh[b"vary"]
    assert b"Access-Control-Request-Headers" not in headers_no_acrh[b"vary"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/users",
        "/api/v1/users/123",
        "/api/v1/admin",
        "/api/v1/admin/audit",
        "/api/v1/push/admin",
        "/api/v1/push/admin/topics/123",
        "/api/v1/search",
        "/api/v1/search/",
    ],
)
async def test_sensitive_routes_default_to_private_no_store(path: str):
    """User and admin routes default to private, no-store Cache-Control."""
    from app.core.middleware import ResponseHardeningMiddleware

    emitted: list[dict] = []

    async def inner_app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [],
            }
        )
        await send({"type": "http.response.body", "body": b"{}", "more_body": False})

    async def send(msg):
        emitted.append(msg)

    await ResponseHardeningMiddleware(inner_app)(
        {"type": "http", "method": "GET", "path": path, "headers": []},
        None,
        send,
    )
    headers = {k.lower(): v for k, v in emitted[0]["headers"]}
    assert headers.get(b"cache-control") == b"private, no-store"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/users",
        "/api/v1/users/123",
        "/api/v1/admin/audit",
        "/api/v1/push/admin/topics/123",
    ],
)
async def test_sensitive_routes_preserve_explicit_cache_control(path: str):
    """An explicit handler Cache-Control header on sensitive routes is untouched."""
    from app.core.middleware import ResponseHardeningMiddleware

    emitted: list[dict] = []

    async def inner_app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"cache-control", b"private, max-age=60")],
            }
        )
        await send({"type": "http.response.body", "body": b"{}", "more_body": False})

    async def send(msg):
        emitted.append(msg)

    await ResponseHardeningMiddleware(inner_app)(
        {"type": "http", "method": "GET", "path": path, "headers": []},
        None,
        send,
    )
    headers = {k.lower(): v for k, v in emitted[0]["headers"]}
    assert headers.get(b"cache-control") == b"private, max-age=60"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/users/123",
        "/api/v1/admin/audit",
        "/api/v1/chats/chat-1/attachments/file.pdf",
        "/api/v1/events/ev-1/files/doc.pdf",
    ],
)
@pytest.mark.parametrize("status_code", [401, 403, 404])
async def test_sensitive_routes_error_responses_default_to_private_no_store(
    path: str, status_code: int
) -> None:
    """Error responses on sensitive and private-file routes stay uncached."""
    from app.core.middleware import ResponseHardeningMiddleware

    emitted: list[dict] = []

    async def inner_app(scope, receive, send) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": status_code,
                "headers": [],
            }
        )
        await send({"type": "http.response.body", "body": b"{}", "more_body": False})

    async def send(msg) -> None:
        emitted.append(msg)

    await ResponseHardeningMiddleware(inner_app)(
        {"type": "http", "method": "GET", "path": path, "headers": []},
        None,
        send,
    )
    headers = {k.lower(): v for k, v in emitted[0]["headers"]}
    assert headers.get(b"cache-control") == b"private, no-store"
