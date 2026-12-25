"""Behavioural tests for request ID middleware propagation and diagnostics."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from uuid import UUID

import pytest
import structlog

import app.core.middleware.request_id as request_id_module
from app.core import observability
from app.core.logging import bind_context
from app.core.middleware.request_id import RequestIDMiddleware, request_id_ctx
from app.core.request_failure_diagnostic import (
    log_request_failure as real_log_request_failure,
)

Scope = dict[str, object]


async def _empty_receive() -> dict[str, object]:
    return {"type": "http.request", "body": b"", "more_body": False}


@pytest.fixture(autouse=True)
def _clean_request_context() -> Iterator[None]:
    structlog.contextvars.clear_contextvars()
    try:
        yield
    finally:
        structlog.contextvars.clear_contextvars()


async def test_non_http_scope_is_forwarded_without_context_changes() -> None:
    forwarded: list[tuple[Scope, object, object]] = []

    async def _inner(scope: Scope, receive: object, send: object) -> None:
        forwarded.append((scope, receive, send))

    async def _send(message: dict[str, object]) -> None:
        pass

    scope: Scope = {"type": "websocket", "path": "/ws"}
    await RequestIDMiddleware(_inner)(scope, _empty_receive, _send)

    assert forwarded == [(scope, _empty_receive, _send)]
    assert "state" not in scope
    assert request_id_ctx.get() == ""
    assert observability.get_request_id() is None


async def test_incoming_header_is_sanitized_truncated_propagated_and_cleared() -> None:
    observed: dict[str, object] = {}
    sent: list[dict[str, object]] = []

    async def _inner(scope: Scope, receive: object, send: object) -> None:
        state = scope.get("state")
        if not isinstance(state, dict):
            raise AssertionError("scope state must be created")
        observed["state_request_id"] = state["request_id"]
        observed["ctx_request_id"] = request_id_ctx.get()
        token = request_id_ctx.set("")
        try:
            observed["obs_request_id"] = observability.get_request_id()
        finally:
            request_id_ctx.reset(token)
        observed["obs_trace_id"] = observability.get_trace_id()
        observed["bound_context"] = dict(structlog.contextvars.get_contextvars())
        bind_context(user_id="u-9")
        if not callable(send):
            raise AssertionError("send must be callable")
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/plain")],
            }
        )
        await send({"type": "http.response.body", "body": b"ok"})

    async def _send(message: dict[str, object]) -> None:
        sent.append(message)

    scope: Scope = {
        "type": "http",
        "method": "GET",
        "path": "/items",
        "query_string": b"",
        "headers": [(b"x-request-id", b"client_ID-1!@#\xe9\r\n" + b"a" * 80)],
    }
    await RequestIDMiddleware(_inner)(scope, _empty_receive, _send)

    expected_id = "client_ID-1" + "a" * 53
    assert len(expected_id) == 64
    assert observed == {
        "state_request_id": expected_id,
        "ctx_request_id": expected_id,
        "obs_request_id": expected_id,
        "obs_trace_id": expected_id,
        "bound_context": {"request_id": expected_id},
    }
    assert sent == [
        {
            "type": "http.response.start",
            "status": 200,
            "headers": [
                (b"content-type", b"text/plain"),
                (b"x-request-id", expected_id.encode("ascii")),
            ],
        },
        {"type": "http.response.body", "body": b"ok"},
    ]
    assert request_id_ctx.get() == ""
    assert observability.get_request_id() is None
    assert observability.get_trace_id() is None
    assert structlog.contextvars.get_contextvars() == {}


async def test_existing_state_is_preserved_and_missing_response_headers_created() -> (
    None
):
    sent: list[dict[str, object]] = []

    async def _inner(scope: Scope, receive: object, send: object) -> None:
        if not callable(send):
            raise AssertionError("send must be callable")
        await send({"type": "http.response.start", "status": 204})

    async def _send(message: dict[str, object]) -> None:
        sent.append(message)

    scope: Scope = {
        "type": "http",
        "method": "GET",
        "path": "/health",
        "query_string": b"",
        "headers": [(b"x-request-id", b"trace-7")],
        "state": {"keep": 1},
    }
    await RequestIDMiddleware(_inner)(scope, _empty_receive, _send)

    assert scope["state"] == {"keep": 1, "request_id": "trace-7"}
    assert sent == [
        {
            "type": "http.response.start",
            "status": 204,
            "headers": [(b"x-request-id", b"trace-7")],
        }
    ]


@pytest.mark.parametrize("headers", [[], [(b"x-request-id", b"!!!\r\n")]])
async def test_missing_or_unsafe_header_generates_uuid4(
    headers: list[tuple[bytes, bytes]],
) -> None:
    sent: list[dict[str, object]] = []

    async def _inner(scope: Scope, receive: object, send: object) -> None:
        if not callable(send):
            raise AssertionError("send must be callable")
        await send({"type": "http.response.start", "status": 200, "headers": []})

    async def _send(message: dict[str, object]) -> None:
        sent.append(message)

    scope: Scope = {
        "type": "http",
        "method": "GET",
        "path": "/",
        "query_string": b"",
        "headers": headers,
    }
    await RequestIDMiddleware(_inner)(scope, _empty_receive, _send)

    response_headers = sent[0]["headers"]
    if not isinstance(response_headers, list):
        raise AssertionError("response headers must be a list")
    raw_value = dict(response_headers)[b"x-request-id"]
    assigned = raw_value.decode("ascii")
    assert UUID(assigned).version == 4
    state = scope.get("state")
    assert isinstance(state, dict)
    assert state["request_id"] == assigned


async def test_request_completes_when_contextvar_cleaner_is_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent: list[dict[str, object]] = []

    async def _inner(scope: Scope, receive: object, send: object) -> None:
        if not callable(send):
            raise AssertionError("send must be callable")
        await send({"type": "http.response.start", "status": 200, "headers": []})

    async def _send(message: dict[str, object]) -> None:
        sent.append(message)

    monkeypatch.setattr(request_id_module, "clear_contextvars", None)
    scope: Scope = {
        "type": "http",
        "method": "GET",
        "path": "/",
        "query_string": b"",
        "headers": [(b"x-request-id", b"safe-1")],
    }
    await RequestIDMiddleware(_inner)(scope, _empty_receive, _send)

    assert sent[0]["headers"] == [(b"x-request-id", b"safe-1")]


async def test_exception_is_recorded_with_assigned_id_and_reraised(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorded: list[tuple[Exception, str]] = []
    boom = RuntimeError("downstream boom")

    def _spy(error: Exception, request_id: str) -> None:
        recorded.append((error, request_id))
        real_log_request_failure(error, request_id)

    monkeypatch.setattr(request_id_module, "log_request_failure", _spy)

    async def _failing_app(scope: Scope, receive: object, send: object) -> None:
        raise boom

    async def _send(message: dict[str, object]) -> None:
        pass

    scope: Scope = {
        "type": "http",
        "method": "GET",
        "path": "/boom",
        "query_string": b"",
        "headers": [(b"x-request-id", b"fail-req-9")],
    }
    with pytest.raises(RuntimeError) as caught:
        await RequestIDMiddleware(_failing_app)(scope, _empty_receive, _send)

    assert caught.value is boom
    assert recorded == [(boom, "fail-req-9")]
    assert request_id_ctx.get() == ""
    assert observability.get_request_id() is None
    assert observability.get_trace_id() is None
    assert structlog.contextvars.get_contextvars() == {}


async def test_cancellation_is_not_recorded_as_request_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorded: list[tuple[Exception, str]] = []

    def _spy(error: Exception, request_id: str) -> None:
        recorded.append((error, request_id))
        real_log_request_failure(error, request_id)

    monkeypatch.setattr(request_id_module, "log_request_failure", _spy)

    async def _cancelled_app(scope: Scope, receive: object, send: object) -> None:
        raise asyncio.CancelledError()

    async def _send(message: dict[str, object]) -> None:
        pass

    scope: Scope = {
        "type": "http",
        "method": "GET",
        "path": "/cancel",
        "query_string": b"",
        "headers": [(b"x-request-id", b"cancel-req-1")],
    }
    with pytest.raises(asyncio.CancelledError):
        await RequestIDMiddleware(_cancelled_app)(scope, _empty_receive, _send)

    assert recorded == []
