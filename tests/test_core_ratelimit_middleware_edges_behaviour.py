"""Edge-case behavioural tests for the pure ASGI rate-limiting middleware."""

from __future__ import annotations

import json
from collections.abc import Iterator

import pytest
from starlette.datastructures import Headers
from starlette.requests import Request
from starlette.types import Message, Receive, Scope, Send

from app.core.ratelimit import middleware as middleware_module
from app.core.ratelimit.middleware import RateLimitMiddleware
from app.core.ratelimit.strategies import memory as memory_strategy
from app.core.ratelimit.strategies.memory import clear_memory_state
from tests.helpers.log_events import captured_log_events


@pytest.fixture(autouse=True)
def _reset_memory_windows() -> Iterator[None]:
    clear_memory_state()
    yield
    clear_memory_state()


def _http_scope(
    *,
    path: str = "/api/v1/items",
    method: str = "GET",
    headers: Headers | None = None,
    client_host: str = "198.51.100.1",
) -> Scope:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("latin-1"),
        "query_string": b"",
        "headers": headers.raw if headers is not None else [],
        "client": (client_host, 5000),
        "server": ("testserver", 80),
    }


async def _ok_app(scope: Scope, receive: Receive, send: Send) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": 200,
            "headers": Headers({"content-type": "text/plain"}).raw,
        }
    )
    await send({"type": "http.response.body", "body": b"ok"})


async def _echo_body_app(scope: Scope, receive: Receive, send: Send) -> None:
    message = await receive()
    body = message.get("body", b"")
    await send(
        {
            "type": "http.response.start",
            "status": 200,
            "headers": Headers({"content-type": "application/octet-stream"}).raw,
        }
    )
    await send({"type": "http.response.body", "body": body})


async def _call_middleware(
    middleware: RateLimitMiddleware,
    scope: Scope,
    *,
    receive: Receive | None = None,
    body: bytes = b"",
) -> tuple[int, Headers, bytes]:
    sent: list[Message] = []

    async def default_receive() -> Message:
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(message: Message) -> None:
        sent.append(message)

    active_receive = receive if receive is not None else default_receive
    await middleware(scope, active_receive, send)
    start = sent[0]
    raw_headers = list(start.get("headers", []))
    response_body = b"".join(
        msg.get("body", b"") for msg in sent[1:] if msg["type"] == "http.response.body"
    )
    return int(start["status"]), Headers(raw=raw_headers), response_body


def _is_peek(request: Request) -> bool:
    return request.headers.get("x-mode") == "peek"


@pytest.mark.asyncio
async def test_request_passed_to_uncounted_keeps_incoming_receive() -> None:
    seen_requests: list[tuple[str, str, Receive]] = []

    def record_request(request: Request) -> bool:
        seen_requests.append((request.method, request.url.path, request.receive))
        return False

    async def receive() -> Message:
        return {"type": "http.request", "body": b"payload", "more_body": False}

    middleware = RateLimitMiddleware(
        _ok_app,
        storage_backend="memory",
        limit=5,
        window_seconds=60,
        headers_enabled=True,
        uncounted=record_request,
    )
    scope = _http_scope(
        method="POST",
        path="/api/v1/items",
        headers=Headers({"content-type": "application/json"}),
        client_host="198.51.100.1",
    )

    status, headers, body = await _call_middleware(middleware, scope, receive=receive)

    assert status == 200
    assert body == b"ok"
    assert headers["x-ratelimit-limit"] == "5"
    assert headers["x-ratelimit-remaining"] == "4"
    assert len(seen_requests) == 1
    seen_method, seen_path, seen_receive = seen_requests[0]
    assert seen_method == "POST"
    assert seen_path == "/api/v1/items"
    assert seen_receive is receive


@pytest.mark.asyncio
async def test_uncounted_requests_do_not_spend_bucket_slots_and_stop_when_exhausted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_time = 1700000000.0
    monkeypatch.setattr(middleware_module.time, "time", lambda: fixed_time)
    monkeypatch.setattr(memory_strategy.time, "time", lambda: fixed_time)

    middleware = RateLimitMiddleware(
        _ok_app,
        storage_backend="memory",
        limit=2,
        window_seconds=60,
        headers_enabled=True,
        uncounted=_is_peek,
    )
    peek_scope = _http_scope(
        path="/api/v1/items",
        headers=Headers({"x-mode": "peek"}),
        client_host="198.51.100.2",
    )
    counted_scope = _http_scope(
        path="/api/v1/items",
        headers=Headers({"x-mode": "count"}),
        client_host="198.51.100.2",
    )

    for _ in range(3):
        status, headers, _body = await _call_middleware(middleware, peek_scope)
        assert status == 200
        assert headers["x-ratelimit-limit"] == "2"
        assert headers["x-ratelimit-remaining"] == "2"

    first_status, first_headers, _b1 = await _call_middleware(middleware, counted_scope)
    assert first_status == 200
    assert first_headers["x-ratelimit-limit"] == "2"
    assert first_headers["x-ratelimit-remaining"] == "1"

    mid_peek_status, mid_peek_headers, _bp = await _call_middleware(
        middleware, peek_scope
    )
    assert mid_peek_status == 200
    assert mid_peek_headers["x-ratelimit-limit"] == "2"
    assert mid_peek_headers["x-ratelimit-remaining"] == "1"

    second_status, second_headers, _b2 = await _call_middleware(
        middleware, counted_scope
    )
    assert second_status == 200
    assert second_headers["x-ratelimit-limit"] == "2"
    assert second_headers["x-ratelimit-remaining"] == "0"

    with captured_log_events(middleware_module) as logs:
        third_status, third_headers, third_body = await _call_middleware(
            middleware, counted_scope
        )
        final_peek_status, final_peek_headers, final_peek_body = await _call_middleware(
            middleware, peek_scope
        )

    for status, headers, body in (
        (third_status, third_headers, third_body),
        (final_peek_status, final_peek_headers, final_peek_body),
    ):
        assert status == 429
        assert headers["content-type"] == "application/problem+json"
        assert headers["retry-after"] == "60"
        assert headers["x-ratelimit-limit"] == "2"
        assert headers["x-ratelimit-remaining"] == "0"
        assert headers["x-ratelimit-reset"] == "1700000060"
        problem = json.loads(body)
        assert problem["status"] == 429
        assert problem["instance"] == "http://testserver/api/v1/items"

    expected_warning = {
        "event": "Rate limit exceeded: identifier=%s, path=%s, limit=%d",
        "positional_args": ("ip:198.51.100.2:default", "/api/v1/items", 2),
        "log_level": "warning",
    }
    assert logs == [expected_warning, expected_warning]


@pytest.mark.asyncio
async def test_post_with_headers_enabled_forwards_receive_to_downstream_app() -> None:
    payload = b'{"title":"notes"}'

    async def receive() -> Message:
        return {"type": "http.request", "body": payload, "more_body": False}

    middleware = RateLimitMiddleware(
        _echo_body_app,
        storage_backend="memory",
        limit=5,
        window_seconds=60,
        headers_enabled=True,
    )
    scope = _http_scope(
        method="POST",
        path="/api/v1/items",
        headers=Headers({"content-type": "application/json"}),
        client_host="198.51.100.3",
    )

    status, headers, body = await _call_middleware(middleware, scope, receive=receive)

    assert status == 200
    assert body == payload
    assert headers["content-type"] == "application/octet-stream"
    assert headers["x-ratelimit-limit"] == "5"
    assert headers["x-ratelimit-remaining"] == "4"
