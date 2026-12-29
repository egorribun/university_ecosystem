"""Behavioral mutation tests for schedule schema validation messages."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from pydantic import ValidationError

from app.schemas import schedule as schemas

_PLUS_THREE = timezone(timedelta(hours=3))
_OFFSET_ERROR = "lesson times must have no UTC offset, or UTC"


def test_schedule_create_and_update_report_exact_utc_offset_error_message() -> None:
    with pytest.raises(ValidationError) as create_exc:
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Algebra",
            weekday="monday",
            start_time=datetime(1970, 1, 5, 9, 0, tzinfo=_PLUS_THREE),
            end_time=datetime(1970, 1, 5, 10, 30, tzinfo=_PLUS_THREE),
        )

    create_errors = create_exc.value.errors()
    assert [error["loc"] for error in create_errors] == [
        ("start_time",),
        ("end_time",),
    ]
    assert all(_OFFSET_ERROR in error["msg"] for error in create_errors)

    for field in ("start_time", "end_time"):
        with pytest.raises(ValidationError) as update_exc:
            schemas.ScheduleUpdate(
                **{field: datetime(1970, 1, 5, 9, 0, tzinfo=_PLUS_THREE)}
            )

        update_errors = update_exc.value.errors()
        assert [error["loc"] for error in update_errors] == [(field,)]
        assert _OFFSET_ERROR in update_errors[0]["msg"]
