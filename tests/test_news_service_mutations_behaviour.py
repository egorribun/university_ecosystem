"""Behavioural tests for NewsService edit preconditions, interactions, and versions."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import cast

import pytest

from app.core.exceptions.domain import EditConflict
from app.repositories.unit_of_work import UnitOfWork
from app.schemas import schemas
from app.schemas.dtos.news import NewsDTO, NewsInteractionsDTO
from app.services.news_service import NewsService
from app.utils.edit_version import edit_version

_CREATED_AT = datetime(2026, 5, 1, 10, 0, tzinfo=UTC)
_NEWS_ID = uuid.UUID("00000000-0000-4000-8000-000000000001")
_AUTHOR_ID = uuid.UUID("00000000-0000-4000-8000-000000000002")
_USER_ID = uuid.UUID("00000000-0000-4000-8000-000000000003")


def _stored_row(
    *,
    image_url: str | None = "/static/news_images/banner.png",
) -> SimpleNamespace:
    return SimpleNamespace(
        id=_NEWS_ID,
        title="Open day",
        content="Come along",
        author_id=_AUTHOR_ID,
        title_en="Open day EN",
        content_en="Come along EN",
        image_url=image_url,
        created_at=_CREATED_AT,
    )


def _make_dto(*, title: str = "Unexpected write") -> NewsDTO:
    return NewsDTO(
        id=_NEWS_ID,
        title=title,
        content="Other body",
        author_id=_AUTHOR_ID,
        title_en="Other EN",
        content_en="Other body EN",
        image_url=None,
        created_at=_CREATED_AT,
    )


class _RecordingNewsRepo:
    def __init__(self) -> None:
        self.orm_for_update: SimpleNamespace | None = None
        self.update_result: NewsDTO = _make_dto()
        self.update_calls: list[tuple[uuid.UUID, dict[str, object]]] = []
        self.replace_calls: list[tuple[str | None, uuid.UUID | None, uuid.UUID]] = []
        self.interactions_result = NewsInteractionsDTO(
            likes_count=2,
            is_liked=True,
            comments=[],
            comments_count=0,
        )
        self.get_interactions_calls: list[dict[str, object]] = []

    async def get_orm_for_update(self, news_id: uuid.UUID) -> SimpleNamespace | None:
        del news_id
        return self.orm_for_update

    async def replace_news_media_asset(
        self,
        requested_image_url: str | None,
        *,
        owner_user_id: uuid.UUID | None,
        news_id: uuid.UUID,
    ) -> bool:
        self.replace_calls.append((requested_image_url, owner_user_id, news_id))
        return True

    async def update(self, news_id: uuid.UUID, updates: dict[str, object]) -> NewsDTO:
        self.update_calls.append((news_id, updates))
        return self.update_result

    async def get_interactions(
        self,
        news_id: uuid.UUID,
        user_id: uuid.UUID | None,
        *,
        limit: int,
        offset: int,
        cursor: tuple[datetime, uuid.UUID] | None,
        unnamed_user: str,
    ) -> NewsInteractionsDTO:
        self.get_interactions_calls.append(
            {
                "news_id": news_id,
                "user_id": user_id,
                "limit": limit,
                "offset": offset,
                "cursor": cursor,
                "unnamed_user": unnamed_user,
            }
        )
        return self.interactions_result


class _RecordingUoW:
    def __init__(self, repo: _RecordingNewsRepo) -> None:
        self.news = repo
        self.events: list[str] = []

    async def __aenter__(self) -> _RecordingUoW:
        self.events.append("enter")
        return self

    async def __aexit__(self, *_exc: object) -> None:
        self.events.append("exit")

    async def commit(self) -> None:
        self.events.append("commit")


def _make_service() -> tuple[NewsService, _RecordingUoW, _RecordingNewsRepo]:
    repo = _RecordingNewsRepo()
    uow = _RecordingUoW(repo)
    return NewsService(cast(UnitOfWork, uow)), uow, repo


@pytest.mark.asyncio
async def test_update_news_stale_repeat_returns_stored_without_write() -> None:
    service, uow, repo = _make_service()
    repo.orm_for_update = _stored_row()
    expected = NewsDTO(
        id=_NEWS_ID,
        title="Open day",
        content="Come along",
        author_id=_AUTHOR_ID,
        title_en="Open day EN",
        content_en="Come along EN",
        image_url="/static/news_images/banner.png",
        created_at=_CREATED_AT,
        likes_count=0,
        is_liked=False,
    )

    result = await service.update_news(
        _NEWS_ID,
        schemas.NewsUpdate(title="Open day"),
        if_match='"older"',
    )

    assert type(result) is NewsDTO
    assert result == expected
    assert result is not repo.update_result
    assert repo.update_calls == []
    assert repo.replace_calls == []
    assert uow.events == ["enter", "commit", "exit"]


@pytest.mark.asyncio
async def test_update_news_matching_version_writes_unchanged_value() -> None:
    service, uow, repo = _make_service()
    row = _stored_row()
    repo.orm_for_update = row
    current_version = edit_version(row, schemas.NewsUpdate.model_fields)

    result = await service.update_news(
        _NEWS_ID,
        schemas.NewsUpdate(title=row.title),
        if_match=f'"{current_version}"',
    )

    assert result is repo.update_result
    assert repo.update_calls == [(_NEWS_ID, {"title": "Open day"})]
    assert repo.replace_calls == []
    assert uow.events == ["enter", "commit", "exit"]


@pytest.mark.asyncio
async def test_update_news_checks_if_match_before_image_ownership() -> None:
    service, uow, repo = _make_service()
    repo.orm_for_update = _stored_row(image_url="/static/news_images/old.png")

    with pytest.raises(EditConflict) as exc_info:
        await service.update_news(
            _NEWS_ID,
            schemas.NewsUpdate(image_url="https://foreign.example/new.png"),
            owner_user_id=None,
            if_match='"older"',
        )

    expected_message = "The record changed after the edited version was read."
    assert str(exc_info.value) == expected_message
    assert repo.replace_calls == []
    assert repo.update_calls == []
    assert uow.events == ["enter", "exit"]


@pytest.mark.asyncio
async def test_get_interactions_forwards_custom_unnamed_user() -> None:
    service, _uow, repo = _make_service()
    cursor = (_CREATED_AT, _AUTHOR_ID)

    result = await service.get_interactions(
        _NEWS_ID,
        _USER_ID,
        limit=7,
        offset=3,
        cursor=cursor,
        unnamed_user="Пользователь",
    )

    assert result is repo.interactions_result
    assert repo.get_interactions_calls == [
        {
            "news_id": _NEWS_ID,
            "user_id": _USER_ID,
            "limit": 7,
            "offset": 3,
            "cursor": cursor,
            "unnamed_user": "Пользователь",
        }
    ]


def test_serialize_news_computes_version_when_existing_version_is_empty() -> None:
    service, _uow, _repo = _make_service()
    existing = schemas.NewsOut(
        id=_NEWS_ID,
        title="Заголовок",
        content="Текст",
        title_en="Title",
        content_en="Body",
        image_url="/static/news_images/banner.png",
        created_at=_CREATED_AT,
        version="",
    )

    result = service.serialize_news(existing, "en")

    expected_version = edit_version(existing, schemas.NewsUpdate.model_fields)
    assert len(expected_version) == 64
    assert result.version == expected_version
    assert result.title == "Title"
    assert result.content == "Body"
