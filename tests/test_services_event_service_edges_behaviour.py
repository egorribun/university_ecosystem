"""Behavioural boundary checks for event service helpers and write paths."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID
from zoneinfo import ZoneInfoNotFoundError

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.exceptions.domain import EditConflict
from app.models import Event, EventFile, User
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.schemas.dtos import EventDTO
from app.services import event_service
from app.services.event_service import (
    EventService,
    _decode_my_events_cursor,
    _encode_my_events_cursor,
    _my_events_date_bounds,
)
from app.utils.edit_version import edit_version
from tests.helpers.log_events import captured_log_events


def _as_utc(value: datetime) -> datetime:
    aware = value if value.tzinfo is not None else value.replace(tzinfo=UTC)
    return aware.astimezone(UTC)


async def _seed_event(
    db_session: AsyncSession,
    organizer_id: UUID,
    *,
    title: str,
    starts_at: datetime,
    ends_at: datetime,
    created_at: datetime,
    description: str | None = None,
    location: str | None = None,
    event_type: str | None = None,
    speaker: str | None = None,
) -> Event:
    event = Event(
        title=title,
        description=description,
        location=location,
        event_type=event_type,
        speaker=speaker,
        starts_at=starts_at,
        ends_at=ends_at,
        created_by=organizer_id,
        created_at=created_at,
        is_active=True,
    )
    db_session.add(event)
    await db_session.flush()
    return event


@pytest.mark.parametrize(
    ("sort", "expected_value"),
    [
        pytest.param("newest", datetime(2026, 6, 15, 10, 30, tzinfo=UTC), id="newest"),
        pytest.param(
            "newest_desc",
            datetime(2026, 6, 15, 10, 30, tzinfo=UTC),
            id="newest-desc",
        ),
        pytest.param(
            "upcoming",
            datetime(2026, 6, 15, 10, 30, tzinfo=UTC),
            id="upcoming",
        ),
        pytest.param("popular", 7, id="popular"),
    ],
)
def test_encode_my_events_cursor_round_trips_sort_keys(
    sort: str,
    expected_value: datetime | int,
) -> None:
    event_id = UUID("11111111-1111-4111-8111-111111111111")
    starts_at = datetime(2026, 6, 15, 10, 30, tzinfo=UTC)
    event = Event(
        id=event_id,
        title="Orientation",
        starts_at=starts_at,
        ends_at=datetime(2026, 6, 15, 12, 0, tzinfo=UTC),
    )

    cursor = _encode_my_events_cursor(
        sort=sort,
        binding="query-binding",
        event=event,
        participant_count=7,
    )
    decoded = _decode_my_events_cursor(cursor, sort=sort, binding="query-binding")

    assert decoded == (expected_value, event_id)


@pytest.mark.parametrize(
    ("date_range", "date_anchor", "expected"),
    [
        pytest.param(None, None, (None, None), id="unbounded"),
        pytest.param(
            "today",
            date(2026, 6, 17),
            (
                datetime(2026, 6, 17, 0, 0, tzinfo=UTC),
                datetime(2026, 6, 18, 0, 0, tzinfo=UTC),
            ),
            id="today",
        ),
        pytest.param(
            "week",
            date(2026, 6, 17),
            (
                datetime(2026, 6, 15, 0, 0, tzinfo=UTC),
                datetime(2026, 6, 22, 0, 0, tzinfo=UTC),
            ),
            id="week-monday-to-next-monday",
        ),
        pytest.param(
            "month",
            date(2026, 6, 17),
            (
                datetime(2026, 6, 1, 0, 0, tzinfo=UTC),
                datetime(2026, 7, 1, 0, 0, tzinfo=UTC),
            ),
            id="month-mid-year",
        ),
        pytest.param(
            "month",
            date(2026, 12, 17),
            (
                datetime(2026, 12, 1, 0, 0, tzinfo=UTC),
                datetime(2027, 1, 1, 0, 0, tzinfo=UTC),
            ),
            id="month-december-rollover",
        ),
    ],
)
def test_my_events_date_bounds_computes_calendar_windows(
    monkeypatch: pytest.MonkeyPatch,
    date_range: str | None,
    date_anchor: date | None,
    expected: tuple[datetime | None, datetime | None],
) -> None:
    monkeypatch.setattr(
        event_service, "settings", SimpleNamespace(campus_timezone="UTC")
    )

    assert _my_events_date_bounds(date_range, date_anchor) == expected


@pytest.mark.parametrize(
    ("date_range", "date_anchor", "message"),
    [
        pytest.param(
            None,
            date(2026, 6, 17),
            r"^A date anchor requires a date range$",
            id="anchor-without-range",
        ),
        pytest.param(
            "today",
            None,
            r"^A date range requires its campus-local anchor date$",
            id="range-without-anchor",
        ),
        pytest.param(
            "year",
            date(2026, 6, 17),
            r"^Unsupported date range$",
            id="unsupported-range",
        ),
    ],
)
def test_my_events_date_bounds_rejects_invalid_arguments(
    date_range: str | None,
    date_anchor: date | None,
    message: str,
) -> None:
    with pytest.raises(ValueError, match=message):
        _my_events_date_bounds(date_range, date_anchor)


def test_my_events_date_bounds_reports_unavailable_campus_timezone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        event_service,
        "settings",
        SimpleNamespace(campus_timezone="Invalid/Campus_Zone"),
    )

    with pytest.raises(
        RuntimeError, match=r"^Configured campus timezone is unavailable$"
    ) as exc_info:
        _my_events_date_bounds("today", date(2026, 6, 17))

    assert isinstance(exc_info.value.__cause__, ZoneInfoNotFoundError)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("starts_at", "ends_at"),
    [
        pytest.param(
            datetime(2026, 8, 5, 14, 0, tzinfo=UTC),
            datetime(2026, 8, 5, 14, 0, tzinfo=UTC),
            id="equal-bounds",
        ),
        pytest.param(
            datetime(2026, 8, 5, 14, 0, tzinfo=UTC),
            datetime(2026, 8, 5, 13, 59, tzinfo=UTC),
            id="end-before-start",
        ),
    ],
)
async def test_create_event_rejects_non_positive_duration_without_writing(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    starts_at: datetime,
    ends_at: datetime,
) -> None:
    organizer = await user_factory(role="teacher")
    service = EventService(uow_from_session(db_session))
    payload = schemas.EventCreate.model_construct(
        title="Boundary Event",
        starts_at=starts_at,
        ends_at=ends_at,
    )

    with pytest.raises(
        ValueError, match=r"^The end time must be later than the start time$"
    ):
        await service.create_event(payload, organizer.id)

    stored_ids = list((await db_session.execute(select(Event.id))).scalars().all())
    assert stored_ids == []


@pytest.mark.asyncio
async def test_update_event_no_op_with_stale_if_match_returns_stored_without_write(
    monkeypatch: pytest.MonkeyPatch,
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    organizer = await user_factory(role="teacher")
    event = await _seed_event(
        db_session,
        organizer.id,
        title="Campus Forum",
        description="Annual meetup",
        location="Main Hall",
        event_type="conference",
        speaker="Dr. Rivera",
        starts_at=datetime(2026, 7, 10, 9, 0, tzinfo=UTC),
        ends_at=datetime(2026, 7, 10, 11, 0, tzinfo=UTC),
        created_at=datetime(2026, 7, 1, 8, 0, tzinfo=UTC),
    )
    event_id = event.id
    await db_session.commit()

    uow = uow_from_session(db_session)
    service = EventService(uow)
    update_calls: list[tuple[UUID, dict[str, object]]] = []
    commit_count = 0
    real_update = uow.events.update
    real_commit = uow.commit

    async def record_update(
        target_id: UUID, updates: dict[str, object]
    ) -> EventDTO | None:
        update_calls.append((target_id, updates))
        return await real_update(target_id, updates)

    async def record_commit() -> None:
        nonlocal commit_count
        commit_count += 1
        await real_commit()

    monkeypatch.setattr(uow.events, "update", record_update)
    monkeypatch.setattr(uow, "commit", record_commit)

    stale_if_match = '"' + "0" * 64 + '"'
    result = await service.update_event(
        event_id,
        schemas.EventUpdate(title="Campus Forum"),
        if_match=stale_if_match,
    )

    assert isinstance(result, EventDTO)
    assert result.id == event_id
    assert result.title == "Campus Forum"
    assert result.description == "Annual meetup"
    assert result.location == "Main Hall"
    assert result.event_type == "conference"
    assert result.speaker == "Dr. Rivera"
    assert result.created_by == organizer.id
    assert result.is_active is True
    assert _as_utc(result.starts_at) == datetime(2026, 7, 10, 9, 0, tzinfo=UTC)
    assert _as_utc(result.ends_at) == datetime(2026, 7, 10, 11, 0, tzinfo=UTC)
    assert _as_utc(result.created_at) == datetime(2026, 7, 1, 8, 0, tzinfo=UTC)
    assert update_calls == []
    assert commit_count == 1

    persisted = await db_session.get(Event, event_id)
    assert persisted is not None
    assert persisted.title == "Campus Forum"


@pytest.mark.asyncio
async def test_update_event_stale_if_match_rejects_changed_value_without_write(
    monkeypatch: pytest.MonkeyPatch,
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    organizer = await user_factory(role="teacher")
    event = await _seed_event(
        db_session,
        organizer.id,
        title="Campus Forum",
        starts_at=datetime(2026, 7, 10, 9, 0, tzinfo=UTC),
        ends_at=datetime(2026, 7, 10, 11, 0, tzinfo=UTC),
        created_at=datetime(2026, 7, 1, 8, 0, tzinfo=UTC),
    )
    event_id = event.id
    await db_session.commit()

    uow = uow_from_session(db_session)
    service = EventService(uow)
    update_calls: list[tuple[UUID, dict[str, object]]] = []
    real_update = uow.events.update

    async def record_update(
        target_id: UUID, updates: dict[str, object]
    ) -> EventDTO | None:
        update_calls.append((target_id, updates))
        return await real_update(target_id, updates)

    monkeypatch.setattr(uow.events, "update", record_update)

    stale_if_match = '"' + "0" * 64 + '"'
    with pytest.raises(EditConflict):
        await service.update_event(
            event_id,
            schemas.EventUpdate(title="Renamed Forum"),
            if_match=stale_if_match,
        )

    assert update_calls == []
    persisted = await db_session.get(Event, event_id)
    assert persisted is not None
    assert persisted.title == "Campus Forum"


@pytest.mark.asyncio
async def test_update_event_current_if_match_persists_change(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    organizer = await user_factory(role="teacher")
    event = await _seed_event(
        db_session,
        organizer.id,
        title="Campus Forum",
        starts_at=datetime(2026, 7, 10, 9, 0, tzinfo=UTC),
        ends_at=datetime(2026, 7, 10, 11, 0, tzinfo=UTC),
        created_at=datetime(2026, 7, 1, 8, 0, tzinfo=UTC),
    )
    event_id = event.id
    await db_session.commit()
    await db_session.refresh(event)
    current_if_match = f'"{edit_version(event, schemas.EventUpdate.model_fields)}"'

    service = EventService(uow_from_session(db_session))
    updated = await service.update_event(
        event_id,
        schemas.EventUpdate(title="Renamed Forum"),
        if_match=current_if_match,
    )

    assert updated.id == event_id
    assert updated.title == "Renamed Forum"
    persisted = await db_session.get(Event, event_id)
    assert persisted is not None
    assert persisted.title == "Renamed Forum"


@pytest.mark.asyncio
async def test_delete_event_removes_records_and_owned_files_only(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    monkeypatch.setattr(settings, "storage_backend", "static")
    monkeypatch.setattr(settings, "storage_static_base_url", "/static")
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))

    organizer = await user_factory(role="teacher")
    target = await _seed_event(
        db_session,
        organizer.id,
        title="Target Event",
        starts_at=datetime(2026, 9, 1, 10, 0, tzinfo=UTC),
        ends_at=datetime(2026, 9, 1, 12, 0, tzinfo=UTC),
        created_at=datetime(2026, 8, 20, 8, 0, tzinfo=UTC),
    )
    other = await _seed_event(
        db_session,
        organizer.id,
        title="Other Event",
        starts_at=datetime(2026, 9, 2, 10, 0, tzinfo=UTC),
        ends_at=datetime(2026, 9, 2, 12, 0, tzinfo=UTC),
        created_at=datetime(2026, 8, 20, 8, 5, tzinfo=UTC),
    )
    target_id = target.id
    other_id = other.id

    images_dir = tmp_path / "tmp" / "event_images"
    images_dir.mkdir(parents=True, exist_ok=True)
    target_image_name = f"event_{target_id}_{'a' * 32}.png"
    other_image_name = f"event_{other_id}_{'b' * 32}.png"
    target_image_path = images_dir / target_image_name
    other_image_path = images_dir / other_image_name
    target_image_path.write_bytes(b"target-image")
    other_image_path.write_bytes(b"other-image")
    target.image_url = f"/static/tmp/event_images/{target_image_name}"
    other.image_url = f"/static/tmp/event_images/{other_image_name}"

    files_dir = tmp_path / "event_files"
    files_dir.mkdir(parents=True, exist_ok=True)
    target_file_path = files_dir / "target_agenda.pdf"
    other_file_path = files_dir / "other_agenda.pdf"
    target_file_path.write_bytes(b"target-agenda")
    other_file_path.write_bytes(b"other-agenda")
    db_session.add(
        EventFile(
            event_id=target_id,
            file_url="/static/event_files/target_agenda.pdf",
            description="Target agenda",
        )
    )
    db_session.add(
        EventFile(
            event_id=other_id,
            file_url="/static/event_files/other_agenda.pdf",
            description="Other agenda",
        )
    )
    await db_session.commit()

    uow = uow_from_session(db_session)
    service = EventService(uow)
    file_owners_before_event_delete: list[UUID] = []
    real_delete = uow.events.delete

    async def delete_after_checking_files(event_id: UUID | int) -> bool:
        rows = (await db_session.execute(select(EventFile.event_id))).scalars().all()
        file_owners_before_event_delete.extend(rows)
        return await real_delete(event_id)

    monkeypatch.setattr(uow.events, "delete", delete_after_checking_files)

    with captured_log_events(event_service) as events:
        deleted = await service.delete_event(target_id)

    assert deleted is True
    assert events == []
    assert file_owners_before_event_delete == [other_id]
    assert await db_session.get(Event, target_id) is None
    assert await db_session.get(Event, other_id) is not None
    remaining_file_owners = list(
        (await db_session.execute(select(EventFile.event_id))).scalars().all()
    )
    assert remaining_file_owners == [other_id]
    assert not target_image_path.exists()
    assert not target_file_path.exists()
    assert other_image_path.exists()
    assert other_file_path.exists()
