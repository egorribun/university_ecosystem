"""Behavioural tests for group chat member limit error messages."""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException

from app.core.config import settings
from app.services.chat.creation_service import ChatCreationService


def _make_service() -> tuple[ChatCreationService, MagicMock]:
    uow = MagicMock()
    uow.chats = MagicMock()
    uow.chats.get_users_by_ids = AsyncMock()
    uow.chats.create_group = AsyncMock()
    uow.chats.get_message_sender_profiles = AsyncMock(return_value={})
    uow.commit = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    return ChatCreationService(uow, AsyncMock(), MagicMock()), uow


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("ru", "Участников в группе должно быть не менее 5"),
        ("en", "A group needs at least 5 members"),
    ],
)
async def test_group_too_few_members_names_configured_minimum_far_below_limit(
    monkeypatch: pytest.MonkeyPatch,
    locale: str,
    expected_detail: str,
) -> None:
    """With only the creator (total 1), the message still reports min 5."""
    monkeypatch.setattr(settings, "chat_group_min_members", 5)
    monkeypatch.setattr(settings, "chat_group_max_members", 7)
    service, uow = _make_service()
    creator = MagicMock()
    creator.id = uuid.uuid4()

    with pytest.raises(HTTPException) as exc:
        await service.create_group(creator, "Study Group", [], locale)

    assert (exc.value.status_code, exc.value.detail) == (400, expected_detail)
    uow.chats.get_users_by_ids.assert_not_awaited()
    uow.chats.create_group.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("ru", "Участников в группе не может быть более 7"),
        ("en", "A group cannot exceed 7 members"),
    ],
)
async def test_group_too_many_members_names_configured_maximum_far_above_limit(
    monkeypatch: pytest.MonkeyPatch,
    locale: str,
    expected_detail: str,
) -> None:
    """With 8 distinct others (total 9), the message still reports max 7."""
    monkeypatch.setattr(settings, "chat_group_min_members", 5)
    monkeypatch.setattr(settings, "chat_group_max_members", 7)
    service, uow = _make_service()
    creator = MagicMock()
    creator.id = uuid.uuid4()
    other_ids = [uuid.uuid4() for _ in range(8)]

    with pytest.raises(HTTPException) as exc:
        await service.create_group(creator, "Study Group", other_ids, locale)

    assert (exc.value.status_code, exc.value.detail) == (400, expected_detail)
    uow.chats.get_users_by_ids.assert_not_awaited()
    uow.chats.create_group.assert_not_awaited()
