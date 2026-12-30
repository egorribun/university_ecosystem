"""Behaviour tests for InternalAccessMiddleware path normalization and denials."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import pytest
from starlette.datastructures import Headers

from app.core import internal_access
from app.core.internal_access import ROOM_JOIN_CALLBACK_PATH, InternalAccessMiddleware
from tests.helpers.log_events import captured_log_events

if TYPE_CHECKING:
    from collections.abc import Sequence

    from starlette.types import Message, Receive, Scope, Send

_DENIED_EVENT = "Internal API access denied for %s at %s. No valid token provided."
_DENIED_BODY = {"detail": "Internal API access denied"}
_CLIENT_HOST = "127.0.0.1"
_CLIENT = (_CLIENT_HOST, 12345)


def _http_scope(path: str) -> Scope:
    return {
        "type": "http",
        "method": "GET",
        "path": path,
        "headers": [],
        "client": _CLIENT,
    }


async def _run_middleware(
    scope: Scope,
    *,
    internal_prefixes: Sequence[str],
) -> tuple[
    list[tuple[Scope, Receive, Send]],
    list[Message],
    list[tuple[object, object, object]],
    Receive,
    Send,
]:
    reached: list[tuple[Scope, Receive, Send]] = []
    sent: list[Message] = []

    async def app(app_scope: Scope, app_receive: Receive, app_send: Send) -> None:
        reached.append((app_scope, app_receive, app_send))

    async def receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: Message) -> None:
        sent.append(message)

    middleware = InternalAccessMiddleware(
        app,
        internal_prefixes=internal_prefixes,
        allow_ip_fallback=False,
    )
    with captured_log_events(internal_access) as events:
        await middleware(scope, receive, send)
    logged: list[tuple[object, object, object]] = [
        (event["log_level"], event["event"], event["positional_args"])
        for event in events
    ]
    return reached, sent, logged, receive, send


def _assert_denied_http_response(
    sent: Sequence[Message],
    *,
    status_code: int,
    www_authenticate: str | None,
) -> None:
    assert len(sent) == 2
    start_msg, body_msg = sent
    assert start_msg["type"] == "http.response.start"
    assert start_msg["status"] == status_code
    headers = Headers(raw=start_msg["headers"])
    assert headers.get("content-type") == "application/json"
    if www_authenticate is None:
        assert "www-authenticate" not in headers
    else:
        assert headers.get("www-authenticate") == www_authenticate
    assert body_msg["type"] == "http.response.body"
    assert json.loads(body_msg["body"].decode("utf-8")) == _DENIED_BODY


@pytest.mark.asyncio
async def test_trailing_slash_normalization_does_not_strip_other_characters() -> None:
    scope = _http_scope("/api/v1/internalX/")

    reached, sent, logged, receive, send = await _run_middleware(
        scope,
        internal_prefixes=("/api/v1/internal",),
    )

    assert reached == [(scope, receive, send)]
    assert sent == []
    assert logged == []


@pytest.mark.asyncio
async def test_internal_prefix_with_trailing_slash_is_denied_with_403() -> None:
    reached, sent, logged, _receive, _send = await _run_middleware(
        _http_scope("/api/v1/internal/"),
        internal_prefixes=("/api/v1/internal",),
    )

    assert reached == []
    _assert_denied_http_response(sent, status_code=403, www_authenticate=None)
    assert logged == [("warning", _DENIED_EVENT, ("127.0.0.1", "/api/v1/internal"))]


@pytest.mark.asyncio
async def test_prefix_ending_with_letter_keeps_letter_when_slash_is_stripped() -> None:
    reached, sent, logged, _receive, _send = await _run_middleware(
        _http_scope("/api/v1/internal/nodeX/"),
        internal_prefixes=("/api/v1/internal/nodeX",),
    )

    assert reached == []
    _assert_denied_http_response(sent, status_code=403, www_authenticate=None)
    assert logged == [
        ("warning", _DENIED_EVENT, ("127.0.0.1", "/api/v1/internal/nodeX"))
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path_entry",
    [
        pytest.param({"path": ""}, id="empty-path"),
        pytest.param({}, id="missing-path"),
    ],
)
async def test_empty_or_missing_path_normalizes_to_root_and_is_guarded(
    path_entry: dict[str, str],
) -> None:
    scope: Scope = {
        "type": "http",
        "method": "GET",
        "headers": [],
        "client": _CLIENT,
        **path_entry,
    }

    reached, sent, logged, _receive, _send = await _run_middleware(
        scope,
        internal_prefixes=("/",),
    )

    assert reached == []
    _assert_denied_http_response(sent, status_code=403, www_authenticate=None)
    assert logged == [("warning", _DENIED_EVENT, ("127.0.0.1", "/"))]


@pytest.mark.asyncio
async def test_denied_callback_request_returns_401_with_www_authenticate() -> None:
    reached, sent, logged, _receive, _send = await _run_middleware(
        _http_scope(ROOM_JOIN_CALLBACK_PATH),
        internal_prefixes=(ROOM_JOIN_CALLBACK_PATH,),
    )

    assert reached == []
    _assert_denied_http_response(
        sent,
        status_code=401,
        www_authenticate="InternalToken",
    )
    assert logged == [
        ("warning", _DENIED_EVENT, ("127.0.0.1", "/api/v1/chat/check-participant"))
    ]


@pytest.mark.asyncio
async def test_denied_non_callback_request_returns_403_without_www_authenticate() -> (
    None
):
    reached, sent, logged, _receive, _send = await _run_middleware(
        _http_scope("/api/v1/admin/dlq"),
        internal_prefixes=("/api/v1/admin/dlq",),
    )

    assert reached == []
    _assert_denied_http_response(sent, status_code=403, www_authenticate=None)
    assert logged == [("warning", _DENIED_EVENT, ("127.0.0.1", "/api/v1/admin/dlq"))]


@pytest.mark.asyncio
async def test_denied_trailing_slash_callback_returns_401_with_www_authenticate() -> (
    None
):
    reached, sent, logged, _receive, _send = await _run_middleware(
        _http_scope(f"{ROOM_JOIN_CALLBACK_PATH}/"),
        internal_prefixes=(ROOM_JOIN_CALLBACK_PATH,),
    )

    assert reached == []
    _assert_denied_http_response(
        sent,
        status_code=401,
        www_authenticate="InternalToken",
    )
    assert logged == [
        ("warning", _DENIED_EVENT, ("127.0.0.1", "/api/v1/chat/check-participant"))
    ]
