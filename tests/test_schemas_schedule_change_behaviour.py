"""Boundary and error tests for schedule wall-clock UTC-offset validation."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.schemas.schedule import ScheduleCreate, ScheduleUpdate, _reject_utc_offset

_GROUP_ID = uuid.UUID(int=1)
_OFFSET_MSG = "lesson times must have no UTC offset, or UTC"

_NAIVE_START = datetime(2026, 3, 2, 9, 0)
_NAIVE_END = datetime(2026, 3, 2, 10, 0)
_UTC_START = datetime(2026, 3, 2, 9, 0, tzinfo=UTC)
_UTC_END = datetime(2026, 3, 2, 10, 0, tzinfo=UTC)
_POS_3H = timezone(timedelta(hours=3))
_NEG_5H = timezone(timedelta(hours=-5))
_POS_1S = timezone(timedelta(seconds=1))
_NEG_1S = timezone(timedelta(seconds=-1))


def _create_payload(
    start_time: datetime | str, end_time: datetime | str
) -> dict[str, object]:
    return {
        "group_id": _GROUP_ID,
        "subject": "Mathematics",
        "weekday": "tuesday",
        "start_time": start_time,
        "end_time": end_time,
    }


@pytest.mark.parametrize(
    "value",
    [
        pytest.param(None, id="none"),
        pytest.param(_NAIVE_START, id="naive"),
        pytest.param(_UTC_START, id="utc-singleton"),
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=timezone(timedelta(0))),
            id="explicit-zero-offset",
        ),
    ],
)
def test_reject_utc_offset_accepts_none_naive_and_utc(value: datetime | None) -> None:
    assert _reject_utc_offset(value) is None


@pytest.mark.parametrize(
    "value",
    [
        pytest.param(datetime(2026, 3, 2, 9, 0, tzinfo=_POS_3H), id="positive-3h"),
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=timezone(timedelta(minutes=30))),
            id="positive-30m",
        ),
        pytest.param(datetime(2026, 3, 2, 9, 0, tzinfo=_POS_1S), id="positive-1s"),
        pytest.param(datetime(2026, 3, 2, 9, 0, tzinfo=_NEG_5H), id="negative-5h"),
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=timezone(timedelta(minutes=-45))),
            id="negative-45m",
        ),
        pytest.param(datetime(2026, 3, 2, 9, 0, tzinfo=_NEG_1S), id="negative-1s"),
    ],
)
def test_reject_utc_offset_rejects_non_zero_offsets(value: datetime) -> None:
    with pytest.raises(ValueError) as exc_info:
        _reject_utc_offset(value)

    assert str(exc_info.value) == _OFFSET_MSG


@pytest.mark.parametrize(
    ("start_input", "end_input", "expected_start", "expected_end", "expected_offset"),
    [
        pytest.param(
            _NAIVE_START,
            _NAIVE_END,
            _NAIVE_START,
            _NAIVE_END,
            None,
            id="naive-datetimes",
        ),
        pytest.param(
            _UTC_START,
            _UTC_END,
            _UTC_START,
            _UTC_END,
            timedelta(0),
            id="utc-datetimes",
        ),
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=timezone(timedelta(0))),
            datetime(2026, 3, 2, 10, 0, tzinfo=timezone(timedelta(0))),
            _UTC_START,
            _UTC_END,
            timedelta(0),
            id="zero-offset-datetimes",
        ),
        pytest.param(
            "2026-03-02T09:00:00",
            "2026-03-02T10:00:00",
            _NAIVE_START,
            _NAIVE_END,
            None,
            id="naive-iso-strings",
        ),
        pytest.param(
            "2026-03-02T09:00:00Z",
            "2026-03-02T10:00:00Z",
            _UTC_START,
            _UTC_END,
            timedelta(0),
            id="z-utc-iso-strings",
        ),
        pytest.param(
            "2026-03-02T09:00:00+00:00",
            "2026-03-02T10:00:00+00:00",
            _UTC_START,
            _UTC_END,
            timedelta(0),
            id="plus-zero-iso-strings",
        ),
    ],
)
def test_schedule_create_accepts_naive_and_utc_wall_clock_values(
    start_input: datetime | str,
    end_input: datetime | str,
    expected_start: datetime,
    expected_end: datetime,
    expected_offset: timedelta | None,
) -> None:
    lesson = ScheduleCreate.model_validate(_create_payload(start_input, end_input))

    assert lesson.start_time == expected_start
    assert lesson.end_time == expected_end
    assert lesson.start_time.utcoffset() == expected_offset
    assert lesson.end_time.utcoffset() == expected_offset


@pytest.mark.parametrize(
    ("start_input", "end_input", "expected_field"),
    [
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=_POS_3H),
            _UTC_END,
            "start_time",
            id="start-positive-3h",
        ),
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=_NEG_5H),
            _UTC_END,
            "start_time",
            id="start-negative-5h",
        ),
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=_POS_1S),
            _UTC_END,
            "start_time",
            id="start-positive-1s",
        ),
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=_NEG_1S),
            _UTC_END,
            "start_time",
            id="start-negative-1s",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 10, 0, tzinfo=_POS_3H),
            "end_time",
            id="end-positive-3h",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 10, 0, tzinfo=_NEG_5H),
            "end_time",
            id="end-negative-5h",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 10, 0, tzinfo=_POS_1S),
            "end_time",
            id="end-positive-1s",
        ),
        pytest.param(
            _UTC_START,
            datetime(2026, 3, 2, 10, 0, tzinfo=_NEG_1S),
            "end_time",
            id="end-negative-1s",
        ),
        pytest.param(
            datetime(2026, 3, 2, 9, 0, tzinfo=_POS_3H),
            _NAIVE_END,
            "start_time",
            id="start-offset-checked-before-tz-mismatch",
        ),
        pytest.param(
            _NAIVE_START,
            datetime(2026, 3, 2, 10, 0, tzinfo=_NEG_5H),
            "end_time",
            id="end-offset-checked-before-tz-mismatch",
        ),
        pytest.param(
            "2026-03-02T09:00:00+03:00",
            "2026-03-02T10:00:00Z",
            "start_time",
            id="start-iso-positive-3h",
        ),
        pytest.param(
            "2026-03-02T09:00:00Z",
            "2026-03-02T10:00:00-05:00",
            "end_time",
            id="end-iso-negative-5h",
        ),
        pytest.param(
            "2026-03-02T09:00:00+00:01",
            "2026-03-02T10:00:00Z",
            "start_time",
            id="start-iso-positive-1m",
        ),
        pytest.param(
            "2026-03-02T09:00:00Z",
            "2026-03-02T10:00:00-00:01",
            "end_time",
            id="end-iso-negative-1m",
        ),
    ],
)
def test_schedule_create_rejects_non_zero_offset_on_start_or_end(
    start_input: datetime | str,
    end_input: datetime | str,
    expected_field: str,
) -> None:
    with pytest.raises(ValidationError) as exc_info:
        ScheduleCreate.model_validate(_create_payload(start_input, end_input))

    errors = exc_info.value.errors()
    assert [(item["type"], item["loc"], item["msg"]) for item in errors] == [
        ("value_error", (expected_field,), f"Value error, {_OFFSET_MSG}")
    ]
    assert str(errors[0]["ctx"]["error"]) == _OFFSET_MSG


def test_schedule_create_reports_both_offset_errors_before_range_check() -> None:
    start_time = datetime(2026, 3, 2, 12, 0, tzinfo=_POS_3H)
    end_time = datetime(2026, 3, 2, 8, 0, tzinfo=_NEG_5H)

    with pytest.raises(ValidationError) as exc_info:
        ScheduleCreate.model_validate(_create_payload(start_time, end_time))

    errors = exc_info.value.errors()
    assert [(item["type"], item["loc"], item["msg"]) for item in errors] == [
        ("value_error", ("start_time",), f"Value error, {_OFFSET_MSG}"),
        ("value_error", ("end_time",), f"Value error, {_OFFSET_MSG}"),
    ]
    assert [str(item["ctx"]["error"]) for item in errors] == [
        _OFFSET_MSG,
        _OFFSET_MSG,
    ]


@pytest.mark.parametrize(
    ("payload", "expected_start", "expected_end", "expected_fields"),
    [
        pytest.param(
            {"start_time": _NAIVE_START},
            _NAIVE_START,
            None,
            {"start_time"},
            id="start-naive",
        ),
        pytest.param(
            {"start_time": _UTC_START},
            _UTC_START,
            None,
            {"start_time"},
            id="start-utc",
        ),
        pytest.param(
            {"end_time": _NAIVE_END},
            None,
            _NAIVE_END,
            {"end_time"},
            id="end-naive",
        ),
        pytest.param(
            {"end_time": datetime(2026, 3, 2, 10, 0, tzinfo=timezone(timedelta(0)))},
            None,
            _UTC_END,
            {"end_time"},
            id="end-zero-offset",
        ),
        pytest.param(
            {"start_time": "2026-03-02T09:00:00", "end_time": "2026-03-02T10:00:00"},
            _NAIVE_START,
            _NAIVE_END,
            {"start_time", "end_time"},
            id="both-naive-iso",
        ),
        pytest.param(
            {
                "start_time": "2026-03-02T09:00:00Z",
                "end_time": "2026-03-02T10:00:00+00:00",
            },
            _UTC_START,
            _UTC_END,
            {"start_time", "end_time"},
            id="both-utc-iso",
        ),
        pytest.param(
            {"start_time": None, "end_time": None},
            None,
            None,
            set(),
            id="explicit-nulls-dropped",
        ),
    ],
)
def test_schedule_update_accepts_naive_utc_and_null_wall_clock_values(
    payload: dict[str, object],
    expected_start: datetime | None,
    expected_end: datetime | None,
    expected_fields: set[str],
) -> None:
    update = ScheduleUpdate.model_validate(payload)

    assert update.start_time == expected_start
    assert update.end_time == expected_end
    assert update.model_fields_set == expected_fields


@pytest.mark.parametrize(
    ("payload", "expected_fields"),
    [
        pytest.param(
            {"start_time": datetime(2026, 3, 2, 9, 0, tzinfo=_POS_3H)},
            ("start_time",),
            id="start-positive-3h",
        ),
        pytest.param(
            {"start_time": datetime(2026, 3, 2, 9, 0, tzinfo=_NEG_5H)},
            ("start_time",),
            id="start-negative-5h",
        ),
        pytest.param(
            {"start_time": datetime(2026, 3, 2, 9, 0, tzinfo=_POS_1S)},
            ("start_time",),
            id="start-positive-1s",
        ),
        pytest.param(
            {"start_time": datetime(2026, 3, 2, 9, 0, tzinfo=_NEG_1S)},
            ("start_time",),
            id="start-negative-1s",
        ),
        pytest.param(
            {"end_time": datetime(2026, 3, 2, 10, 0, tzinfo=_POS_3H)},
            ("end_time",),
            id="end-positive-3h",
        ),
        pytest.param(
            {"end_time": datetime(2026, 3, 2, 10, 0, tzinfo=_NEG_5H)},
            ("end_time",),
            id="end-negative-5h",
        ),
        pytest.param(
            {"end_time": datetime(2026, 3, 2, 10, 0, tzinfo=_POS_1S)},
            ("end_time",),
            id="end-positive-1s",
        ),
        pytest.param(
            {"end_time": datetime(2026, 3, 2, 10, 0, tzinfo=_NEG_1S)},
            ("end_time",),
            id="end-negative-1s",
        ),
        pytest.param(
            {"start_time": "2026-03-02T09:00:00+03:00"},
            ("start_time",),
            id="start-iso-positive-3h",
        ),
        pytest.param(
            {"end_time": "2026-03-02T10:00:00-05:00"},
            ("end_time",),
            id="end-iso-negative-5h",
        ),
        pytest.param(
            {
                "start_time": None,
                "end_time": datetime(2026, 3, 2, 10, 0, tzinfo=_POS_3H),
            },
            ("end_time",),
            id="null-start-and-offset-end",
        ),
        pytest.param(
            {
                "start_time": datetime(2026, 3, 2, 9, 0, tzinfo=_NEG_5H),
                "end_time": None,
            },
            ("start_time",),
            id="offset-start-and-null-end",
        ),
        pytest.param(
            {
                "start_time": datetime(2026, 3, 2, 12, 0, tzinfo=_POS_3H),
                "end_time": datetime(2026, 3, 2, 8, 0, tzinfo=_NEG_5H),
            },
            ("start_time", "end_time"),
            id="both-offsets-before-range-check",
        ),
    ],
)
def test_schedule_update_rejects_non_zero_offsets(
    payload: dict[str, object],
    expected_fields: tuple[str, ...],
) -> None:
    with pytest.raises(ValidationError) as exc_info:
        ScheduleUpdate.model_validate(payload)

    errors = exc_info.value.errors()
    assert [(item["type"], item["loc"], item["msg"]) for item in errors] == [
        ("value_error", (field_name,), f"Value error, {_OFFSET_MSG}")
        for field_name in expected_fields
    ]
    assert [str(item["ctx"]["error"]) for item in errors] == [
        _OFFSET_MSG for _ in expected_fields
    ]


def test_schedule_models_reject_offset_assignment_and_allow_null_attributes() -> None:
    lesson = ScheduleCreate(
        group_id=_GROUP_ID,
        subject="Mathematics",
        weekday="tuesday",
        start_time=_UTC_START,
        end_time=_UTC_END,
    )
    offset_pos = datetime(2026, 3, 2, 9, 0, tzinfo=_POS_3H)
    offset_neg = datetime(2026, 3, 2, 10, 0, tzinfo=_NEG_5H)

    with pytest.raises(ValidationError) as create_start_exc:
        lesson.start_time = offset_pos
    assert [
        (item["type"], item["loc"], item["msg"])
        for item in create_start_exc.value.errors()
    ] == [("value_error", ("start_time",), f"Value error, {_OFFSET_MSG}")]
    assert lesson.start_time == _UTC_START

    with pytest.raises(ValidationError) as create_end_exc:
        lesson.end_time = offset_neg
    assert [
        (item["type"], item["loc"], item["msg"])
        for item in create_end_exc.value.errors()
    ] == [("value_error", ("end_time",), f"Value error, {_OFFSET_MSG}")]
    assert lesson.end_time == _UTC_END

    update = ScheduleUpdate(start_time=_UTC_START, end_time=_UTC_END)
    with pytest.raises(ValidationError) as update_start_exc:
        update.start_time = offset_neg
    assert [
        (item["type"], item["loc"], item["msg"])
        for item in update_start_exc.value.errors()
    ] == [("value_error", ("start_time",), f"Value error, {_OFFSET_MSG}")]
    assert update.start_time == _UTC_START

    with pytest.raises(ValidationError) as update_end_exc:
        update.end_time = offset_pos
    assert [
        (item["type"], item["loc"], item["msg"])
        for item in update_end_exc.value.errors()
    ] == [("value_error", ("end_time",), f"Value error, {_OFFSET_MSG}")]
    assert update.end_time == _UTC_END

    update.start_time = None
    assert update.start_time is None
    assert update.end_time == _UTC_END

    from_obj = ScheduleUpdate.model_validate(
        SimpleNamespace(start_time=None, end_time=None),
        from_attributes=True,
    )
    assert from_obj.start_time is None
    assert from_obj.end_time is None
    assert from_obj.model_fields_set == {"start_time", "end_time"}
