"""Focused lifecycle contracts for the WebSocket connection manager."""

from __future__ import annotations

import asyncio
import json
import uuid
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import WebSocket
from sqlalchemy.exc import SQLAlchemyError
from starlette.types import Message as ASGIMessage

from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_concurrent_connects_cannot_bypass_per_user_connection_limit() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    first = AsyncMock(spec=WebSocket)
    second = AsyncMock(spec=WebSocket)
    first_accept_started = asyncio.Event()
    release_first_accept = asyncio.Event()
    second_connect_started = asyncio.Event()

    async def hold_first_accept(**_kwargs: object) -> None:
        first_accept_started.set()
        await release_first_accept.wait()

    async def connect_second() -> bool:
        second_connect_started.set()
        return await manager.connect(second, user_id, session_jti="session")

    first.accept.side_effect = hold_first_accept
    settings = SimpleNamespace(
        ws_max_connections_per_user=1,
        ws_message_rate=2.0,
        ws_message_burst=3.0,
    )

    with patch.object(module, "settings", settings):
        first_task = asyncio.create_task(
            manager.connect(first, user_id, session_jti="session")
        )
        await first_accept_started.wait()
        second_task = asyncio.create_task(connect_second())
        await second_connect_started.wait()

        try:
            # The first socket is suspended inside accept while holding the
            # manager lock; the competing socket must not be accepted yet.
            assert manager._lock.locked()
            second.accept.assert_not_awaited()
        finally:
            release_first_accept.set()
            first_result, second_result = await asyncio.gather(
                first_task, second_task, return_exceptions=True
            )

    assert first_result is True
    assert second_result is False
    first.accept.assert_awaited_once_with()
    second.accept.assert_not_awaited()
    second.close.assert_awaited_once_with(code=1008, reason="Connection limit exceeded")
    assert manager.active_connections == {user_id: {first}}
    assert manager.connection_users == {first: user_id}
    assert set(manager.rate_limiters) == {first}


@pytest.mark.parametrize("with_uuid_message", [False, True], ids=["plain", "uuid-chat"])
@pytest.mark.asyncio
async def test_send_to_user_uses_real_websocket_json_boundary(
    with_uuid_message: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws.connection_manager import ConnectionManager
    from app.api.ws.serializers import serialize_message

    recipient_id = uuid.uuid4()
    message_id = uuid.uuid4()
    chat_id = uuid.uuid4()
    sender_id = uuid.uuid4()
    reply_id = uuid.uuid4()
    if with_uuid_message:
        message = SimpleNamespace(
            id=message_id,
            chat_id=chat_id,
            sender_id=sender_id,
            content="Live message",
            created_at=datetime(2026, 10, 21, 12, 0, tzinfo=UTC),
            read_status=False,
            read_at=None,
            edited_at=None,
            deleted_at=None,
            forwarded_from_name=None,
            sender=None,
            attachments=[],
        )
        replied = SimpleNamespace(
            id=reply_id,
            sender_id=recipient_id,
            sender=None,
            content="Quoted message",
            deleted_at=None,
        )
        payload = {
            "type": "new_message",
            "chat_id": str(chat_id),
            "message": serialize_message(message, replied=replied),
        }
    else:
        payload = {"type": "ping", "active": True}
    original_payload = deepcopy(payload)
    sent_frames: list[ASGIMessage] = []

    async def receive() -> ASGIMessage:
        return {"type": "websocket.connect"}

    async def send(frame: ASGIMessage) -> None:
        sent_frames.append(frame)

    websocket = WebSocket(
        {"type": "websocket", "path": "/ws", "headers": []},
        receive,
        send,
    )
    manager = ConnectionManager()
    monkeypatch.setattr(
        "app.api.ws.connection_manager._resolve_user_from_ids",
        AsyncMock(return_value=(SimpleNamespace(id=recipient_id), "session")),
    )
    assert await manager.connect(websocket, recipient_id, session_jti="session")
    try:
        assert await manager.send_to_user(recipient_id, payload) == 1
        wire_frames = [
            frame for frame in sent_frames if frame["type"] == "websocket.send"
        ]
        assert len(wire_frames) == 1
        decoded = json.loads(wire_frames[0]["text"])
        if with_uuid_message:
            assert decoded["type"] == "new_message"
            assert decoded["chat_id"] == str(chat_id)
            assert decoded["message"]["id"] == str(message_id)
            assert decoded["message"]["chat_id"] == str(chat_id)
            assert decoded["message"]["sender_id"] == str(sender_id)
            assert decoded["message"]["reply_to"]["id"] == str(reply_id)
            assert decoded["message"]["reply_to"]["sender_id"] == str(recipient_id)
            assert decoded["message"]["created_at"] == "2026-10-21T12:00:00+00:00"
        else:
            assert decoded == payload
        assert payload == original_payload
        assert manager.is_online(recipient_id)
    finally:
        await manager.disconnect(websocket)
        await websocket.close()


def _limits(**overrides: object) -> SimpleNamespace:
    values = {
        "ws_max_connections_per_user": 2,
        "ws_message_rate": 0.0,
        "ws_message_burst": 1.0,
        "presence_ping_min_interval_seconds": 0,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


@pytest.mark.asyncio
async def test_connection_lifecycle_is_logged_and_rate_limited() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    first, second = AsyncMock(spec=WebSocket), AsyncMock(spec=WebSocket)

    with (
        patch.object(module, "settings", _limits(ws_max_connections_per_user=1)),
        patch.object(module, "_room_semaphores", {}),
        captured_log_events(module) as events,
    ):
        assert await manager.connect(first, user_id, session_jti="one") is True
        assert await manager.connect(second, user_id, session_jti="two") is False
        allowed = [manager.check_rate_limit(first) for _ in range(2)]
        assert await manager.disconnect(second) is None
        assert await manager.disconnect(first) == user_id

    assert allowed == [True, False]
    assert events == [
        {"event": "ws_connected", "log_level": "info"},
        {
            "event": "ws_connection_limit_reached",
            "log_level": "warning",
            "current": 1,
            "limit": 1,
        },
        {"event": "ws_disconnected", "log_level": "info"},
    ]
    assert manager.is_online(user_id) is False


@pytest.mark.asyncio
async def test_room_limits_are_dropped_only_after_the_last_connection_closes() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    first, second = AsyncMock(spec=WebSocket), AsyncMock(spec=WebSocket)
    saved = dict(module._room_semaphores)
    try:
        module._room_semaphores.clear()
        with patch.object(module, "settings", _limits()):
            await manager.connect(first, uuid.uuid4(), session_jti="one")
            await manager.connect(second, uuid.uuid4(), session_jti="two")
        room = await module._get_room_semaphore("room")

        await manager.disconnect(first)
        assert await module._get_room_semaphore("room") is room

        with captured_log_events(module) as events:
            await manager.disconnect(second)
        assert await module._get_room_semaphore("room") is not room
    finally:
        module._room_semaphores.clear()
        module._room_semaphores.update(saved)

    assert events[-1] == {
        "event": "Cleaned up %d stale room semaphores",
        "log_level": "debug",
        "positional_args": (1,),
    }


@pytest.mark.asyncio
async def test_a_known_room_does_not_wait_for_the_registry_lock() -> None:
    from app.api.ws import connection_manager as module

    with patch.object(module, "_room_semaphores", {}):
        room = await module._get_room_semaphore("known-room")

        async with module._get_room_semaphores_lock():
            async with asyncio.timeout(5):
                assert await module._get_room_semaphore("known-room") is room


@pytest.mark.asyncio
async def test_a_slow_room_does_not_hold_back_another_room() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    slow_room, quick_room = uuid.uuid4(), uuid.uuid4()
    slow_users = [uuid.uuid4() for _ in range(module._MAX_CONCURRENT_SENDS_PER_ROOM)]
    quick_user = uuid.uuid4()
    release = asyncio.Event()
    every_slow_slot_taken = asyncio.Event()
    waiting: list[uuid.UUID] = []

    async def participants(chat_id: uuid.UUID) -> list[uuid.UUID]:
        return slow_users if chat_id == slow_room else [quick_user]

    async def send(user_id: uuid.UUID, message: dict[str, object]) -> int:
        if user_id != quick_user:
            waiting.append(user_id)
            if len(waiting) == len(slow_users):
                every_slow_slot_taken.set()
            await release.wait()
        return 1

    with (
        patch.object(manager, "_get_chat_participants", side_effect=participants),
        patch.object(manager, "send_to_user", side_effect=send),
        patch("app.core.nats_broker.broker", SimpleNamespace(publish_core=AsyncMock())),
    ):
        blocked = asyncio.create_task(manager.broadcast_to_chat(slow_room, {}))
        try:
            async with asyncio.timeout(5):
                await every_slow_slot_taken.wait()
                assert await manager.broadcast_to_chat(quick_room, {}) == 1
        finally:
            release.set()
        assert await blocked == len(slow_users)


@pytest.mark.asyncio
async def test_a_failed_mirror_publish_is_logged_with_its_chat() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    chat_id = uuid.uuid4()
    error = ConnectionError("broker away")
    broker = SimpleNamespace(publish_core=AsyncMock(side_effect=error))

    with (
        patch.object(manager, "_get_chat_participants", new=AsyncMock(return_value=[])),
        patch("app.core.nats_broker.broker", broker),
        captured_log_events(module) as events,
    ):
        assert await manager.broadcast_to_chat(chat_id, {"type": "notice"}) == 0

    assert events == [
        {
            "event": "ws-hub mirror publish failed (self-heal via refetch): "
            "chat=%s err=%s",
            "log_level": "debug",
            "positional_args": (chat_id, error),
        }
    ]


@pytest.mark.asyncio
async def test_a_failed_socket_is_logged_and_dropped() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    socket = AsyncMock(spec=WebSocket)
    socket.send_json.side_effect = ConnectionError("gone")

    with (
        patch.object(module, "settings", _limits()),
        patch.object(
            module,
            "validate_borrowed_ws_session",
            new=AsyncMock(return_value=True),
        ) as validate,
    ):
        await manager.connect(socket, user_id, session_jti="one")
        borrowed = object()
        with captured_log_events(module) as events:
            assert await manager.send_to_user(user_id, {}, db_session=borrowed) == 0

    assert isinstance(validate.await_args.args[3], asyncio.Lock)
    assert events == [
        {
            "event": "ws_send_failed",
            "log_level": "warning",
            "exception_type": "ConnectionError",
        },
        {"event": "ws_batch_disconnected", "log_level": "info"},
    ]
    assert manager.is_online(user_id) is False


@pytest.mark.parametrize(
    ("interval", "elapsed", "sent"),
    [
        (0, -1, True),
        (-5, -1, True),
        (1, 0.5, False),
        (2, 1, False),
        (2, 2, True),
    ],
    ids=["off", "negative", "within-one", "within-two", "exactly-due"],
)
def test_presence_is_repeated_no_sooner_than_the_interval(
    interval: int, elapsed: float, sent: bool
) -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    last = datetime(2026, 5, 1, 12, 0, tzinfo=UTC)
    manager._last_presence_sent_at[user_id] = last

    with patch.object(
        module,
        "settings",
        _limits(presence_ping_min_interval_seconds=interval),
    ):
        allowed = manager._should_broadcast_presence(
            user_id, last + timedelta(seconds=elapsed), force=False
        )

    assert allowed is sent


@pytest.mark.asyncio
async def test_presence_is_published_to_the_other_instances() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()

    with (
        patch.object(module, "settings", _limits()),
        patch(
            "app.api.ws.presence.presence_pubsub.publish", new=AsyncMock()
        ) as publish,
        patch(
            "app.api.ws.presence._get_presence_audience",
            new=AsyncMock(return_value=[]),
        ),
    ):
        await manager.broadcast_presence(user_id, True, None, source="test")

    publish.assert_awaited_once_with(
        {"type": "presence", "user_id": user_id, "active": True, "last_seen": None}
    )


async def _broadcast_on_a_borrowed_session(
    validate, recipients: list[uuid.UUID]
) -> tuple[int, AsyncMock]:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    publish = AsyncMock()
    with (
        patch.object(module, "settings", _limits()),
        patch.object(module, "_room_semaphores", {}),
        patch.object(module, "validate_borrowed_ws_session", new=validate),
        patch.object(
            manager, "_get_chat_participants", AsyncMock(return_value=recipients)
        ),
        patch("app.core.nats_broker.broker", SimpleNamespace(publish_core=publish)),
    ):
        for user_id in recipients:
            await manager.connect(
                AsyncMock(spec=WebSocket), user_id, session_jti=str(user_id)
            )
        async with asyncio.timeout(5):
            sent = await manager.broadcast_to_chat(
                uuid.uuid4(), {"type": "message"}, db_session=object()
            )
    return sent, publish


@pytest.mark.asyncio
async def test_recipients_of_a_broadcast_take_turns_on_the_borrowed_session() -> None:
    inside: list[uuid.UUID] = []
    most_at_once = 0

    async def validate(user_id, session_jti, session, lock) -> bool:
        nonlocal most_at_once
        async with lock:
            inside.append(user_id)
            # Let every other recipient run; only the shared lock holds it back.
            for _ in range(3):
                await asyncio.sleep(0)
            most_at_once = max(most_at_once, len(inside))
            inside.remove(user_id)
        return True

    sent, _publish = await _broadcast_on_a_borrowed_session(
        validate, [uuid.uuid4(), uuid.uuid4(), uuid.uuid4()]
    )

    assert sent == 3
    assert most_at_once == 1


@pytest.mark.asyncio
async def test_one_failing_recipient_does_not_stop_a_broadcast() -> None:
    broken, healthy = uuid.uuid4(), uuid.uuid4()

    async def validate(user_id, session_jti, session, lock) -> bool:
        if user_id == broken:
            raise SQLAlchemyError("session lost")
        return True

    sent, publish = await _broadcast_on_a_borrowed_session(validate, [broken, healthy])

    assert sent == 1
    publish.assert_awaited_once()


def test_connections_are_served_after_the_event_loop_was_replaced() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()

    async def connect_two_at_once() -> list[bool]:
        release = asyncio.Event()

        async def accept() -> None:
            await release.wait()

        first, second = AsyncMock(spec=WebSocket), AsyncMock(spec=WebSocket)
        first.accept.side_effect = accept
        tasks = [
            asyncio.create_task(
                manager.connect(socket, uuid.uuid4(), session_jti="one")
            )
            for socket in (first, second)
        ]
        # One turn: the first holds the lock, the second waits for it.
        await asyncio.sleep(0)
        release.set()
        async with asyncio.timeout(5):
            return await asyncio.gather(*tasks)

    with patch.object(module, "settings", _limits()):
        assert asyncio.run(connect_two_at_once()) == [True, True]
        assert asyncio.run(connect_two_at_once()) == [True, True]


def test_each_event_loop_gets_its_own_presence_limit() -> None:
    from app.api.ws import connection_manager as module

    async def limit() -> asyncio.Semaphore:
        first = module._get_presence_semaphore()
        assert module._get_presence_semaphore() is first
        return first

    with patch.object(module, "_PRESENCE_SEMAPHORE", None):
        assert asyncio.run(limit()) is not asyncio.run(limit())
