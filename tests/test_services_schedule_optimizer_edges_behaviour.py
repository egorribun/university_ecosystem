"""Edge-case behaviour of app.services.schedule_optimizer."""

from datetime import UTC, datetime, timedelta, timezone, tzinfo
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.services.schedule_optimizer import (
    ScheduleItemInternal,
    ScheduleOptimizerService,
)


def _sample_item(item_id: int, *, room: str, teacher: str) -> ScheduleItemInternal:
    return ScheduleItemInternal(
        id=item_id,
        weekday="Monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
        parity="both",
        room=room,
        teacher=teacher,
    )


@pytest.mark.parametrize("field", ["start_time", "end_time"])
def test_aware_datetime_near_max_year_uses_utc_not_host_timezone(field: str) -> None:
    class _HostAheadDatetime(datetime):
        def astimezone(self, tz: tzinfo | None = None) -> datetime:
            # Model a UTC+3 host independently of the machine timezone.
            target = timezone(timedelta(hours=3)) if tz is None else tz
            return datetime.astimezone(self, target)

    offset_one_hour = timezone(timedelta(hours=1))
    base = ScheduleItemInternal(
        id=1,
        weekday="Monday",
        start_time=datetime(9999, 12, 31, 23, 0, tzinfo=offset_one_hour),
        end_time=datetime(9999, 12, 31, 23, 30, tzinfo=offset_one_hour),
        parity="both",
    )
    minute = 0 if field == "start_time" else 30
    boundary_value = _HostAheadDatetime(
        9999, 12, 31, 23, minute, tzinfo=offset_one_hour
    )
    item = base.model_copy(update={field: boundary_value})

    native = ScheduleOptimizerService()._to_rust_item(item)

    assert native.start_time == 253_402_293_600
    assert native.end_time == 253_402_295_400


@pytest.mark.asyncio
async def test_detect_conflicts_ignores_non_int_matching_float_id() -> None:
    optimizer = ScheduleOptimizerService()
    target = _sample_item(1, room="101", teacher="Dr. Ada")
    native = SimpleNamespace(
        id=1.0,
        weekday="Monday",
        start_time=86_400,
        end_time=90_000,
        parity="both",
    )

    with patch("rust_ext.detect_conflicts", return_value=[native]):
        conflicts = await optimizer.detect_conflicts(target, [])

    assert len(conflicts) == 1
    conflict = conflicts[0]
    assert isinstance(conflict.id, float)
    assert conflict.id == 1.0
    assert conflict.room is None
    assert conflict.teacher is None
    assert conflict.start_time == datetime(1970, 1, 2, 0, 0, tzinfo=UTC)
    assert conflict.end_time == datetime(1970, 1, 2, 1, 0, tzinfo=UTC)


@pytest.mark.asyncio
async def test_batch_detect_conflicts_ignores_non_int_matching_float_ids() -> None:
    optimizer = ScheduleOptimizerService()
    first = _sample_item(1, room="101", teacher="Dr. Ada")
    second = _sample_item(2, room="202", teacher="Dr. Hopper")
    pair = (
        SimpleNamespace(
            id=1.0,
            weekday="Monday",
            start_time=86_400,
            end_time=90_000,
            parity="both",
        ),
        SimpleNamespace(
            id=2.0,
            weekday="Monday",
            start_time=86_400,
            end_time=90_000,
            parity="both",
        ),
    )

    with patch("rust_ext.batch_detect_conflicts", return_value=[pair]):
        conflicts = await optimizer.batch_detect_conflicts([first, second])

    assert len(conflicts) == 1
    rec_a, rec_b = conflicts[0]
    assert (rec_a.id, rec_a.room, rec_a.teacher) == (1, None, None)
    assert (rec_b.id, rec_b.room, rec_b.teacher) == (2, None, None)
    assert rec_a.start_time == datetime(1970, 1, 2, 0, 0, tzinfo=UTC)
    assert rec_a.end_time == datetime(1970, 1, 2, 1, 0, tzinfo=UTC)
    assert rec_b.start_time == datetime(1970, 1, 2, 0, 0, tzinfo=UTC)
    assert rec_b.end_time == datetime(1970, 1, 2, 1, 0, tzinfo=UTC)
