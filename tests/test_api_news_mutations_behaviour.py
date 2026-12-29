"""Behaviour tests for localized news route errors, unnamed authors, and disconnects."""

from __future__ import annotations

import inspect
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

import app.api.news as news_api
from app.models.enums import UserRole
from app.schemas import schemas
from app.utils.pagination import encode_datetime_cursor
from tests.conftest import call_injected

NEWS_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df79")
NEWS_IMAGE_URL = "/static/news_images/news_0123456789abcdef0123456789abcdef.jpg"


def _request(
    *,
    locale: str = "ru",
    is_disconnected: AsyncMock | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        query_params={},
        headers={"Accept-Language": locale},
        app=SimpleNamespace(state=SimpleNamespace(cache=None)),
        is_disconnected=is_disconnected or AsyncMock(return_value=False),
    )


def _user() -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.UUID(int=2),
        role=UserRole.STUDENT,
        email="student@example.com",
        profile=None,
    )


def _admin() -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.UUID(int=1),
        role=UserRole.ADMIN,
        email="admin@example.com",
        profile=SimpleNamespace(full_name="Admin User"),
    )


def _news_record() -> SimpleNamespace:
    return SimpleNamespace(id=NEWS_ID, title="Title", content="Body")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cursor", "offset"),
    [
        ("start", 1),
        ("bad-cursor", 0),
        (
            encode_datetime_cursor(
                datetime(2026, 6, 1, 12, 0, tzinfo=UTC), "not-a-uuid"
            ),
            0,
        ),
    ],
    ids=["start-with-offset", "malformed-cursor", "non-uuid-cursor-id"],
)
async def test_get_news_interact_localizes_invalid_cursor_errors_in_russian(
    cursor: str,
    offset: int,
) -> None:
    handler = inspect.unwrap(news_api.get_news_interact)
    service = AsyncMock()

    with pytest.raises(HTTPException) as exc_info:
        await call_injected(
            handler,
            id=NEWS_ID,
            request=_request(locale="ru"),
            limit=10,
            offset=offset,
            cursor=cursor,
            user=None,
            provides={"NewsService": service},
        )

    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == "Некорректный курсор пагинации"
    service.get_news_item.assert_not_awaited()
    service.get_interactions.assert_not_awaited()


@pytest.mark.asyncio
async def test_news_comment_and_interact_routes_use_request_locale_for_unnamed_user() -> (
    None
):
    comment_handler = inspect.unwrap(news_api.comment_on_news)
    update_handler = inspect.unwrap(news_api.update_comment)
    interact_handler = inspect.unwrap(news_api.get_news_interact)
    user = _user()
    comment_id = uuid.UUID(int=3)
    created_at = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
    comment = SimpleNamespace(
        id=comment_id,
        content="A comment",
        user_id=user.id,
        created_at=created_at,
    )
    service = AsyncMock()
    service.get_news_item.return_value = _news_record()
    service.create_comment.return_value = comment
    service.update_comment.return_value = comment
    service.get_interactions.return_value = {
        "likes_count": 0,
        "is_liked": False,
        "comments": [],
        "comments_count": 0,
    }

    with patch.object(news_api, "_increment_news_list_version", new_callable=AsyncMock):
        created = await call_injected(
            comment_handler,
            id=NEWS_ID,
            request=_request(locale="ru"),
            content=" A comment ",
            user=user,
            provides={"NewsService": service},
        )
        updated = await call_injected(
            update_handler,
            comment_id=comment_id,
            request=_request(locale="ru"),
            data=schemas.NewsCommentUpdate(content="A comment"),
            user=user,
            provides={"NewsService": service},
        )

    assert created["user_name"] == "Пользователь"
    assert updated["user_name"] == "Пользователь"
    service.create_comment.assert_awaited_once_with(
        NEWS_ID, user.id, "A comment", locale="ru"
    )

    await call_injected(
        interact_handler,
        id=NEWS_ID,
        request=_request(locale="ru"),
        limit=10,
        offset=0,
        cursor=None,
        user=user,
        provides={"NewsService": service},
    )
    service.get_interactions.assert_awaited_once_with(
        NEWS_ID, user.id, limit=10, offset=0, unnamed_user="Пользователь"
    )

    service.get_interactions.reset_mock()
    valid_cursor = encode_datetime_cursor(created_at, str(comment_id))
    cursor_result = await call_injected(
        interact_handler,
        id=NEWS_ID,
        request=_request(locale="ru"),
        limit=10,
        offset=0,
        cursor=valid_cursor,
        user=user,
        provides={"NewsService": service},
    )
    assert cursor_result.next_cursor is None
    service.get_interactions.assert_awaited_once_with(
        NEWS_ID,
        user.id,
        limit=11,
        offset=0,
        cursor=(created_at, comment_id),
        unnamed_user="Пользователь",
    )


@pytest.mark.asyncio
async def test_upload_news_image_disconnected_returns_exact_detail() -> None:
    handler = inspect.unwrap(news_api.upload_news_image)
    upload = SimpleNamespace(size=12)
    service = AsyncMock()
    request = _request(locale="en", is_disconnected=AsyncMock(return_value=True))

    with (
        patch.object(news_api, "scan_for_malware", new_callable=AsyncMock) as scan,
        patch.object(
            news_api,
            "save_upload",
            new_callable=AsyncMock,
            return_value=NEWS_IMAGE_URL,
        ) as save,
        pytest.raises(HTTPException) as exc_info,
    ):
        await call_injected(
            handler,
            file=upload,
            request=request,
            user=_admin(),
            provides={"NewsService": service},
        )

    assert exc_info.value.status_code == 499
    assert exc_info.value.detail == "Client disconnected"
    scan.assert_awaited_once_with(upload, locale="en", size_bytes=12)
    save.assert_not_awaited()
    service.register_uploaded_image.assert_not_awaited()
