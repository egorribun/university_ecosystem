"""Behavioural tests for HTTP response hardening headers and ASGI middleware."""

from __future__ import annotations

import pytest
from starlette.datastructures import MutableHeaders
from starlette.types import Message, Receive, Scope, Send

from app.core.middleware.response_hardening import ResponseHardeningMiddleware


async def _run_hardening(
    *,
    path: str = "/api/v1/items",
    method: str = "GET",
    status_code: int = 200,
    request_headers: list[tuple[bytes, bytes]] | None = None,
    response_headers: list[tuple[bytes, bytes]] | None = None,
) -> MutableHeaders:
    captured: list[Message] = []

    async def _receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(message: Message) -> None:
        captured.append(message)

    async def _inner(scope: Scope, receive: Receive, send: Send) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": status_code,
                "headers": list(response_headers or []),
            }
        )

    scope: Scope = {
        "type": "http",
        "path": path,
        "method": method,
        "headers": request_headers or [],
    }
    await ResponseHardeningMiddleware(_inner)(scope, _receive, _send)
    assert len(captured) == 1
    return MutableHeaders(scope=captured[0])


@pytest.mark.asyncio
async def test_middleware_static_cache_control_200_and_preserves_existing() -> None:
    static_ok = await _run_hardening(path="/static/avatar.png", status_code=200)
    assert static_ok["Cache-Control"] == "public, max-age=86400"

    static_preset = await _run_hardening(
        path="/static/avatar.png",
        status_code=200,
        response_headers=[(b"cache-control", b"no-store")],
    )
    assert static_preset["Cache-Control"] == "no-store"

    static_missing = await _run_hardening(path="/static/avatar.png", status_code=404)
    assert "cache-control" not in static_missing

    api_ok = await _run_hardening(path="/api/v1/items", status_code=200)
    assert "cache-control" not in api_ok


@pytest.mark.asyncio
async def test_middleware_manages_vary_for_cors_origins_and_preflight() -> None:
    no_acao = await _run_hardening(
        method="OPTIONS",
        status_code=204,
        request_headers=[(b"access-control-request-headers", b"authorization")],
    )
    assert "vary" not in no_acao

    wildcard = await _run_hardening(
        method="OPTIONS",
        status_code=204,
        request_headers=[(b"access-control-request-headers", b"authorization")],
        response_headers=[(b"access-control-allow-origin", b"*")],
    )
    assert "vary" not in wildcard

    origin_get = await _run_hardening(
        method="GET",
        status_code=200,
        response_headers=[
            (b"access-control-allow-origin", b"https://app.example.test")
        ],
    )
    assert origin_get["Vary"] == "Origin"

    preflight_no_acrh = await _run_hardening(
        method="OPTIONS",
        status_code=204,
        response_headers=[
            (b"access-control-allow-origin", b"https://app.example.test")
        ],
    )
    assert preflight_no_acrh["Vary"] == "Access-Control-Request-Method, Origin"

    preflight_acrh = await _run_hardening(
        path="/static/guide.pdf",
        method="options",
        status_code=200,
        request_headers=[(b"access-control-request-headers", b"authorization")],
        response_headers=[
            (b"access-control-allow-origin", b"https://app.example.test"),
            (b"vary", b"Accept-Encoding, Origin"),
        ],
    )
    assert preflight_acrh["Cache-Control"] == "public, max-age=86400"
    assert preflight_acrh["Vary"] == (
        "Accept-Encoding, Access-Control-Request-Headers, "
        "Access-Control-Request-Method, Origin"
    )

    dedup = await _run_hardening(
        method="GET",
        status_code=200,
        response_headers=[
            (b"access-control-allow-origin", b"https://app.example.test"),
            (b"vary", b"Origin"),
        ],
    )
    assert dedup["Vary"] == "Origin"


@pytest.mark.asyncio
@pytest.mark.parametrize("scope_type", ["websocket", "lifespan"])
async def test_middleware_forwards_non_http_scopes_unchanged(
    scope_type: str,
) -> None:
    recorded: list[tuple[Scope, Receive, Send]] = []

    async def _inner(scope: Scope, receive: Receive, send: Send) -> None:
        recorded.append((scope, receive, send))

    async def _receive() -> Message:
        return {"type": f"{scope_type}.receive"}

    async def _send(message: Message) -> None:
        assert message["type"] == scope_type

    scope: Scope = {"type": scope_type}
    middleware = ResponseHardeningMiddleware(_inner)
    await middleware(scope, _receive, _send)

    assert recorded == [(scope, _receive, _send)]


@pytest.mark.asyncio
async def test_middleware_hardens_static_http_response_without_mutating_input_headers() -> (
    None
):
    original_headers: list[tuple[bytes, bytes]] = [(b"x-app", b"one")]
    sent_messages: list[Message] = []
    seen_scope_receive: list[tuple[Scope, Receive]] = []

    async def _receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(message: Message) -> None:
        sent_messages.append(message)

    async def _inner(scope: Scope, receive: Receive, send: Send) -> None:
        seen_scope_receive.append((scope, receive))
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": original_headers,
            }
        )
        await send({"type": "http.response.body", "body": b"hello", "more_body": False})

    scope: Scope = {
        "type": "http",
        "path": "/static/logo.png",
        "method": "get",
        "headers": [],
    }
    middleware = ResponseHardeningMiddleware(_inner)
    await middleware(scope, _receive, _send)

    assert seen_scope_receive == [(scope, _receive)]
    assert original_headers == [(b"x-app", b"one")]
    assert len(sent_messages) == 2
    assert sent_messages[0]["type"] == "http.response.start"
    start_headers = MutableHeaders(scope=sent_messages[0])
    assert start_headers["x-app"] == "one"
    assert start_headers["Cache-Control"] == "public, max-age=86400"
    assert sent_messages[1] == {
        "type": "http.response.body",
        "body": b"hello",
        "more_body": False,
    }


@pytest.mark.asyncio
async def test_middleware_checks_acrh_case_insensitively_and_requires_non_empty_value() -> (
    None
):
    async def _run(request_headers: list[tuple[bytes, bytes]]) -> MutableHeaders:
        captured: list[Message] = []

        async def _receive() -> Message:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def _send(message: Message) -> None:
            captured.append(message)

        async def _inner(scope: Scope, receive: Receive, send: Send) -> None:
            await send(
                {
                    "type": "http.response.start",
                    "status": 204,
                    "headers": [
                        (
                            b"access-control-allow-origin",
                            b"https://app.example.test",
                        )
                    ],
                }
            )

        scope: Scope = {
            "type": "http",
            "path": "/api/v1/items",
            "method": "options",
            "headers": request_headers,
        }
        await ResponseHardeningMiddleware(_inner)(scope, _receive, _send)
        assert len(captured) == 1
        return MutableHeaders(scope=captured[0])

    with_acrh = await _run([(b"Access-Control-Request-Headers", b"X-Custom")])
    assert with_acrh["Vary"] == (
        "Access-Control-Request-Headers, Access-Control-Request-Method, Origin"
    )

    with_empty_acrh = await _run([(b"Access-Control-Request-Headers", b"")])
    assert with_empty_acrh["Vary"] == "Access-Control-Request-Method, Origin"

    with_other_header = await _run([(b"Origin", b"https://app.example.test")])
    assert with_other_header["Vary"] == "Access-Control-Request-Method, Origin"


@pytest.mark.asyncio
async def test_middleware_handles_missing_headers_in_scope_and_response_start() -> None:
    captured: list[Message] = []

    async def _receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(message: Message) -> None:
        captured.append(message)

    async def _inner(scope: Scope, receive: Receive, send: Send) -> None:
        await send({"type": "http.response.start", "status": 200})

    scope: Scope = {
        "type": "http",
        "path": "/static/app.js",
        "method": "GET",
    }
    await ResponseHardeningMiddleware(_inner)(scope, _receive, _send)

    assert len(captured) == 1
    headers = MutableHeaders(scope=captured[0])
    assert headers["Cache-Control"] == "public, max-age=86400"
    assert "vary" not in headers
