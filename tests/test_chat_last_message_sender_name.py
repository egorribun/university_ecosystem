"""Last message sender name hydration checks."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest

from app.models import User
from app.models.chat import Attachment, Chat, Message
from app.repositories.chat_repository import ChatRepository
from app.services.chat.query_service import ChatQueryService


@pytest.mark.asyncio
async def test_get_last_message_hydrates_sender_full_name_from_profile(
    db_session, user_factory
):
    alice = await user_factory(full_name="Alice Ivanov")
    bob = await user_factory(full_name="Bob Petrov")
    chat = Chat(chat_type="dm", participants=[alice, bob])
    empty_chat = Chat(
        chat_type="group",
        name="Empty",
        created_by=alice.id,
        participants=[alice, bob],
    )
    db_session.add_all([chat, empty_chat])
    await db_session.flush()

    msg = Message(chat_id=chat.id, sender_id=alice.id, content="Hello")
    db_session.add(msg)
    await db_session.flush()
    db_session.add(
        Attachment(
            message_id=msg.id,
            url="https://files.example.test/note.pdf",
            file_type="document",
            filename="note.pdf",
            size=12,
        )
    )
    chat_id, empty_chat_id = chat.id, empty_chat.id
    alice_id, bob_id = alice.id, bob.id
    await db_session.commit()
    db_session.expunge_all()

    repo = ChatRepository(db_session)
    last = await repo.get_last_message(chat_id, user_id=bob_id)

    assert last is not None
    assert last.sender is not None
    assert last.sender.id == alice_id
    assert last.sender.full_name == "Alice Ivanov"
    assert last.sender.is_active is True
    assert last.sender.avatar_url is None
    assert [item.filename for item in last.attachments] == ["note.pdf"]
    assert await repo.get_last_message(empty_chat_id, user_id=bob_id) is None


@pytest.mark.asyncio
async def test_get_chat_details_exposes_last_message_sender_full_name(
    db_session, user_factory
):
    alice = await user_factory(full_name="Alice Ivanov")
    bob = await user_factory(full_name="Bob Petrov")
    chat = Chat(chat_type="dm", participants=[alice, bob])
    db_session.add(chat)
    await db_session.flush()
    db_session.add(Message(chat_id=chat.id, sender_id=alice.id, content="Hello"))
    chat_id, alice_id, bob_id = chat.id, alice.id, bob.id
    await db_session.commit()
    db_session.expunge_all()

    bob_reloaded = await db_session.get(User, bob_id)
    assert bob_reloaded is not None
    service = ChatQueryService(db_session, ChatRepository(db_session))
    with patch(
        "app.services.chat.query_service.build_presence_map",
        new=AsyncMock(return_value={}),
    ):
        details = await service.get_chat_details(chat_id, bob_reloaded, "en")

    assert details.last_message is not None
    assert details.last_message.sender is not None
    assert details.last_message.sender.id == alice_id
    assert details.last_message.sender.full_name == "Alice Ivanov"
