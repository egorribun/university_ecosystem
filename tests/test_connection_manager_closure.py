"""The backend's half of a chat frame: a fresh roster and one NATS publish."""

from __future__ import annotations

import uuid
from contextlib import asynccontextmanager, contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.api.ws import connection_manager as module
from app.core.events import DurableEventDeferred
from app.core.nats_broker import NatsTaskBroker
from tests.helpers.log_events import captured_log_events


def _repository(*rosters: list[uuid.UUID]) -> MagicMock:
    repo = MagicMock()
    repo.get_participants = AsyncMock(side_effect=list(rosters))
    return repo


@asynccontextmanager
async def _session():
    yield object()


def _manager_with_roster(*members: uuid.UUID) -> module.ConnectionManager:
    manager = module.ConnectionManager()
    manager._get_chat_participants = AsyncMock(return_value=list(members))
    return manager


@pytest.mark.asyncio
async def test_participants_are_reloaded_for_every_broadcast() -> None:
    chat_id = uuid.uuid4()
    first, second = uuid.uuid4(), uuid.uuid4()
    repo = _repository([first], [second])

    manager = module.ConnectionManager(session_factory=_session)
    with patch.object(module, "ChatRepository", return_value=repo):
        assert await manager._get_chat_participants(chat_id) == [first]
        assert await manager._get_chat_participants(chat_id) == [second]
    assert repo.get_participants.await_count == 2


@pytest.mark.asyncio
async def test_participant_lookup_uses_global_factory_fallback() -> None:
    chat_id = uuid.uuid4()
    participants = [uuid.uuid4()]
    repo = _repository(participants)

    manager = module.ConnectionManager()
    with (
        patch.object(module, "ChatRepository", return_value=repo),
        patch("app.core.database.async_session", new=_session),
    ):
        assert await manager._get_chat_participants(chat_id) == participants
    repo.get_participants.assert_awaited_once_with(chat_id)


@pytest.mark.asyncio
async def test_broadcast_to_chat_can_propagate_nats_failure_for_outbox_retry() -> None:
    manager = _manager_with_roster(uuid.uuid4())
    chat_id = uuid.uuid4()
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

    assert broker.publish_core.await_args.kwargs == {"msg_id": None, "strict": True}


@pytest.mark.asyncio
async def test_outbox_broadcast_defers_while_nats_is_disconnected() -> None:
    """A disconnected broker defers the outbox event instead of failing it.

    Counting the disconnect as a failure spent the five-attempt budget
    within seconds and dead-lettered messages sent during a short NATS outage.
    """
    manager = _manager_with_roster(uuid.uuid4())
    chat_id = uuid.uuid4()
    broker = NatsTaskBroker()
    assert broker._nc is None

    with (
        patch("app.core.nats_broker.broker", broker),
        pytest.raises(DurableEventDeferred),
    ):
        await manager.broadcast_to_chat(
            chat_id,
            {"type": "message_edited", "room": str(chat_id)},
            propagate_nats_failure=True,
        )


@pytest.mark.asyncio
async def test_participant_lookup_uses_injected_factory_without_global_fallback() -> (
    None
):
    chat_id = uuid.uuid4()
    participant = uuid.uuid4()
    injected_session = object()
    seen_sessions: list[object] = []

    @asynccontextmanager
    async def injected_factory():
        yield injected_session

    def build_repo(session: object) -> MagicMock:
        seen_sessions.append(session)
        return _repository([participant])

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
@pytest.mark.parametrize(
    ("dialect", "isolation", "allowed"),
    [
        ("postgresql", "READ COMMITTED", True),
        ("postgresql", "REPEATABLE READ", False),
        ("postgresql", "SERIALIZABLE", False),
        ("sqlite", "SERIALIZABLE", True),
    ],
)
async def test_borrowed_postgres_reads_require_read_committed(
    dialect: str, isolation: str, allowed: bool
) -> None:
    connection = SimpleNamespace(
        dialect=SimpleNamespace(name=dialect),
        get_isolation_level=AsyncMock(return_value=isolation),
    )
    session = SimpleNamespace(connection=AsyncMock(return_value=connection))

    if allowed:
        await module.require_fresh_ws_reads(session)
    else:
        expected = "^WebSocket authorization requires READ COMMITTED$"
        with pytest.raises(RuntimeError, match=expected):
            await module.require_fresh_ws_reads(session)
    if dialect == "sqlite":
        connection.get_isolation_level.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_borrowed_session_reaches_the_roster_lookup() -> None:
    manager = _manager_with_roster(uuid.uuid4())
    borrowed, chat_id = object(), uuid.uuid4()
    broker = SimpleNamespace(publish_core=AsyncMock())

    with patch("app.core.nats_broker.broker", broker):
        await manager.broadcast_to_chat(
            chat_id, {"type": "typing"}, db_session=borrowed
        )

    manager._get_chat_participants.assert_awaited_once_with(chat_id, borrowed)


@pytest.mark.asyncio
async def test_the_stored_event_id_becomes_the_message_id() -> None:
    member, chat_id = uuid.uuid4(), uuid.uuid4()
    manager = _manager_with_roster(member)
    broker = SimpleNamespace(publish_core=AsyncMock())

    with patch("app.core.nats_broker.broker", broker):
        await manager.broadcast_to_chat(
            chat_id, {"type": "chat.message"}, event_id="stored-event-1"
        )

    broker.publish_core.assert_awaited_once_with(
        f"chat.{chat_id}",
        {
            "type": "chat.message",
            "room": str(chat_id),
            "audience": [str(member)],
            "payload": {"type": "chat.message"},
        },
        msg_id="stored-event-1",
        strict=False,
    )


@pytest.mark.asyncio
async def test_a_failed_publish_is_logged_with_its_chat() -> None:
    manager = _manager_with_roster()
    chat_id = uuid.uuid4()
    error = ConnectionError("broker away")
    broker = SimpleNamespace(publish_core=AsyncMock(side_effect=error))

    with (
        patch("app.core.nats_broker.broker", broker),
        captured_log_events(module) as events,
    ):
        await manager.broadcast_to_chat(chat_id, {"type": "notice"})

    assert events == [
        {
            "event": "ws-hub publish failed (self-heal via refetch): chat=%s err=%s",
            "log_level": "debug",
            "positional_args": (chat_id, error),
        }
    ]
