"""Behavioural tests for HTTP response hardening headers and ASGI middleware."""

from __future__ import annotations

import pytest
from starlette.datastructures import MutableHeaders
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Message, Receive, Scope, Send

from app.core.middleware.response_hardening import (
    ResponseHardeningMiddleware,
    http_response_hardening,
)


def _make_request(
    *,
    path: str = "/api/v1/items",
    method: str = "GET",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> Request:
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "https",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": headers or [],
        "server": ("app.example.test", 443),
        "client": ("203.0.113.10", 12345),
    }

    async def _receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(scope, _receive)


@pytest.mark.asyncio
async def test_http_response_hardening_sets_static_cache_control_only_for_200_and_preserves_existing() -> (
    None
):
    async def _call_static_ok(incoming: Request) -> Response:
        assert incoming.url.path == "/static/avatar.png"
        return Response(content=b"img", status_code=200)

    async def _call_static_preset(incoming: Request) -> Response:
        assert incoming.url.path == "/static/avatar.png"
        return Response(
            content=b"img",
            status_code=200,
            headers={"Cache-Control": "no-store"},
        )

    async def _call_static_missing(incoming: Request) -> Response:
        assert incoming.url.path == "/static/avatar.png"
        return Response(content=b"missing", status_code=404)

    async def _call_api_ok(incoming: Request) -> Response:
        assert incoming.url.path == "/api/v1/items"
        return Response(content=b"ok", status_code=200)

    static_ok = await http_response_hardening(
        _make_request(path="/static/avatar.png"), _call_static_ok
    )
    assert static_ok.headers["Cache-Control"] == "public, max-age=86400"

    static_preset = await http_response_hardening(
        _make_request(path="/static/avatar.png"), _call_static_preset
    )
    assert static_preset.headers["Cache-Control"] == "no-store"

    static_missing = await http_response_hardening(
        _make_request(path="/static/avatar.png"), _call_static_missing
    )
    assert "cache-control" not in static_missing.headers

    api_ok = await http_response_hardening(
        _make_request(path="/api/v1/items"), _call_api_ok
    )
    assert "cache-control" not in api_ok.headers


@pytest.mark.asyncio
async def test_http_response_hardening_manages_vary_for_cors_origins_and_preflight() -> (
    None
):
    async def _respond(
        headers: dict[str, str],
        *,
        path: str = "/api/v1/items",
        method: str = "GET",
        status_code: int = 200,
        request_headers: list[tuple[bytes, bytes]] | None = None,
    ) -> tuple[Response, list[Request]]:
        request = _make_request(path=path, method=method, headers=request_headers)
        seen: list[Request] = []

        async def _call_next(incoming: Request) -> Response:
            seen.append(incoming)
            return Response(content=b"ok", status_code=status_code, headers=headers)

        response = await http_response_hardening(request, _call_next)
        return response, seen

    no_acao, seen_no_acao = await _respond(
        {},
        method="OPTIONS",
        status_code=204,
        request_headers=[(b"access-control-request-headers", b"authorization")],
    )
    assert len(seen_no_acao) == 1
    assert "vary" not in no_acao.headers

    wildcard, _ = await _respond(
        {"Access-Control-Allow-Origin": "*"},
        method="OPTIONS",
        status_code=204,
        request_headers=[(b"access-control-request-headers", b"authorization")],
    )
    assert "vary" not in wildcard.headers

    origin_get, _ = await _respond(
        {"Access-Control-Allow-Origin": "https://app.example.test"},
        method="GET",
        status_code=200,
    )
    assert origin_get.headers["Vary"] == "Origin"

    preflight_no_acrh, _ = await _respond(
        {"Access-Control-Allow-Origin": "https://app.example.test"},
        method="OPTIONS",
        status_code=204,
    )
    assert preflight_no_acrh.headers["Vary"] == "Access-Control-Request-Method, Origin"

    preflight_acrh, _ = await _respond(
        {
            "Access-Control-Allow-Origin": "https://app.example.test",
            "Vary": "Accept-Encoding, Origin",
        },
        path="/static/guide.pdf",
        method="options",
        status_code=200,
        request_headers=[(b"access-control-request-headers", b"authorization")],
    )
    assert preflight_acrh.headers["Cache-Control"] == "public, max-age=86400"
    assert preflight_acrh.headers["Vary"] == (
        "Accept-Encoding, Access-Control-Request-Headers, "
        "Access-Control-Request-Method, Origin"
    )

    dedup, _ = await _respond(
        {
            "Access-Control-Allow-Origin": "https://app.example.test",
            "Vary": "Origin",
        },
        method="GET",
        status_code=200,
    )
    assert dedup.headers["Vary"] == "Origin"


@pytest.mark.asyncio
async def test_http_response_hardening_passes_exact_request_instance() -> None:
    request = _make_request(
        path="/static/guide.pdf",
        method="options",
        headers=[(b"access-control-request-headers", b"authorization")],
    )
    seen_requests: list[Request] = []

    async def _call_next(incoming: Request) -> Response:
        seen_requests.append(incoming)
        return Response(
            content=b"ok",
            status_code=200,
            headers={"Access-Control-Allow-Origin": "https://app.example.test"},
        )

    response = await http_response_hardening(request, _call_next)

    assert seen_requests == [request]
    assert response.headers["Cache-Control"] == "public, max-age=86400"
    assert response.headers["Vary"] == (
        "Access-Control-Request-Headers, Access-Control-Request-Method, Origin"
    )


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
