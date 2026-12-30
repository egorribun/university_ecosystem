"""A cursor whose keyset id is not a UUID is a 400, never a 500."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
from app.api import news as news_api
from app.main import app
from app.repositories.event_repository import EventRepository
from app.repositories.news_repository import NewsRepository
from app.services.event_service import InvalidEventsCursor
from app.utils.pagination import (
    InvalidCursorError,
    encode_datetime_cursor,
    encode_ranked_datetime_cursor,
)
from tests.conftest import install_dishka_override

_WHEN = datetime(2030, 1, 1, tzinfo=UTC)


def test_events_cursor_error_is_a_cursor_error() -> None:
    assert issubclass(InvalidEventsCursor, InvalidCursorError)
    assert issubclass(InvalidCursorError, ValueError)


@pytest.mark.asyncio
@pytest.mark.parametrize("raw_id", ["abc", "1", "not-a-uuid", "{" + "0" * 36 + "}"])
async def test_news_repository_rejects_a_non_uuid_cursor_id(raw_id: str) -> None:
    repository = NewsRepository(AsyncMock())

    with pytest.raises(InvalidCursorError):
        await repository.list_news(limit=5, cursor=(_WHEN, raw_id))


@pytest.mark.asyncio
@pytest.mark.parametrize("raw_id", ["abc", "1", "not-a-uuid"])
async def test_event_repository_rejects_a_non_uuid_cursor_id(raw_id: str) -> None:
    repository = EventRepository(AsyncMock())

    with pytest.raises(InvalidCursorError):
        await repository.search_events(limit=5, cursor=(_WHEN, raw_id))


@pytest.mark.asyncio
async def test_event_repository_rejects_a_non_uuid_ranked_cursor_id() -> None:
    repository = EventRepository(AsyncMock())

    with pytest.raises(InvalidCursorError):
        await repository.search_events(limit=5, cursor=(_WHEN, "abc", 0.5))


@pytest.mark.asyncio
async def test_news_repository_keeps_accepting_a_valid_cursor_id() -> None:
    db = AsyncMock()
    result = MagicMock()
    result.all.return_value = []
    db.execute.return_value = result

    rows = await NewsRepository(db).list_news(
        limit=5, cursor=(_WHEN, str(uuid.uuid4()))
    )

    assert rows == []


@pytest.mark.asyncio
async def test_news_list_reads_a_cursor_with_a_relevance_score_by_time_and_id(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The news list never ranks; a three-part cursor is not an error there."""
    older = models.News(
        title="Older", content="Body", created_at=_WHEN - timedelta(days=1)
    )
    anchor = models.News(title="Anchor", content="Body", created_at=_WHEN)
    db_session.add_all([older, anchor])
    await db_session.commit()

    cursor = encode_ranked_datetime_cursor(_WHEN, str(anchor.id), 0.25)
    page = await async_client.get("/news", params={"cursor": cursor})
    assert page.status_code == 200
    assert [item["id"] for item in page.json()["items"]] == [str(older.id)]

    foreign = encode_ranked_datetime_cursor(_WHEN, "not-a-uuid", None)
    refused = await async_client.get(
        "/news", params={"cursor": foreign}, headers={"Accept-Language": "en"}
    )
    assert refused.status_code == 400
    assert refused.json()["detail"] == "Invalid pagination cursor"

    # The interactions route words its own refusal in the caller's language.
    russian = await async_client.get(
        f"/news/{anchor.id}/interactions",
        params={"cursor": "1:abc"},
        headers={"Accept-Language": "ru"},
    )
    assert russian.status_code == 422, russian.text
    assert russian.json()["detail"] == "Некорректный курсор пагинации"


@pytest.mark.asyncio
@pytest.mark.parametrize("cursor", ["1:abc", "r1:null:1:abc"])
async def test_news_list_route_answers_400_for_a_malformed_cursor(
    async_client: AsyncClient, cursor: str
) -> None:
    service = AsyncMock()
    service.list_news.side_effect = InvalidCursorError("Invalid pagination cursor")
    install_dishka_override(app, NewsService=service)

    response = await async_client.get("/news", params={"cursor": cursor})

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "Invalid pagination cursor"


@pytest.mark.asyncio
async def test_news_list_route_still_serves_a_wellformed_cursor(
    async_client: AsyncClient,
) -> None:
    service = AsyncMock()
    service.list_news.return_value = news_api.schemas.PaginatedNews(
        items=[], has_more=False, next_cursor=None
    )
    install_dishka_override(app, NewsService=service)

    response = await async_client.get(
        "/news", params={"cursor": encode_datetime_cursor(_WHEN, str(uuid.uuid4()))}
    )

    assert response.status_code == 200, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "detail"),
    [
        ("en", "Invalid events cursor"),
        ("ru", "Некорректный курсор списка мероприятий"),
    ],
)
async def test_events_list_route_answers_400_for_a_repository_cursor_error(
    async_client: AsyncClient, locale: str, detail: str
) -> None:
    from app.api.deps import get_current_user

    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.preferred_locale = locale
    service = AsyncMock()
    service.get_events.side_effect = InvalidCursorError("Invalid pagination cursor")
    install_dishka_override(app, EventService=service)
    app.dependency_overrides[get_current_user] = lambda: user

    response = await async_client.get(
        "/events",
        params={"cursor": "1:abc"},
        headers={"Accept-Language": locale},
    )

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == detail
