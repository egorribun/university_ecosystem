"""Behavioural tests for NatsService publish, subscribe, and close."""

from __future__ import annotations

import json
import uuid
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services import nats_messaging
from app.services.nats_messaging import NatsMessage, NatsService
from tests.helpers.log_events import captured_log_events


async def _connected_service(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[NatsService, MagicMock]:
    client = MagicMock()
    client.is_connected = True
    client.publish = AsyncMock()
    client.subscribe = AsyncMock()
    client.drain = AsyncMock()
    client.jetstream = MagicMock(return_value=MagicMock())
    monkeypatch.setattr("nats.connect", AsyncMock(return_value=client))
    service = NatsService()
    await service.connect()
    return service, client


@pytest.mark.anyio
async def test_publish_dict_serializes_decimal_and_path_copies_headers_and_logs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, client = await _connected_service(monkeypatch)
    caller_headers = {"Trace-Id": "trace-42", "Nats-Msg-Id": "caller-id"}
    payload = {
        "id": "domain-id",
        "event_id": "fallback-id",
        "amount": Decimal("12.50"),
        "artifact": Path("daily.csv"),
        "note": "Привет",
    }

    with captured_log_events(nats_messaging) as events:
        await service.publish(
            "orders.created",
            payload,
            headers=caller_headers,
            msg_id="explicit-id",
        )

    client.publish.assert_awaited_once()
    call = client.publish.await_args
    assert call is not None
    assert call.args[0] == "orders.created"
    assert isinstance(call.args[1], bytes)
    assert json.loads(call.args[1].decode("utf-8")) == {
        "id": "domain-id",
        "event_id": "fallback-id",
        "amount": "12.50",
        "artifact": "daily.csv",
        "note": "Привет",
    }
    assert call.kwargs == {
        "headers": {"Trace-Id": "trace-42", "Nats-Msg-Id": "explicit-id"}
    }
    assert caller_headers == {"Trace-Id": "trace-42", "Nats-Msg-Id": "caller-id"}
    assert events == [
        {
            "event": "Published to %s",
            "positional_args": ("orders.created",),
            "log_level": "debug",
        }
    ]


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("payload", "expected_id"),
    [
        ({"id": "domain-1", "event_id": "event-1"}, "domain-1"),
        ({"id": "", "event_id": "event-2"}, "event-2"),
        ({"event_id": 77}, "77"),
    ],
    ids=["id-field", "fallback-event-id", "numeric-event-id"],
)
async def test_publish_dict_derives_dedup_id_and_logs(
    monkeypatch: pytest.MonkeyPatch,
    payload: dict[str, object],
    expected_id: str,
) -> None:
    service, client = await _connected_service(monkeypatch)

    with captured_log_events(nats_messaging) as events:
        await service.publish("events.updated", payload)

    client.publish.assert_awaited_once()
    call = client.publish.await_args
    assert call is not None
    assert call.args[0] == "events.updated"
    assert isinstance(call.args[1], bytes)
    assert json.loads(call.args[1].decode("utf-8")) == payload
    assert call.kwargs == {"headers": {"Nats-Msg-Id": expected_id}}
    assert events == [
        {
            "event": "Published to %s",
            "positional_args": ("events.updated",),
            "log_level": "debug",
        }
    ]


@pytest.mark.anyio
async def test_publish_bytes_generates_uuid4_header_and_logs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, client = await _connected_service(monkeypatch)

    with captured_log_events(nats_messaging) as events:
        await service.publish("alerts.raw", b"raw-bytes")

    client.publish.assert_awaited_once()
    call = client.publish.await_args
    assert call is not None
    assert call.args == ("alerts.raw", b"raw-bytes")
    generated_id = uuid.UUID(call.kwargs["headers"]["Nats-Msg-Id"])
    assert generated_id.version == 4
    assert events == [
        {
            "event": "Published to %s",
            "positional_args": ("alerts.raw",),
            "log_level": "debug",
        }
    ]


@pytest.mark.anyio
async def test_publish_errors_do_not_emit_debug_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    disconnected = NatsService()
    with (
        captured_log_events(nats_messaging) as disconnected_events,
        pytest.raises(RuntimeError, match="Not connected to NATS"),
    ):
        await disconnected.publish("alerts.raw", b"payload")
    assert disconnected_events == []

    service, client = await _connected_service(monkeypatch)
    client.is_connected = False
    with (
        captured_log_events(nats_messaging) as dropped_events,
        pytest.raises(RuntimeError, match="Not connected to NATS"),
    ):
        await service.publish("alerts.raw", b"payload")
    client.publish.assert_not_awaited()
    assert dropped_events == []

    client.is_connected = True
    with (
        captured_log_events(nats_messaging) as type_events,
        pytest.raises(TypeError, match="Type is not JSON serializable: object"),
    ):
        await service.publish("alerts.raw", {"bad": object()})
    client.publish.assert_not_awaited()
    assert type_events == []

    client.publish.side_effect = ConnectionError("broker lost")
    with (
        captured_log_events(nats_messaging) as transport_events,
        pytest.raises(ConnectionError, match="broker lost"),
    ):
        await service.publish("alerts.raw", b"payload", msg_id="retry-1")
    client.publish.assert_awaited_once_with(
        "alerts.raw", b"payload", headers={"Nats-Msg-Id": "retry-1"}
    )
    assert transport_events == []


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("queue", "expected_transport_queue"),
    [
        ("workers", "workers"),
        (None, ""),
    ],
    ids=["named-queue", "no-queue"],
)
async def test_subscribe_wraps_messages_tracks_subscription_and_logs(
    monkeypatch: pytest.MonkeyPatch,
    queue: str | None,
    expected_transport_queue: str,
) -> None:
    service, client = await _connected_service(monkeypatch)
    sub = MagicMock()
    sub.unsubscribe = AsyncMock()
    client.subscribe.return_value = sub
    received: list[NatsMessage] = []

    async def handle(message: NatsMessage) -> None:
        received.append(message)

    with captured_log_events(nats_messaging) as events:
        await service.subscribe("orders.created", handle, queue=queue)

    client.subscribe.assert_awaited_once()
    call = client.subscribe.await_args
    assert call is not None
    assert call.args == ("orders.created",)
    assert call.kwargs["queue"] == expected_transport_queue
    assert events == [
        {
            "event": "Subscribed to %s (queue=%s)",
            "positional_args": ("orders.created", queue),
            "log_level": "info",
        }
    ]

    raw_headers = {"trace": "abc-1"}
    callback = call.kwargs["cb"]
    await callback(
        SimpleNamespace(
            subject="orders.created",
            data=b'{"step": 1}',
            reply="inbox.1",
            headers=raw_headers,
        )
    )
    raw_headers["trace"] = "mutated"
    await callback(
        SimpleNamespace(
            subject="orders.created",
            data=b'{"step": 2}',
            reply=None,
            headers={},
        )
    )
    await callback(
        SimpleNamespace(
            subject="orders.created",
            data=b'{"step": 3}',
            reply=None,
            headers=None,
        )
    )

    assert received == [
        NatsMessage(
            subject="orders.created",
            data=b'{"step": 1}',
            reply="inbox.1",
            headers={"trace": "abc-1"},
        ),
        NatsMessage(
            subject="orders.created",
            data=b'{"step": 2}',
            reply=None,
            headers=None,
        ),
        NatsMessage(
            subject="orders.created",
            data=b'{"step": 3}',
            reply=None,
            headers=None,
        ),
    ]

    with captured_log_events(nats_messaging) as close_events:
        await service.close()

    sub.unsubscribe.assert_awaited_once_with()
    client.drain.assert_awaited_once_with()
    assert service.is_connected is False
    assert close_events == [{"event": "NATS connection closed", "log_level": "info"}]


@pytest.mark.anyio
async def test_subscribe_errors_do_not_emit_info_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def handle(message: NatsMessage) -> None:
        return None

    disconnected = NatsService()
    with (
        captured_log_events(nats_messaging) as disconnected_events,
        pytest.raises(RuntimeError, match="Not connected to NATS"),
    ):
        await disconnected.subscribe("orders.created", handle)
    assert disconnected_events == []

    service, client = await _connected_service(monkeypatch)
    client.is_connected = False
    with (
        captured_log_events(nats_messaging) as dropped_events,
        pytest.raises(RuntimeError, match="Not connected to NATS"),
    ):
        await service.subscribe("orders.created", handle)
    client.subscribe.assert_not_awaited()
    assert dropped_events == []

    client.is_connected = True
    client.subscribe.side_effect = ConnectionError("subscribe failed")
    with (
        captured_log_events(nats_messaging) as transport_events,
        pytest.raises(ConnectionError, match="subscribe failed"),
    ):
        await service.subscribe("orders.created", handle, queue="workers")
    client.subscribe.assert_awaited_once()
    assert transport_events == []


@pytest.mark.anyio
async def test_close_unsubscribes_before_drain_clears_subs_and_is_idempotent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, first_client = await _connected_service(monkeypatch)
    order: list[str] = []

    async def unsub_first() -> None:
        order.append("unsub-1")

    async def unsub_second() -> None:
        order.append("unsub-2")

    async def drain_first() -> None:
        order.append("drain-1")

    sub_first = MagicMock()
    sub_first.unsubscribe = AsyncMock(side_effect=unsub_first)
    sub_second = MagicMock()
    sub_second.unsubscribe = AsyncMock(side_effect=unsub_second)
    first_client.subscribe.side_effect = [sub_first, sub_second]
    first_client.drain.side_effect = drain_first

    async def handle(message: NatsMessage) -> None:
        return None

    await service.subscribe("orders.a", handle)
    await service.subscribe("orders.b", handle, queue="group")

    with captured_log_events(nats_messaging) as close_events:
        await service.close()

    assert order == ["unsub-1", "unsub-2", "drain-1"]
    assert service.is_connected is False
    assert close_events == [{"event": "NATS connection closed", "log_level": "info"}]

    with captured_log_events(nats_messaging) as repeat_events:
        await service.close()

    assert repeat_events == []
    assert service.is_connected is False
    first_client.drain.assert_awaited_once_with()
    sub_first.unsubscribe.assert_awaited_once_with()
    sub_second.unsubscribe.assert_awaited_once_with()

    with pytest.raises(RuntimeError, match="Not connected to NATS"):
        await service.publish("orders.a", b"after-close")
    with pytest.raises(RuntimeError, match="Not connected to NATS"):
        await service.subscribe("orders.a", handle)

    second_client = MagicMock()
    second_client.is_connected = True
    second_client.drain = AsyncMock()
    second_client.jetstream = MagicMock(return_value=MagicMock())
    monkeypatch.setattr("nats.connect", AsyncMock(return_value=second_client))
    await service.connect()

    with captured_log_events(nats_messaging) as second_close_events:
        await service.close()

    sub_first.unsubscribe.assert_awaited_once_with()
    sub_second.unsubscribe.assert_awaited_once_with()
    second_client.drain.assert_awaited_once_with()
    assert service.is_connected is False
    assert second_close_events == [
        {"event": "NATS connection closed", "log_level": "info"}
    ]


@pytest.mark.anyio
async def test_close_when_never_connected_is_silent_noop() -> None:
    service = NatsService()

    with captured_log_events(nats_messaging) as events:
        await service.close()

    assert events == []
    assert service.is_connected is False
