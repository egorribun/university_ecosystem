"""Behavioral coverage closure for WebSocket connection management."""

from __future__ import annotations

import asyncio
import uuid
from contextlib import asynccontextmanager, contextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import WebSocket


@pytest.mark.asyncio
async def test_rate_limiter_refills_and_rejects_when_empty() -> None:
    from app.api.ws import connection_manager as module

    limiter = module.WebSocketRateLimiter(rate=1.0, capacity=1.0)
    loop = SimpleNamespace(time=MagicMock(side_effect=[100.0, 100.0, 101.0]))
    with patch.object(module.asyncio, "get_running_loop", return_value=loop):
        assert limiter.consume() is True
        assert limiter.consume() is False
        assert limiter.consume() is True


@pytest.mark.asyncio
async def test_lazy_semaphores_reuse_and_cleanup_stale_rooms() -> None:
    from app.api.ws import connection_manager as module

    module._PRESENCE_SEMAPHORE = None
    assert module._get_presence_semaphore() is module._get_presence_semaphore()

    module._room_semaphores.clear()
    module._room_semaphores_lock = None
    room_lock = module._get_room_semaphores_lock()
    assert module._get_room_semaphores_lock() is room_lock
    first = await module._get_room_semaphore("room-a")
    assert await module._get_room_semaphore("room-a") is first

    raced = object()

    class LockThatPopulatesRoom:
        async def __aenter__(self):
            module._room_semaphores["room-raced"] = raced
            return self

        async def __aexit__(self, *_args):
            return None

    module._room_semaphores.pop("room-raced", None)
    with patch.object(
        module,
        "_get_room_semaphores_lock",
        return_value=LockThatPopulatesRoom(),
    ):
        assert await module._get_room_semaphore("room-raced") is raced

    await module.cleanup_room_semaphores({"room-a"})
    assert "room-raced" not in module._room_semaphores
    await module.cleanup_room_semaphores(set(module._room_semaphores))
    module._room_semaphores.clear()


@pytest.mark.asyncio
async def test_stale_room_semaphores_are_counted_in_the_log() -> None:
    from app.api.ws import connection_manager as module

    module._room_semaphores.clear()
    module._room_semaphores.update(dict.fromkeys(("kept", "old", "older"), object()))

    with patch.object(module, "logger") as log:
        await module.cleanup_room_semaphores({"kept"})
        await module.cleanup_room_semaphores({"kept"})

    assert set(module._room_semaphores) == {"kept"}
    log.debug.assert_called_once_with("Cleaned up %d stale room semaphores", 2)
    module._room_semaphores.clear()


@pytest.mark.asyncio
async def test_connect_subprotocol_and_per_user_limit() -> None:
    from app.api.ws import connection_manager as module

    settings = SimpleNamespace(
        ws_max_connections_per_user=1,
        ws_message_rate=2.0,
        ws_message_burst=3.0,
    )
    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    first = AsyncMock(spec=WebSocket)
    second = AsyncMock(spec=WebSocket)
    with patch.object(module, "settings", settings):
        assert (
            await manager.connect(
                first, user_id, session_jti="session", subprotocol="chat.v1"
            )
            is True
        )
        assert await manager.connect(second, user_id, session_jti="session") is False
    first.accept.assert_awaited_once_with(subprotocol="chat.v1")
    second.close.assert_awaited_once_with(code=1008, reason="Connection limit exceeded")


@pytest.mark.asyncio
async def test_disconnect_unknown_and_rate_limit_lookup_paths() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    websocket = AsyncMock(spec=WebSocket)
    assert await manager.disconnect(websocket) is None
    assert manager.check_rate_limit(websocket) is True
    limiter = MagicMock()
    limiter.consume.side_effect = [False, True]
    manager.rate_limiters[websocket] = limiter
    assert manager.check_rate_limit(websocket) is False
    assert manager.check_rate_limit(websocket) is True


@pytest.mark.asyncio
async def test_send_to_user_empty_and_unmapped_dead_connection() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    assert await manager.send_to_user(user_id, {"type": "empty"}) == 0

    dead = AsyncMock(spec=WebSocket)
    dead.send_json.side_effect = RuntimeError("closed")
    manager.active_connections[user_id] = {dead}
    manager.connection_sessions[dead] = "session"
    with patch.object(
        module, "_resolve_user_from_ids", AsyncMock(return_value=(object(), "session"))
    ):
        assert await manager.send_to_user(user_id, {"type": "dead"}) == 0
    assert dead not in manager.rate_limiters


@pytest.mark.asyncio
async def test_participants_are_reloaded_for_every_broadcast() -> None:
    from app.api.ws import connection_manager as module

    chat_id = uuid.uuid4()
    first, second = uuid.uuid4(), uuid.uuid4()
    repo = MagicMock()
    repo.get_participants = AsyncMock(side_effect=[[first], [second]])

    @asynccontextmanager
    async def session():
        yield object()

    manager = module.ConnectionManager(session_factory=session)
    with patch.object(module, "ChatRepository", return_value=repo):
        assert await manager._get_chat_participants(chat_id) == [first]
        assert await manager._get_chat_participants(chat_id) == [second]
    assert repo.get_participants.await_count == 2


@pytest.mark.asyncio
async def test_participant_lookup_uses_injected_session_factory() -> None:
    from app.api.ws import connection_manager as module

    chat_id = uuid.uuid4()
    participants = [uuid.uuid4(), uuid.uuid4()]
    repo = MagicMock()
    repo.get_participants = AsyncMock(return_value=participants)

    @asynccontextmanager
    async def invalid_context():
        yield MagicMock()

    class Factory:
        def __call__(self):
            return invalid_context()

    manager = module.ConnectionManager(session_factory=Factory())
    with patch.object(module, "ChatRepository", return_value=repo):
        result = await manager._get_chat_participants(chat_id)
    assert result == participants
    repo.get_participants.assert_awaited_once_with(chat_id)


@pytest.mark.asyncio
async def test_participant_lookup_uses_global_factory_fallback() -> None:
    from app.api.ws import connection_manager as module

    chat_id = uuid.uuid4()
    participants = [uuid.uuid4()]
    repo = MagicMock()
    repo.get_participants = AsyncMock(return_value=participants)

    class SessionFactory:
        def __call__(self):
            class Context:
                async def __aenter__(self):
                    return MagicMock()

                async def __aexit__(self, *_args):
                    return None

            return Context()

    manager = module.ConnectionManager()
    with (
        patch.object(module, "ChatRepository", return_value=repo),
        patch("app.core.database.async_session", new=SessionFactory()),
    ):
        result = await manager._get_chat_participants(chat_id)
    assert result == participants


@pytest.mark.asyncio
async def test_broadcast_to_chat_excludes_sender_and_mirrors_to_nats() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    chat_id = uuid.uuid4()
    sender = uuid.uuid4()
    recipient = uuid.uuid4()
    manager._get_chat_participants = AsyncMock(return_value=[sender, recipient])
    manager.send_to_user = AsyncMock(return_value=1)
    broker = SimpleNamespace(publish_core=AsyncMock())
    message = {"type": "chat.message", "text": "hello"}
    module._room_semaphores.clear()
    with patch("app.core.nats_broker.broker", broker):
        sent = await manager.broadcast_to_chat(chat_id, message, exclude_user_id=sender)
    assert sent == 1
    manager.send_to_user.assert_awaited_once_with(recipient, message)
    broker.publish_core.assert_awaited_once()


@pytest.mark.asyncio
async def test_broadcast_to_chat_keeps_local_delivery_when_nats_fails() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    chat_id = uuid.uuid4()
    recipient = uuid.uuid4()
    manager._get_chat_participants = AsyncMock(return_value=[recipient])
    manager.send_to_user = AsyncMock(return_value=2)
    broker = SimpleNamespace(
        publish_core=AsyncMock(side_effect=ConnectionError("down"))
    )
    with patch("app.core.nats_broker.broker", broker):
        assert await manager.broadcast_to_chat(chat_id, {"type": "message"}) == 2


@pytest.mark.asyncio
async def test_broadcast_to_chat_can_propagate_nats_failure_for_outbox_retry() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    chat_id = uuid.uuid4()
    recipient = uuid.uuid4()
    manager._get_chat_participants = AsyncMock(return_value=[recipient])
    manager.send_to_user = AsyncMock(return_value=1)
    broker = SimpleNamespace(
        publish_core=AsyncMock(side_effect=ConnectionError("nats unavailable"))
    )

    with (
        patch("app.core.nats_broker.broker", broker),
        pytest.raises(ConnectionError, match="nats unavailable"),
    ):
        await manager.broadcast_to_chat(
            chat_id,
            {"type": "message_edited", "room": str(chat_id)},
            propagate_nats_failure=True,
        )

    manager.send_to_user.assert_awaited_once_with(
        recipient, {"type": "message_edited", "room": str(chat_id)}
    )


def test_presence_throttle_decision_matrix() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    now = datetime.now(UTC)
    with patch.object(
        module, "settings", SimpleNamespace(presence_ping_min_interval_seconds=10)
    ):
        assert manager._should_broadcast_presence(user_id, now, force=False) is True
        manager._last_presence_sent_at[user_id] = now
        assert manager._should_broadcast_presence(user_id, now, force=False) is False
        manager._last_presence_sent_at[user_id] = now - timedelta(seconds=11)
        assert manager._should_broadcast_presence(user_id, now, force=False) is True
        assert manager._should_broadcast_presence(user_id, now, force=True) is True

    with patch.object(
        module, "settings", SimpleNamespace(presence_ping_min_interval_seconds=-1)
    ):
        assert manager._should_broadcast_presence(user_id, now, force=False) is True


@pytest.mark.asyncio
async def test_broadcast_presence_publishes_and_fans_out() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    recipient = uuid.uuid4()
    manager.send_to_user = AsyncMock(return_value=1)
    pubsub = SimpleNamespace(publish=AsyncMock())
    with (
        patch.object(
            module, "settings", SimpleNamespace(presence_ping_min_interval_seconds=0)
        ),
        patch(
            "app.api.ws.presence._get_presence_audience",
            new=AsyncMock(return_value={recipient}),
        ),
        patch("app.api.ws.presence.presence_pubsub", pubsub),
        patch.object(module, "record_presence_event") as event,
    ):
        result = await manager.broadcast_presence(
            user_id,
            True,
            datetime.now(UTC),
            source="test",
        )
    assert result == 1
    pubsub.publish.assert_awaited_once()
    event.assert_called_once_with("active", "test")


@pytest.mark.asyncio
async def test_broadcast_presence_throttle_and_empty_audience() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    manager._last_presence_sent_at[user_id] = datetime.now(UTC)
    with (
        patch.object(
            module, "settings", SimpleNamespace(presence_ping_min_interval_seconds=60)
        ),
        patch.object(module, "record_presence_throttled") as throttled,
        patch(
            "app.api.ws.presence._get_presence_audience", new=AsyncMock()
        ) as audience,
    ):
        assert (
            await manager.broadcast_presence(
                user_id, False, None, source="test", publish=False
            )
            == 0
        )
    throttled.assert_called_once_with("inactive", "test")
    audience.assert_not_awaited()

    with (
        patch.object(
            module, "settings", SimpleNamespace(presence_ping_min_interval_seconds=0)
        ),
        patch(
            "app.api.ws.presence._get_presence_audience",
            new=AsyncMock(return_value=set()),
        ),
        patch(
            "app.api.ws.presence.presence_pubsub",
            SimpleNamespace(publish=AsyncMock()),
        ),
    ):
        assert (
            await manager.broadcast_presence(user_id, False, None, source="test") == 0
        )


@pytest.mark.asyncio
async def test_broadcast_presence_can_skip_pubsub_publish() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    recipient = uuid.uuid4()
    manager.send_to_user = AsyncMock(return_value=1)
    pubsub = SimpleNamespace(publish=AsyncMock())
    with (
        patch.object(
            module, "settings", SimpleNamespace(presence_ping_min_interval_seconds=0)
        ),
        patch(
            "app.api.ws.presence._get_presence_audience",
            new=AsyncMock(return_value={recipient}),
        ),
        patch("app.api.ws.presence.presence_pubsub", pubsub),
    ):
        assert (
            await manager.broadcast_presence(
                user_id, True, None, source="test", publish=False
            )
            == 1
        )
    pubsub.publish.assert_not_awaited()


def test_connection_manager_dependency_prefers_app_state_then_global() -> None:
    from app.api.ws import connection_manager as module

    app_manager = object()
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(connection_manager=app_manager))
    )
    assert module.get_connection_manager(request) is app_manager
    fallback_request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    assert module.get_connection_manager(fallback_request) is module.manager


@pytest.mark.asyncio
async def test_outbox_broadcast_defers_while_nats_is_disconnected() -> None:
    """A disconnected broker defers the outbox event instead of failing it.

    Counting the disconnect as a failure spent the five-attempt budget
    within seconds and dead-lettered messages sent during a short NATS outage.
    """
    from app.api.ws import connection_manager as module
    from app.core.events import DurableEventDeferred
    from app.core.nats_broker import NatsTaskBroker

    manager = module.ConnectionManager()
    chat_id = uuid.uuid4()
    recipient = uuid.uuid4()
    participant_lookup = AsyncMock(return_value=[recipient])
    local_send = AsyncMock(return_value=1)
    broker = NatsTaskBroker()
    assert broker._nc is None

    with (
        patch.object(manager, "_get_chat_participants", participant_lookup),
        patch.object(manager, "send_to_user", local_send),
        patch("app.core.nats_broker.broker", broker),
        pytest.raises(DurableEventDeferred),
    ):
        await manager.broadcast_to_chat(
            chat_id,
            {"type": "message_edited", "room": str(chat_id)},
            propagate_nats_failure=True,
        )

    local_send.assert_awaited_once_with(
        recipient, {"type": "message_edited", "room": str(chat_id)}
    )


@pytest.mark.asyncio
async def test_connect_refuses_a_missing_session_before_accepting() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    websocket = AsyncMock(spec=WebSocket)
    assert await manager.connect(websocket, uuid.uuid4(), session_jti="") is False
    websocket.close.assert_awaited_once_with(
        code=4001, reason="Authentication required"
    )
    websocket.accept.assert_not_awaited()


@pytest.mark.asyncio
async def test_send_to_user_drops_connections_without_session_identity() -> None:
    from app.api.ws import connection_manager as module

    manager = module.ConnectionManager()
    user_id = uuid.uuid4()
    anonymous = AsyncMock(spec=WebSocket)
    closing_fails = AsyncMock(spec=WebSocket)
    closing_fails.close.side_effect = RuntimeError("already closed")
    manager.active_connections[user_id] = {anonymous, closing_fails}
    manager.connection_users[anonymous] = user_id
    manager.connection_users[closing_fails] = user_id
    manager.connection_sessions[anonymous] = ""
    manager.connection_sessions[closing_fails] = ""

    assert await manager.send_to_user(user_id, {"type": "x"}) == 0

    anonymous.close.assert_awaited_once_with(
        code=4001, reason="Session expired or revoked"
    )
    anonymous.send_json.assert_not_awaited()
    closing_fails.send_json.assert_not_awaited()
    assert user_id not in manager.active_connections


class _YieldOnce:
    """Awaitable that yields control to the event loop once without timers."""

    def __await__(self):
        yield


def test_loop_bound_helpers_require_running_loop_and_rebind_per_loop() -> None:
    from app.api.ws import connection_manager as module

    saved_presence = module._PRESENCE_SEMAPHORE
    saved_presence_loop = module._PRESENCE_SEMAPHORE_LOOP
    saved_room_lock = module._room_semaphores_lock
    saved_room_lock_loop = module._room_semaphores_lock_loop
    saved_rooms = dict(module._room_semaphores)
    try:
        module._PRESENCE_SEMAPHORE = None
        module._PRESENCE_SEMAPHORE_LOOP = None
        module._room_semaphores_lock = None
        module._room_semaphores_lock_loop = None
        module._room_semaphores.clear()

        with pytest.raises(RuntimeError):
            module._get_room_semaphores_lock()
        with pytest.raises(RuntimeError):
            module._get_presence_semaphore()

        async def _capture_helpers() -> tuple[object, object, object, object]:
            return (
                module._get_room_semaphores_lock(),
                module._get_room_semaphores_lock(),
                module._get_presence_semaphore(),
                module._get_presence_semaphore(),
            )

        lock_a1, lock_a2, sem_a1, sem_a2 = asyncio.run(_capture_helpers())
        assert lock_a1 is lock_a2
        assert sem_a1 is sem_a2

        lock_b1, lock_b2, sem_b1, sem_b2 = asyncio.run(_capture_helpers())
        assert lock_b1 is lock_b2
        assert sem_b1 is sem_b2
        assert lock_b1 is not lock_a1
        assert sem_b1 is not sem_a1

        manager = module.ConnectionManager()
        sync_lock_1 = manager._get_lock()
        sync_lock_2 = manager._get_lock()
        assert sync_lock_1 is sync_lock_2

        async def _capture_manager_lock() -> object:
            return manager._get_lock()

        loop_lock_a = asyncio.run(_capture_manager_lock())
        loop_lock_b = asyncio.run(_capture_manager_lock())
        assert loop_lock_a is not sync_lock_1
        assert loop_lock_b is not loop_lock_a
    finally:
        module._PRESENCE_SEMAPHORE = saved_presence
        module._PRESENCE_SEMAPHORE_LOOP = saved_presence_loop
        module._room_semaphores_lock = saved_room_lock
        module._room_semaphores_lock_loop = saved_room_lock_loop
        module._room_semaphores.clear()
        module._room_semaphores.update(saved_rooms)


@pytest.mark.asyncio
async def test_room_semaphore_evicts_oldest_entry_at_capacity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import connection_manager as module

    saved_rooms = dict(module._room_semaphores)
    saved_lock = module._room_semaphores_lock
    saved_lock_loop = module._room_semaphores_lock_loop
    try:
        module._room_semaphores.clear()
        module._room_semaphores_lock = None
        module._room_semaphores_lock_loop = None
        monkeypatch.setattr(module, "_MAX_ROOM_SEMAPHORES", 2)

        first = await module._get_room_semaphore("room-1")
        second = await module._get_room_semaphore("room-2")
        third = await module._get_room_semaphore("room-3")

        assert first is not third
        assert set(module._room_semaphores) == {"room-2", "room-3"}
        assert module._room_semaphores["room-2"] is second
        for _ in range(5):
            await third.acquire()
        assert third.locked() is True
        for _ in range(5):
            third.release()
    finally:
        module._room_semaphores_lock = saved_lock
        module._room_semaphores_lock_loop = saved_lock_loop
        module._room_semaphores.clear()
        module._room_semaphores.update(saved_rooms)


@pytest.mark.asyncio
async def test_participant_lookup_uses_injected_factory_without_global_fallback() -> (
    None
):
    from app.api.ws import connection_manager as module

    chat_id = uuid.uuid4()
    participant = uuid.uuid4()
    injected_session = object()
    seen_sessions: list[object] = []

    @asynccontextmanager
    async def injected_factory():
        yield injected_session

    def build_repo(session: object) -> MagicMock:
        seen_sessions.append(session)
        repo = MagicMock()
        repo.get_participants = AsyncMock(return_value=[participant])
        return repo

    def fail_global_fallback():
        raise AssertionError("global async_session fallback must not be used")

    manager = module.ConnectionManager(session_factory=injected_factory)
    with (
        patch.object(module, "ChatRepository", side_effect=build_repo),
        patch("app.core.database.async_session", side_effect=fail_global_fallback),
    ):
        assert await manager._get_chat_participants(chat_id) == [participant]

    assert seen_sessions == [injected_session]


@pytest.mark.asyncio
async def test_participant_lookup_with_borrowed_session_checks_freshness_under_no_autoflush() -> (
    None
):
    from app.api.ws import connection_manager as module

    chat_id = uuid.uuid4()
    participant = uuid.uuid4()
    events: list[str] = []
    no_autoflush_active = False

    class BorrowedSession:
        @property
        def no_autoflush(self):
            @contextmanager
            def _ctx():
                nonlocal no_autoflush_active
                no_autoflush_active = True
                events.append("enter_no_autoflush")
                try:
                    yield self
                finally:
                    no_autoflush_active = False
                    events.append("exit_no_autoflush")

            return _ctx()

    borrowed = BorrowedSession()

    async def check_fresh(session: object) -> None:
        assert session is borrowed
        assert no_autoflush_active is False
        events.append("require_fresh")

    def build_repo(session: object) -> MagicMock:
        assert session is borrowed

        async def get_participants(requested_chat_id: uuid.UUID) -> list[uuid.UUID]:
            assert requested_chat_id == chat_id
            assert no_autoflush_active is True
            events.append("get_participants")
            return [participant]

        repo = MagicMock()
        repo.get_participants = get_participants
        return repo

    def fail_factory():
        raise AssertionError("session factory must not be used for borrowed session")

    manager = module.ConnectionManager(session_factory=fail_factory)
    with (
        patch.object(module, "require_fresh_ws_reads", side_effect=check_fresh),
        patch.object(module, "ChatRepository", side_effect=build_repo),
        patch("app.core.database.async_session", side_effect=fail_factory),
    ):
        assert await manager._get_chat_participants(chat_id, borrowed) == [participant]

    assert events == [
        "require_fresh",
        "enter_no_autoflush",
        "get_participants",
        "exit_no_autoflush",
    ]


@pytest.mark.asyncio
async def test_broadcast_to_chat_with_borrowed_session_serializes_and_delivers() -> (
    None
):
    from app.api.ws import connection_manager as module

    chat_id = uuid.uuid4()
    user_a = uuid.uuid4()
    user_b = uuid.uuid4()
    socket_a = AsyncMock(spec=WebSocket)
    socket_b = AsyncMock(spec=WebSocket)
    future_expiry = datetime(2099, 1, 1, tzinfo=UTC)
    in_flight = 0
    max_in_flight = 0
    saved_rooms = dict(module._room_semaphores)
    saved_lock = module._room_semaphores_lock
    saved_lock_loop = module._room_semaphores_lock_loop

    class _RowResult:
        def __init__(self, row: tuple[object, ...]) -> None:
            self._row = row

        def one_or_none(self) -> tuple[object, ...]:
            return self._row

    class _BorrowedSession:
        @property
        def no_autoflush(self):
            @contextmanager
            def _ctx():
                yield self

            return _ctx()

        async def connection(self) -> SimpleNamespace:
            return SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))

        async def execute(self, statement: object) -> _RowResult:
            nonlocal in_flight, max_in_flight
            in_flight += 1
            max_in_flight = max(max_in_flight, in_flight)
            try:
                await _YieldOnce()
                params = statement.compile().params
                target_user = user_a if user_a in params.values() else user_b
                return _RowResult(
                    (target_user, True, 0, target_user, None, future_expiry, 0)
                )
            finally:
                in_flight -= 1

    borrowed = _BorrowedSession()
    fake_redis = SimpleNamespace(exists=AsyncMock(return_value=0))
    broker = SimpleNamespace(publish_core=AsyncMock())
    cfg = SimpleNamespace(
        ws_max_connections_per_user=2,
        ws_message_rate=10.0,
        ws_message_burst=10.0,
    )
    repo = MagicMock()
    repo.get_participants = AsyncMock(return_value=[user_a, user_b])
    message = {"type": "chat.message", "text": "hello"}

    try:
        module._room_semaphores.clear()
        module._room_semaphores_lock = None
        module._room_semaphores_lock_loop = None
        manager = module.ConnectionManager()
        with patch.object(module, "settings", cfg):
            assert await manager.connect(socket_a, user_a, session_jti="jti-a") is True
            assert await manager.connect(socket_b, user_b, session_jti="jti-b") is True

        with (
            patch.object(module, "ChatRepository", return_value=repo),
            patch(
                "app.api.ws.auth.get_revocation_redis_client",
                new=AsyncMock(return_value=fake_redis),
            ),
            patch("app.core.nats_broker.broker", broker),
        ):
            sent = await manager.broadcast_to_chat(
                chat_id, message, db_session=borrowed
            )

        assert sent == 2
        assert max_in_flight == 1
        socket_a.send_json.assert_awaited_once_with(
            {"type": "chat.message", "text": "hello"}
        )
        socket_b.send_json.assert_awaited_once_with(
            {"type": "chat.message", "text": "hello"}
        )
        broker.publish_core.assert_awaited_once_with(
            f"chat.{chat_id}",
            {
                "type": "chat.message",
                "room": str(chat_id),
                "audience": sorted([str(user_a), str(user_b)]),
                "payload": {"type": "chat.message", "text": "hello"},
            },
            strict=False,
        )
    finally:
        module._room_semaphores_lock = saved_lock
        module._room_semaphores_lock_loop = saved_lock_loop
        module._room_semaphores.clear()
        module._room_semaphores.update(saved_rooms)


@pytest.mark.asyncio
async def test_broadcast_to_chat_isolates_unexpected_recipient_error() -> None:
    from app.api.ws import connection_manager as module

    chat_id = uuid.uuid4()
    failing_user = uuid.uuid4()
    healthy_user = uuid.uuid4()
    failing_socket = AsyncMock(spec=WebSocket)
    failing_socket.send_json.side_effect = ValueError("unexpected encode failure")
    healthy_socket = AsyncMock(spec=WebSocket)
    broker = SimpleNamespace(publish_core=AsyncMock())
    cfg = SimpleNamespace(
        ws_max_connections_per_user=2,
        ws_message_rate=10.0,
        ws_message_burst=10.0,
    )
    repo = MagicMock()
    repo.get_participants = AsyncMock(return_value=[failing_user, healthy_user])

    @asynccontextmanager
    async def session_factory():
        yield object()

    manager = module.ConnectionManager(session_factory=session_factory)
    with patch.object(module, "settings", cfg):
        assert (
            await manager.connect(failing_socket, failing_user, session_jti="jti-1")
            is True
        )
        assert (
            await manager.connect(healthy_socket, healthy_user, session_jti="jti-2")
            is True
        )

    with (
        patch.object(module, "ChatRepository", return_value=repo),
        patch.object(
            module,
            "_resolve_user_from_ids",
            new=AsyncMock(return_value=(SimpleNamespace(id=healthy_user), "jti")),
        ),
        patch("app.core.nats_broker.broker", broker),
    ):
        sent = await manager.broadcast_to_chat(chat_id, {"type": "notice"})

    assert sent == 1
    healthy_socket.send_json.assert_awaited_once_with({"type": "notice"})
    broker.publish_core.assert_awaited_once()


@pytest.mark.asyncio
async def test_send_to_user_with_borrowed_session_closes_revoked_socket() -> None:
    from app.api.ws import connection_manager as module

    user_id = uuid.uuid4()
    socket = AsyncMock(spec=WebSocket)
    cfg = SimpleNamespace(
        ws_max_connections_per_user=2,
        ws_message_rate=10.0,
        ws_message_burst=10.0,
    )
    manager = module.ConnectionManager()
    with patch.object(module, "settings", cfg):
        assert await manager.connect(socket, user_id, session_jti="revoked-jti") is True

    with patch.object(
        module,
        "validate_borrowed_ws_session",
        new=AsyncMock(return_value=False),
    ):
        sent = await manager.send_to_user(
            user_id, {"type": "update"}, db_session=object()
        )

    assert sent == 0
    socket.close.assert_awaited_once_with(
        code=4001, reason="Session expired or revoked"
    )
    socket.send_json.assert_not_awaited()
    assert manager.is_online(user_id) is False


@pytest.mark.asyncio
async def test_broadcast_presence_isolates_unexpected_error_and_delivers_payload() -> (
    None
):
    from app.api.ws import connection_manager as module

    actor_id = uuid.uuid4()
    failing_recipient = uuid.uuid4()
    healthy_recipient = uuid.uuid4()
    failing_socket = AsyncMock(spec=WebSocket)
    failing_socket.send_json.side_effect = ValueError("unexpected frame error")
    healthy_socket = AsyncMock(spec=WebSocket)
    pubsub = SimpleNamespace(publish=AsyncMock())
    seen_at = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
    cfg = SimpleNamespace(
        ws_max_connections_per_user=2,
        ws_message_rate=10.0,
        ws_message_burst=10.0,
        presence_ping_min_interval_seconds=0,
    )
    saved_presence = module._PRESENCE_SEMAPHORE
    saved_presence_loop = module._PRESENCE_SEMAPHORE_LOOP

    try:
        module._PRESENCE_SEMAPHORE = None
        module._PRESENCE_SEMAPHORE_LOOP = None
        manager = module.ConnectionManager()
        with patch.object(module, "settings", cfg):
            assert (
                await manager.connect(
                    failing_socket, failing_recipient, session_jti="jti-fail"
                )
                is True
            )
            assert (
                await manager.connect(
                    healthy_socket, healthy_recipient, session_jti="jti-ok"
                )
                is True
            )
            with (
                patch.object(
                    module,
                    "_resolve_user_from_ids",
                    new=AsyncMock(return_value=(SimpleNamespace(id=actor_id), "jti")),
                ),
                patch(
                    "app.api.ws.presence._get_presence_audience",
                    new=AsyncMock(return_value=[failing_recipient, healthy_recipient]),
                ),
                patch("app.api.ws.presence.presence_pubsub", pubsub),
            ):
                sent = await manager.broadcast_presence(
                    actor_id, True, seen_at, source="ws"
                )

        assert sent == 1
        healthy_socket.send_json.assert_awaited_once_with(
            {
                "type": "presence",
                "user_id": str(actor_id),
                "active": True,
                "last_seen": "2026-06-01T12:00:00+00:00",
            }
        )
        pubsub.publish.assert_awaited_once_with(
            {
                "type": "presence",
                "user_id": actor_id,
                "active": True,
                "last_seen": "2026-06-01T12:00:00+00:00",
            }
        )
    finally:
        module._PRESENCE_SEMAPHORE = saved_presence
        module._PRESENCE_SEMAPHORE_LOOP = saved_presence_loop


@pytest.mark.asyncio
async def test_disconnect_clears_room_semaphores_only_after_last_user_leaves() -> None:
    from app.api.ws import connection_manager as module

    user_a = uuid.uuid4()
    user_b = uuid.uuid4()
    socket_a = AsyncMock(spec=WebSocket)
    socket_b = AsyncMock(spec=WebSocket)
    cfg = SimpleNamespace(
        ws_max_connections_per_user=2,
        ws_message_rate=10.0,
        ws_message_burst=10.0,
    )
    saved_rooms = dict(module._room_semaphores)
    saved_lock = module._room_semaphores_lock
    saved_lock_loop = module._room_semaphores_lock_loop
    try:
        module._room_semaphores.clear()
        module._room_semaphores_lock = None
        module._room_semaphores_lock_loop = None
        await module._get_room_semaphore("active-room")
        manager = module.ConnectionManager()
        with patch.object(module, "settings", cfg):
            assert await manager.connect(socket_a, user_a, session_jti="jti-a") is True
            assert await manager.connect(socket_b, user_b, session_jti="jti-b") is True

        assert await manager.disconnect(socket_a) == user_a
        assert "active-room" in module._room_semaphores

        assert await manager.disconnect(socket_b) == user_b
        assert module._room_semaphores == {}
    finally:
        module._room_semaphores_lock = saved_lock
        module._room_semaphores_lock_loop = saved_lock_loop
        module._room_semaphores.clear()
        module._room_semaphores.update(saved_rooms)
