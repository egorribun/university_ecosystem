"""Publishing and subscription contract of the NATS messaging service."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services import nats_messaging
from app.services.nats_messaging import NatsMessage, NatsService


class _UnsupportedPayload:
    pass


def _make_fake_client(
    *,
    is_connected: bool = True,
    jetstream: object | None = None,
) -> MagicMock:
    client = MagicMock()
    client.is_connected = is_connected
    client.jetstream.return_value = jetstream if jetstream is not None else MagicMock()
    client.publish = AsyncMock()
    client.drain = AsyncMock()
    client.subscribe = AsyncMock()
    return client


@pytest.mark.asyncio
async def test_nats_service_defaults_and_list_servers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    default_client = _make_fake_client()
    connect_mock = AsyncMock(return_value=default_client)
    monkeypatch.setattr(nats_messaging.nats, "connect", connect_mock)

    default_service = NatsService()
    assert default_service._js is None
    await default_service.connect()

    connect_mock.assert_awaited_once_with(
        servers=["nats://localhost:4222"],
        name="university-ecosystem",
        reconnect_time_wait=2,
        max_reconnect_attempts=-1,
    )

    connect_mock.reset_mock()
    servers = ["nats://one:4222", "nats://two:4222"]
    cluster_service = NatsService(servers=servers)
    await cluster_service.connect()

    assert connect_mock.await_args is not None
    assert connect_mock.await_args.kwargs["servers"] == servers


@pytest.mark.asyncio
async def test_nats_service_connect_and_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    servers = ["nats://alpha:4222", "nats://beta:4222"]
    client = _make_fake_client()
    monkeypatch.setattr(nats_messaging.nats, "connect", AsyncMock(return_value=client))

    service = NatsService(servers=servers)
    await service.connect()
    await service.close()

    client.drain.assert_awaited_once_with()
    assert service.is_connected is False


@pytest.mark.asyncio
async def test_nats_service_publish_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    disconnected = NatsService()
    with pytest.raises(RuntimeError, match=r"^Not connected to NATS$"):
        await disconnected.publish("orders.created", b"payload")

    client = _make_fake_client()
    monkeypatch.setattr(nats_messaging.nats, "connect", AsyncMock(return_value=client))
    service = NatsService()
    await service.connect()

    with pytest.raises(TypeError) as exc_info:
        await service.publish("orders.created", {"bad": _UnsupportedPayload()})
    assert exc_info.value.args == (
        "Type is not JSON serializable: _UnsupportedPayload",
    )
    client.publish.assert_not_awaited()

    await service.publish("orders.created", b"payload", msg_id="msg-1")
    client.publish.assert_awaited_once_with(
        "orders.created", b"payload", headers={"Nats-Msg-Id": "msg-1"}
    )


@pytest.mark.asyncio
async def test_nats_service_subscribe_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _noop_handler(_msg: NatsMessage) -> None:
        return None

    disconnected = NatsService()
    with pytest.raises(RuntimeError, match=r"^Not connected to NATS$"):
        await disconnected.subscribe("orders.created", _noop_handler)

    fake_sub = MagicMock()
    fake_sub.unsubscribe = AsyncMock()
    captured_calls: list[tuple[str, str]] = []
    received: list[NatsMessage] = []
    raw_headers = {"Trace-Id": "trace-1"}

    async def _fake_subscribe(
        subject: str,
        *,
        queue: str,
        cb: Callable[[object], Awaitable[None]],
    ) -> MagicMock:
        captured_calls.append((subject, queue))
        await cb(
            SimpleNamespace(
                subject=subject,
                data=b'{"ok":true}',
                reply="reply.inbox",
                headers=raw_headers if queue else {},
            )
        )
        return fake_sub

    client = _make_fake_client()
    client.subscribe = AsyncMock(side_effect=_fake_subscribe)
    monkeypatch.setattr(nats_messaging.nats, "connect", AsyncMock(return_value=client))

    async def _collect(msg: NatsMessage) -> None:
        received.append(msg)

    service = NatsService()
    await service.connect()

    await service.subscribe("orders.created", _collect, queue="workers")
    await service.subscribe("orders.deleted", _collect, queue=None)

    assert captured_calls == [
        ("orders.created", "workers"),
        ("orders.deleted", ""),
    ]
    assert len(received) == 2
    assert received[0] == NatsMessage(
        subject="orders.created",
        data=b'{"ok":true}',
        reply="reply.inbox",
        headers={"Trace-Id": "trace-1"},
    )
    assert received[0].headers is not raw_headers
    assert received[1] == NatsMessage(
        subject="orders.deleted",
        data=b'{"ok":true}',
        reply="reply.inbox",
        headers=None,
    )

    await service.close()
    assert fake_sub.unsubscribe.await_count == 2
