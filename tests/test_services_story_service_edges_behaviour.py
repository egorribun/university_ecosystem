"""Edge behaviour of StoryService serialization and period validation."""

import uuid
from datetime import UTC, datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest

from app.schemas import schemas
from app.schemas.dtos import StoryDTO
from app.services.story_service import InvalidStoryPeriod, StoryService

_FIXED_NOW = datetime(2026, 11, 10, 12, 0, tzinfo=UTC)
_STORY_ID = uuid.UUID("11111111-1111-4111-8111-111111111111")
_CREATOR_ID = uuid.UUID("22222222-2222-4222-8222-222222222222")
_COVER_URL = "https://example.test/cover.webp"
_OPTIMIZED_COVER_URL = "/static/story_covers/opt.webp"
_CTA_URL = "https://example.test/cta"
_PLUS_THREE = timezone(timedelta(hours=3))
_MINUS_FIVE = timezone(timedelta(hours=-5))


def _make_uow() -> AsyncMock:
    uow = AsyncMock()
    uow.stories = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()
    return uow


def _make_story_dto(
    *,
    title: str = "Русский заголовок",
    title_en: str | None = "English Title",
    short_text: str = "Русский текст",
    short_text_en: str | None = "English Text",
    published_at: datetime = _FIXED_NOW,
    expires_at: datetime = _FIXED_NOW + timedelta(hours=1),
) -> StoryDTO:
    return StoryDTO(
        id=_STORY_ID,
        title=title,
        title_en=title_en,
        short_text=short_text,
        short_text_en=short_text_en,
        cover_url=_COVER_URL,
        cta_url=_CTA_URL,
        published_at=published_at,
        expires_at=expires_at,
        is_active=True,
        created_by=_CREATOR_ID,
        created_at=_FIXED_NOW,
    )


def _make_story_out(
    *,
    title: str = "Русский заголовок",
    title_en: str | None = "English Title",
    short_text: str = "Русский текст",
    short_text_en: str | None = "English Text",
    published_at: datetime = _FIXED_NOW,
    expires_at: datetime = _FIXED_NOW + timedelta(hours=1),
) -> schemas.StoryOut:
    return schemas.StoryOut(
        id=_STORY_ID,
        title=title,
        title_en=title_en,
        short_text=short_text,
        short_text_en=short_text_en,
        cover_url=_COVER_URL,
        cta_url=_CTA_URL,
        published_at=published_at,
        expires_at=expires_at,
        is_active=True,
        created_by=_CREATOR_ID,
        created_at=_FIXED_NOW,
        cover_url_optimized=_OPTIMIZED_COVER_URL,
    )


def _build_story(
    input_kind: str,
    *,
    title: str,
    title_en: str | None,
    short_text: str,
    short_text_en: str | None,
) -> StoryDTO | schemas.StoryOut:
    if input_kind == "dto":
        return _make_story_dto(
            title=title,
            title_en=title_en,
            short_text=short_text,
            short_text_en=short_text_en,
        )
    return _make_story_out(
        title=title,
        title_en=title_en,
        short_text=short_text,
        short_text_en=short_text_en,
    )


@pytest.mark.parametrize("separator", ["\x1c", "\x1d", "\x1e", "\x1f"])
@pytest.mark.parametrize("locale", ["en", "ru"])
@pytest.mark.parametrize("input_kind", ["dto", "schema"])
def test_serialize_story_preserves_control_separator_fallback(
    separator: str,
    locale: str,
    input_kind: str,
) -> None:
    service = StoryService(_make_uow())
    story = _build_story(
        input_kind,
        title=separator,
        title_en=None,
        short_text=separator,
        short_text_en=None,
    )

    result = service.serialize_story(story, locale=locale)

    assert type(result) is schemas.StoryOut
    assert result.id == _STORY_ID
    assert result.title == separator
    assert result.title_en is None
    assert result.short_text == separator
    assert result.short_text_en is None
    assert result.cover_url == _COVER_URL
    assert result.cta_url == _CTA_URL
    assert result.published_at == _FIXED_NOW
    assert result.expires_at == _FIXED_NOW + timedelta(hours=1)
    assert result.is_active is True
    assert result.created_by == _CREATOR_ID
    assert result.created_at == _FIXED_NOW
    expected_opt = None if input_kind == "dto" else _OPTIMIZED_COVER_URL
    assert result.cover_url_optimized == expected_opt


@pytest.mark.parametrize("locale", ["en", "ru"])
@pytest.mark.parametrize("input_kind", ["dto", "schema"])
def test_serialize_story_prefers_primary_separator_over_blank_english_fields(
    locale: str,
    input_kind: str,
) -> None:
    service = StoryService(_make_uow())
    story = _build_story(
        input_kind,
        title="\x1c",
        title_en="\x1d",
        short_text="\x1e",
        short_text_en="\x1f",
    )

    result = service.serialize_story(story, locale=locale)

    assert result.title == "\x1c"
    assert result.title_en == "\x1d"
    assert result.short_text == "\x1e"
    assert result.short_text_en == "\x1f"


@pytest.mark.parametrize("locale", ["en", "ru"])
def test_serialize_story_trims_outer_spaces_and_keeps_inner_separator_fallback(
    locale: str,
) -> None:
    service = StoryService(_make_uow())
    story = _make_story_out(
        title=" \x1c ",
        title_en=" \x1d ",
        short_text=" \x1e ",
        short_text_en=" \x1f ",
    )

    result = service.serialize_story(story, locale=locale)

    assert result.title == "\x1c"
    assert result.title_en == "\x1d"
    assert result.short_text == "\x1e"
    assert result.short_text_en == "\x1f"


@pytest.mark.parametrize(
    ("title", "title_en", "short_text", "short_text_en", "locale", "expected"),
    [
        (
            "\x1c",
            "English Title",
            "Русский текст",
            "\x1f",
            "ru",
            ("English Title", "Русский текст"),
        ),
        (
            "\x1c",
            "English Title",
            "Русский текст",
            "\x1f",
            "en",
            ("English Title", "Русский текст"),
        ),
        (
            "Русский заголовок",
            "\x1d",
            "\x1e",
            "English Text",
            "en",
            ("Русский заголовок", "English Text"),
        ),
        (
            "Русский заголовок",
            "\x1d",
            "\x1e",
            "English Text",
            "ru",
            ("Русский заголовок", "English Text"),
        ),
        (
            "\x1c",
            None,
            "Русский текст",
            "English Text",
            "en",
            ("\x1c", "English Text"),
        ),
        (
            "Русский заголовок",
            "English Title",
            "\x1e",
            None,
            "ru",
            ("Русский заголовок", "\x1e"),
        ),
    ],
)
def test_serialize_story_selects_non_blank_alternate_independently(
    title: str,
    title_en: str | None,
    short_text: str,
    short_text_en: str | None,
    locale: str,
    expected: tuple[str, str],
) -> None:
    service = StoryService(_make_uow())
    story = _make_story_out(
        title=title,
        title_en=title_en,
        short_text=short_text,
        short_text_en=short_text_en,
    )

    result = service.serialize_story(story, locale=locale)

    assert (result.title, result.short_text) == expected
    assert result.title_en == title_en
    assert result.short_text_en == short_text_en


@pytest.mark.parametrize(
    ("title_en", "short_text_en"), [(None, None), ("\x1d", "\x1f")]
)
@pytest.mark.parametrize("locale", ["en", "ru"])
def test_serialize_story_empty_primary_with_blank_english_returns_empty(
    title_en: str | None,
    short_text_en: str | None,
    locale: str,
) -> None:
    service = StoryService(_make_uow())
    story = _make_story_out(
        title="",
        title_en=title_en,
        short_text="",
        short_text_en=short_text_en,
    )

    result = service.serialize_story(story, locale=locale)

    assert result.title == ""
    assert result.short_text == ""
    assert result.title_en == title_en
    assert result.short_text_en == short_text_en


@pytest.mark.parametrize(
    ("locale", "expected_title", "expected_short_text"),
    [
        (None, "English Title", "English Text"),
        ("", "English Title", "English Text"),
        ("fr", "English Title", "English Text"),
        ("en_US", "English Title", "English Text"),
        ("  RU-ru ", "Русский заголовок", "Русский текст"),
        ("ru_KZ", "Русский заголовок", "Русский текст"),
    ],
)
def test_serialize_story_normalizes_locale_without_changing_input(
    locale: str | None,
    expected_title: str,
    expected_short_text: str,
) -> None:
    service = StoryService(_make_uow())
    story = _make_story_out()

    result = service.serialize_story(story, locale=locale)

    assert result.title == expected_title
    assert result.short_text == expected_short_text
    assert story.title == "Русский заголовок"
    assert story.short_text == "Русский текст"


def test_serialize_story_accepts_story_out_subclass() -> None:
    class _ExtendedStoryOut(schemas.StoryOut):
        extra_label: str = "note"

    service = StoryService(_make_uow())
    story = _ExtendedStoryOut(
        id=_STORY_ID,
        title="\x1c",
        title_en="English Title",
        short_text="\x1e",
        short_text_en=None,
        cover_url=_COVER_URL,
        cta_url=_CTA_URL,
        published_at=_FIXED_NOW,
        expires_at=_FIXED_NOW + timedelta(hours=1),
        is_active=True,
        created_by=_CREATOR_ID,
        created_at=_FIXED_NOW,
        cover_url_optimized=_OPTIMIZED_COVER_URL,
        extra_label="custom",
    )

    result = service.serialize_story(story, locale="ru")

    assert type(result) is schemas.StoryOut
    assert not hasattr(result, "extra_label")
    assert result.title == "English Title"
    assert result.short_text == "\x1e"
    assert result.cover_url_optimized == _OPTIMIZED_COVER_URL


@pytest.mark.parametrize(
    ("published_at", "expires_at"),
    [
        (
            datetime(1, 1, 1, 0, 0, tzinfo=UTC),
            datetime(1, 1, 1, 0, 0, 0, 1, tzinfo=UTC),
        ),
        (
            datetime(9999, 12, 31, 23, 59, 58, tzinfo=UTC),
            datetime(9999, 12, 31, 23, 59, 59, 999999, tzinfo=UTC),
        ),
    ],
)
@pytest.mark.asyncio
async def test_create_story_accepts_aware_utc_calendar_extremes(
    published_at: datetime,
    expires_at: datetime,
) -> None:
    uow = _make_uow()
    created = _make_story_dto(published_at=published_at, expires_at=expires_at)
    uow.stories.create.return_value = created
    service = StoryService(uow)
    data = schemas.StoryCreate(
        title="Headline",
        short_text="Summary",
        published_at=published_at,
        expires_at=expires_at,
    )

    result = await service.create_story(data, created_by=_CREATOR_ID)

    assert result is created
    uow.stories.create.assert_awaited_once()
    assert uow.stories.create.await_args is not None
    payload = uow.stories.create.await_args.args[0]
    assert payload["published_at"] == published_at
    assert payload["expires_at"] == expires_at
    assert payload["created_by"] == _CREATOR_ID
    uow.commit.assert_awaited_once()


@pytest.mark.parametrize(
    ("stored_published", "stored_expires", "field", "value", "expected_utc"),
    [
        (
            datetime(2026, 11, 10, 12, 0),
            datetime(2026, 11, 10, 13, 0),
            "expires_at",
            datetime(2026, 11, 10, 15, 0, 0, 1, tzinfo=_PLUS_THREE),
            datetime(2026, 11, 10, 12, 0, 0, 1, tzinfo=UTC),
        ),
        (
            datetime(2026, 11, 10, 12, 0),
            datetime(2026, 11, 10, 13, 0),
            "expires_at",
            datetime(2026, 11, 10, 15, 0, tzinfo=_PLUS_THREE),
            None,
        ),
        (
            datetime(2026, 11, 10, 12, 0),
            datetime(2026, 11, 10, 13, 0),
            "expires_at",
            datetime(2026, 11, 10, 7, 0, tzinfo=_MINUS_FIVE),
            None,
        ),
        (
            datetime(2026, 11, 10, 12, 0),
            datetime(2026, 11, 10, 13, 0),
            "expires_at",
            datetime(2026, 11, 10, 7, 0, 0, 1, tzinfo=_MINUS_FIVE),
            datetime(2026, 11, 10, 12, 0, 0, 1, tzinfo=UTC),
        ),
        (
            datetime(2026, 11, 10, 12, 0),
            datetime(2026, 11, 10, 13, 0),
            "published_at",
            datetime(2026, 11, 10, 15, 59, 59, 999999, tzinfo=_PLUS_THREE),
            datetime(2026, 11, 10, 12, 59, 59, 999999, tzinfo=UTC),
        ),
        (
            datetime(2026, 11, 10, 12, 0),
            datetime(2026, 11, 10, 13, 0),
            "published_at",
            datetime(2026, 11, 10, 16, 0, tzinfo=_PLUS_THREE),
            None,
        ),
        (
            datetime(2026, 11, 10, 12, 0),
            datetime(2026, 11, 10, 13, 0),
            "published_at",
            datetime(2026, 11, 10, 7, 59, 59, 999999, tzinfo=_MINUS_FIVE),
            datetime(2026, 11, 10, 12, 59, 59, 999999, tzinfo=UTC),
        ),
        (
            datetime(2026, 11, 10, 12, 0),
            datetime(2026, 11, 10, 13, 0),
            "published_at",
            datetime(2026, 11, 10, 8, 0, tzinfo=_MINUS_FIVE),
            None,
        ),
        (
            datetime(2026, 11, 10, 15, 0, tzinfo=_PLUS_THREE),
            datetime(2026, 11, 10, 16, 0, tzinfo=_PLUS_THREE),
            "expires_at",
            datetime(2026, 11, 10, 7, 0, 0, 1, tzinfo=_MINUS_FIVE),
            datetime(2026, 11, 10, 12, 0, 0, 1, tzinfo=UTC),
        ),
        (
            datetime(2026, 11, 10, 15, 0, tzinfo=_PLUS_THREE),
            datetime(2026, 11, 10, 16, 0, tzinfo=_PLUS_THREE),
            "expires_at",
            datetime(2026, 11, 10, 7, 0, tzinfo=_MINUS_FIVE),
            None,
        ),
    ],
)
@pytest.mark.asyncio
async def test_update_story_compares_period_endpoints_as_utc_instants(
    stored_published: datetime,
    stored_expires: datetime,
    field: str,
    value: datetime,
    expected_utc: datetime | None,
) -> None:
    uow = _make_uow()
    stored = _make_story_dto(published_at=stored_published, expires_at=stored_expires)
    updated = _make_story_dto(published_at=stored_published, expires_at=stored_expires)
    uow.stories.get_for_time_update.return_value = stored
    uow.stories.update.return_value = updated
    service = StoryService(uow)
    patch = schemas.StoryUpdate.model_validate({field: value})

    if expected_utc is not None:
        result = await service.update_story(_STORY_ID, patch)
        assert result is updated
        uow.stories.update.assert_awaited_once_with(_STORY_ID, {field: expected_utc})
        uow.commit.assert_awaited_once()
    else:
        with pytest.raises(InvalidStoryPeriod) as exc_info:
            await service.update_story(_STORY_ID, patch)
        assert str(exc_info.value) == "story_period_invalid"
        uow.stories.update.assert_not_awaited()
        uow.commit.assert_not_awaited()

    uow.stories.get_for_time_update.assert_awaited_once_with(_STORY_ID)
    uow.stories.get.assert_not_awaited()


@pytest.mark.parametrize(
    "patch_data",
    [
        {"published_at": None},
        {"expires_at": None},
        {"published_at": None, "expires_at": None},
    ],
)
@pytest.mark.asyncio
async def test_update_story_rejects_null_period_endpoint_before_write(
    patch_data: dict[str, None],
) -> None:
    uow = _make_uow()
    uow.stories.get_for_time_update.return_value = _make_story_dto()
    service = StoryService(uow)
    patch = schemas.StoryUpdate.model_validate(patch_data)

    with pytest.raises(InvalidStoryPeriod) as exc_info:
        await service.update_story(_STORY_ID, patch)

    assert str(exc_info.value) == "story_period_invalid"
    uow.stories.get_for_time_update.assert_awaited_once_with(_STORY_ID)
    uow.stories.get.assert_not_awaited()
    uow.stories.update.assert_not_awaited()
    uow.commit.assert_not_awaited()


@pytest.mark.parametrize(
    ("stored_published", "stored_expires", "field", "value"),
    [
        (
            datetime(1, 1, 1, 0, 0, 0, 1, tzinfo=UTC),
            datetime(1, 1, 1, 1, 0, tzinfo=UTC),
            "published_at",
            datetime(1, 1, 1, 0, 0, tzinfo=UTC),
        ),
        (
            datetime(9999, 12, 31, 23, 59, 58, tzinfo=UTC),
            datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC),
            "expires_at",
            datetime(9999, 12, 31, 23, 59, 59, 999999, tzinfo=UTC),
        ),
    ],
)
@pytest.mark.asyncio
async def test_update_story_accepts_calendar_extreme_endpoints(
    stored_published: datetime,
    stored_expires: datetime,
    field: str,
    value: datetime,
) -> None:
    uow = _make_uow()
    stored = _make_story_dto(published_at=stored_published, expires_at=stored_expires)
    updated = _make_story_dto(published_at=stored_published, expires_at=stored_expires)
    uow.stories.get_for_time_update.return_value = stored
    uow.stories.update.return_value = updated
    service = StoryService(uow)
    patch = schemas.StoryUpdate.model_validate({field: value})

    result = await service.update_story(_STORY_ID, patch)

    assert result is updated
    uow.stories.get_for_time_update.assert_awaited_once_with(_STORY_ID)
    uow.stories.get.assert_not_awaited()
    uow.stories.update.assert_awaited_once_with(_STORY_ID, {field: value})
    uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_update_story_non_time_change_uses_get_keeps_legacy_order() -> None:
    uow = _make_uow()
    stored = _make_story_dto(
        published_at=_FIXED_NOW + timedelta(hours=2),
        expires_at=_FIXED_NOW,
    )
    updated = _make_story_dto(
        title="Updated",
        published_at=_FIXED_NOW + timedelta(hours=2),
        expires_at=_FIXED_NOW,
    )
    uow.stories.get.return_value = stored
    uow.stories.update.return_value = updated
    service = StoryService(uow)

    result = await service.update_story(_STORY_ID, schemas.StoryUpdate(title="Updated"))

    assert result is updated
    uow.stories.get.assert_awaited_once_with(_STORY_ID)
    uow.stories.get_for_time_update.assert_not_awaited()
    uow.stories.update.assert_awaited_once_with(_STORY_ID, {"title": "Updated"})
    uow.commit.assert_awaited_once()
