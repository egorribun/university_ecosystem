"""Behavioral unit tests for event service caching, locking, and edit versions."""

from __future__ import annotations

import uuid
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta, timezone
from typing import Any, cast
from unittest.mock import AsyncMock, patch

import pytest

from app import models
from app.core.exceptions.domain import EditConflict
from app.deps.cache import MemoryCache, set_cache_backend
from app.schemas import schemas
from app.schemas.dtos.event import EventDTO
from app.services.event_service import EventService, InvalidEventsCursor
from app.utils.edit_version import edit_version

_FROZEN_NOW = datetime(2027, 6, 1, 12, 0, 0, tzinfo=UTC)
_CREATOR_ID = uuid.UUID("00000000-0000-0000-0000-000000000042")


class _FrozenDateTime(datetime):
    @classmethod
    def now(cls, tz: Any = None) -> datetime:
        return _FROZEN_NOW


class _RecordingCache(MemoryCache):
    def __init__(self, on_invalidate: Callable[[], None] | None = None) -> None:
        super().__init__(default_ttl=180)
        self.calls: list[tuple[str, ...]] = []
        self._on_invalidate = on_invalidate

    async def invalidate(self, *keys: str) -> None:
        self.calls.append(keys)
        if self._on_invalidate is not None:
            self._on_invalidate()
        await super().invalidate(*keys)


class _TrackingUoW:
    def __init__(
        self,
        repo: Any,
        *,
        trace: list[tuple[str, int]] | None = None,
        commit_error: Exception | None = None,
    ) -> None:
        self.events = repo
        self.session = object()
        self.depth = 0
        self.commit_count = 0
        self._trace = trace
        self._commit_error = commit_error

    async def __aenter__(self) -> _TrackingUoW:
        self.depth += 1
        if self._trace is not None:
            self._trace.append(("enter", self.depth))
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: Any,
    ) -> bool:
        self.depth -= 1
        if self._trace is not None:
            self._trace.append(("exit", self.depth))
        return False

    async def commit(self) -> None:
        self.commit_count += 1
        if self._trace is not None:
            self._trace.append(("commit", self.depth))
        if self._commit_error is not None:
            raise self._commit_error


def _make_dto(
    *,
    event_id: uuid.UUID | None = None,
    title: str = "Open day",
    starts_at: datetime = _FROZEN_NOW,
    ends_at: datetime = _FROZEN_NOW + timedelta(hours=2),
    is_active: bool = True,
    image_url: str | None = None,
    created_at: datetime = _FROZEN_NOW - timedelta(days=1),
) -> EventDTO:
    return EventDTO(
        id=event_id or uuid.uuid4(),
        title=title,
        title_en="Open day EN",
        description="Details",
        description_en="Details EN",
        location="Main hall",
        location_en="Main hall EN",
        event_type="lecture",
        event_type_en="Lecture",
        starts_at=starts_at,
        ends_at=ends_at,
        created_by=_CREATOR_ID,
        created_at=created_at,
        is_active=is_active,
        speaker="Speaker",
        image_url=image_url,
        about="About",
        about_en="About EN",
    )


def _make_orm_event(
    *,
    event_id: uuid.UUID | None = None,
    title: str = "Open day",
    starts_at: datetime = _FROZEN_NOW,
    ends_at: datetime = _FROZEN_NOW + timedelta(hours=2),
    is_active: bool = True,
    image_url: str | None = None,
    created_at: datetime = _FROZEN_NOW - timedelta(days=1),
) -> models.Event:
    return models.Event(
        id=event_id or uuid.uuid4(),
        title=title,
        title_en="Open day EN",
        description="Details",
        description_en="Details EN",
        location="Main hall",
        location_en="Main hall EN",
        event_type="lecture",
        event_type_en="Lecture",
        starts_at=starts_at,
        ends_at=ends_at,
        created_by=_CREATOR_ID,
        created_at=created_at,
        is_active=is_active,
        speaker="Speaker",
        image_url=image_url,
        about="About",
        about_en="About EN",
    )


def _make_create_payload(
    *,
    starts_at: datetime = _FROZEN_NOW + timedelta(days=2),
    ends_at: datetime = _FROZEN_NOW + timedelta(days=2, hours=1),
) -> schemas.EventCreate:
    return schemas.EventCreate(
        title="Open day",
        description="Details",
        location="Main hall",
        event_type="lecture",
        starts_at=starts_at,
        ends_at=ends_at,
    )


@pytest.fixture
def recording_cache() -> Iterator[_RecordingCache]:
    cache = _RecordingCache()
    set_cache_backend(cache)
    try:
        yield cache
    finally:
        set_cache_backend(None)


def test_serialize_event_version_tracks_is_active_and_update_fields() -> None:
    repo = AsyncMock()
    service = EventService(cast(Any, _TrackingUoW(repo)))
    active = _make_dto(is_active=True)
    inactive = active.model_copy(update={"is_active": False})
    older_timestamp = active.model_copy(
        update={"created_at": active.created_at - timedelta(hours=3)}
    )

    active_out = service.serialize_event(active, "en")
    inactive_out = service.serialize_event(inactive, "en")
    older_out = service.serialize_event(older_timestamp, "en")

    assert active_out.version == edit_version(active, schemas.EventUpdate.model_fields)
    assert active_out.version != inactive_out.version
    assert active_out.version == older_out.version


@pytest.mark.asyncio
async def test_get_events_empty_cursor_without_order_loads_first_page() -> None:
    repo = AsyncMock()
    repo.search_events.return_value = []
    repo.count_search_events.return_value = 0
    service = EventService(cast(Any, _TrackingUoW(repo)))

    page = await service.get_events(cursor="", limit=5)

    assert page.items == []
    assert page.total == 0
    assert page.cursor == ""
    assert page.has_more is False
    assert repo.search_events.await_args.kwargs["cursor"] is None
    repo.count_search_events.assert_awaited_once()


@pytest.mark.asyncio
async def test_get_events_unreadable_cursor_without_order_uses_exact_message() -> None:
    repo = AsyncMock()
    service = EventService(cast(Any, _TrackingUoW(repo)))

    with pytest.raises(InvalidEventsCursor) as caught:
        await service.get_events(cursor="unreadable-cursor")

    assert str(caught.value) == "Invalid events cursor"
    repo.search_events.assert_not_awaited()
    repo.count_search_events.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("starts_at", "expected_calls"),
    [
        (
            datetime(2027, 6, 1, 13, 30, 0, tzinfo=timezone(timedelta(hours=2))),
            [("stats:attendance:*",)],
        ),
        (
            datetime(2027, 6, 1, 10, 30, 0, tzinfo=timezone(timedelta(hours=-2))),
            [],
        ),
    ],
    ids=["east-of-utc-already-started", "west-of-utc-not-yet-started"],
)
async def test_create_event_converts_aware_offset_start_to_utc_for_cache(
    recording_cache: _RecordingCache,
    starts_at: datetime,
    expected_calls: list[tuple[str, ...]],
) -> None:
    created = _make_dto(starts_at=starts_at, ends_at=starts_at + timedelta(hours=1))
    repo = AsyncMock()
    repo.create.return_value = created
    service = EventService(cast(Any, _TrackingUoW(repo)))

    with (
        patch("app.services.event_service.datetime", _FrozenDateTime),
        patch("app.services.event_service.sync_event_creator", new=AsyncMock()),
    ):
        await service.create_event(_make_create_payload(), _CREATOR_ID)

    assert recording_cache.calls == expected_calls


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("starts_at", "expected_calls"),
    [
        (datetime(2027, 6, 1, 12, 0, 0), [("stats:attendance:*",)]),
        (datetime(2027, 6, 1, 12, 0, 0, 1), []),
        (_FROZEN_NOW, [("stats:attendance:*",)]),
        (_FROZEN_NOW + timedelta(microseconds=1), []),
    ],
    ids=["naive-exact", "naive-plus-1us", "utc-exact", "utc-plus-1us"],
)
async def test_create_event_applies_utc_start_boundary_for_cache(
    recording_cache: _RecordingCache,
    starts_at: datetime,
    expected_calls: list[tuple[str, ...]],
) -> None:
    created = _make_dto(starts_at=starts_at, ends_at=starts_at + timedelta(hours=1))
    repo = AsyncMock()
    repo.create.return_value = created
    service = EventService(cast(Any, _TrackingUoW(repo)))

    with (
        patch("app.services.event_service.datetime", _FrozenDateTime),
        patch("app.services.event_service.sync_event_creator", new=AsyncMock()),
    ):
        await service.create_event(_make_create_payload(), _CREATOR_ID)

    assert recording_cache.calls == expected_calls


@pytest.mark.asyncio
async def test_create_event_invalidates_after_commit_and_before_sync() -> None:
    trace: list[tuple[str, int]] = []
    created = _make_dto(starts_at=_FROZEN_NOW, ends_at=_FROZEN_NOW + timedelta(hours=1))
    repo = AsyncMock()
    repo.create.return_value = created
    uow = _TrackingUoW(repo, trace=trace)
    cache = _RecordingCache(
        on_invalidate=lambda: trace.append(("invalidate", uow.depth))
    )
    service = EventService(cast(Any, uow))
    sync = AsyncMock(side_effect=lambda *_args: trace.append(("sync", uow.depth)))

    set_cache_backend(cache)
    try:
        with (
            patch("app.services.event_service.datetime", _FrozenDateTime),
            patch("app.services.event_service.sync_event_creator", sync),
        ):
            await service.create_event(_make_create_payload(), _CREATOR_ID)
    finally:
        set_cache_backend(None)

    assert cache.calls == [("stats:attendance:*",)]
    assert trace == [
        ("enter", 1),
        ("commit", 1),
        ("exit", 0),
        ("invalidate", 0),
        ("sync", 0),
    ]


@pytest.mark.asyncio
async def test_create_event_does_not_invalidate_when_commit_fails(
    recording_cache: _RecordingCache,
) -> None:
    created = _make_dto(starts_at=_FROZEN_NOW, ends_at=_FROZEN_NOW + timedelta(hours=1))
    repo = AsyncMock()
    repo.create.return_value = created
    uow = _TrackingUoW(repo, commit_error=RuntimeError("commit failed"))
    service = EventService(cast(Any, uow))
    sync = AsyncMock()

    with (
        patch("app.services.event_service.datetime", _FrozenDateTime),
        patch("app.services.event_service.sync_event_creator", sync),
        pytest.raises(RuntimeError, match=r"^commit failed$"),
    ):
        await service.create_event(_make_create_payload(), _CREATOR_ID)

    assert recording_cache.calls == []
    sync.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_event_locks_and_writes_in_uow_then_invalidates() -> None:
    trace: list[tuple[str, int]] = []
    event = _make_dto()
    updated = event.model_copy(update={"title": "Renamed"})
    repo = AsyncMock()
    uow = _TrackingUoW(repo, trace=trace)

    async def get_for_edit(_event_id: uuid.UUID) -> EventDTO:
        trace.append(("get_for_edit", uow.depth))
        return event

    async def update(_event_id: uuid.UUID, _updates: dict[str, Any]) -> EventDTO:
        trace.append(("update", uow.depth))
        return updated

    repo.get_for_edit.side_effect = get_for_edit
    repo.update.side_effect = update
    cache = _RecordingCache(
        on_invalidate=lambda: trace.append(("invalidate", uow.depth))
    )
    service = EventService(cast(Any, uow))

    set_cache_backend(cache)
    try:
        result = await service.update_event(
            event.id, schemas.EventUpdate(title="Renamed")
        )
    finally:
        set_cache_backend(None)

    assert result == updated
    assert cache.calls == [("stats:attendance:*", "stats:participation:*")]
    assert trace == [
        ("enter", 1),
        ("get_for_edit", 1),
        ("update", 1),
        ("commit", 1),
        ("exit", 0),
        ("invalidate", 0),
    ]


@pytest.mark.asyncio
async def test_update_event_if_match_rejects_concurrent_is_active_change(
    recording_cache: _RecordingCache,
) -> None:
    opened = _make_dto(is_active=True)
    stored = _make_orm_event(event_id=opened.id, is_active=False)
    if_match = f'"{edit_version(opened, schemas.EventUpdate.model_fields)}"'
    repo = AsyncMock()
    repo.get_for_edit.return_value = stored
    uow = _TrackingUoW(repo)
    service = EventService(cast(Any, uow))

    with pytest.raises(EditConflict):
        await service.update_event(
            opened.id,
            schemas.EventUpdate(title="Second title"),
            if_match=if_match,
        )

    repo.update.assert_not_awaited()
    assert uow.commit_count == 0
    assert recording_cache.calls == []


@pytest.mark.asyncio
async def test_update_event_repeated_stale_save_commits_without_write_or_cache(
    recording_cache: _RecordingCache,
) -> None:
    stored = _make_orm_event(title="  Open day  ")
    repo = AsyncMock()
    repo.get_for_edit.return_value = stored
    uow = _TrackingUoW(repo)
    service = EventService(cast(Any, uow))

    result = await service.update_event(
        stored.id,
        schemas.EventUpdate(title="Open day"),
        if_match='"older"',
    )

    assert type(result) is EventDTO
    assert result.id == stored.id
    assert result.title == "Open day"
    repo.update.assert_not_awaited()
    assert uow.commit_count == 1
    assert uow.depth == 0
    assert recording_cache.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("update_data", "expected_calls"),
    [
        (
            schemas.EventUpdate.model_construct(
                _fields_set={"starts_at"},
                starts_at=_FROZEN_NOW + timedelta(minutes=15),
            ),
            [("stats:attendance:*", "stats:participation:*")],
        ),
        (
            schemas.EventUpdate.model_construct(
                _fields_set={"ends_at"},
                ends_at=_FROZEN_NOW + timedelta(hours=3),
            ),
            [("stats:participation:*",)],
        ),
        (
            schemas.EventUpdate(event_type="workshop"),
            [("stats:participation:*",)],
        ),
        (
            schemas.EventUpdate(description="Updated details"),
            [],
        ),
        (
            schemas.EventUpdate(title_en="Updated English title"),
            [],
        ),
    ],
    ids=["starts-at-only", "ends-at-only", "event-type", "description", "title-en"],
)
async def test_update_event_invalidates_exact_stats_patterns_per_field(
    recording_cache: _RecordingCache,
    update_data: schemas.EventUpdate,
    expected_calls: list[tuple[str, ...]],
) -> None:
    event = _make_dto()
    repo = AsyncMock()
    repo.get_for_edit.return_value = event
    repo.update.return_value = event
    service = EventService(cast(Any, _TrackingUoW(repo)))

    await service.update_event(event.id, update_data)

    assert recording_cache.calls == expected_calls


@pytest.mark.asyncio
async def test_update_event_does_not_invalidate_when_commit_fails(
    recording_cache: _RecordingCache,
) -> None:
    event = _make_dto()
    repo = AsyncMock()
    repo.get_for_edit.return_value = event
    repo.update.return_value = event.model_copy(update={"title": "Renamed"})
    uow = _TrackingUoW(repo, commit_error=RuntimeError("commit failed"))
    service = EventService(cast(Any, uow))

    with pytest.raises(RuntimeError, match=r"^commit failed$"):
        await service.update_event(event.id, schemas.EventUpdate(title="Renamed"))

    assert recording_cache.calls == []


@pytest.mark.asyncio
async def test_delete_event_locks_and_invalidates_exact_patterns_after_exit() -> None:
    trace: list[tuple[str, int]] = []
    event = _make_dto(image_url=None)
    repo = AsyncMock()
    uow = _TrackingUoW(repo, trace=trace)

    async def get(_event_id: uuid.UUID) -> EventDTO:
        trace.append(("get", uow.depth))
        return event

    async def get_for_edit(_event_id: uuid.UUID) -> EventDTO:
        trace.append(("get_for_edit", uow.depth))
        return event

    async def get_event_file_urls(_event_id: uuid.UUID) -> list[str]:
        trace.append(("get_event_file_urls", uow.depth))
        return []

    async def delete_event_files(_event_id: uuid.UUID) -> list[str]:
        trace.append(("delete_event_files", uow.depth))
        return []

    async def delete(_event_id: uuid.UUID) -> bool:
        trace.append(("delete", uow.depth))
        return True

    repo.get.side_effect = get
    repo.get_for_edit.side_effect = get_for_edit
    repo.get_event_file_urls.side_effect = get_event_file_urls
    repo.delete_event_files.side_effect = delete_event_files
    repo.delete.side_effect = delete
    cache = _RecordingCache(
        on_invalidate=lambda: trace.append(("invalidate", uow.depth))
    )
    service = EventService(cast(Any, uow))

    set_cache_backend(cache)
    try:
        deleted = await service.delete_event(event.id)
    finally:
        set_cache_backend(None)

    assert deleted is True
    assert cache.calls == [("stats:attendance:*", "stats:participation:*")]
    assert trace == [
        ("enter", 1),
        ("get", 1),
        ("get_for_edit", 1),
        ("get_event_file_urls", 1),
        ("delete_event_files", 1),
        ("delete", 1),
        ("commit", 1),
        ("exit", 0),
        ("invalidate", 0),
    ]


@pytest.mark.asyncio
async def test_delete_event_does_not_invalidate_or_clean_files_on_commit_error(
    recording_cache: _RecordingCache,
) -> None:
    event = _make_dto(image_url="/static/tmp/event_images/kept.png")
    repo = AsyncMock()
    repo.get.return_value = event
    repo.get_for_edit.return_value = event
    repo.get_event_file_urls.return_value = ["/static/event_files/kept.pdf"]
    repo.delete_event_files.return_value = ["/static/event_files/other.pdf"]
    uow = _TrackingUoW(repo, commit_error=RuntimeError("commit failed"))
    service = EventService(cast(Any, uow))
    delete_image = AsyncMock()
    delete_file = AsyncMock()

    with (
        patch(
            "app.services.event_service.delete_unreferenced_owned_event_image",
            delete_image,
        ),
        patch("app.utils.files.delete_static_file", delete_file),
        pytest.raises(RuntimeError, match=r"^commit failed$"),
    ):
        await service.delete_event(event.id)

    assert recording_cache.calls == []
    delete_image.assert_not_awaited()
    delete_file.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("initial_image", "locked_factory", "expected_image"),
    [
        (
            "/static/tmp/event_images/stale.png",
            lambda event_id: _make_orm_event(
                event_id=event_id,
                image_url="/static/tmp/event_images/fresh.png",
            ),
            "/static/tmp/event_images/fresh.png",
        ),
        (
            "/static/tmp/event_images/stale.png",
            lambda event_id: _make_orm_event(event_id=event_id, image_url=None),
            None,
        ),
        (
            "/static/tmp/event_images/fallback.png",
            lambda event_id: _make_dto(
                event_id=event_id,
                image_url="/static/tmp/event_images/ignored.png",
            ),
            "/static/tmp/event_images/fallback.png",
        ),
    ],
    ids=["locked-orm-fresh-url", "locked-orm-removed-url", "non-orm-uses-initial-url"],
)
async def test_delete_event_uses_locked_orm_image_url_or_falls_back(
    recording_cache: _RecordingCache,
    initial_image: str,
    locked_factory: Callable[[uuid.UUID], Any],
    expected_image: str | None,
) -> None:
    event = _make_dto(image_url=initial_image)
    repo = AsyncMock()
    repo.get.return_value = event
    repo.get_for_edit.return_value = locked_factory(event.id)
    repo.get_event_file_urls.return_value = []
    repo.delete_event_files.return_value = []
    uow = _TrackingUoW(repo)
    service = EventService(cast(Any, uow))
    delete_image = AsyncMock()

    with (
        patch(
            "app.services.event_service.delete_unreferenced_owned_event_image",
            delete_image,
        ),
        patch("app.utils.files.delete_static_file", new=AsyncMock()),
    ):
        assert await service.delete_event(event.id) is True

    if expected_image is None:
        delete_image.assert_not_awaited()
    else:
        delete_image.assert_awaited_once_with(
            expected_image,
            event_id=event.id,
            db_session=uow.session,
        )
    assert recording_cache.calls == [("stats:attendance:*", "stats:participation:*")]


@pytest.mark.asyncio
async def test_delete_event_merges_and_deduplicates_file_urls_in_order(
    recording_cache: _RecordingCache,
) -> None:
    first_url = "/static/event_files/first.pdf"
    shared_url = "/static/event_files/shared.pdf"
    concurrent_url = "/static/event_files/concurrent.pdf"
    event = _make_dto(image_url=None)
    repo = AsyncMock()
    repo.get.return_value = event
    repo.get_for_edit.return_value = event
    repo.get_event_file_urls.return_value = [first_url, shared_url]
    repo.delete_event_files.return_value = [shared_url, concurrent_url]
    service = EventService(cast(Any, _TrackingUoW(repo)))
    removed: list[str] = []

    async def record_delete(url: str) -> None:
        removed.append(url)

    with (
        patch(
            "app.services.event_service.delete_unreferenced_owned_event_image",
            new=AsyncMock(),
        ),
        patch("app.utils.files.delete_static_file", record_delete),
    ):
        assert await service.delete_event(event.id) is True

    assert removed == [first_url, shared_url, concurrent_url]
    assert recording_cache.calls == [("stats:attendance:*", "stats:participation:*")]
