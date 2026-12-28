"""Behaviour tests for the API upload forwarding helper."""

from __future__ import annotations

import io
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException, UploadFile
from starlette.datastructures import Headers

from app.api.utils import save_upload


def _make_upload(
    content: bytes = b"plain text",
    *,
    filename: str = "note.txt",
    content_type: str = "text/plain",
) -> UploadFile:
    return UploadFile(
        file=io.BytesIO(content),
        filename=filename,
        headers=Headers({"content-type": content_type}),
    )


@pytest.mark.asyncio
async def test_save_upload_forwards_arguments_and_default_locale() -> None:
    upload = _make_upload(
        b"image bytes", filename="avatar.png", content_type="image/png"
    )
    save_image = AsyncMock(return_value="/static/avatars/profile.png")

    with patch("app.api.utils.save_image", new=save_image):
        result = await save_upload(upload, "avatars", "profile")

    assert result == "/static/avatars/profile.png"
    save_image.assert_awaited_once_with(upload, "avatars", "profile", locale=None)


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["ru", "en", None])
async def test_save_upload_forwards_explicit_locale(locale: str | None) -> None:
    upload = _make_upload(
        b"banner bytes", filename="banner.jpg", content_type="image/jpeg"
    )
    save_image = AsyncMock(return_value="/static/events/banner.jpg")

    with patch("app.api.utils.save_image", new=save_image):
        result = await save_upload(upload, "events", "banner", locale=locale)

    assert result == "/static/events/banner.jpg"
    save_image.assert_awaited_once_with(upload, "events", "banner", locale=locale)


@pytest.mark.asyncio
async def test_save_upload_propagates_save_image_error() -> None:
    upload = _make_upload()
    error = HTTPException(status_code=415, detail="Unsupported media type")
    save_image = AsyncMock(side_effect=error)

    with (
        patch("app.api.utils.save_image", new=save_image),
        pytest.raises(HTTPException) as raised,
    ):
        await save_upload(upload, "avatars", "user-avatar", locale="ru")

    assert raised.value is error
    assert raised.value.status_code == 415
    assert raised.value.detail == "Unsupported media type"
    save_image.assert_awaited_once_with(upload, "avatars", "user-avatar", locale="ru")


@pytest.mark.asyncio
async def test_save_upload_rejects_unsupported_type_with_requested_locale() -> None:
    upload = _make_upload()

    with pytest.raises(HTTPException) as raised:
        await save_upload(upload, "avatars", "user-avatar", locale="ru")

    assert raised.value.status_code == 415
    assert raised.value.detail == "Неподдерживаемый тип файла"


@pytest.mark.asyncio
async def test_save_upload_rejects_unsupported_type_with_default_locale() -> None:
    upload = _make_upload()

    with pytest.raises(HTTPException) as raised:
        await save_upload(upload, "avatars", "user-avatar")

    assert raised.value.status_code == 415
    assert raised.value.detail == "Unsupported media type"
