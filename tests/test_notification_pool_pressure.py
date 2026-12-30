"""Message notification fanout must not nest checkout under pool pressure."""

from __future__ import annotations

import asyncio
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.ws import connection_manager, presence
from app.core.nats_broker import broker
from app.models.chat import chat_participants
from app.services.chat import notification_service


@pytest.mark.asyncio
async def test_notification_at_pool_capacity_uses_its_borrowed_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "notification.sqlite3"
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{database.as_posix()}",
        pool_size=3,
        max_overflow=1,
        pool_timeout=0.3,
    )
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    chat_id, actor_id, recipient_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    sender = SimpleNamespace(id=actor_id, profile=None)
    message = SimpleNamespace(
        id=uuid.uuid4(), chat_id=chat_id, sender_id=actor_id, content="hi"
    )
    barrier = asyncio.Barrier(4)

    class PresenceSessions:
        def __init__(self, session):
            self.session = session

        async def get_last_seen_map(self, _ids):
            await self.session.execute(text("SELECT 1"))
            return {}

    monkeypatch.setattr(
        "app.repositories.session_repository.SessionRepository", PresenceSessions
    )
    monkeypatch.setattr(presence, "async_session", sessions)
    monkeypatch.setattr(
        notification_service, "serialize_message", lambda *_a, **_kw: {"content": "hi"}
    )
    publish = AsyncMock()
    monkeypatch.setattr(broker, "publish_core", publish)
    manager = connection_manager.ConnectionManager(session_factory=sessions)

    try:
        async with engine.begin() as connection:
            await connection.execute(
                text(
                    "CREATE TABLE chat_participants (chat_id CHAR(32), user_id CHAR(32), joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)"
                )
            )
            await connection.execute(
                chat_participants.insert(),
                [
                    {"chat_id": chat_id, "user_id": user_id}
                    for user_id in (actor_id, recipient_id)
                ],
            )

        async def notify() -> dict[str, object]:
            async with sessions() as session:
                await session.execute(text("SELECT 1"))
                await barrier.wait()
                service = notification_service.ChatNotificationService(session)
                # Only sender in the notification list avoids unrelated push writes.
                frame = await service.prepare_new_message_notifications(
                    message, [sender], sender
                )
                await manager.broadcast_to_chat(chat_id, frame, db_session=session)
                return frame

        outcomes = await asyncio.wait_for(
            asyncio.gather(*(notify() for _ in range(4)), return_exceptions=True),
            timeout=3,
        )
        assert (
            outcomes
            == [
                {
                    "type": "new_message",
                    "chat_id": str(chat_id),
                    "message": {"content": "hi"},
                }
            ]
            * 4
        )
        assert [call.args[1]["audience"] for call in publish.await_args_list] == [
            sorted([str(actor_id), str(recipient_id)])
        ] * 4
    finally:
        await engine.dispose()
