"""Behavioral tests for Web Push transport forwarding and topic scoping."""

from __future__ import annotations

import contextvars
import io
import uuid
from collections.abc import Buffer, Mapping
from types import SimpleNamespace
from typing import TYPE_CHECKING, cast

import pytest
import requests

import app.services.webpush as webpush

if TYPE_CHECKING:
    import socket

    from app.models import PushSubscription

_ENDPOINT = "https://push.example.test/device"
_HEAD_RESPONSE = b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello"


class _FakeStream(io.RawIOBase):
    def __init__(self, data: bytes = b"") -> None:
        super().__init__()
        self._data = data

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Buffer) -> int:
        view = memoryview(buffer).cast("B")
        count = min(len(view), len(self._data))
        view[:count] = self._data[:count]
        self._data = self._data[count:]
        return count


class _FakeSocket:
    def __init__(self, data: bytes = b"") -> None:
        self._data = data
        self.streams: list[_FakeStream] = []
        self.timeouts: list[float | None] = []

    def settimeout(self, value: float | None) -> None:
        self.timeouts.append(value)

    def makefile(self, mode: str = "r", buffering: int = -1) -> _FakeStream:
        del mode, buffering
        stream = _FakeStream(self._data)
        self.streams.append(stream)
        return stream


class _FakePinnedSession:
    def __init__(self) -> None:
        self.ends_at: float | None = None
        self.closed = False

    def close(self) -> None:
        self.closed = True


def _make_subscription(user_id: uuid.UUID | None) -> PushSubscription:
    return cast(
        "PushSubscription",
        SimpleNamespace(
            id=uuid.uuid4(),
            user_id=user_id,
            endpoint=_ENDPOINT,
            p256dh="synthetic-p256dh",
            auth="synthetic-auth",
            user=None,
            created_at=None,
            binding_version=1,
        ),
    )


def test_deadline_response_forwards_positional_arguments(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(webpush.time, "monotonic", lambda: 100.0)
    sock = _FakeSocket(_HEAD_RESPONSE)
    token = webpush._send_deadline.set(webpush._SendDeadline(110.0))
    response: webpush._DeadlineResponse | None = None
    try:
        response = webpush._DeadlineResponse(cast("socket.socket", sock), 1, "HEAD")
        assert response.debuglevel == 1
        assert len(sock.streams) == 2
        assert sock.streams[0].closed is True
        assert sock.streams[1].closed is False
        response.begin()
        assert response.status == 200
        assert response.length == 0
        assert response.read() == b""
    finally:
        if response is not None:
            response.close()
        webpush._send_deadline.reset(token)

    captured = capsys.readouterr()
    assert "reply:" in captured.out
    assert sock.timeouts
    assert all(timeout == 10.0 for timeout in sock.timeouts)
    assert sock.streams[1].closed is True


def test_deadline_response_forwards_keyword_arguments(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(webpush.time, "monotonic", lambda: 100.0)
    sock = _FakeSocket(_HEAD_RESPONSE)
    token = webpush._send_deadline.set(webpush._SendDeadline(110.0))
    response: webpush._DeadlineResponse | None = None
    try:
        response = webpush._DeadlineResponse(
            cast("socket.socket", sock),
            debuglevel=1,
            method="HEAD",
        )
        assert response.debuglevel == 1
        assert len(sock.streams) == 2
        assert sock.streams[0].closed is True
        assert sock.streams[1].closed is False
        response.begin()
        assert response.status == 200
        assert response.length == 0
        assert response.read() == b""
    finally:
        if response is not None:
            response.close()
        webpush._send_deadline.reset(token)

    captured = capsys.readouterr()
    assert "reply:" in captured.out
    assert sock.timeouts
    assert all(timeout == 10.0 for timeout in sock.timeouts)
    assert sock.streams[1].closed is True


def test_deadline_adapter_init_poolmanager_forwards_keyword_arguments() -> None:
    adapter = webpush._DeadlineAdapter()
    try:
        adapter.poolmanager.clear()
        adapter.init_poolmanager(2, 5, block=True, cert_reqs="CERT_REQUIRED")
        pool_kw = adapter.poolmanager.connection_pool_kw
        assert pool_kw.get("maxsize") == 5
        assert pool_kw.get("block") is True
        assert pool_kw.get("cert_reqs") == "CERT_REQUIRED"
        schemes = adapter.poolmanager.pool_classes_by_scheme
        assert {"http", "https"} <= set(schemes)
        for pool_cls in schemes.values():
            assert issubclass(pool_cls.ConnectionCls, webpush._DeadlineWaits)
    finally:
        adapter.close()


def test_send_web_push_announcement_topic_scopes_by_recipient_user_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_a = uuid.UUID("00000000-0000-4000-8000-000000000001")
    user_b = uuid.UUID("00000000-0000-4000-8000-000000000002")
    sub_a = _make_subscription(user_a)
    sub_b = _make_subscription(user_b)
    sub_none = _make_subscription(None)
    sub_missing = cast(
        "PushSubscription",
        SimpleNamespace(
            id=uuid.uuid4(),
            endpoint=_ENDPOINT,
            p256dh="synthetic-p256dh",
            auth="synthetic-auth",
            user=None,
            created_at=None,
            binding_version=1,
        ),
    )
    payload: dict[str, object] = {
        "title": "Announcement",
        "data": {webpush.ANNOUNCEMENT_KEY: "ann-1"},
        "topic": "campus-news",
    }
    sessions: list[_FakePinnedSession] = []
    topics: list[str] = []

    def make_session(*_args: object) -> _FakePinnedSession:
        session = _FakePinnedSession()
        sessions.append(session)
        return session

    def fake_send(**kwargs: object) -> requests.Response:
        headers = kwargs["headers"]
        assert isinstance(headers, Mapping)
        topics.append(str(headers["Topic"]))
        response = requests.Response()
        response.status_code = 201
        return response

    for cached in ("VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
        webpush.settings.__dict__.pop(cached, None)
    monkeypatch.setattr(webpush.settings, "vapid_private_key", "synthetic-vapid-value")
    monkeypatch.setattr(webpush.settings, "vapid_subject", "mailto:push@example.test")
    monkeypatch.setattr(
        webpush, "validate_and_resolve", lambda _endpoint: [("93.184.216.34", 443)]
    )
    monkeypatch.setattr(webpush, "_create_pinned_webpush_session", make_session)
    monkeypatch.setattr(webpush, "webpush", fake_send)

    try:
        result_a = webpush.send_web_push(sub_a, payload)
        result_b = webpush.send_web_push(sub_b, payload)
        result_none = webpush.send_web_push(sub_none, payload)
        result_missing = webpush.send_web_push(sub_missing, payload)
    finally:
        for cached in ("VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
            webpush.settings.__dict__.pop(cached, None)

    assert result_a.status == "sent"
    assert result_a.user_id == user_a
    assert result_b.status == "sent"
    assert result_b.user_id == user_b
    assert result_none.status == "sent"
    assert result_none.user_id is None
    assert result_missing.status == "sent"
    assert result_missing.user_id is None
    assert len(sessions) == 4
    assert all(session.closed for session in sessions)

    topic_a, topic_b, topic_none, topic_missing = topics
    assert topic_a.startswith("_")
    assert topic_b.startswith("_")
    assert topic_none.startswith("_")
    assert len(topic_a) == 32
    assert topic_a != topic_b
    assert topic_a != topic_none
    assert topic_b != topic_none
    assert topic_missing == topic_none


async def test_run_on_push_thread_forwards_subscription_data_and_context() -> None:
    var: contextvars.ContextVar[str] = contextvars.ContextVar(
        "webpush_forward_ctx", default="missing"
    )
    token = var.set("caller-value")
    sub = _make_subscription(uuid.UUID("00000000-0000-4000-8000-000000000001"))
    payload: dict[str, object] = {"title": "Hello", "body": "World"}
    received: list[tuple[PushSubscription, dict[str, object], str]] = []
    expected = webpush.WebPushResult(
        subscription_id=sub.id,
        endpoint=sub.endpoint,
        user_id=sub.user_id,
        status="sent",
        status_code=201,
    )

    def recorder(
        received_sub: PushSubscription, received_data: dict[str, object]
    ) -> webpush.WebPushResult:
        received.append((received_sub, received_data, var.get()))
        var.set("worker-value")
        return expected

    try:
        result = await webpush._run_on_push_thread(recorder, sub, payload)
        assert var.get() == "caller-value"
    finally:
        var.reset(token)
        webpush.cleanup()

    assert result is expected
    assert len(received) == 1
    assert received[0][0] is sub
    assert received[0][1] == {"title": "Hello", "body": "World"}
    assert received[0][2] == "caller-value"
