"""Closure tests for content-size dispatch and replay edge paths."""

from __future__ import annotations

import asyncio
import tempfile
from unittest.mock import AsyncMock, patch

import pytest
from starlette.requests import Request

from app.core.middleware.content_size import ContentSizeLimitMiddleware


def _request(
    *, headers: list[tuple[bytes, bytes]] | None = None, method: str = "POST"
) -> Request:
    scope = {
        "type": "http",
        "method": method,
        "path": "/upload",
        "query_string": b"",
        "headers": headers or [],
        "scheme": "http",
        "server": ("testserver", 80),
        "client": ("testclient", 50000),
    }

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(scope, receive=receive)


@pytest.mark.asyncio
async def test_dispatch_reads_chunked_body_and_replays_to_app():
    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=100)
    request = _request()
    chunks = iter([b"small-body", b""])

    async def receive():
        return {"type": "http.request", "body": next(chunks), "more_body": False}

    request = Request(request.scope, receive=receive)

    await middleware._dispatch(request, AsyncMock())

    app.assert_awaited_once()
    replayed_request = Request(app.await_args.args[0], receive=app.await_args.args[1])
    assert await replayed_request.body() == b"small-body"


@pytest.mark.asyncio
async def test_read_replay_uses_ram_buffer_without_tempfile():
    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=100)
    request = _request()
    chunks = iter([b"12345", b""])

    async def receive():
        return {"type": "http.request", "body": next(chunks), "more_body": False}

    request = Request(request.scope, receive=receive)
    replay, rejected = await middleware._read_and_replay_body(request, AsyncMock())

    assert rejected is False
    assert replay is not None
    assert await replay.body() == b"12345"


@pytest.mark.asyncio
async def test_read_replay_fast_content_length_builds_replay_request():
    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=100)
    request = _request(headers=[(b"content-length", b"5")])
    chunks = iter([b"12345", b""])

    async def receive():
        return {"type": "http.request", "body": next(chunks), "more_body": False}

    request = Request(request.scope, receive=receive)
    replay, rejected = await middleware._read_and_replay_body(request, AsyncMock())

    assert rejected is False
    assert replay is not None
    assert await replay.body() == b"12345"


@pytest.mark.asyncio
async def test_read_replay_rejects_before_tempfile_is_created():
    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=10)
    request = _request()
    chunks = iter([b"12345", b"678901"])
    send = AsyncMock()

    async def receive():
        return {"type": "http.request", "body": next(chunks), "more_body": True}

    request = Request(request.scope, receive=receive)
    with patch.object(ContentSizeLimitMiddleware, "_MEM_BUFFER_THRESHOLD", 20):
        replay, rejected = await middleware._read_and_replay_body(request, send)

    assert replay is None
    assert rejected is True
    assert send.await_count >= 2


@pytest.mark.asyncio
async def test_dispatch_stops_after_chunked_payload_rejection():
    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=4)
    request = _request()

    async def receive():
        return {"type": "http.request", "body": b"too-large", "more_body": False}

    request = Request(request.scope, receive=receive)
    await middleware._dispatch(request, AsyncMock())

    app.assert_not_awaited()


@pytest.mark.asyncio
async def test_dispatch_keeps_original_request_when_replay_builder_returns_none():
    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=100)
    request = _request()

    with patch.object(
        middleware,
        "_read_and_replay_body",
        new=AsyncMock(return_value=(None, False)),
    ):
        await middleware._dispatch(request, AsyncMock())

    app.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["ram", "spill", "declared"])
async def test_replay_delivers_body_once_then_original_disconnect(path, monkeypatch):
    payload = b"replayed-body"
    headers = (
        [(b"content-length", str(len(payload)).encode())] if path == "declared" else []
    )
    request = _request(headers=headers)
    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=100)
    if path == "spill":
        monkeypatch.setattr(middleware, "_MEM_BUFFER_THRESHOLD", 1)
    messages = iter(
        [
            {"type": "http.request", "body": payload, "more_body": False},
            {"type": "http.disconnect"},
        ]
    )

    async def receive():
        return next(messages)

    request = Request(request.scope, receive=receive)
    replay, rejected = await middleware._read_and_replay_body(request, AsyncMock())
    assert not rejected
    assert replay is not None
    assert await replay.receive() == {
        "type": "http.request",
        "body": payload,
        "more_body": False,
    }
    assert await replay.receive() == {"type": "http.disconnect"}


@pytest.mark.asyncio
async def test_replay_preserves_starlette_consumed_request_disconnect():
    from starlette.middleware.base import _CachedRequest

    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=100)
    request = _request()
    messages = iter(
        [
            {"type": "http.request", "body": b"body", "more_body": False},
            {"type": "http.disconnect"},
        ]
    )

    async def receive():
        return next(messages)

    replay, rejected = await middleware._read_and_replay_body(
        Request(request.scope, receive=receive), AsyncMock()
    )
    assert not rejected
    assert replay is not None
    downstream = _CachedRequest(replay.scope, replay.receive)
    assert (await downstream.wrapped_receive())["body"] == b"body"
    assert await downstream.wrapped_receive() == {"type": "http.disconnect"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure", [RuntimeError("receive failed"), asyncio.CancelledError()]
)
async def test_replay_preserves_original_receive_failure(failure):
    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=100)
    request = _request()
    consumed = False

    async def receive():
        nonlocal consumed
        if not consumed:
            consumed = True
            return {"type": "http.request", "body": b"body", "more_body": False}
        raise failure

    replay, rejected = await middleware._read_and_replay_body(
        Request(request.scope, receive=receive), AsyncMock()
    )
    assert not rejected
    assert replay is not None
    assert (await replay.receive())["body"] == b"body"
    with pytest.raises(type(failure)) as caught:
        await replay.receive()
    assert caught.value is failure


@pytest.mark.asyncio
async def test_dispatch_rejects_negative_content_length_with_400():
    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=100)
    request = _request(headers=[(b"content-length", b"-1")])
    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    await middleware._dispatch(request, send)

    app.assert_not_awaited()
    assert sent[0]["status"] == 400


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "headers",
    [
        [(b"content-length", b"5"), (b"content-length", b"5")],
        [(b"content-length", b"5"), (b"transfer-encoding", b"chunked")],
        [(b"content-length", b"\n5")],
        [(b"content-length", b"+5")],
    ],
    ids=["duplicate-cl", "cl-and-te", "newline-cl", "plus-cl"],
)
async def test_dispatch_rejects_ambiguous_or_malformed_content_length_with_400(headers):
    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=100)
    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    await middleware._dispatch(_request(headers=headers), send)

    app.assert_not_awaited()
    assert sent[0]["status"] == 400


@pytest.mark.asyncio
async def test_dispatch_accepts_content_length_with_spaces_tabs_and_exact_limit():
    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=5)
    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    await middleware._dispatch(
        _request(headers=[(b"content-length", b" \t5 \t")]), send
    )

    app.assert_awaited_once()
    assert sent == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("limit", "expected_detail"),
    [
        (1024 * 1024, "Payload Too Large (max 1 MB)"),
        (1500, "Payload Too Large (max 2 KB)"),
    ],
)
async def test_dispatch_reports_payload_too_large_in_mb_or_kb(limit, expected_detail):
    import json

    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=limit)
    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    await middleware._dispatch(
        _request(headers=[(b"content-length", str(limit + 1).encode())]), send
    )

    app.assert_not_awaited()
    assert sent[0]["status"] == 413
    assert json.loads(sent[1]["body"])["detail"] == expected_detail


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE", "post"])
async def test_call_streams_and_enforces_exact_limit_for_body_methods(method):
    received_bodies: list[bytes] = []

    async def app(scope, receive, send):
        body = await Request(scope, receive=receive).body()
        received_bodies.append(body)

    middleware = ContentSizeLimitMiddleware(app, max_bytes=10)
    ok_request = _request(method=method)
    ok_chunks = iter(
        [
            {"type": "http.request", "body": b"xxxxx", "more_body": True},
            {"type": "http.request", "body": b"xxxxx", "more_body": False},
        ]
    )

    async def ok_receive():
        return next(ok_chunks)

    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    await middleware(ok_request.scope, ok_receive, send)
    assert received_bodies == [b"xxxxxxxxxx"]
    assert sent == []

    over_request = _request(method=method)

    async def over_receive():
        return {"type": "http.request", "body": b"x" * 11, "more_body": False}

    await middleware(over_request.scope, over_receive, send)
    assert received_bodies == [b"xxxxxxxxxx"]
    assert sent[0]["status"] == 413


@pytest.mark.asyncio
async def test_call_skips_body_read_for_plain_get_and_enforces_chunked_get():
    received_bodies: list[bytes] = []

    async def app(scope, receive, send):
        received_bodies.append(await Request(scope, receive=receive).body())

    middleware = ContentSizeLimitMiddleware(app, max_bytes=10)
    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    plain_get = _request(method="GET")

    async def plain_receive():
        return {"type": "http.request", "body": b"x" * 20, "more_body": False}

    await middleware(plain_get.scope, plain_receive, send)
    assert received_bodies == [b"x" * 20]
    assert sent == []

    chunked_ok = _request(method="GET", headers=[(b"transfer-encoding", b"chunked")])

    async def ok_receive():
        return {"type": "http.request", "body": b"a" * 10, "more_body": False}

    await middleware(chunked_ok.scope, ok_receive, send)
    assert received_bodies[-1] == b"a" * 10
    assert sent == []

    chunked_over = _request(method="GET", headers=[(b"transfer-encoding", b"chunked")])

    async def over_receive():
        return {"type": "http.request", "body": b"a" * 11, "more_body": False}

    await middleware(chunked_over.scope, over_receive, send)
    assert len(received_bodies) == 2
    assert sent[0]["status"] == 413


@pytest.mark.asyncio
async def test_dispatch_enforces_json_limit_on_streamed_body():
    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=64, max_json_bytes=16)
    request = _request(headers=[(b"content-type", b"application/json")])

    async def receive():
        return {"type": "http.request", "body": b"x" * 20, "more_body": False}

    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    await middleware._dispatch(Request(request.scope, receive=receive), send)

    app.assert_not_awaited()
    assert sent[0]["status"] == 413


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content_type", "size", "max_bytes", "max_json_bytes", "allowed"),
    [
        (b"multipart/form-data; boundary=x; charset=utf-8", 32, 64, 16, True),
        (b"  Multipart/Form-Data  ; boundary=x", 32, 64, 16, True),
        (b"application/json; charset=utf-8", 20, 64, 16, False),
        (None, 20, 64, 16, False),
        (b"application/json", 32, 64, None, True),
        (b"multipart/form-data; boundary=x", 65, 64, 128, False),
    ],
)
async def test_dispatch_selects_limit_by_media_type(
    content_type, size, max_bytes, max_json_bytes, allowed
):
    app = AsyncMock()
    middleware = ContentSizeLimitMiddleware(
        app, max_bytes=max_bytes, max_json_bytes=max_json_bytes
    )
    headers = [(b"content-length", str(size).encode())]
    if content_type is not None:
        headers.append((b"content-type", content_type))
    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    await middleware._dispatch(_request(headers=headers), send)

    if allowed:
        app.assert_awaited_once()
        assert sent == []
    else:
        app.assert_not_awaited()
        assert sent[0]["status"] == 413


def _record_spooled_files(monkeypatch):
    """Return the spooled files the middleware opens and those it moves to disk."""
    created: list[tempfile.SpooledTemporaryFile[bytes]] = []
    rolled: list[tempfile.SpooledTemporaryFile[bytes]] = []

    class RecordingFile(tempfile.SpooledTemporaryFile):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            created.append(self)

        def rollover(self):
            rolled.append(self)
            super().rollover()

    monkeypatch.setattr(tempfile, "SpooledTemporaryFile", RecordingFile)
    return created, rolled


@pytest.mark.asyncio
async def test_read_and_replay_keeps_exact_threshold_body_in_ram(monkeypatch):
    created, _rolled = _record_spooled_files(monkeypatch)
    monkeypatch.setattr(ContentSizeLimitMiddleware, "_MEM_BUFFER_THRESHOLD", 10)
    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=20)
    chunks = iter(
        [
            {"type": "http.request", "body": b"12345", "more_body": True},
            {"type": "http.request", "body": b"67890", "more_body": False},
        ]
    )

    async def receive():
        return next(chunks)

    replay, rejected = await middleware._read_and_replay_body(
        Request(_request().scope, receive=receive), AsyncMock()
    )

    assert rejected is False
    assert replay is not None
    assert await replay.body() == b"1234567890"
    assert created == []


@pytest.mark.asyncio
async def test_read_and_replay_rolls_over_to_disk_above_threshold_and_closes_it(
    monkeypatch,
):
    created, rolled = _record_spooled_files(monkeypatch)
    monkeypatch.setattr(ContentSizeLimitMiddleware, "_MEM_BUFFER_THRESHOLD", 10)
    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=30)
    on_disk_mid_stream: list[bool] = []
    messages = [
        {"type": "http.request", "body": b"a" * 8, "more_body": True},
        {"type": "http.request", "body": b"b" * 5, "more_body": True},
        {"type": "http.request", "body": b"c" * 4, "more_body": False},
    ]
    index = 0

    async def receive():
        nonlocal index
        if index == 2:
            on_disk_mid_stream.append(bool(rolled) and not rolled[0].closed)
        message = messages[index]
        index += 1
        return message

    replay, rejected = await middleware._read_and_replay_body(
        Request(_request().scope, receive=receive), AsyncMock()
    )

    assert on_disk_mid_stream == [True]
    assert rejected is False
    assert replay is not None
    assert await replay.body() == b"a" * 8 + b"b" * 5 + b"c" * 4
    assert rolled == created
    assert created[0].closed


@pytest.mark.asyncio
async def test_read_and_replay_closes_the_spilled_file_on_overflow(monkeypatch):
    created, rolled = _record_spooled_files(monkeypatch)
    monkeypatch.setattr(ContentSizeLimitMiddleware, "_MEM_BUFFER_THRESHOLD", 10)
    middleware = ContentSizeLimitMiddleware(AsyncMock(), max_bytes=15)
    chunks = iter(
        [
            {"type": "http.request", "body": b"a" * 12, "more_body": True},
            {"type": "http.request", "body": b"b" * 5, "more_body": False},
        ]
    )

    async def receive():
        return next(chunks)

    sent: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    replay, rejected = await middleware._read_and_replay_body(
        Request(_request().scope, receive=receive), send
    )

    assert rejected is True
    assert replay is None
    assert sent[0]["status"] == 413
    assert len(created) == 1
    assert rolled == created
    assert created[0].closed
