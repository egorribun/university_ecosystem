"""Guards of the SPIFFE server transport."""

from __future__ import annotations

import asyncio
import ssl
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives.serialization import Encoding

from app.server import spiffe_transport as transport_module
from app.server.spiffe_identity import TLSGeneration
from app.server.spiffe_transport import (
    TransportGuard,
    guarded_protocols,
)
from tests.helpers.log_events import captured_log_events
from tests.test_spiffe_identity import IDENTITY, NOW, leaf


class _Transport(asyncio.Transport):
    def __init__(self, tls: object) -> None:
        self.tls = tls
        self.aborted = False

    def get_extra_info(self, name: str, default: object = None) -> object:
        return self.tls if name == "ssl_object" else default

    def abort(self) -> None:
        self.aborted = True

    def close(self) -> None:
        self.aborted = True

    def is_closing(self) -> bool:
        return self.aborted


class _FakeTimerHandle:
    def __init__(self) -> None:
        self.cancelled = False

    def cancel(self) -> None:
        self.cancelled = True


class _RecordingLoop:
    def __init__(self) -> None:
        self.call_later_calls: list[
            tuple[float, Callable[..., object], tuple[object, ...]]
        ] = []
        self.timers: list[_FakeTimerHandle] = []
        self.soon_calls: list[Callable[..., object]] = []

    def call_later(
        self,
        delay: float,
        callback: Callable[..., object],
        *args: object,
    ) -> _FakeTimerHandle:
        timer = _FakeTimerHandle()
        self.timers.append(timer)
        self.call_later_calls.append((delay, callback, args))
        return timer

    def call_soon_threadsafe(
        self, callback: Callable[..., object], *_args: object
    ) -> None:
        self.soon_calls.append(callback)


class _RecordingSource:
    def __init__(self, generation: TLSGeneration) -> None:
        self.generation = generation
        self.subscribed: list[Callable[[], None]] = []
        self.unsubscribed: list[Callable[[], None]] = []

    def current(self) -> TLSGeneration:
        return self.generation

    def subscribe(self, callback: Callable[[], None]) -> None:
        self.subscribed.append(callback)

    def unsubscribe(self, callback: Callable[[], None]) -> None:
        self.unsubscribed.append(callback)


class _RecordingClock:
    def __init__(self, fixed: datetime) -> None:
        self.fixed = fixed
        self.tz_args: list[object] = []

    def now(self, tz: object = None) -> datetime:
        self.tz_args.append(tz)
        return self.fixed


class _FakeContext:
    def __init__(self) -> None:
        self.verify_mode = ssl.CERT_REQUIRED
        self.sslobject_class: type[ssl.SSLObject] = ssl.SSLObject
        self.sni_assignments: list[object] = []

    @property
    def sni_callback(self) -> object:
        return self.sni_assignments[-1] if self.sni_assignments else None

    @sni_callback.setter
    def sni_callback(self, callback: object) -> None:
        self.sni_assignments.append(callback)


def test_guard_init_start_context_once_and_close_unsubscribe() -> None:
    fake_ctx = _FakeContext()
    generation = TLSGeneration(fake_ctx, b"g1", NOW + timedelta(minutes=1))
    source = _RecordingSource(generation)
    loop = _RecordingLoop()
    guard = TransportGuard(source, frozenset({IDENTITY}), loop)

    assert source.subscribed == [guard._updated]

    initial = guard.start()
    assert initial is fake_ctx
    assert len(loop.call_later_calls) == 1
    delay, callback, args = loop.call_later_calls[0]
    assert delay == 0.25
    assert callback == guard._health_check
    assert args == ()

    guard.context()
    assert len(fake_ctx.sni_assignments) == 1

    guard.close()
    assert source.unsubscribed == [guard._updated]
    assert loop.timers[0].cancelled is True


def _build_real_tls_object(
    context: ssl.SSLContext,
    der: bytes,
    monkeypatch: pytest.MonkeyPatch,
) -> ssl.SSLObject:
    connection = context.wrap_bio(ssl.MemoryBIO(), ssl.MemoryBIO(), server_side=True)
    monkeypatch.setattr(
        ssl.SSLObject,
        "getpeercert",
        lambda _self, binary_form=False: der if binary_form else {},
    )
    monkeypatch.setattr(ssl.SSLObject, "get_verified_chain", lambda _self: [der])
    monkeypatch.setattr(ssl.SSLObject, "session_reused", property(lambda _self: False))
    return connection


def test_guard_refresh_and_valid_exact_expiry_and_utc_clock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.verify_mode = ssl.CERT_REQUIRED
    der = leaf((IDENTITY,)).public_bytes(Encoding.DER)
    expires_at = NOW + timedelta(seconds=30)
    generation = TLSGeneration(context, b"g1", expires_at)
    source = _RecordingSource(generation)
    loop = _RecordingLoop()
    guard = TransportGuard(source, frozenset({IDENTITY}), loop)
    clock = _RecordingClock(NOW)
    monkeypatch.setattr(transport_module, "datetime", clock)

    first_transport = _Transport(_build_real_tls_object(context, der, monkeypatch))
    assert guard.admit(first_transport) is True
    assert len(loop.call_later_calls) == 1
    assert loop.call_later_calls[0][0] == 30.0
    assert loop.call_later_calls[0][1] == guard.reject
    assert loop.call_later_calls[0][2] == (first_transport,)

    # Re-admitting the same transport cancels its previous expiry timer.
    first_timer = loop.timers[0]
    assert guard.admit(first_transport) is True
    assert first_timer.cancelled is True

    # Refresh at exact expires_at must reject and record UTC tz arg.
    clock.fixed = expires_at
    clock.tz_args.clear()
    guard.refresh()
    assert clock.tz_args == [UTC]
    assert clock.tz_args[0] is UTC
    assert first_transport.aborted is True
    assert first_transport not in guard.connections

    # valid() at exact expires_at must also reject.
    clock.fixed = NOW
    second_transport = _Transport(_build_real_tls_object(context, der, monkeypatch))
    assert guard.admit(second_transport) is True
    clock.fixed = expires_at
    assert guard.valid(second_transport) is False
    assert second_transport.aborted is True


def test_guard_admit_subsecond_expiry_does_not_floor_to_one_second(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.verify_mode = ssl.CERT_REQUIRED
    der = leaf((IDENTITY,)).public_bytes(Encoding.DER)
    generation = TLSGeneration(context, b"g1", NOW + timedelta(milliseconds=200))
    source = _RecordingSource(generation)
    loop = _RecordingLoop()
    guard = TransportGuard(source, frozenset({IDENTITY}), loop)
    clock = _RecordingClock(NOW)
    monkeypatch.setattr(transport_module, "datetime", clock)

    transport = _Transport(_build_real_tls_object(context, der, monkeypatch))
    assert guard.admit(transport) is True
    assert len(loop.call_later_calls) == 1
    assert loop.call_later_calls[0][0] == pytest.approx(0.2)


def test_guard_admit_logs_exact_plaintext_and_verify_mode_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.verify_mode = ssl.CERT_REQUIRED
    der = leaf((IDENTITY,)).public_bytes(Encoding.DER)
    generation = TLSGeneration(context, b"g1", NOW + timedelta(minutes=1))
    source = _RecordingSource(generation)
    loop = _RecordingLoop()
    guard = TransportGuard(source, frozenset({IDENTITY}), loop)
    monkeypatch.setattr(transport_module, "datetime", _RecordingClock(NOW))

    with captured_log_events(transport_module) as events:
        plain_transport = _Transport(None)
        assert guard.admit(plain_transport) is False
        assert plain_transport.aborted is True

        tls_obj = _build_real_tls_object(context, der, monkeypatch)
        context.verify_mode = ssl.CERT_NONE
        unverified_transport = _Transport(tls_obj)
        assert guard.admit(unverified_transport) is False
        assert unverified_transport.aborted is True
    assert {e["log_level"] for e in events} == {"warning"}
    assert [
        (e["event"], {"reason": e["reason"], "detail": e["detail"]}) for e in events
    ] == [
        (
            "internal_mtls_peer_rejected",
            {
                "reason": "WorkloadIdentityError",
                "detail": "a TLS transport is required",
            },
        ),
        (
            "internal_mtls_peer_rejected",
            {
                "reason": "WorkloadIdentityError",
                "detail": "mutual TLS verification is required",
            },
        ),
    ]


class _RecordingGuard:
    def __init__(self, *, admit_result: bool, valid_result: bool) -> None:
        self.admit_result = admit_result
        self.valid_result = valid_result
        self.valid_calls: list[object] = []
        self.remove_calls: list[object] = []
        self.reject_calls: list[object] = []

    def admit(self, _transport: object) -> bool:
        return self.admit_result

    def valid(self, transport: object) -> bool:
        self.valid_calls.append(transport)
        return self.valid_result

    def remove(self, transport: object) -> None:
        self.remove_calls.append(transport)

    def reject(self, transport: object) -> None:
        self.reject_calls.append(transport)


@pytest.mark.asyncio
async def test_guarded_http_class_default_authorized_receive_and_data_gate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    guard = _RecordingGuard(admit_result=True, valid_result=True)
    http_cls, ws_cls = guarded_protocols(guard)
    assert http_cls.admitted is False
    assert ws_cls.admitted is False

    # Unadmitted HTTP protocol must ignore data_received even if valid() is True.
    unadmitted = object.__new__(http_cls)
    base_data_calls: list[bytes] = []
    monkeypatch.setattr(
        transport_module.H11Protocol,
        "data_received",
        lambda _self, data: base_data_calls.append(data),
    )
    unadmitted.transport = _Transport(None)
    unadmitted.data_received(b"GET / HTTP/1.1\r\n\r\n")
    assert base_data_calls == []

    # authorized_receive must pass self.transport to guard.valid before and after receive.
    protocol = object.__new__(http_cls)
    protocol.cycle = SimpleNamespace(
        disconnected=False, message_event=SimpleNamespace(set=lambda: None)
    )
    received_messages: list[object] = []

    async def _application(
        _scope: object,
        guarded_receive: Callable[[], object],
        _guarded_send: object,
    ) -> None:
        received_messages.append(await guarded_receive())

    def _base_connection_made(self: object, _transport: object) -> None:
        self.app = _application

    monkeypatch.setattr(
        transport_module.H11Protocol, "connection_made", _base_connection_made
    )
    transport = _Transport(None)
    protocol.connection_made(transport)

    async def _receive() -> dict[str, object]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(_message: object) -> None:
        return None

    await protocol.app({}, _receive, _send)
    assert received_messages == [
        {"type": "http.request", "body": b"", "more_body": False}
    ]
    assert guard.valid_calls == [transport, transport, transport]


def test_guarded_protocols_connection_lost_without_attr_and_forwards_exc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    guard = _RecordingGuard(admit_result=False, valid_result=False)
    http_cls, ws_cls = guarded_protocols(guard)
    http_lost_args: list[object] = []
    ws_lost_args: list[object] = []

    monkeypatch.setattr(
        transport_module.H11Protocol,
        "connection_lost",
        lambda _self, exc: http_lost_args.append(exc),
    )
    monkeypatch.setattr(
        transport_module.WebSocketsSansIOProtocol,
        "connection_lost",
        lambda _self, exc: ws_lost_args.append(exc),
    )

    http_err = RuntimeError("http reset")
    ws_err = RuntimeError("ws reset")
    admitted_transports: list[_Transport] = []
    for cls, err in ((http_cls, http_err), (ws_cls, ws_err)):
        fresh = object.__new__(cls)
        fresh.connection_lost(None)

        admitted = object.__new__(cls)
        admitted.admitted = True
        transport = _Transport(None)
        admitted_transports.append(transport)
        admitted.transport = transport
        admitted.connection_lost(err)

    assert guard.remove_calls == admitted_transports
    assert http_lost_args == [http_err]
    assert ws_lost_args == [ws_err]
