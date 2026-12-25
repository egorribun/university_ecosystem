"""Behaviour of app.services.story_service."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.schemas import schemas
from app.services.story_service import (
    InvalidStoryPeriod,
    StoryCoverNotUploaded,
    StoryService,
    _require_uploaded_cover,
    _validate_story_period,
)


def _make_uow() -> AsyncMock:
    uow = AsyncMock()
    uow.stories = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()
    return uow


def _make_story_out(
    *,
    title: str,
    title_en: str | None = None,
    short_text: str = "Body",
    short_text_en: str | None = None,
) -> schemas.StoryOut:
    now = datetime(2026, 11, 10, 12, 0, tzinfo=UTC)
    return schemas.StoryOut(
        id=uuid.uuid4(),
        title=title,
        title_en=title_en,
        short_text=short_text,
        short_text_en=short_text_en,
        is_active=True,
        published_at=now,
        expires_at=now + timedelta(hours=1),
        created_at=now,
        created_by=uuid.uuid4(),
    )


def test_require_uploaded_cover_raises_exact_message() -> None:
    with pytest.raises(StoryCoverNotUploaded) as exc_info:
        _require_uploaded_cover("https://images.example.test/cover.png")

    assert str(exc_info.value) == "story_cover_not_uploaded"


def test_validate_story_period_checks_exact_error_and_aware_offsets() -> None:
    base = datetime(2026, 11, 10, 12, 0, tzinfo=UTC)

    with pytest.raises(InvalidStoryPeriod) as missing_exc:
        _validate_story_period(None, base)
    assert str(missing_exc.value) == "story_period_invalid"

    with pytest.raises(InvalidStoryPeriod) as equal_exc:
        _validate_story_period(base, base)
    assert str(equal_exc.value) == "story_period_invalid"

    # 12:00+03:00 is 09:00Z, strictly before 10:00Z (naive replace would make 12:00Z).
    _validate_story_period(
        datetime(2026, 11, 10, 12, 0, tzinfo=timezone(timedelta(hours=3))),
        datetime(2026, 11, 10, 10, 0, tzinfo=UTC),
    )
    # 09:00-03:00 is 12:00Z, strictly after 10:00Z (naive replace would make 09:00Z).
    _validate_story_period(
        datetime(2026, 11, 10, 10, 0, tzinfo=UTC),
        datetime(2026, 11, 10, 9, 0, tzinfo=timezone(timedelta(hours=-3))),
    )


def test_serialize_story_falls_back_to_empty_string_when_localized_text_is_empty() -> (
    None
):
    service = StoryService(_make_uow())
    story = _make_story_out(
        title="",
        title_en=None,
        short_text="",
        short_text_en=None,
    )

    result = service.serialize_story(story, locale="en")

    assert result.title == ""
    assert result.short_text == ""


@pytest.mark.asyncio
async def test_list_active_stories_forwards_locale_to_serialization() -> None:
    uow = _make_uow()
    uow.stories.get_active.return_value = [
        _make_story_out(
            title="Заголовок",
            title_en="English title",
            short_text="Текст",
            short_text_en="English text",
        )
    ]
    service = StoryService(uow)

    result = await service.list_active_stories(locale="ru")

    assert len(result) == 1
    assert result[0].title == "Заголовок"
    assert result[0].short_text == "Текст"


@pytest.mark.asyncio
async def test_create_story_uses_exclude_unset_and_sets_period_and_creator() -> None:
    uow = _make_uow()
    created_by = uuid.uuid4()
    published = datetime(2026, 11, 10, 12, 0, tzinfo=UTC)
    expires = published + timedelta(hours=6)
    sentinel = SimpleNamespace(id=uuid.uuid4())
    uow.stories.create.return_value = sentinel
    service = StoryService(uow)
    data = schemas.StoryCreate(
        title="Headline",
        short_text="Summary",
        published_at=published,
        expires_at=expires,
    )

    result = await service.create_story(data, created_by=created_by)

    assert result is sentinel
    payload = uow.stories.create.await_args.args[0]
    assert "title_en" not in payload
    assert "cover_url" not in payload
    assert "is_active" not in payload
    assert payload["published_at"] == published
    assert payload["expires_at"] == expires
    assert payload["created_by"] == created_by


@pytest.mark.asyncio
async def test_create_story_overflow_raises_exact_invalid_period_message() -> None:
    uow = _make_uow()
    service = StoryService(uow)
    data = schemas.StoryCreate(
        title="Headline",
        short_text="Summary",
        published_at=datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC),
    )

    with pytest.raises(InvalidStoryPeriod) as exc_info:
        await service.create_story(data, created_by=uuid.uuid4())

    assert str(exc_info.value) == "story_period_invalid"


@pytest.mark.asyncio
async def test_update_story_exact_not_found_and_rejects_new_external_cover() -> None:
    uow = _make_uow()
    uow.stories.get.return_value = None
    service = StoryService(uow)

    with pytest.raises(ValueError) as missing_exc:
        await service.update_story(uuid.uuid4(), schemas.StoryUpdate(title="New"))
    assert str(missing_exc.value) == "story_not_found"

    uow.stories.get.return_value = SimpleNamespace(id=uuid.uuid4(), cover_url=None)
    with pytest.raises(StoryCoverNotUploaded) as cover_exc:
        await service.update_story(
            uuid.uuid4(),
            schemas.StoryUpdate(cover_url="https://images.example.test/new.png"),
        )
    assert str(cover_exc.value) == "story_cover_not_uploaded"
    uow.stories.update.assert_not_awaited()


def test_naive_period_at_the_end_of_the_calendar_is_read_as_utc() -> None:
    # Converting such a naive value through the host zone overflows the calendar.
    first = datetime(9999, 12, 31, 0, 0)
    last = first.replace(hour=23, minute=59)

    _validate_story_period(first, last)
    with pytest.raises(InvalidStoryPeriod):
        _validate_story_period(last, first)
