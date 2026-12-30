"""Behavioral tests for chat notification persistence before broadcast."""

from __future__ import annotations

import logging
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api.ws import connection_manager
from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    chat_message_dedupe_key,
)
from app.core.events import MessageSent, NotificationsRequested
from app.core.nats_broker import broker
from app.models.chat import Chat, Message, chat_participants
from app.models.domain_events import StoredEvent
from app.models.enums import UserRole
from app.models.notifications import Notification
from app.models.users import User, UserProfile
from app.services import event_handlers
from app.services.chat import notification_service
from app.services.notifications import delivery as notification_delivery
from tests.fixtures.database.database import create_sqlite_schema


@dataclass(frozen=True, slots=True)
class _SeededChat:
    sessions: async_sessionmaker[AsyncSession]
    sender_id: uuid.UUID
    recipient_id: uuid.UUID
    chat_id: uuid.UUID
    message_id: uuid.UUID


@asynccontextmanager
async def _seeded_chat(tmp_path: Path) -> AsyncIterator[_SeededChat]:
    database_path = tmp_path / "chat_notify.sqlite3"
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{database_path.as_posix()}",
        connect_args={"timeout": 30.0},
    )
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        await create_sqlite_schema(engine)
        async with sessions() as session:
            sender = User(
                email="alice@example.test",
                hashed_password="",
                role=UserRole.STUDENT,
                is_active=True,
                profile=UserProfile(full_name="Alice"),
            )
            recipient = User(
                email="bob@example.test",
                hashed_password="",
                role=UserRole.STUDENT,
                is_active=True,
            )
            chat = Chat(chat_type="dm")
            session.add_all([sender, recipient, chat])
            await session.flush()
            await session.execute(
                chat_participants.insert(),
                [
                    {"chat_id": chat.id, "user_id": sender.id},
                    {"chat_id": chat.id, "user_id": recipient.id},
                ],
            )
            message = Message(
                chat_id=chat.id,
                sender_id=sender.id,
                content="Hello Bob",
            )
            session.add(message)
            await session.commit()
            seeded = _SeededChat(
                sessions=sessions,
                sender_id=sender.id,
                recipient_id=recipient.id,
                chat_id=chat.id,
                message_id=message.id,
            )
        yield seeded
    finally:
        await engine.dispose()


async def _read_notifications(
    sessions: async_sessionmaker[AsyncSession],
) -> list[tuple[uuid.UUID, str | None, str | None]]:
    async with sessions() as reader:
        rows = await reader.execute(
            select(
                Notification.user_id,
                Notification.type,
                Notification.dedupe_key,
            )
        )
        return [
            (user_id, notif_type, dedupe_key)
            for user_id, notif_type, dedupe_key in rows.all()
        ]


async def _read_delivery_events(
    sessions: async_sessionmaker[AsyncSession],
) -> list[StoredEvent]:
    async with sessions() as reader:
        rows = await reader.execute(
            select(StoredEvent).where(
                StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
            )
        )
        return list(rows.scalars().all())


@pytest.mark.asyncio
async def test_handle_message_sent_commits_notifications_before_broadcast(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _seeded_chat(tmp_path) as seeded:
        observed_rows: list[tuple[uuid.UUID, str | None, str | None]] = []

        async def _broadcast_spy(
            chat_id: uuid.UUID,
            payload: dict[str, Any],
            **_kwargs: Any,
        ) -> None:
            assert chat_id == seeded.chat_id
            assert payload["type"] == "new_message"
            observed_rows.extend(await _read_notifications(seeded.sessions))

        monkeypatch.setattr(event_handlers, "async_session", seeded.sessions)
        monkeypatch.setattr(
            notification_service, "build_presence_map", AsyncMock(return_value={})
        )
        monkeypatch.setattr(
            notification_service.ws_manager, "broadcast_to_chat", _broadcast_spy
        )

        event = MessageSent(
            message_id=seeded.message_id,
            chat_id=seeded.chat_id,
            sender_id=seeded.sender_id,
            event_id="evt-order-1",
        )
        await event_handlers.handle_message_sent(event)

        assert observed_rows == [
            (
                seeded.recipient_id,
                CHAT_MESSAGE_NOTIFICATION_TYPE,
                chat_message_dedupe_key(seeded.message_id),
            )
        ]


@pytest.mark.asyncio
async def test_handle_message_sent_does_not_broadcast_when_commit_rolls_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _seeded_chat(tmp_path) as seeded:
        broadcast = AsyncMock()

        @asynccontextmanager
        async def _failing_sessions() -> AsyncIterator[AsyncSession]:
            async with seeded.sessions() as session:

                async def _fail_commit() -> None:
                    raise RuntimeError("commit boom")

                with monkeypatch.context() as scoped:
                    scoped.setattr(session, "commit", _fail_commit)
                    try:
                        yield session
                    except BaseException:
                        await session.rollback()
                        raise

        monkeypatch.setattr(event_handlers, "async_session", _failing_sessions)
        monkeypatch.setattr(
            notification_service, "build_presence_map", AsyncMock(return_value={})
        )
        monkeypatch.setattr(
            notification_service.ws_manager, "broadcast_to_chat", broadcast
        )

        event = MessageSent(
            message_id=seeded.message_id,
            chat_id=seeded.chat_id,
            sender_id=seeded.sender_id,
            event_id="evt-rollback-1",
        )
        with pytest.raises(RuntimeError, match="commit boom"):
            await event_handlers.handle_message_sent(event)

        broadcast.assert_not_awaited()
        assert await _read_notifications(seeded.sessions) == []


@pytest.mark.asyncio
async def test_handle_message_sent_keeps_committed_rows_and_logs_when_broadcast_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    async with _seeded_chat(tmp_path) as seeded:
        manager = connection_manager.ConnectionManager(session_factory=seeded.sessions)
        publish = AsyncMock(side_effect=ConnectionError("nats offline"))

        monkeypatch.setattr(event_handlers, "async_session", seeded.sessions)
        monkeypatch.setattr(
            notification_service, "build_presence_map", AsyncMock(return_value={})
        )
        monkeypatch.setattr(notification_service, "ws_manager", manager)
        monkeypatch.setattr(broker, "publish_core", publish)

        event = MessageSent(
            message_id=seeded.message_id,
            chat_id=seeded.chat_id,
            sender_id=seeded.sender_id,
            event_id="evt-broadcast-fail-1",
        )
        with caplog.at_level(logging.DEBUG):
            with pytest.raises(ConnectionError, match="nats offline"):
                await event_handlers.handle_message_sent(event)

        assert "ws-hub publish failed" in caplog.text
        assert await _read_notifications(seeded.sessions) == [
            (
                seeded.recipient_id,
                CHAT_MESSAGE_NOTIFICATION_TYPE,
                chat_message_dedupe_key(seeded.message_id),
            )
        ]


@pytest.mark.asyncio
async def test_handle_message_sent_retry_after_broadcast_failure_does_not_duplicate_notifications(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _seeded_chat(tmp_path) as seeded:
        manager = connection_manager.ConnectionManager(session_factory=seeded.sessions)
        publish = AsyncMock(side_effect=[ConnectionError("nats offline"), None])

        monkeypatch.setattr(event_handlers, "async_session", seeded.sessions)
        monkeypatch.setattr(
            notification_service, "build_presence_map", AsyncMock(return_value={})
        )
        monkeypatch.setattr(notification_service, "ws_manager", manager)
        monkeypatch.setattr(broker, "publish_core", publish)
        monkeypatch.setattr(notification_delivery, "_is_push_configured", lambda: True)

        event = MessageSent(
            message_id=seeded.message_id,
            chat_id=seeded.chat_id,
            sender_id=seeded.sender_id,
            event_id="evt-retry-1",
        )
        with pytest.raises(ConnectionError, match="nats offline"):
            await event_handlers.handle_message_sent(event)

        expected_rows = [
            (
                seeded.recipient_id,
                CHAT_MESSAGE_NOTIFICATION_TYPE,
                chat_message_dedupe_key(seeded.message_id),
            )
        ]
        assert await _read_notifications(seeded.sessions) == expected_rows
        assert len(await _read_delivery_events(seeded.sessions)) == 1

        await event_handlers.handle_message_sent(event)

        assert await _read_notifications(seeded.sessions) == expected_rows
        assert len(await _read_delivery_events(seeded.sessions)) == 1
        assert publish.await_count == 2
        retry_call = publish.await_args_list[-1]
        assert retry_call.kwargs["msg_id"] == event.event_id
        assert retry_call.args[1]["type"] == "new_message"


@pytest.mark.asyncio
async def test_handle_message_sent_repeated_delivery_does_not_duplicate_notifications_or_push(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _seeded_chat(tmp_path) as seeded:
        manager = connection_manager.ConnectionManager(session_factory=seeded.sessions)
        publish = AsyncMock()

        monkeypatch.setattr(event_handlers, "async_session", seeded.sessions)
        monkeypatch.setattr(
            notification_service, "build_presence_map", AsyncMock(return_value={})
        )
        monkeypatch.setattr(notification_service, "ws_manager", manager)
        monkeypatch.setattr(broker, "publish_core", publish)
        monkeypatch.setattr(notification_delivery, "_is_push_configured", lambda: True)

        event = MessageSent(
            message_id=seeded.message_id,
            chat_id=seeded.chat_id,
            sender_id=seeded.sender_id,
            event_id="evt-repeat-1",
        )
        await event_handlers.handle_message_sent(event)
        await event_handlers.handle_message_sent(event)

        assert await _read_notifications(seeded.sessions) == [
            (
                seeded.recipient_id,
                CHAT_MESSAGE_NOTIFICATION_TYPE,
                chat_message_dedupe_key(seeded.message_id),
            )
        ]
        assert len(await _read_delivery_events(seeded.sessions)) == 1
        assert publish.await_count == 2
        assert [call.kwargs["msg_id"] for call in publish.await_args_list] == [
            event.event_id,
            event.event_id,
        ]
