"""Behaviour tests for presence filtering in chat message reads."""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest

from app.schemas.chat import PresenceStatus
from app.schemas.dtos.chat import ChatDTO, ChatParticipantDTO, MessageDTO
from app.services.chat.query_service import ChatQueryService

_BASE_TIME = datetime(2026, 10, 1, 9, 0, tzinfo=UTC)
_LAST_SEEN = datetime(2026, 10, 1, 9, 5, tzinfo=UTC)


def _message(
    *,
    chat_id: uuid.UUID,
    sender_id: uuid.UUID,
    content: str,
    created_at: datetime,
) -> MessageDTO:
    return MessageDTO(
        id=uuid.uuid4(),
        chat_id=chat_id,
        sender_id=sender_id,
        content=content,
        created_at=created_at,
    )


def _build_service(
    *,
    chat: ChatDTO,
    messages: list[MessageDTO],
    has_more: bool,
    next_cursor: str | None,
    profiles: dict[uuid.UUID, tuple[str | None, str | None]],
) -> tuple[ChatQueryService, Any]:
    session: Any = SimpleNamespace(label="chat-query-session")
    repository: Any = SimpleNamespace(
        get_by_id=AsyncMock(return_value=chat),
        get_messages=AsyncMock(return_value=(messages, has_more, next_cursor)),
        get_message_sender_profiles=AsyncMock(return_value=profiles),
    )
    return ChatQueryService(session, repository), session


@pytest.mark.asyncio
async def test_get_messages_requests_presence_only_for_current_message_senders() -> (
    None
):
    chat_id = uuid.uuid4()
    viewer = ChatParticipantDTO(id=uuid.uuid4(), is_active=True)
    current_sender = ChatParticipantDTO(id=uuid.uuid4(), is_active=True)
    silent_member = ChatParticipantDTO(id=uuid.uuid4(), is_active=True)
    departed_id = uuid.uuid4()
    chat = ChatDTO(
        id=chat_id,
        created_at=_BASE_TIME,
        updated_at=_BASE_TIME,
        chat_type="group",
        name="Study",
        created_by=viewer.id,
        participants=[viewer, current_sender, silent_member],
    )
    msg_current_one = _message(
        chat_id=chat_id,
        sender_id=current_sender.id,
        content="first message",
        created_at=datetime(2026, 10, 1, 9, 1, tzinfo=UTC),
    )
    msg_departed = _message(
        chat_id=chat_id,
        sender_id=departed_id,
        content="earlier note",
        created_at=datetime(2026, 10, 1, 9, 2, tzinfo=UTC),
    )
    msg_current_two = _message(
        chat_id=chat_id,
        sender_id=current_sender.id,
        content="second message",
        created_at=datetime(2026, 10, 1, 9, 3, tzinfo=UTC),
    )
    service, session = _build_service(
        chat=chat,
        messages=[msg_current_two, msg_departed, msg_current_one],
        has_more=True,
        next_cursor="cursor-2",
        profiles={
            current_sender.id: ("Current Member", "/static/current.png"),
            departed_id: ("Former Member", "/static/former.png"),
        },
    )
    viewer_user: Any = SimpleNamespace(id=viewer.id)
    calls: list[tuple[list[uuid.UUID], object | None]] = []

    async def fake_presence(
        user_ids: Iterable[uuid.UUID], db: object | None = None
    ) -> dict[uuid.UUID, PresenceStatus]:
        seen_ids = list(user_ids)
        calls.append((seen_ids, db))
        return {
            uid: PresenceStatus(active=True, last_seen_at=_LAST_SEEN)
            for uid in seen_ids
        }

    with patch(
        "app.services.chat.query_service.build_presence_map",
        new=fake_presence,
    ):
        result = await service.get_messages(chat_id, viewer_user, None, 20, "en")

    assert len(calls) == 1
    passed_ids, passed_db = calls[0]
    assert len(passed_ids) == 1
    assert set(passed_ids) == {current_sender.id}
    assert passed_db is session

    expected_presence = PresenceStatus(active=True, last_seen_at=_LAST_SEEN)
    assert result.has_more is True
    assert result.next_cursor == "cursor-2"
    assert [item.id for item in result.items] == [
        msg_current_one.id,
        msg_departed.id,
        msg_current_two.id,
    ]
    assert result.items[0].sender_presence == expected_presence
    assert result.items[1].sender_presence is None
    assert result.items[2].sender_presence == expected_presence
    assert result.items[1].sender is not None
    assert result.items[1].sender.full_name == "Former Member"
    assert result.items[1].sender.avatar_url == "/static/former.png"


@pytest.mark.asyncio
async def test_get_messages_sends_empty_presence_lookup_for_departed_senders_only() -> (
    None
):
    chat_id = uuid.uuid4()
    viewer = ChatParticipantDTO(id=uuid.uuid4(), is_active=True)
    silent_member = ChatParticipantDTO(id=uuid.uuid4(), is_active=True)
    departed_id = uuid.uuid4()
    chat = ChatDTO(
        id=chat_id,
        created_at=_BASE_TIME,
        updated_at=_BASE_TIME,
        chat_type="group",
        name="Archive",
        created_by=viewer.id,
        participants=[viewer, silent_member],
    )
    msg_departed = _message(
        chat_id=chat_id,
        sender_id=departed_id,
        content="past note",
        created_at=datetime(2026, 10, 1, 9, 1, tzinfo=UTC),
    )
    service, session = _build_service(
        chat=chat,
        messages=[msg_departed],
        has_more=False,
        next_cursor=None,
        profiles={departed_id: ("Former Member", None)},
    )
    viewer_user: Any = SimpleNamespace(id=viewer.id)
    calls: list[tuple[list[uuid.UUID], object | None]] = []

    async def fake_presence(
        user_ids: Iterable[uuid.UUID], db: object | None = None
    ) -> dict[uuid.UUID, PresenceStatus]:
        seen_ids = list(user_ids)
        calls.append((seen_ids, db))
        return {
            uid: PresenceStatus(active=True, last_seen_at=_LAST_SEEN)
            for uid in seen_ids
        }

    with patch(
        "app.services.chat.query_service.build_presence_map",
        new=fake_presence,
    ):
        result = await service.get_messages(chat_id, viewer_user, None, 20, "en")

    assert len(calls) == 1
    passed_ids, passed_db = calls[0]
    assert passed_ids == []
    assert passed_db is session

    assert result.has_more is False
    assert result.next_cursor is None
    assert [item.id for item in result.items] == [msg_departed.id]
    assert result.items[0].sender_presence is None
    assert result.items[0].sender is not None
    assert result.items[0].sender.full_name == "Former Member"
