"""Boundary and error tests for schedule time-order validation."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone

import pytest
from pydantic import ValidationError

from app.schemas.schedule import ScheduleCreate, ScheduleUpdate

_GROUP_ID = uuid.UUID(int=1)
_UTC_START = datetime(2026, 3, 2, 9, 0, tzinfo=UTC)
_NAIVE_START = datetime(2026, 3, 2, 9, 0)
_UTC_PLUS_TWO = timezone(timedelta(hours=2))

_TZ_MISMATCH_MSG = (
    "start_time and end_time must both be timezone-aware or both be naive"
)
_ORDER_MSG = "end_time must be strictly after start_time"
_DURATION_MSG = "lesson duration must be shorter than 24 hours"


def _build_create(start_time: datetime, end_time: datetime) -> ScheduleCreate:
    return ScheduleCreate(
        group_id=_GROUP_ID,
        subject="Physics",
        weekday="monday",
        start_time=start_time,
        end_time=end_time,
    )


@pytest.mark.parametrize(
    ("start_time", "end_time"),
    [
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 9, 0, 0, 1, tzinfo=UTC),
            id="aware-one-microsecond",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 8, 59, 59, 999999, tzinfo=UTC),
            id="aware-just-under-24h",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 2, 9, 0, 0, 1),
            id="naive-one-microsecond",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 3, 8, 59, 59, 999999),
            id="naive-just-under-24h",
        ),
        pytest.param(
            datetime(2026, 3, 2, 10, 0, tzinfo=_UTC_PLUS_TWO),
            datetime(2026, 3, 2, 9, 0, tzinfo=UTC),
            id="aware-offset-wall-clock-earlier-instant-later",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 10, 59, 59, 999999, tzinfo=_UTC_PLUS_TWO),
            id="aware-offset-just-under-24h",
        ),
    ],
)
def test_schedule_create_accepts_valid_time_ranges(
    start_time: datetime, end_time: datetime
) -> None:
    lesson = _build_create(start_time, end_time)

    assert lesson.start_time == start_time
    assert lesson.end_time == end_time


@pytest.mark.parametrize(
    ("start_time", "end_time", "expected_message"),
    [
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 10, 0),
            _TZ_MISMATCH_MSG,
            id="aware-start-naive-end",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 2, 10, 0, tzinfo=UTC),
            _TZ_MISMATCH_MSG,
            id="naive-start-aware-end",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 15, 0),
            _TZ_MISMATCH_MSG,
            id="tz-mismatch-checked-before-long-duration",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 1, 3, 0, tzinfo=UTC),
            _TZ_MISMATCH_MSG,
            id="tz-mismatch-checked-before-reversed-order",
        ),
        pytest.param(
            _UTC_START,
            _UTC_START,
            _ORDER_MSG,
            id="aware-equal",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 8, 59, 59, 999999, tzinfo=UTC),
            _ORDER_MSG,
            id="aware-reversed",
        ),
        pytest.param(
            _NAIVE_START,
            _NAIVE_START,
            _ORDER_MSG,
            id="naive-equal",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 2, 8, 59, 59, 999999),
            _ORDER_MSG,
            id="naive-reversed",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 11, 0, tzinfo=_UTC_PLUS_TWO),
            _ORDER_MSG,
            id="aware-offset-equal-instant",
        ),
        pytest.param(
            datetime(2026, 3, 2, 10, 0, tzinfo=UTC),
            datetime(2026, 3, 2, 11, 0, tzinfo=_UTC_PLUS_TWO),
            _ORDER_MSG,
            id="aware-offset-wall-clock-later-instant-earlier",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 9, 0, tzinfo=UTC),
            _DURATION_MSG,
            id="aware-exact-24h",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 9, 0, 0, 1, tzinfo=UTC),
            _DURATION_MSG,
            id="aware-24h-plus-one-microsecond",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 10, 0, tzinfo=UTC),
            _DURATION_MSG,
            id="aware-25h",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 3, 9, 0),
            _DURATION_MSG,
            id="naive-exact-24h",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 3, 9, 0, 0, 1),
            _DURATION_MSG,
            id="naive-24h-plus-one-microsecond",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 3, 10, 0),
            _DURATION_MSG,
            id="naive-25h",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 11, 0, tzinfo=_UTC_PLUS_TWO),
            _DURATION_MSG,
            id="aware-offset-exact-24h",
        ),
    ],
)
def test_schedule_create_rejects_invalid_time_ranges(
    start_time: datetime, end_time: datetime, expected_message: str
) -> None:
    with pytest.raises(ValidationError) as exc_info:
        _build_create(start_time, end_time)

    errors = exc_info.value.errors()
    assert [(item["type"], item["loc"], item["msg"]) for item in errors] == [
        ("value_error", (), f"Value error, {expected_message}")
    ]


@pytest.mark.parametrize(
    ("start_time", "end_time", "expected_message"),
    [
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 10, 0),
            _TZ_MISMATCH_MSG,
            id="aware-start-naive-end",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 2, 10, 0, tzinfo=UTC),
            _TZ_MISMATCH_MSG,
            id="naive-start-aware-end",
        ),
        pytest.param(
            _UTC_START,
            _UTC_START,
            _ORDER_MSG,
            id="aware-equal",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 9, 0, tzinfo=UTC),
            _DURATION_MSG,
            id="aware-exact-24h",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 3, 9, 0),
            _DURATION_MSG,
            id="naive-exact-24h",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 3, 10, 0, tzinfo=UTC),
            _DURATION_MSG,
            id="aware-25h",
        ),
    ],
)
def test_schedule_update_rejects_invalid_time_pairs(
    start_time: datetime, end_time: datetime, expected_message: str
) -> None:
    with pytest.raises(ValidationError) as exc_info:
        ScheduleUpdate(start_time=start_time, end_time=end_time)

    errors = exc_info.value.errors()
    assert [(item["type"], item["loc"], item["msg"]) for item in errors] == [
        ("value_error", (), f"Value error, {expected_message}")
    ]


def test_schedule_update_accepts_valid_and_incomplete_time_pairs() -> None:
    aware_end = datetime(2026, 3, 3, 8, 59, 59, 999999, tzinfo=UTC)
    aware_update = ScheduleUpdate(start_time=_UTC_START, end_time=aware_end)
    assert aware_update.start_time == _UTC_START
    assert aware_update.end_time == aware_end

    naive_end = datetime(2026, 3, 3, 8, 59, 59, 999999)
    naive_update = ScheduleUpdate(start_time=_NAIVE_START, end_time=naive_end)
    assert naive_update.start_time == _NAIVE_START
    assert naive_update.end_time == naive_end

    empty_update = ScheduleUpdate()
    assert empty_update.model_fields_set == set()

    only_start = ScheduleUpdate(start_time=_UTC_START)
    assert only_start.model_fields_set == {"start_time"}
    assert only_start.start_time == _UTC_START
    assert only_start.end_time is None

    only_end = ScheduleUpdate(end_time=_UTC_START)
    assert only_end.model_fields_set == {"end_time"}
    assert only_end.start_time is None
    assert only_end.end_time == _UTC_START

    null_start = ScheduleUpdate.model_validate(
        {"start_time": None, "end_time": _UTC_START}
    )
    assert null_start.model_fields_set == {"end_time"}
    assert null_start.start_time is None
    assert null_start.end_time == _UTC_START

    null_end = ScheduleUpdate.model_validate(
        {"start_time": _UTC_START, "end_time": None}
    )
    assert null_end.model_fields_set == {"start_time"}
    assert null_end.start_time == _UTC_START
    assert null_end.end_time is None
