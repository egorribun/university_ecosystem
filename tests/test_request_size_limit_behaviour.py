"""Behavioural tests for HTTP request body size limits and replay."""

from __future__ import annotations

import json
import tempfile
import uuid
from typing import IO

import pytest
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.middleware.content_size import ContentSizeLimitMiddleware


def _http_scope(
    *,
    method: str = "POST",
    path: str = "/upload",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> Scope:
    return {
        "type": "http",
        "method": method,
        "path": path,
        "query_string": b"",
        "headers": headers or [],
        "scheme": "http",
        "server": ("testserver", 80),
        "client": ("testclient", 50000),
    }


def _single_chunk_receive(payload: bytes) -> Receive:
    sent = False

    async def _receive() -> Message:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": payload, "more_body": False}
        return {"type": "http.disconnect"}

    return _receive


async def _run_request(
    middleware: ContentSizeLimitMiddleware,
    scope: Scope,
    receive: Receive,
) -> tuple[bool, list[Message], bytes]:
    called = False
    received_body = b""
    sent: list[Message] = []

    async def _send(message: Message) -> None:
        sent.append(message)

    app_callable = middleware.app
    if not isinstance(app_callable, _RecordingApp):
        raise AssertionError("middleware must use _RecordingApp")
    app_callable.called = False
    app_callable.body = b""
    app_callable.messages.clear()
    await middleware(scope, receive, _send)
    called = app_callable.called
    received_body = app_callable.body
    return called, sent, received_body


class _RecordingApp:
    """ASGI endpoint that captures received body bytes and returns 200."""

    def __init__(self) -> None:
        self.called = False
        self.body = b""
        self.messages: list[Message] = []
        self.forwarded_scope: Scope | None = None
        self.forwarded_receive: Receive | None = None
        self.forwarded_send: Send | None = None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        self.called = True
        self.forwarded_scope = scope
        self.forwarded_receive = receive
        self.forwarded_send = send
        if scope["type"] != "http":
            return
        chunks: list[bytes] = []
        while True:
            message = await receive()
            self.messages.append(message)
            if message["type"] == "http.disconnect":
                break
            chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                break
        self.body = b"".join(chunks)
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})


def _parse_problem(sent: list[Message]) -> tuple[int, dict[str, object]]:
    status = int(sent[0]["status"])
    raw_body = b"".join(
        msg.get("body", b"") for msg in sent if msg["type"] == "http.response.body"
    )
    payload = json.loads(raw_body.decode("utf-8"))
    if not isinstance(payload, dict):
        raise AssertionError("problem response body must be a JSON object")
    return status, payload


def _build_middleware(
    *,
    max_bytes: int = 100,
    max_json_bytes: int | None = None,
) -> tuple[ContentSizeLimitMiddleware, _RecordingApp]:
    app = _RecordingApp()
    middleware = ContentSizeLimitMiddleware(
        app,
        max_bytes=max_bytes,
        max_json_bytes=max_json_bytes,
    )
    return middleware, app


async def test_non_http_scope_is_forwarded_unchanged() -> None:
    app = _RecordingApp()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=1)
    scope: Scope = {"type": "websocket", "path": "/ws"}
    receive = _single_chunk_receive(b"ignored")
    sent: list[Message] = []

    async def _send(message: Message) -> None:
        sent.append(message)

    await middleware(scope, receive, _send)

    assert app.called is True
    assert app.forwarded_scope is scope
    assert app.forwarded_receive is receive
    assert app.forwarded_send is _send
    assert sent == []


@pytest.mark.parametrize(
    "headers",
    [
        [(b"content-length", b"5"), (b"content-length", b"5")],
        [(b"content-length", b"5"), (b"transfer-encoding", b"chunked")],
        [(b"content-length", b"-1")],
        [(b"content-length", b"abc")],
        [(b"content-length", b"")],
        [(b"content-length", b"\x0b5")],
        [(b"content-length", b"X5X")],
    ],
)
async def test_invalid_content_length_returns_english_400_problem(
    headers: list[tuple[bytes, bytes]],
) -> None:
    middleware, app = _build_middleware(max_bytes=100)
    scope = _http_scope(path="/api/items", headers=headers)

    called, sent, _ = await _run_request(
        middleware, scope, _single_chunk_receive(b"hello")
    )

    assert called is False
    assert app.called is False
    status, problem = _parse_problem(sent)
    assert status == 400
    assert problem["status"] == 400
    assert problem["title"] == "Bad Request"
    assert problem["detail"] == "Invalid Content-Length header"
    assert problem["instance"] == "/api/items"


async def test_invalid_content_length_returns_russian_400_problem() -> None:
    middleware, _ = _build_middleware(max_bytes=100)
    scope = _http_scope(
        path="/api/items",
        headers=[
            (b"content-length", b"bad"),
            (b"accept-language", b"ru"),
        ],
    )

    called, sent, _ = await _run_request(
        middleware, scope, _single_chunk_receive(b"hello")
    )

    assert called is False
    status, problem = _parse_problem(sent)
    assert status == 400
    assert problem["title"] == "Некорректный запрос"
    assert problem["detail"] == "Некорректный заголовок Content-Length"
    assert problem["instance"] == "/api/items"


async def test_valid_ows_padded_content_length_is_accepted() -> None:
    middleware, _ = _build_middleware(max_bytes=5)
    scope = _http_scope(headers=[(b"content-length", b" \t5\t ")])

    called, sent, body = await _run_request(
        middleware, scope, _single_chunk_receive(b"hello")
    )

    assert called is True
    assert sent[0]["status"] == 200
    assert body == b"hello"


async def test_content_length_exact_limit_passes_and_over_limit_returns_413_mb() -> (
    None
):
    limit = 2 * 1024 * 1024
    middleware, _ = _build_middleware(max_bytes=limit)

    ok_scope = _http_scope(
        path="/upload",
        headers=[(b"content-length", str(limit).encode("ascii"))],
    )
    ok_called, ok_sent, _ = await _run_request(
        middleware, ok_scope, _single_chunk_receive(b"")
    )
    assert ok_called is True
    assert ok_sent[0]["status"] == 200

    over_scope = _http_scope(
        path="/upload",
        headers=[(b"content-length", str(limit + 1).encode("ascii"))],
    )
    over_called, over_sent, _ = await _run_request(
        middleware, over_scope, _single_chunk_receive(b"")
    )
    assert over_called is False
    status, problem = _parse_problem(over_sent)
    assert status == 413
    assert problem["title"] == "Bad Request"
    assert problem["detail"] == "Payload Too Large (max 2 MB)"
    assert problem["instance"] == "/upload"

    ru_scope = _http_scope(
        path="/upload",
        headers=[
            (b"content-length", str(limit + 1).encode("ascii")),
            (b"accept-language", b"ru"),
        ],
    )
    ru_called, ru_sent, _ = await _run_request(
        middleware, ru_scope, _single_chunk_receive(b"")
    )
    assert ru_called is False
    ru_status, ru_problem = _parse_problem(ru_sent)
    assert ru_status == 413
    assert ru_problem["title"] == "Некорректный запрос"
    assert ru_problem["detail"] == "Размер запроса слишком велик (макс. 2 МБ)"


async def test_sub_mib_limit_rounds_up_to_kilobytes_in_413_problem() -> None:
    middleware, _ = _build_middleware(max_bytes=1025)
    en_scope = _http_scope(
        path="/upload",
        headers=[(b"content-length", b"1026")],
    )
    called, sent, _ = await _run_request(
        middleware, en_scope, _single_chunk_receive(b"")
    )
    assert called is False
    status, problem = _parse_problem(sent)
    assert status == 413
    assert problem["detail"] == "Payload Too Large (max 2 KB)"
    assert problem["instance"] == "/upload"

    ru_scope = _http_scope(
        path="/upload",
        headers=[
            (b"content-length", b"1026"),
            (b"accept-language", b"ru"),
        ],
    )
    ru_called, ru_sent, _ = await _run_request(
        middleware, ru_scope, _single_chunk_receive(b"")
    )
    assert ru_called is False
    _, ru_problem = _parse_problem(ru_sent)
    assert ru_problem["detail"] == "Размер запроса слишком велик (макс. 2 КБ)"


async def test_content_type_selects_multipart_or_json_limit_and_caps_json_limit() -> (
    None
):
    middleware, _ = _build_middleware(max_bytes=100, max_json_bytes=20)

    multipart_scope = _http_scope(
        headers=[
            (b"content-type", b"multipart/form-data;boundary=abc"),
            (b"content-length", b"50"),
        ]
    )
    mp_called, mp_sent, _ = await _run_request(
        middleware, multipart_scope, _single_chunk_receive(b"")
    )
    assert mp_called is True
    assert mp_sent[0]["status"] == 200

    json_ok_scope = _http_scope(
        headers=[
            (b"content-type", b"application/json"),
            (b"content-length", b"20"),
        ]
    )
    json_ok_called, json_ok_sent, _ = await _run_request(
        middleware, json_ok_scope, _single_chunk_receive(b"")
    )
    assert json_ok_called is True
    assert json_ok_sent[0]["status"] == 200

    json_over_scope = _http_scope(
        headers=[
            (b"content-type", b"application/json"),
            (b"content-length", b"21"),
        ]
    )
    json_over_called, json_over_sent, _ = await _run_request(
        middleware, json_over_scope, _single_chunk_receive(b"")
    )
    assert json_over_called is False
    assert _parse_problem(json_over_sent)[0] == 413

    no_type_ok_scope = _http_scope(headers=[(b"content-length", b"20")])
    nt_ok_called, nt_ok_sent, _ = await _run_request(
        middleware, no_type_ok_scope, _single_chunk_receive(b"")
    )
    assert nt_ok_called is True
    assert nt_ok_sent[0]["status"] == 200

    no_type_over_scope = _http_scope(headers=[(b"content-length", b"21")])
    nt_over_called, nt_over_sent, _ = await _run_request(
        middleware, no_type_over_scope, _single_chunk_receive(b"")
    )
    assert nt_over_called is False
    assert _parse_problem(nt_over_sent)[0] == 413

    capped_middleware, _ = _build_middleware(max_bytes=10, max_json_bytes=50)
    capped_scope = _http_scope(
        headers=[
            (b"content-type", b"application/json"),
            (b"content-length", b"11"),
        ]
    )
    capped_called, capped_sent, _ = await _run_request(
        capped_middleware, capped_scope, _single_chunk_receive(b"")
    )
    assert capped_called is False
    assert _parse_problem(capped_sent)[0] == 413


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
async def test_streaming_body_methods_enforce_exact_limit_and_replay_body(
    method: str,
) -> None:
    middleware, _ = _build_middleware(max_bytes=5)

    ok_scope = _http_scope(method=method)
    ok_called, ok_sent, ok_body = await _run_request(
        middleware, ok_scope, _single_chunk_receive(b"12345")
    )
    assert ok_called is True
    assert ok_sent[0]["status"] == 200
    assert ok_body == b"12345"

    over_scope = _http_scope(method=method)
    over_called, over_sent, _ = await _run_request(
        middleware, over_scope, _single_chunk_receive(b"123456")
    )
    assert over_called is False
    assert _parse_problem(over_sent)[0] == 413


async def test_get_with_transfer_encoding_streams_while_plain_get_bypasses_buffer() -> (
    None
):
    middleware, _ = _build_middleware(max_bytes=4)

    chunked_ok_scope = _http_scope(
        method="GET",
        headers=[(b"transfer-encoding", b"chunked")],
    )
    ok_called, ok_sent, ok_body = await _run_request(
        middleware, chunked_ok_scope, _single_chunk_receive(b"abcd")
    )
    assert ok_called is True
    assert ok_sent[0]["status"] == 200
    assert ok_body == b"abcd"

    chunked_over_scope = _http_scope(
        method="GET",
        headers=[(b"transfer-encoding", b"chunked")],
    )
    over_called, over_sent, _ = await _run_request(
        middleware, chunked_over_scope, _single_chunk_receive(b"abcde")
    )
    assert over_called is False
    assert _parse_problem(over_sent)[0] == 413

    plain_get_scope = _http_scope(method="GET")
    original_receive = _single_chunk_receive(b"bypass")
    app = _RecordingApp()
    plain_middleware = ContentSizeLimitMiddleware(app, max_bytes=4)
    sent: list[Message] = []

    async def _send(message: Message) -> None:
        sent.append(message)

    await plain_middleware(plain_get_scope, original_receive, _send)
    assert app.called is True
    assert app.forwarded_receive is original_receive


async def test_replayed_stream_returns_body_once_then_forwards_disconnect() -> None:
    app = _RecordingApp()
    middleware = ContentSizeLimitMiddleware(app, max_bytes=10)
    scope = _http_scope(method="POST")
    sent: list[Message] = []

    async def _send(message: Message) -> None:
        sent.append(message)

    await middleware(scope, _single_chunk_receive(b"hello"), _send)
    assert app.forwarded_receive is not None
    first_read = await app.forwarded_receive()
    assert first_read == {"type": "http.disconnect"}
    assert app.messages == [
        {"type": "http.request", "body": b"hello", "more_body": False}
    ]


async def test_large_streaming_body_spills_to_disk_and_closes_temp_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spilled_handles: list[IO[bytes]] = []
    real_temporary_file = tempfile.TemporaryFile

    def _recording_temporary_file(
        mode: str = "w+b",
        buffering: int = -1,
        encoding: str | None = None,
        newline: str | None = None,
        suffix: str | None = None,
        prefix: str | None = None,
        dir: str | None = None,
        *,
        errors: str | None = None,
    ) -> IO[bytes]:
        handle = real_temporary_file(
            mode=mode,
            buffering=buffering,
            encoding=encoding,
            newline=newline,
            suffix=suffix,
            prefix=prefix,
            dir=dir,
            errors=errors,
        )
        spilled_handles.append(handle)
        return handle

    monkeypatch.setattr(tempfile, "TemporaryFile", _recording_temporary_file)
    first_chunk = b"a" * (512 * 1024)
    second_chunk = b"b" * 64
    third_chunk = b"c" * 32
    expected = first_chunk + second_chunk + third_chunk

    step = 0
    spilled_counts: list[int] = []

    async def _receive() -> Message:
        nonlocal step
        step += 1
        if step == 1:
            return {"type": "http.request", "body": first_chunk, "more_body": True}
        if step == 2:
            return {"type": "http.request", "body": second_chunk, "more_body": True}
        if step == 3:
            spilled_counts.append(len(spilled_handles))
            return {"type": "http.request", "body": third_chunk, "more_body": False}
        return {"type": "http.disconnect"}

    middleware, _ = _build_middleware(max_bytes=1024 * 1024)
    called, sent, body = await _run_request(middleware, _http_scope(), _receive)

    assert called is True
    assert sent[0]["status"] == 200
    assert body == expected
    assert spilled_counts == [1]
    assert len(spilled_handles) == 1
    assert spilled_handles[0].closed is True


async def test_stream_error_after_disk_spill_closes_temp_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spilled_handles: list[IO[bytes]] = []
    real_temporary_file = tempfile.TemporaryFile

    def _recording_temporary_file(
        mode: str = "w+b",
        buffering: int = -1,
        encoding: str | None = None,
        newline: str | None = None,
        suffix: str | None = None,
        prefix: str | None = None,
        dir: str | None = None,
        *,
        errors: str | None = None,
    ) -> IO[bytes]:
        handle = real_temporary_file(
            mode=mode,
            buffering=buffering,
            encoding=encoding,
            newline=newline,
            suffix=suffix,
            prefix=prefix,
            dir=dir,
            errors=errors,
        )
        spilled_handles.append(handle)
        return handle

    monkeypatch.setattr(tempfile, "TemporaryFile", _recording_temporary_file)
    step = 0

    async def _receive() -> Message:
        nonlocal step
        step += 1
        if step == 1:
            return {
                "type": "http.request",
                "body": b"x" * (512 * 1024 + 16),
                "more_body": True,
            }
        raise RuntimeError("stream interrupted")

    middleware, app = _build_middleware(max_bytes=1024 * 1024)
    with pytest.raises(RuntimeError, match="stream interrupted"):
        await _run_request(middleware, _http_scope(), _receive)

    assert app.called is False
    assert len(spilled_handles) == 1
    assert spilled_handles[0].closed is True


class _CountingTempFile:
    """Thin proxy over a real TemporaryFile recording explicit close calls."""

    def __init__(self, inner: IO[bytes]) -> None:
        self._inner = inner
        self.close_calls = 0

    @property
    def closed(self) -> bool:
        return self._inner.closed

    def close(self) -> None:
        self.close_calls += 1
        self._inner.close()

    def write(self, data: bytes) -> int:
        return self._inner.write(data)

    def seek(self, offset: int, whence: int = 0) -> int:
        return self._inner.seek(offset, whence)

    def read(self, size: int = -1) -> bytes:
        return self._inner.read(size)


async def test_overflow_after_disk_spill_returns_413_and_closes_temp_file_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spilled_handles: list[_CountingTempFile] = []
    real_temporary_file = tempfile.TemporaryFile

    def _recording_temporary_file(
        mode: str = "w+b",
        buffering: int = -1,
        encoding: str | None = None,
        newline: str | None = None,
        suffix: str | None = None,
        prefix: str | None = None,
        dir: str | None = None,
        *,
        errors: str | None = None,
    ) -> _CountingTempFile:
        inner = real_temporary_file(
            mode=mode,
            buffering=buffering,
            encoding=encoding,
            newline=newline,
            suffix=suffix,
            prefix=prefix,
            dir=dir,
            errors=errors,
        )
        handle = _CountingTempFile(inner)
        spilled_handles.append(handle)
        return handle

    monkeypatch.setattr(tempfile, "TemporaryFile", _recording_temporary_file)
    step = 0

    async def _receive() -> Message:
        nonlocal step
        step += 1
        if step == 1:
            return {
                "type": "http.request",
                "body": b"a" * (512 * 1024 + 16),
                "more_body": True,
            }
        if step == 2:
            return {
                "type": "http.request",
                "body": b"b" * 64,
                "more_body": False,
            }
        return {"type": "http.disconnect"}

    middleware, app = _build_middleware(max_bytes=512 * 1024 + 64)
    called, sent, _ = await _run_request(middleware, _http_scope(), _receive)

    assert called is False
    assert app.called is False
    status, problem = _parse_problem(sent)
    assert status == 413
    assert problem["detail"] == "Payload Too Large (max 513 KB)"
    assert len(spilled_handles) == 1
    assert spilled_handles[0].closed is True
    assert spilled_handles[0].close_calls == 1


async def test_non_recording_app_type_check_helper() -> None:
    # Sanity check that the middleware accepts an arbitrary ASGIApp callable.
    called_status: list[int] = []

    async def _simple_app(scope: Scope, receive: Receive, send: Send) -> None:
        await send({"type": "http.response.start", "status": 204, "headers": []})

    app_ref: ASGIApp = _simple_app
    middleware = ContentSizeLimitMiddleware(app_ref, max_bytes=16)

    async def _send(message: Message) -> None:
        if message["type"] == "http.response.start":
            called_status.append(int(message["status"]))

    await middleware(_http_scope(method="GET"), _single_chunk_receive(b""), _send)
    assert called_status == [204]


@pytest.mark.parametrize(
    ("headers", "expected_status"),
    [
        ([(b"content-length", b"invalid")], 400),
        ([(b"content-length", b"101")], 413),
    ],
)
async def test_rejection_problem_instance_omits_origin_and_query_string(
    headers: list[tuple[bytes, bytes]],
    expected_status: int,
) -> None:
    marker = uuid.uuid4().hex
    request_path = "/upload"
    middleware, app = _build_middleware(max_bytes=100)
    scope = _http_scope(path=request_path, headers=headers)
    scope["query_string"] = f"token={marker}".encode("ascii")

    called, sent, _ = await _run_request(
        middleware, scope, _single_chunk_receive(b"hello")
    )

    assert called is False
    assert app.called is False
    status, problem = _parse_problem(sent)
    assert status == expected_status
    instance = problem["instance"]
    assert isinstance(instance, str)
    assert instance == request_path
    assert marker not in instance
