"""Behavioral checks for keyword-only locale forwarding during avatar uploads."""

from __future__ import annotations

import io
import uuid
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import UploadFile

from app.services.user import media_service
from app.services.user.media_service import UserMediaService

OWNER_ID = uuid.UUID("55555555-5555-5555-5555-555555555555")
AVATAR_URL = f"/static/avatars/user_{OWNER_ID}_avatar.png"


def _make_upload() -> UploadFile:
    return UploadFile(filename="avatar.png", file=io.BytesIO(b"png-bytes"))


def _make_uow(db_user: object, dto: object) -> tuple[MagicMock, MagicMock]:
    repo = MagicMock()
    repo.db = SimpleNamespace(execute=AsyncMock())
    repo.get_orm_for_update_with_relations = AsyncMock(return_value=db_user)
    repo.add = MagicMock()
    repo._to_dto = MagicMock(return_value=dto)

    uow = MagicMock()
    uow.users = repo
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    return uow, repo


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", ""], ids=["english", "empty-string"])
async def test_upload_avatar_forwards_exact_locale_on_success(locale: str) -> None:
    actor = SimpleNamespace(id=OWNER_ID)
    db_user = SimpleNamespace(id=OWNER_ID, profile=None)
    expected_dto = SimpleNamespace(id=OWNER_ID, avatar_url=AVATAR_URL)
    uow, _repo = _make_uow(db_user, expected_dto)
    upload = _make_upload()
    save_mock = AsyncMock(return_value=AVATAR_URL)
    update_mock = MagicMock()

    with (
        patch.object(media_service, "save_upload", new=save_mock),
        patch.object(media_service, "update_user_attributes", new=update_mock),
    ):
        result = await UserMediaService(uow).upload_avatar(actor, upload, locale=locale)

    assert result is expected_dto
    save_mock.assert_awaited_once_with(
        upload, "avatars", f"user_{OWNER_ID}_avatar", locale=locale
    )
    update_mock.assert_called_once_with(db_user, {"avatar_url": AVATAR_URL})
    uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_upload_avatar_rejects_positional_locale() -> None:
    actor = SimpleNamespace(id=OWNER_ID)
    db_user = SimpleNamespace(id=OWNER_ID, profile=None)
    uow, repo = _make_uow(db_user, SimpleNamespace(id=OWNER_ID))
    upload = _make_upload()
    save_mock = AsyncMock(return_value=AVATAR_URL)
    upload_avatar: Any = UserMediaService(uow).upload_avatar
    expected_message = (
        r"^UserMediaService\.upload_avatar\(\) "
        r"takes 3 positional arguments but 4 were given$"
    )

    with (
        patch.object(media_service, "save_upload", new=save_mock),
        pytest.raises(TypeError, match=expected_message),
    ):
        await upload_avatar(actor, upload, "en")

    repo.get_orm_for_update_with_relations.assert_not_awaited()
    save_mock.assert_not_awaited()
