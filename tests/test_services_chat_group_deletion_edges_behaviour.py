"""Behavioral boundary tests for message_pages in chat group deletion."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import cast

import pytest

from app.repositories.chat_repository import ChatRepository
from app.schemas.dtos.chat import MessageDTO
from app.services.chat.group_deletion import message_pages

_CHAT_ID = uuid.UUID("00000000-0000-4000-8000-000000000010")
_USER_ID = uuid.UUID("00000000-0000-4000-8000-000000000020")
_SENDER_ID = uuid.UUID("00000000-0000-4000-8000-000000000030")
_MSG_ID_1 = uuid.UUID("00000000-0000-4000-8000-000000000101")
_MSG_ID_2 = uuid.UUID("00000000-0000-4000-8000-000000000102")


def _make_message(message_id: uuid.UUID, content: str) -> MessageDTO:
    return MessageDTO(
        id=message_id,
        chat_id=_CHAT_ID,
        sender_id=_SENDER_ID,
        content=content,
        created_at=datetime(2026, 1, 1, tzinfo=UTC),
    )


class _FakeChatRepository:
    """Minimal repository returning scripted message pages and recording calls."""

    def __init__(
        self,
        pages: list[tuple[list[MessageDTO], bool, str | None]],
    ) -> None:
        self.pages = list(pages)
        self.calls: list[tuple[uuid.UUID, str | None, int, uuid.UUID | None, bool]] = []

    async def get_messages(
        self,
        chat_id: uuid.UUID,
        cursor: str | None,
        limit: int,
        *,
        user_id: uuid.UUID | None = None,
        for_update: bool = False,
    ) -> tuple[list[MessageDTO], bool, str | None]:
        self.calls.append((chat_id, cursor, limit, user_id, for_update))
        if not self.pages:
            raise AssertionError("Unexpected extra get_messages call")
        return self.pages.pop(0)


@pytest.mark.asyncio
async def test_message_pages_empty_first_page_yields_nothing() -> None:
    repo = _FakeChatRepository([([], False, None)])

    collected = [
        page
        async for page in message_pages(cast(ChatRepository, repo), _CHAT_ID, _USER_ID)
    ]

    assert collected == []
    assert repo.calls == [(_CHAT_ID, None, 512, _USER_ID, True)]


@pytest.mark.asyncio
@pytest.mark.parametrize("final_cursor", [None, "unused-cursor"])
async def test_message_pages_single_page_stops_when_has_more_is_false(
    final_cursor: str | None,
) -> None:
    only_page = [_make_message(_MSG_ID_1, "first")]
    repo = _FakeChatRepository([(only_page, False, final_cursor)])

    collected = [
        page
        async for page in message_pages(cast(ChatRepository, repo), _CHAT_ID, _USER_ID)
    ]

    assert collected == [only_page]
    assert repo.calls == [(_CHAT_ID, None, 512, _USER_ID, True)]


@pytest.mark.asyncio
async def test_message_pages_follows_empty_string_cursor() -> None:
    first_page = [_make_message(_MSG_ID_1, "first")]
    second_page = [_make_message(_MSG_ID_2, "second")]
    repo = _FakeChatRepository(
        [
            (first_page, True, ""),
            (second_page, False, None),
        ]
    )

    collected = [
        page
        async for page in message_pages(cast(ChatRepository, repo), _CHAT_ID, _USER_ID)
    ]

    assert collected == [first_page, second_page]
    assert repo.calls == [
        (_CHAT_ID, None, 512, _USER_ID, True),
        (_CHAT_ID, "", 512, _USER_ID, True),
    ]


@pytest.mark.asyncio
async def test_message_pages_raises_when_first_page_omits_next_cursor() -> None:
    first_page = [_make_message(_MSG_ID_1, "first")]
    repo = _FakeChatRepository([(first_page, True, None)])
    collected: list[list[MessageDTO]] = []

    with pytest.raises(RuntimeError) as exc_info:
        async for page in message_pages(cast(ChatRepository, repo), _CHAT_ID, _USER_ID):
            collected.append(page)

    assert str(exc_info.value) == "chat maintenance page omitted its next cursor"
    assert collected == [first_page]
    assert repo.calls == [(_CHAT_ID, None, 512, _USER_ID, True)]


@pytest.mark.asyncio
async def test_message_pages_yields_prior_pages_before_missing_cursor_error() -> None:
    first_page = [_make_message(_MSG_ID_1, "first")]
    second_page = [_make_message(_MSG_ID_2, "second")]
    repo = _FakeChatRepository(
        [
            (first_page, True, "cursor-1"),
            (second_page, True, None),
        ]
    )
    collected: list[list[MessageDTO]] = []

    with pytest.raises(RuntimeError) as exc_info:
        async for page in message_pages(cast(ChatRepository, repo), _CHAT_ID, _USER_ID):
            collected.append(page)

    assert str(exc_info.value) == "chat maintenance page omitted its next cursor"
    assert collected == [first_page, second_page]
    assert repo.calls == [
        (_CHAT_ID, None, 512, _USER_ID, True),
        (_CHAT_ID, "cursor-1", 512, _USER_ID, True),
    ]
