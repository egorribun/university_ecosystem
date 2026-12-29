"""Chat publishing must not nest a DB checkout under pool saturation."""

from __future__ import annotations

import asyncio
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.ws import connection_manager
from app.core.nats_broker import broker
from app.models.chat import chat_participants
from app.repositories.chat_repository import ChatRepository
from app.services.chat import command_service


@pytest.mark.asyncio
async def test_typing_at_pool_capacity_reaches_authorized_recipients(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "pool.sqlite3"
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{database.as_posix()}",
        pool_size=3,
        max_overflow=1,
        pool_timeout=0.3,
    )
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    chat_id, actor_id, recipient_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    actor = SimpleNamespace(id=actor_id, profile=None, email="actor@example.test")
    ready, release = 0, asyncio.Event()

    class CheckedRepository(ChatRepository):
        async def check_participant(self, requested_chat_id, requested_user_id):
            nonlocal ready
            result = await super().check_participant(
                requested_chat_id, requested_user_id
            )
            ready += 1
            if ready == 4:
                release.set()
            await release.wait()
            return result

    publish = AsyncMock()
    monkeypatch.setattr(broker, "publish_core", publish)
    manager = connection_manager.ConnectionManager(session_factory=sessions)
    monkeypatch.setattr(command_service, "ws_manager", manager)

    try:
        async with engine.begin() as connection:
            await connection.execute(
                text(
                    "CREATE TABLE chat_participants (chat_id CHAR(32), user_id CHAR(32), joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)"
                )
            )
            await connection.execute(
                text("CREATE TABLE users (id CHAR(32) PRIMARY KEY)")
            )
            # Membership checks join both tenant-protected parents (#1443).
            await connection.execute(
                text("CREATE TABLE chats (id CHAR(32) PRIMARY KEY)")
            )
            await connection.execute(
                text("INSERT INTO chats (id) VALUES (:id)"), {"id": chat_id.hex}
            )
            await connection.execute(
                text("INSERT INTO users (id) VALUES (:id)"),
                [{"id": recipient_id.hex}, {"id": actor_id.hex}],
            )
            await connection.execute(
                chat_participants.insert(),
                [
                    {"chat_id": chat_id, "user_id": user_id}
                    for user_id in (actor_id, recipient_id)
                ],
            )

        async def issue_typing() -> None:
            async with sessions() as request_session:
                repository = CheckedRepository(request_session)
                service = command_service.ChatMaintenanceService(
                    SimpleNamespace(chats=repository, session=request_session), None
                )
                await service.broadcast_typing(chat_id, actor, "en")

        outcomes = await asyncio.wait_for(
            asyncio.gather(*(issue_typing() for _ in range(4)), return_exceptions=True),
            timeout=3,
        )
        assert outcomes == [None] * 4
        assert [call.args[1]["audience"] for call in publish.await_args_list] == [
            sorted([str(actor_id), str(recipient_id)])
        ] * 4
    finally:
        await engine.dispose()
