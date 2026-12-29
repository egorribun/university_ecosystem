"""Behavioral tests for Web Push deadlines, executor lifecycle, and coalescing."""

from __future__ import annotations

import asyncio
import contextvars
import io
import threading
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

import pytest
import requests
from requests.adapters import HTTPAdapter

import app.services.webpush as webpush

if TYPE_CHECKING:
    import socket
    from collections.abc import Callable
    from concurrent.futures import ThreadPoolExecutor

    from app.models import PushSubscription

_ENDPOINT = "https://push.example.test/device"
_HTTP_ENDPOINT = "http://push.example.test/device"
_DEADLINE_MESSAGE = "push delivery deadline exceeded"


def _make_subscription() -> PushSubscription:
    return cast(
        "PushSubscription",
        SimpleNamespace(
            id=uuid4(),
            user_id=uuid4(),
            endpoint=_ENDPOINT,
            p256dh="synthetic-p256dh",
            auth="synthetic-auth",
            user=None,
            created_at=None,
            binding_version=1,
        ),
    )


class _FakeStream(io.RawIOBase):
    def __init__(self, data: bytes = b"") -> None:
        super().__init__()
        self._data = data
        self.read_calls = 0

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        self.read_calls += 1
        view = memoryview(buffer).cast("B")
        count = min(len(view), len(self._data))
        view[:count] = self._data[:count]
        self._data = self._data[count:]
        return count


class _FakeSocket:
    def __init__(self, data: bytes = b"") -> None:
        self._data = data
        self.timeouts: list[float | None] = []
        self.makefile_calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = []
        self.streams: list[_FakeStream] = []

    def settimeout(self, value: float | None) -> None:
        self.timeouts.append(value)

    def makefile(self, *args: Any, **kwargs: Any) -> _FakeStream:
        self.makefile_calls.append((args, kwargs))
        stream = _FakeStream(self._data)
        self.streams.append(stream)
        return stream


class _FakeConnBase:
    def __init__(self, *, on_connect: Callable[[], _FakeSocket] | None = None) -> None:
        self.timeout: float | None = None
        self.sock: _FakeSocket | None = None
        self.connect_calls = 0
        self.seen_connect_timeouts: list[float | None] = []
        self.sent_payloads: list[bytes] = []
        self._on_connect = on_connect

    def _new_conn(self) -> _FakeSocket:
        self.connect_calls += 1
        self.seen_connect_timeouts.append(self.timeout)
        if self._on_connect is None:
            return _FakeSocket()
        return self._on_connect()

    def send(self, data: bytes) -> None:
        self.sent_payloads.append(data)


def _make_deadline_conn(*, on_connect: Callable[[], _FakeSocket] | None = None) -> Any:
    conn_class = type("_DeadlineTestConn", (webpush._DeadlineWaits, _FakeConnBase), {})
    return conn_class(on_connect=on_connect)


class _RecordingAdapter(HTTPAdapter):
    def __init__(
        self,
        *,
        response: requests.Response | None = None,
        error: Exception | None = None,
        on_send: Callable[[], None] | None = None,
    ) -> None:
        super().__init__(max_retries=0)
        self.timeouts: list[Any] = []
        self._response = response
        self._error = error
        self._on_send = on_send

    def send(
        self,
        request: requests.PreparedRequest,
        stream: bool = False,
        timeout: Any = None,
        verify: Any = True,
        cert: Any = None,
        proxies: dict[str, str] | None = None,
    ) -> requests.Response:
        del request, stream, verify, cert, proxies
        self.timeouts.append(timeout)
        if self._on_send is not None:
            self._on_send()
        if self._error is not None:
            raise self._error
        if self._response is not None:
            return self._response
        response = requests.Response()
        response.status_code = 201
        return response


def test_deadline_reader_sets_exact_timeout_unbuffered_and_closes_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    elapsed = [107.5]
    monkeypatch.setattr(webpush.time, "monotonic", lambda: elapsed[0])
    sock = _FakeSocket(b"abcdefgh")
    reader = webpush._DeadlineReader(
        cast("socket.socket", sock), webpush._SendDeadline(110.0)
    )
    buf = bytearray(4)

    count = reader.readinto(buf)
    assert count == 4
    assert buf == bytearray(b"abcd")
    assert sock.timeouts == [2.5]
    assert sock.makefile_calls == [(("rb",), {"buffering": 0})]
    assert sock.streams[0].read_calls == 1

    elapsed[0] = 110.0
    with pytest.raises(TimeoutError) as exc_info:
        reader.readinto(bytearray(4))
    assert str(exc_info.value) == _DEADLINE_MESSAGE
    assert sock.streams[0].read_calls == 1

    reader.close()
    assert sock.streams[0].closed is True
    assert reader.closed is True


def test_deadline_response_closes_original_stream_immediately() -> None:
    sock = _FakeSocket()
    token = webpush._send_deadline.set(webpush._SendDeadline(110.0))
    try:
        response = webpush._DeadlineResponse(cast("socket.socket", sock))
        assert len(sock.streams) == 2
        assert sock.streams[0].closed is True
        assert sock.streams[1].closed is False
        response.close()
        assert sock.streams[1].closed is True
    finally:
        webpush._send_deadline.reset(token)


@pytest.mark.parametrize(
    ("after_connect", "expected_sock_timeout"),
    [(107.0, 3.0), (110.0, 0.001), (110.5, 0.001)],
)
def test_deadline_waits_updates_connect_timeout_and_clamps_tls_timeout(
    monkeypatch: pytest.MonkeyPatch,
    after_connect: float,
    expected_sock_timeout: float,
) -> None:
    elapsed = [102.5]
    monkeypatch.setattr(webpush.time, "monotonic", lambda: elapsed[0])
    sock = _FakeSocket()

    def connect() -> _FakeSocket:
        elapsed[0] = after_connect
        return sock

    conn = _make_deadline_conn(on_connect=connect)
    token = webpush._send_deadline.set(webpush._SendDeadline(110.0))
    try:
        returned = conn._new_conn()
    finally:
        webpush._send_deadline.reset(token)

    assert returned is sock
    assert conn.seen_connect_timeouts == [7.5]
    assert sock.timeouts == [expected_sock_timeout]


def test_deadline_waits_new_conn_refuses_exact_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(webpush.time, "monotonic", lambda: 110.0)
    conn = _make_deadline_conn()
    token = webpush._send_deadline.set(webpush._SendDeadline(110.0))
    try:
        with pytest.raises(TimeoutError) as exc_info:
            conn._new_conn()
    finally:
        webpush._send_deadline.reset(token)

    assert str(exc_info.value) == _DEADLINE_MESSAGE
    assert conn.connect_calls == 0


def test_deadline_waits_send_handles_sock_timeout_deadline_and_missing_sock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    elapsed = [106.25]
    monkeypatch.setattr(webpush.time, "monotonic", lambda: elapsed[0])
    sock = _FakeSocket()
    conn = _make_deadline_conn()
    token = webpush._send_deadline.set(webpush._SendDeadline(110.0))
    try:
        conn.sock = sock
        conn.send(b"hello")
        assert sock.timeouts == [3.75]
        assert conn.sent_payloads == [b"hello"]

        conn.sock = None
        conn.send(b"without-sock")
        assert conn.sent_payloads == [b"hello", b"without-sock"]

        conn.sock = sock
        elapsed[0] = 110.0
        with pytest.raises(TimeoutError) as exc_info:
            conn.send(b"late")
        assert str(exc_info.value) == _DEADLINE_MESSAGE
        assert conn.sent_payloads == [b"hello", b"without-sock"]
    finally:
        webpush._send_deadline.reset(token)


def test_no_redirect_session_mounts_zero_retry_deadline_adapters() -> None:
    with webpush._NoRedirectWebPushSession() as session:
        for url in (_HTTP_ENDPOINT, _ENDPOINT):
            adapter = session.get_adapter(url)
            assert type(adapter) is webpush._DeadlineAdapter
            assert adapter.max_retries.total == 0


@pytest.mark.parametrize(
    ("given_timeout", "session_ends_at", "expected_timeout"),
    [
        (None, None, 10.0),
        (30.0, None, 10.0),
        (2, None, 2.0),
        (4.5, None, 4.5),
        ((1.0, 2.0), None, 10.0),
        (5, 102.5, 2.5),
        (5, 107.0, 5.0),
    ],
)
def test_no_redirect_session_computes_exact_timeout_bounds(
    monkeypatch: pytest.MonkeyPatch,
    given_timeout: Any,
    session_ends_at: float | None,
    expected_timeout: float,
) -> None:
    monkeypatch.setattr(webpush.time, "monotonic", lambda: 100.0)
    adapter = _RecordingAdapter()
    kwargs: dict[str, Any] = {}
    if given_timeout is not None:
        kwargs["timeout"] = given_timeout

    with webpush._NoRedirectWebPushSession() as session:
        session.ends_at = session_ends_at
        session.mount("https://", adapter)
        response = session.request("POST", _ENDPOINT, **kwargs)

    assert adapter.timeouts == [expected_timeout]
    assert response.raw is None
    assert webpush._send_deadline.get(None) is None


@pytest.mark.parametrize(
    ("given_timeout", "session_ends_at"),
    [(0, None), (None, 100.0)],
)
def test_no_redirect_session_rejects_zero_remaining_budget(
    monkeypatch: pytest.MonkeyPatch,
    given_timeout: int | None,
    session_ends_at: float | None,
) -> None:
    monkeypatch.setattr(webpush.time, "monotonic", lambda: 100.0)
    adapter = _RecordingAdapter()
    kwargs: dict[str, Any] = {}
    if given_timeout is not None:
        kwargs["timeout"] = given_timeout

    with webpush._NoRedirectWebPushSession() as session:
        session.ends_at = session_ends_at
        session.mount("https://", adapter)
        with pytest.raises(webpush.PushDeadlineExceeded) as exc_info:
            session.request("POST", _ENDPOINT, **kwargs)

    assert str(exc_info.value) == _DEADLINE_MESSAGE
    assert exc_info.value.request_sent is False
    assert adapter.timeouts == []
    assert webpush._send_deadline.get(None) is None


def test_no_redirect_session_wraps_timeout_before_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    elapsed = [100.0]
    monkeypatch.setattr(webpush.time, "monotonic", lambda: elapsed[0])
    original = requests.exceptions.ConnectTimeout("connect timed out")
    adapter = _RecordingAdapter(
        error=original, on_send=lambda: elapsed.__setitem__(0, 101.0)
    )

    with webpush._NoRedirectWebPushSession() as session:
        session.mount("https://", adapter)
        with pytest.raises(webpush.PushDeadlineExceeded) as exc_info:
            session.request("POST", _ENDPOINT)

    assert str(exc_info.value) == _DEADLINE_MESSAGE
    assert exc_info.value.request_sent is False
    assert exc_info.value.__cause__ is original
    assert webpush._send_deadline.get(None) is None


def test_no_redirect_session_expired_boundary_checks_exact_equality(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    elapsed = [100.0]
    monkeypatch.setattr(webpush.time, "monotonic", lambda: elapsed[0])
    at_deadline = requests.exceptions.ConnectionError("reset at boundary")
    exact_adapter = _RecordingAdapter(
        error=at_deadline, on_send=lambda: elapsed.__setitem__(0, 110.0)
    )

    with webpush._NoRedirectWebPushSession() as session:
        session.mount("https://", exact_adapter)
        with pytest.raises(webpush.PushDeadlineExceeded) as exc_info:
            session.request("POST", _ENDPOINT)

    assert str(exc_info.value) == _DEADLINE_MESSAGE
    assert exc_info.value.request_sent is False
    assert exc_info.value.__cause__ is at_deadline
    assert webpush._send_deadline.get(None) is None

    elapsed[0] = 100.0
    before_deadline = requests.exceptions.ConnectionError("reset before boundary")
    before_adapter = _RecordingAdapter(
        error=before_deadline, on_send=lambda: elapsed.__setitem__(0, 109.999)
    )

    with webpush._NoRedirectWebPushSession() as session:
        session.mount("https://", before_adapter)
        with pytest.raises(requests.exceptions.ConnectionError) as raw_exc:
            session.request("POST", _ENDPOINT)

    assert raw_exc.value is before_deadline
    assert webpush._send_deadline.get(None) is None


def test_no_redirect_session_closes_raw_response_stream() -> None:
    raw = _FakeStream(b"unused body")
    response = requests.Response()
    response.status_code = 201
    response._content_consumed = False
    response.raw = raw
    adapter = _RecordingAdapter(response=response)

    with webpush._NoRedirectWebPushSession() as session:
        session.mount("https://", adapter)
        returned = session.request("POST", _ENDPOINT)

    assert raw.closed is True
    assert isinstance(returned.raw, io.BytesIO)
    assert returned.content == b""


def test_cleanup_when_executor_absent_is_a_noop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    webpush.cleanup()
    monkeypatch.setattr(webpush, "_push_executor", None)
    webpush.cleanup()
    webpush.cleanup()
    assert webpush._push_executor is None


def test_cleanup_does_not_wait_for_in_flight_push_thread() -> None:
    webpush.cleanup()
    started = threading.Event()
    release = threading.Event()

    def block() -> None:
        started.set()
        release.wait(timeout=5.0)

    executor = webpush._get_push_executor()
    future = executor.submit(block)
    cleanup_thread = threading.Thread(target=webpush.cleanup, daemon=True)
    try:
        assert started.wait(timeout=2.0)
        cleanup_thread.start()
        cleanup_thread.join(timeout=1.0)
        assert not cleanup_thread.is_alive()
        assert webpush._push_executor is None
    finally:
        release.set()
        future.result(timeout=2.0)
        cleanup_thread.join(timeout=1.0)
        webpush.cleanup()


def test_get_push_executor_reuses_pool_with_exact_configuration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    webpush.cleanup()
    real_executor = webpush.ThreadPoolExecutor
    created: list[tuple[int | None, str]] = []

    def tracking_executor(
        max_workers: int | None = None, thread_name_prefix: str = ""
    ) -> ThreadPoolExecutor:
        created.append((max_workers, thread_name_prefix))
        return real_executor(
            max_workers=max_workers, thread_name_prefix=thread_name_prefix
        )

    monkeypatch.setattr(webpush, "ThreadPoolExecutor", tracking_executor)
    try:
        first = webpush._get_push_executor()
        second = webpush._get_push_executor()
        assert first is second
        assert created == [(30, "web-push")]
    finally:
        webpush.cleanup()


def test_send_web_push_sets_session_ends_at_from_start_of_lookup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    elapsed = [100.0]
    seen_ends_at: list[float | None] = []

    class _FakePinnedSession:
        def __init__(self) -> None:
            self.ends_at: float | None = None
            self.closed = False

        def close(self) -> None:
            self.closed = True

    fake_session = _FakePinnedSession()

    def slow_resolve(_endpoint: str) -> list[tuple[str, int]]:
        elapsed[0] = 104.0
        return [("93.184.216.34", 443)]

    def fake_send(**kwargs: Any) -> requests.Response:
        seen_ends_at.append(kwargs["requests_session"].ends_at)
        response = requests.Response()
        response.status_code = 201
        return response

    for cached in ("VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
        webpush.settings.__dict__.pop(cached, None)
    monkeypatch.setattr(webpush.time, "monotonic", lambda: elapsed[0])
    monkeypatch.setattr(webpush.settings, "vapid_private_key", "test-private-key")
    monkeypatch.setattr(webpush.settings, "vapid_subject", "mailto:push@example.test")
    monkeypatch.setattr(webpush, "validate_and_resolve", slow_resolve)
    monkeypatch.setattr(
        webpush, "_create_pinned_webpush_session", lambda *_args: fake_session
    )
    monkeypatch.setattr(webpush, "webpush", fake_send)

    try:
        result = webpush.send_web_push(_make_subscription(), {"title": "Hi"})
    finally:
        for cached in ("VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
            webpush.settings.__dict__.pop(cached, None)

    assert result.status == "sent"
    assert seen_ends_at == [110.0]
    assert fake_session.closed is True


async def test_send_in_push_slot_propagates_a_copy_of_contextvars() -> None:
    var: contextvars.ContextVar[str] = contextvars.ContextVar(
        "webpush_test_ctx", default="missing"
    )
    token = var.set("caller-value")
    seen: list[str] = []
    sub = _make_subscription()

    def record(
        subscription: PushSubscription, _data: dict[str, Any]
    ) -> webpush.WebPushResult:
        seen.append(var.get())
        var.set("worker-value")
        return webpush.WebPushResult(
            subscription_id=subscription.id,
            endpoint=subscription.endpoint,
            user_id=subscription.user_id,
            status="sent",
        )

    try:
        result = await webpush.send_in_push_slot(record, sub, {})
        assert var.get() == "caller-value"
    finally:
        var.reset(token)

    assert result.status == "sent"
    assert seen == ["caller-value"]


async def test_send_push_async_does_not_extend_wait_before_slot_acquired(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _NeverEnteredSemaphore:
        async def __aenter__(self) -> None:
            await asyncio.Event().wait()

        async def __aexit__(self, *_exc: object) -> None:
            return None

    waits: list[float] = []

    def record_timeout(seconds: float) -> asyncio.Timeout:
        waits.append(seconds)
        return asyncio.timeout(0.02)

    monkeypatch.setattr(webpush, "_get_push_semaphore", _NeverEnteredSemaphore)
    monkeypatch.setattr(
        webpush,
        "asyncio",
        SimpleNamespace(**{**vars(asyncio), "timeout": record_timeout}),
    )

    result = await webpush._send_push_async(_make_subscription(), {})

    assert result.status == "error"
    assert result.error == "push delivery timed out"
    assert waits == [webpush._PUSH_CALL_TIMEOUT_SECONDS]


def test_coalesce_push_results_preserves_outcome_unknown_when_rebuilding() -> None:
    sub_id = uuid4()
    user_id = uuid4()
    invalid_status = webpush.WebPushResult(
        subscription_id=sub_id,
        endpoint=_ENDPOINT,
        user_id=user_id,
        status=cast("Any", "queued"),
        outcome_unknown=True,
    )
    string_id = webpush.WebPushResult(
        subscription_id=cast("Any", str(sub_id)),
        endpoint=_ENDPOINT,
        user_id=user_id,
        status="error",
        outcome_unknown=True,
    )

    rebuilt_status = webpush.coalesce_push_results([invalid_status])
    rebuilt_id = webpush.coalesce_push_results([string_id])

    assert len(rebuilt_status) == 1
    assert rebuilt_status[0].status == "error"
    assert rebuilt_status[0].error == "invalid push result status"
    assert rebuilt_status[0].outcome_unknown is True
    assert len(rebuilt_id) == 1
    assert rebuilt_id[0].subscription_id == sub_id
    assert rebuilt_id[0].status == "error"
    assert rebuilt_id[0].outcome_unknown is True
