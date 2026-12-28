"""Duration bounds for schedule inputs, outputs, and updates."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone

import pytest
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.models.domain_events import StoredEvent
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services.schedule_optimizer import ScheduleOptimizerService
from app.services.schedule_service import (
    InvalidScheduleTimeRangeError,
    ScheduleService,
    _ensure_utc,
)

_PLUS_THREE = timezone(timedelta(hours=3))

_TOO_LONG_RANGES = [
    (
        datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        datetime(1970, 1, 6, 9, 0, tzinfo=UTC),
    ),
    (
        datetime(1970, 1, 5, 9, 0),
        datetime(1970, 1, 6, 9, 0),
    ),
    (
        datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        datetime(1970, 1, 6, 12, 0, tzinfo=_PLUS_THREE),
    ),
    (
        datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        datetime(2026, 9, 7, 11, 0, tzinfo=UTC),
    ),
]

_VALID_RANGES = [
    (
        datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        datetime(1970, 1, 6, 8, 59, 59, tzinfo=UTC),
    ),
    (
        datetime(1970, 1, 5, 23, 0, tzinfo=UTC),
        datetime(1970, 1, 6, 1, 0, tzinfo=UTC),
    ),
]


@pytest.mark.parametrize(("start_time", "end_time"), _TOO_LONG_RANGES)
def test_schedule_create_rejects_duration_of_one_day_or_more(
    start_time: datetime, end_time: datetime
) -> None:
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Algebra",
            weekday="monday",
            start_time=start_time,
            end_time=end_time,
        )


@pytest.mark.parametrize(("start_time", "end_time"), _VALID_RANGES)
def test_schedule_create_accepts_duration_under_one_day(
    start_time: datetime, end_time: datetime
) -> None:
    item = schemas.ScheduleCreate(
        group_id=uuid.uuid4(),
        subject="Algebra",
        weekday="monday",
        start_time=start_time,
        end_time=end_time,
    )

    assert item.start_time == start_time
    assert item.end_time == end_time


@pytest.mark.parametrize(("start_time", "end_time"), _TOO_LONG_RANGES)
def test_schedule_update_rejects_both_sided_duration_of_one_day_or_more(
    start_time: datetime, end_time: datetime
) -> None:
    with pytest.raises(ValidationError):
        schemas.ScheduleUpdate(start_time=start_time, end_time=end_time)


def test_schedule_update_accepts_under_one_day_and_single_sided_end_time() -> None:
    start_time = datetime(1970, 1, 5, 9, 0, tzinfo=UTC)
    end_time = datetime(1970, 1, 6, 8, 59, 59, tzinfo=UTC)
    both = schemas.ScheduleUpdate(start_time=start_time, end_time=end_time)
    single_end = schemas.ScheduleUpdate(
        end_time=datetime(2026, 9, 7, 11, 0, tzinfo=UTC)
    )

    assert both.start_time == start_time
    assert both.end_time == end_time
    assert single_end.start_time is None
    assert single_end.end_time == datetime(2026, 9, 7, 11, 0, tzinfo=UTC)


def test_output_schemas_keep_existing_long_rows_readable() -> None:
    schedule_id = uuid.uuid4()
    group_id = uuid.uuid4()
    start_time = datetime(1970, 1, 5, 9, 0, tzinfo=UTC)
    end_time = datetime(2026, 9, 7, 11, 0, tzinfo=UTC)

    out = schemas.ScheduleOut(
        id=schedule_id,
        group_id=group_id,
        subject="Algebra",
        weekday="monday",
        start_time=start_time,
        end_time=end_time,
    )
    my_out = schemas.MyScheduleOut(
        id=schedule_id,
        group_id=group_id,
        group_name="CS-101",
        subject="Algebra",
        weekday="monday",
        start_time=start_time,
        end_time=end_time,
    )

    assert out.start_time == start_time
    assert out.end_time == end_time
    assert my_out.start_time == start_time
    assert my_out.end_time == end_time
    assert my_out.group_name == "CS-101"


@pytest.mark.asyncio
async def test_update_schedule_rejects_single_sided_long_duration_without_writing(
    db_session: AsyncSession,
) -> None:
    group = models.Group(name="DURATION-BOUNDS-GROUP")
    db_session.add(group)
    await db_session.commit()

    service = ScheduleService(uow_from_session(db_session), ScheduleOptimizerService())
    schedule = await service.create_schedule(
        schemas.ScheduleCreate(
            group_id=group.id,
            subject="Algebra",
            weekday="monday",
            start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
            end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
        ),
        locale="en",
    )

    with pytest.raises(InvalidScheduleTimeRangeError) as multi_decade_exc:
        await service.update_schedule(
            schedule.id,
            schemas.ScheduleUpdate(end_time=datetime(2026, 9, 7, 11, 0, tzinfo=UTC)),
        )
    assert str(multi_decade_exc.value) == "End time must be after start time"

    with pytest.raises(InvalidScheduleTimeRangeError) as exact_day_end_exc:
        await service.update_schedule(
            schedule.id,
            schemas.ScheduleUpdate(end_time=datetime(1970, 1, 6, 9, 0, tzinfo=UTC)),
        )
    assert str(exact_day_end_exc.value) == "End time must be after start time"

    with pytest.raises(InvalidScheduleTimeRangeError) as exact_day_start_exc:
        await service.update_schedule(
            schedule.id,
            schemas.ScheduleUpdate(start_time=datetime(1970, 1, 4, 10, 30, tzinfo=UTC)),
        )
    assert str(exact_day_start_exc.value) == "End time must be after start time"

    row = await db_session.get(models.Schedule, schedule.id, populate_existing=True)
    assert row is not None
    assert _ensure_utc(row.start_time) == datetime(1970, 1, 5, 9, 0, tzinfo=UTC)
    assert _ensure_utc(row.end_time) == datetime(1970, 1, 5, 10, 30, tzinfo=UTC)

    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == "SCHEDULE_UPDATED",
                    StoredEvent.aggregate_id == str(schedule.id),
                )
            )
        )
        .scalars()
        .all()
    )
    assert list(events) == []


@pytest.mark.asyncio
async def test_update_schedule_allows_single_sided_overnight_end_time(
    db_session: AsyncSession,
) -> None:
    group = models.Group(name="OVERNIGHT-UPDATE-GROUP")
    db_session.add(group)
    await db_session.commit()

    service = ScheduleService(uow_from_session(db_session), ScheduleOptimizerService())
    schedule = await service.create_schedule(
        schemas.ScheduleCreate(
            group_id=group.id,
            subject="Late Lab",
            weekday="monday",
            start_time=datetime(1970, 1, 5, 23, 0, tzinfo=UTC),
            end_time=datetime(1970, 1, 5, 23, 45, tzinfo=UTC),
        ),
        locale="en",
    )

    updated = await service.update_schedule(
        schedule.id,
        schemas.ScheduleUpdate(end_time=datetime(1970, 1, 6, 0, 30, tzinfo=UTC)),
    )

    assert isinstance(updated.start_time, datetime)
    assert isinstance(updated.end_time, datetime)
    assert _ensure_utc(updated.start_time) == datetime(1970, 1, 5, 23, 0, tzinfo=UTC)
    assert updated.end_time == datetime(1970, 1, 6, 0, 30, tzinfo=UTC)


_MINUS_FIVE = timezone(timedelta(hours=-5))


@pytest.mark.parametrize("zone", [_PLUS_THREE, _MINUS_FIVE])
def test_schedule_create_rejects_a_utc_offset(zone: timezone) -> None:
    """A lesson time is a campus wall clock; an offset would move it by itself."""
    with pytest.raises(ValidationError) as exc:
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Algebra",
            weekday="monday",
            start_time=datetime(1970, 1, 5, 9, 0, tzinfo=zone),
            end_time=datetime(1970, 1, 5, 10, 30, tzinfo=zone),
        )

    assert [error["loc"] for error in exc.value.errors()] == [
        ("start_time",),
        ("end_time",),
    ]


@pytest.mark.parametrize("field", ["start_time", "end_time"])
@pytest.mark.parametrize("zone", [_PLUS_THREE, _MINUS_FIVE])
def test_schedule_update_rejects_a_utc_offset(field: str, zone: timezone) -> None:
    with pytest.raises(ValidationError) as exc:
        schemas.ScheduleUpdate(**{field: datetime(1970, 1, 5, 9, 0, tzinfo=zone)})

    assert [error["loc"] for error in exc.value.errors()] == [(field,)]


@pytest.mark.parametrize("suffix", ["", "Z", "+00:00"])
def test_schedule_inputs_keep_accepting_wall_clock_and_utc_times(suffix: str) -> None:
    times = {
        "start_time": f"1970-01-05T09:00:00{suffix}",
        "end_time": f"1970-01-05T10:30:00{suffix}",
    }

    created = schemas.ScheduleCreate(
        group_id=uuid.uuid4(), subject="Algebra", weekday="monday", **times
    )
    updated = schemas.ScheduleUpdate(**times)

    for item in (created, updated):
        assert item.start_time is not None
        assert item.end_time is not None
        assert item.start_time.replace(tzinfo=None) == datetime(1970, 1, 5, 9, 0)
        assert item.end_time.replace(tzinfo=None) == datetime(1970, 1, 5, 10, 30)
