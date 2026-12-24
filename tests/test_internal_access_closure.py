"""Closure tests for ASGI internal-access edge cases."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from app.core import internal_access
from app.core.internal_access import InternalAccessMiddleware
from tests.helpers.log_events import captured_log_events


def _scope(*, scope_type="http", path="/internal/test", headers=None):
    return {
        "type": scope_type,
        "path": path,
        "headers": headers or [],
        "client": ("127.0.0.1", 1),
        "method": "GET",
    }


@pytest.mark.asyncio
async def test_non_http_scope_passes_through():
    app = AsyncMock()
    middleware = InternalAccessMiddleware(app, internal_prefixes=["/internal"])
    receive = AsyncMock()
    send = AsyncMock()

    await middleware(_scope(scope_type="lifespan"), receive, send)

    app.assert_awaited_once()


@pytest.mark.asyncio
async def test_non_internal_path_passes_through_without_authentication():
    app = AsyncMock()
    middleware = InternalAccessMiddleware(app, internal_prefixes=["/internal"])

    await middleware(_scope(path="/public"), AsyncMock(), AsyncMock())

    app.assert_awaited_once()


@pytest.mark.asyncio
async def test_exact_internal_endpoint_token_reaches_handler_without_covering_chat_api():
    """The internal chat callback is protected at its exact route boundary."""

    app = AsyncMock()
    middleware = InternalAccessMiddleware(
        app,
        header_name="X-Internal-Token",
        header_token="secret",
        internal_prefixes=("/api/v1/chat/check-participant",),
    )

    await middleware(
        _scope(
            path="/api/v1/chat/check-participant",
            headers=[(b"x-internal-token", b"secret")],
        ),
        AsyncMock(),
        AsyncMock(),
    )

    app.assert_awaited_once()

    app.reset_mock()
    await middleware(_scope(path="/api/v1/chat/messages"), AsyncMock(), AsyncMock())
    app.assert_awaited_once()


@pytest.mark.asyncio
async def test_exact_internal_endpoint_ip_reaches_handler():
    """The configured internal IP remains a valid fallback for the callback."""

    app = AsyncMock()
    middleware = InternalAccessMiddleware(
        app,
        allowed_ips=["127.0.0.1"],
        allow_ip_fallback=True,
        internal_prefixes=("/api/v1/chat/check-participant",),
    )

    await middleware(
        _scope(path="/api/v1/chat/check-participant"),
        AsyncMock(),
        AsyncMock(),
    )

    app.assert_awaited_once()


@pytest.mark.asyncio
async def test_similar_chat_path_is_not_treated_as_internal_endpoint():
    """A route sharing the endpoint's string prefix is still public."""

    app = AsyncMock()
    middleware = InternalAccessMiddleware(
        app,
        internal_prefixes=("/api/v1/chat/check-participant",),
    )

    await middleware(
        _scope(path="/api/v1/chat/check-participant-extra"),
        AsyncMock(),
        AsyncMock(),
    )

    app.assert_awaited_once()


@pytest.mark.asyncio
async def test_valid_header_allows_request_and_injects_vary_header():
    sent = []

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [],
            }
        )
        await send({"type": "http.response.body", "body": b"ok"})

    async def send(message):
        sent.append(message)

    middleware = InternalAccessMiddleware(
        app,
        header_name="X-Internal-Token",
        header_token="secret",
        internal_prefixes=["/internal"],
    )
    await middleware(
        _scope(headers=[(b"x-internal-token", b"secret")]),
        AsyncMock(),
        send,
    )

    assert sent[0]["headers"] == [(b"vary", b"X-Internal-Token")]
    assert sent[1]["type"] == "http.response.body"


@pytest.mark.asyncio
async def test_allowed_ip_passes_request_without_header_token():
    app = AsyncMock()
    middleware = InternalAccessMiddleware(
        app,
        allowed_ips=["127.0.0.1"],
        allow_ip_fallback=True,
        internal_prefixes=["/internal"],
    )

    await middleware(_scope(), AsyncMock(), AsyncMock())

    app.assert_awaited_once()


@pytest.mark.asyncio
async def test_allowed_ip_is_rejected_when_ip_fallback_is_disabled():
    app = AsyncMock()
    middleware = InternalAccessMiddleware(
        app,
        allowed_ips=["127.0.0.1"],
        allow_ip_fallback=False,
        internal_prefixes=["/internal"],
    )
    sent = []

    async def send(message):
        sent.append(message)

    await middleware(_scope(), AsyncMock(), send)

    app.assert_not_awaited()
    assert sent[0]["status"] == 403


@pytest.mark.asyncio
async def test_denied_internal_request_returns_forbidden_json():
    sent = []

    async def send(message):
        sent.append(message)

    middleware = InternalAccessMiddleware(AsyncMock(), internal_prefixes=["/internal"])
    await middleware(_scope(), AsyncMock(), send)

    assert sent[0]["status"] == 403
    assert sent[1]["body"] == b'{"detail":"Internal API access denied"}'


def test_header_decode_failures_are_rejected():
    class InvalidBytes(bytes):
        def decode(self, encoding="utf-8", errors="strict"):
            raise ValueError("invalid header")

    middleware = InternalAccessMiddleware(
        AsyncMock(), header_name="X-Internal", header_token="secret"
    )
    assert (
        middleware._has_valid_header_from_scope({b"x-internal": InvalidBytes(b"x")})
        is False
    )


def test_header_and_ip_helpers_cover_missing_and_valid_values():
    middleware = InternalAccessMiddleware(
        AsyncMock(),
        allowed_ips=[" 127.0.0.1 ", ""],
        header_name="X-Internal",
        header_token="secret",
    )

    assert middleware._is_allowed_ip_from_scope("127.0.0.1") is True
    assert middleware._is_allowed_ip_from_scope("10.0.0.1") is False
    assert middleware._has_valid_header_from_scope({}) is False
    assert middleware._has_valid_header_from_scope({b"x-internal": b"wrong"}) is False
    assert middleware._has_valid_header_from_scope({b"x-internal": b"secret"}) is True
    assert (
        InternalAccessMiddleware(AsyncMock())._is_allowed_ip_from_scope("127.0.0.1")
        is False
    )


@pytest.mark.asyncio
async def test_vary_wrapper_adds_header_and_forwards_non_start_messages():
    send = AsyncMock()
    middleware = InternalAccessMiddleware(AsyncMock(), header_name="X-Internal")
    wrapped = middleware._make_vary_send(send)

    await wrapped({"type": "http.response.body", "body": b"ok"})

    assert send.await_args.args[0]["type"] == "http.response.body"
    assert InternalAccessMiddleware(AsyncMock())._make_vary_send(send) is send


@pytest.mark.asyncio
async def test_vary_wrapper_appends_missing_header_to_existing_vary():
    send = AsyncMock()
    middleware = InternalAccessMiddleware(AsyncMock(), header_name="X-Internal")
    wrapped = middleware._make_vary_send(send)

    await wrapped(
        {
            "type": "http.response.start",
            "status": 200,
            "headers": [(b"vary", b"Origin")],
        }
    )

    assert send.await_args.args[0]["headers"] == [(b"vary", b"Origin, X-Internal")]


@pytest.mark.asyncio
async def test_vary_wrapper_keeps_non_vary_headers_and_does_not_duplicate_token():
    app = AsyncMock()
    middleware = InternalAccessMiddleware(
        app,
        header_name="X-Internal-Token",
        header_token="secret",
        internal_prefixes=["/internal"],
    )
    send = AsyncMock()
    wrapped = middleware._make_vary_send(send)

    await wrapped(
        {
            "type": "http.response.start",
            "status": 200,
            "headers": [
                (b"content-type", b"application/json"),
                (b"vary", b"X-Internal-Token, Origin"),
            ],
        }
    )

    message = send.await_args.args[0]
    assert (b"content-type", b"application/json") in message["headers"]
    assert (b"vary", b"X-Internal-Token, Origin") in message["headers"]


@pytest.mark.asyncio
async def test_denied_internal_websocket_closes_without_sending_http_response():
    """Denied WebSocket scopes must emit websocket.close, not HTTP JSON."""
    app = AsyncMock()
    sent: list[dict] = []

    async def send(message: dict) -> None:
        sent.append(message)

    middleware = InternalAccessMiddleware(app, internal_prefixes=["/internal"])
    await middleware(
        _scope(scope_type="websocket", path="/internal/ws"),
        AsyncMock(),
        send,
    )

    app.assert_not_awaited()
    assert sent == [{"type": "websocket.close", "code": 1008}]


# --- the whole request path ----------------------------------------------------

_DENIED = "Internal API access denied for %s at %s. No valid token provided."
_BY_ADDRESS = (
    "Internal API accessed via IP-only allowlist (no token). "
    "Migrate caller to header-token authentication. "
    "ip=%s path=%s method=%s"
)


async def _run(scope: dict, **options) -> tuple[list, list, list, object, object]:
    """One request: what the application got, what was sent, what was logged."""
    reached: list[tuple] = []
    sent: list[dict] = []

    async def app(scope, receive, send):
        reached.append((scope, receive, send))

    async def send(message):
        sent.append(message)

    receive = AsyncMock()
    middleware = InternalAccessMiddleware(app, **options)
    with captured_log_events(internal_access) as events:
        await middleware(scope, receive, send)
    logged = [(e["log_level"], e["event"], e["positional_args"]) for e in events]
    return reached, sent, logged, receive, send


_TOKEN = {"header_name": "X-Internal", "header_token": "secret"}
_BY_IP = {"allowed_ips": ["127.0.0.1"], "allow_ip_fallback": True}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "scope",
    [{"type": "lifespan"}, _scope(path="/public"), _scope(path="/internalx")],
    ids=["lifespan", "public", "look-alike"],
)
async def test_unguarded_traffic_is_passed_on_untouched(scope):
    reached, sent, logged, receive, send = await _run(
        scope, internal_prefixes=["/internal"]
    )

    assert reached == [(scope, receive, send)]
    assert (sent, logged) == ([], [])


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/internal", "/internal/", "/internal/a/b"])
async def test_a_prefix_guards_itself_and_everything_below(path):
    reached, sent, logged, _receive, _send = await _run(
        _scope(path=path), internal_prefixes=["/internal/"]
    )

    assert reached == []
    assert sent[0]["type"] == "http.response.start"
    assert sent[0]["status"] == 403
    assert sent[1]["body"] == b'{"detail":"Internal API access denied"}'
    assert logged == [("warning", _DENIED, ("127.0.0.1", path.rstrip("/")))]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path", [{}, {"path": ""}, {"path": None}, {"path": "/"}, {"path": "//"}]
)
async def test_a_request_without_a_path_counts_as_the_root(path):
    scope = {"type": "http", "headers": [], **path}

    reached, sent, logged, _receive, _send = await _run(scope, internal_prefixes=["/"])

    assert reached == []
    assert sent[0]["status"] == 403
    assert logged == [("warning", _DENIED, ("unknown", "/"))]


@pytest.mark.asyncio
async def test_a_request_without_headers_is_refused_not_broken():
    scope = {"type": "http", "path": "/internal", "client": ("10.0.0.1", 1)}

    reached, sent, _logged, _receive, _send = await _run(
        scope, internal_prefixes=["/internal"], **_TOKEN
    )

    assert reached == []
    assert sent[0]["status"] == 403


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["http", "websocket"])
async def test_the_token_opens_the_route_and_marks_the_response(kind):
    scope = _scope(scope_type=kind, headers=[(b"x-internal", b"secret")])

    reached, sent, logged, receive, send = await _run(
        scope, internal_prefixes=["/internal"], **_TOKEN
    )

    [(got_scope, got_receive, got_send)] = reached
    assert got_scope is scope
    assert got_receive is receive
    assert got_send is not send
    assert logged == []
    await got_send({"type": "http.response.start", "status": 204})
    assert sent == [
        {
            "type": "http.response.start",
            "status": 204,
            "headers": [(b"vary", b"X-Internal")],
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(("method", "shown"), [({"method": "PUT"}, "PUT"), ({}, "")])
async def test_an_allowed_address_is_let_in_and_reported(method, shown):
    scope = {"type": "http", "path": "/internal", "client": ("127.0.0.1", 1), **method}

    reached, sent, logged, receive, send = await _run(
        scope, internal_prefixes=["/internal"], **_BY_IP
    )

    assert reached == [(scope, receive, send)]
    assert sent == []
    assert logged == [("warning", _BY_ADDRESS, ("127.0.0.1", "/internal", shown))]


@pytest.mark.asyncio
async def test_a_refused_websocket_is_closed_and_reported():
    reached, sent, logged, _receive, _send = await _run(
        _scope(scope_type="websocket"), internal_prefixes=["/internal"]
    )

    assert reached == []
    assert sent == [{"type": "websocket.close", "code": 1008}]
    assert logged == [("warning", _DENIED, ("127.0.0.1", "/internal/test"))]
