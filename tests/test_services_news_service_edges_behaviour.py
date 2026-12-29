"""Behaviour checks for NewsService.list_news cursor handling and paging."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

import pytest

from app.schemas import schemas
from app.schemas.dtos.news import NewsDTO, NewsListingDTO
from app.services.news_service import NewsService
from app.utils.pagination import (
    decode_datetime_cursor,
    encode_datetime_cursor,
    encode_ranked_datetime_cursor,
)

_USER_ID = uuid.UUID("11111111-1111-4111-8111-111111111111")
_AUTHOR_ID = uuid.UUID("22222222-2222-4222-8222-222222222222")
_CURSOR_ID = uuid.UUID("33333333-3333-4333-8333-333333333333")
_NEWS_ID_1 = uuid.UUID("44444444-4444-4444-8444-444444444441")
_NEWS_ID_2 = uuid.UUID("44444444-4444-4444-8444-444444444442")
_NEWS_ID_3 = uuid.UUID("44444444-4444-4444-8444-444444444443")

_CURSOR_DT = datetime(2026, 6, 15, 12, 34, 56, 789012, tzinfo=UTC)
_NEWS_DT_1 = datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC)
_NEWS_DT_2 = datetime(2026, 6, 14, 11, 30, 0, tzinfo=UTC)
_NEWS_DT_3 = datetime(2026, 6, 13, 10, 15, 0, tzinfo=UTC)


class _RecordingNewsRepo:
    def __init__(self, rows: list[NewsListingDTO] | None = None) -> None:
        self.rows: list[NewsListingDTO] = list(rows or [])
        self.list_calls: list[dict[str, object]] = []

    async def list_news(
        self,
        *,
        limit: int,
        cursor: tuple[datetime, str] | None,
        current_user_id: uuid.UUID | None,
    ) -> list[NewsListingDTO]:
        self.list_calls.append(
            {
                "limit": limit,
                "cursor": cursor,
                "current_user_id": current_user_id,
            }
        )
        return list(self.rows)


class _RecordingUnitOfWork:
    def __init__(self, repo: _RecordingNewsRepo) -> None:
        self.news = repo
        self.commits = 0

    async def __aenter__(self) -> _RecordingUnitOfWork:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None

    async def commit(self) -> None:
        self.commits += 1


def _make_service(
    rows: list[NewsListingDTO] | None = None,
) -> tuple[NewsService, _RecordingUnitOfWork, _RecordingNewsRepo]:
    repo = _RecordingNewsRepo(rows)
    uow = _RecordingUnitOfWork(repo)
    return NewsService(uow), uow, repo


def _sample_rows() -> list[NewsListingDTO]:
    return [
        NewsListingDTO(
            news=NewsDTO(
                id=_NEWS_ID_1,
                title="Новость один",
                content="Текст один",
                author_id=_AUTHOR_ID,
                title_en="News one",
                content_en="Body one",
                image_url="https://example.test/news/1.jpg",
                created_at=_NEWS_DT_1,
                likes_count=0,
                is_liked=False,
            ),
            likes_count=7,
            comments_count=4,
            is_liked=True,
        ),
        NewsListingDTO(
            news=NewsDTO(
                id=_NEWS_ID_2,
                title="Новость два",
                content="Текст два",
                author_id=_AUTHOR_ID,
                title_en="News two",
                content_en="Body two",
                image_url=None,
                created_at=_NEWS_DT_2,
                likes_count=0,
                is_liked=False,
            ),
            likes_count=2,
            comments_count=0,
            is_liked=False,
        ),
        NewsListingDTO(
            news=NewsDTO(
                id=_NEWS_ID_3,
                title="Новость три",
                content="Текст три",
                author_id=_AUTHOR_ID,
                title_en="News three",
                content_en="Body three",
                image_url=None,
                created_at=_NEWS_DT_3,
                likes_count=0,
                is_liked=False,
            ),
            likes_count=1,
            comments_count=1,
            is_liked=False,
        ),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("score", [0.75, 0.0, None])
async def test_list_news_decodes_ranked_cursor_without_score(
    score: float | None,
) -> None:
    service, uow, repo = _make_service()
    ranked_cursor = encode_ranked_datetime_cursor(_CURSOR_DT, str(_CURSOR_ID), score)

    page = await service.list_news(
        limit=4,
        cursor=ranked_cursor,
        current_user_id=_USER_ID,
    )

    assert repo.list_calls == [
        {
            "limit": 5,
            "cursor": (_CURSOR_DT, str(_CURSOR_ID)),
            "current_user_id": _USER_ID,
        }
    ]
    assert uow.commits == 0
    assert page == schemas.PaginatedNews(items=[], has_more=False, next_cursor=None)


@pytest.mark.asyncio
async def test_list_news_decodes_plain_datetime_cursor() -> None:
    service, uow, repo = _make_service()
    plain_cursor = encode_datetime_cursor(_CURSOR_DT, str(_CURSOR_ID))

    page = await service.list_news(
        limit=3,
        cursor=plain_cursor,
        current_user_id=_USER_ID,
    )

    assert repo.list_calls == [
        {
            "limit": 4,
            "cursor": (_CURSOR_DT, str(_CURSOR_ID)),
            "current_user_id": _USER_ID,
        }
    ]
    assert uow.commits == 0
    assert page == schemas.PaginatedNews(items=[], has_more=False, next_cursor=None)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "raw_cursor",
    [
        None,
        "",
        "not-a-cursor",
        "r1:bad:cursor",
        "12345:",
        "r1:nan:1700000000000000:abc",
        "r1:inf:1700000000000000:abc",
    ],
)
async def test_list_news_forwards_none_for_missing_or_malformed_cursor(
    raw_cursor: str | None,
) -> None:
    service, uow, repo = _make_service()

    page = await service.list_news(
        limit=5,
        cursor=raw_cursor,
        current_user_id=_USER_ID,
    )

    assert repo.list_calls == [
        {
            "limit": 6,
            "cursor": None,
            "current_user_id": _USER_ID,
        }
    ]
    assert uow.commits == 0
    assert page == schemas.PaginatedNews(items=[], has_more=False, next_cursor=None)


@pytest.mark.asyncio
async def test_list_news_truncates_extra_row_sets_cursor_and_uses_ru() -> None:
    service, uow, repo = _make_service(_sample_rows())

    page = await service.list_news(limit=2, current_user_id=_USER_ID)

    assert isinstance(page, schemas.PaginatedNews)
    assert repo.list_calls == [
        {
            "limit": 3,
            "cursor": None,
            "current_user_id": _USER_ID,
        }
    ]
    assert uow.commits == 0
    assert page.has_more is True
    assert page.next_cursor == encode_datetime_cursor(_NEWS_DT_2, str(_NEWS_ID_2))
    assert decode_datetime_cursor(page.next_cursor) == (_NEWS_DT_2, str(_NEWS_ID_2))
    assert len(page.items) == 2

    first, second = page.items
    assert (first.id, first.title, first.content) == (
        _NEWS_ID_1,
        "Новость один",
        "Текст один",
    )
    assert (first.title_en, first.content_en, first.image_url, first.created_at) == (
        "News one",
        "Body one",
        "https://example.test/news/1.jpg",
        _NEWS_DT_1,
    )
    assert (first.likes_count, first.comments_count, first.is_liked) == (7, 4, True)

    assert (second.id, second.title, second.content) == (
        _NEWS_ID_2,
        "Новость два",
        "Текст два",
    )
    assert (
        second.title_en,
        second.content_en,
        second.image_url,
        second.created_at,
    ) == (
        "News two",
        "Body two",
        None,
        _NEWS_DT_2,
    )
    assert (second.likes_count, second.comments_count, second.is_liked) == (2, 0, False)


@pytest.mark.asyncio
@pytest.mark.parametrize("item_count", [2, 1])
async def test_list_news_localizes_en_and_omits_cursor_without_extra_row(
    item_count: int,
) -> None:
    rows = _sample_rows()[:item_count]
    service, uow, repo = _make_service(rows)

    page = await service.list_news(limit=2, current_user_id=_USER_ID, locale="en")

    assert repo.list_calls == [
        {
            "limit": 3,
            "cursor": None,
            "current_user_id": _USER_ID,
        }
    ]
    assert uow.commits == 0
    assert page.has_more is False
    assert page.next_cursor is None
    assert len(page.items) == item_count

    expected = [
        (_NEWS_ID_1, "News one", "Body one", _NEWS_DT_1, 7, 4, True),
        (_NEWS_ID_2, "News two", "Body two", _NEWS_DT_2, 2, 0, False),
    ][:item_count]
    actual = [
        (
            item.id,
            item.title,
            item.content,
            item.created_at,
            item.likes_count,
            item.comments_count,
            item.is_liked,
        )
        for item in page.items
    ]
    assert actual == expected


@pytest.mark.asyncio
async def test_list_news_zero_limit_with_rows_reports_has_more_without_cursor() -> None:
    service, uow, repo = _make_service(_sample_rows()[:1])

    page = await service.list_news(limit=0)

    assert repo.list_calls == [
        {
            "limit": 1,
            "cursor": None,
            "current_user_id": None,
        }
    ]
    assert uow.commits == 0
    assert page.items == []
    assert page.has_more is True
    assert page.next_cursor is None


@pytest.mark.asyncio
async def test_list_news_defaults_request_twenty_one_rows_with_ru_locale() -> None:
    service, uow, repo = _make_service(_sample_rows()[:1])

    page = await service.list_news()

    assert repo.list_calls == [
        {
            "limit": 21,
            "cursor": None,
            "current_user_id": None,
        }
    ]
    assert uow.commits == 0
    assert len(page.items) == 1
    assert page.items[0].title == "Новость один"
    assert page.items[0].content == "Текст один"
    assert page.has_more is False
    assert page.next_cursor is None
