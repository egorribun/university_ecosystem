"""Chat list and chat search reads on PostgreSQL, where their plans differ from SQLite."""

from __future__ import annotations

import os
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import database
from app.models import Chat, Message, User
from app.repositories.chat_repository import ChatRepository

_RUN = os.getenv("RUN_INTEGRATION_TESTS") == "1"
_BASE = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        not _RUN,
        reason="Set RUN_INTEGRATION_TESTS=1 to run owned PostgreSQL regressions",
    ),
]


def _require_postgres() -> None:
    if database.engine.dialect.name != "postgresql":
        pytest.fail("These reads take another path on PostgreSQL")


async def test_the_chat_list_names_the_newest_message_of_each_chat(
    db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    _require_postgres()
    me, peer = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    history = {
        # (message number, second): the newest is the later instant, then the higher id
        "first": ((3, 1), (1, 2), (2, 2)),
        "second": ((5, 9), (4, 1), (6, 0)),
    }
    newest = {"first": 2, "second": 5}
    ids: dict[str, dict[int, uuid.UUID]] = {}
    chats: dict[str, uuid.UUID] = {}
    for name, rows in history.items():
        chat = Chat(chat_type="group", name=name, participants=[me, peer])
        db_session.add(chat)
        await db_session.flush()
        chats[name] = chat.id
        prefix = uuid.uuid4().int >> 16 << 16
        ids[name] = {number: uuid.UUID(int=prefix + number) for number, _ in rows}
        await repo.set_message_rls_user(peer.id)
        db_session.add_all(
            Message(
                id=ids[name][number],
                chat_id=chat.id,
                sender_id=peer.id,
                content="text",
                created_at=_BASE + timedelta(seconds=second),
            )
            for number, second in rows
        )
        await db_session.commit()

    listed, has_more, _ = await repo.get_chats_for_user(me.id, None, 5)

    assert has_more is False
    assert [(dto.id, last) for dto, _, last in listed] == [
        (chats["second"], ids["second"][newest["second"]]),
        (chats["first"], ids["first"][newest["first"]]),
    ]


async def test_a_group_found_by_several_members_names_the_first_of_them_once(
    db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    _require_postgres()
    me = await user_factory(full_name="Maria Orlova")
    zoe = await user_factory(full_name="Zoe Quillfeather")
    ada = await user_factory(full_name="Ada Quillfeather")
    chat = Chat(chat_type="group", name="Course 3", participants=[me, zoe, ada])
    db_session.add(chat)
    await db_session.commit()

    rows = await ChatRepository(db_session).search_chats(me.id, ["quillfeather"], 5)

    assert [(row.chat_id, row.matched_participant) for row in rows] == [
        (chat.id, "Ada Quillfeather")
    ]
