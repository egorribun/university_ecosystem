"""Timetable schemas."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from datetime import datetime
from typing import Literal

from pydantic import Field, model_validator

from app.schemas.common import BaseModel, OrmModel

ScheduleWeekday = Literal[
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
]
ScheduleParity = Literal["odd", "even", "both"]


def _validate_time_order(start_time: datetime, end_time: datetime) -> None:
    if (start_time.tzinfo is None) != (end_time.tzinfo is None):
        raise ValueError(
            "start_time and end_time must both be timezone-aware or both be naive"
        )
    if end_time <= start_time:
        raise ValueError("end_time must be strictly after start_time")


class ScheduleBase(BaseModel):
    group_id: uuid.UUID
    subject: str
    teacher: str | None = None
    room: str | None = None
    weekday: str
    start_time: datetime
    end_time: datetime
    parity: str | None = "both"
    lesson_type: str | None = None


class ScheduleCreate(ScheduleBase):
    subject: str = Field(min_length=1, max_length=512)
    teacher: str | None = Field(default=None, max_length=512)
    room: str | None = Field(default=None, max_length=128)
    weekday: ScheduleWeekday
    parity: ScheduleParity | None = "both"
    lesson_type: str | None = Field(default=None, max_length=50)

    @model_validator(mode="after")
    def _validate_schedule_times(self) -> ScheduleCreate:
        _validate_time_order(self.start_time, self.end_time)
        return self


class ScheduleUpdate(BaseModel):
    # Keep nullable input types for older PATCH clients. Explicit null means
    # "leave unchanged" for fields that must be stored as non-null.
    group_id: uuid.UUID | None = None
    subject: str | None = Field(default=None, min_length=1, max_length=512)
    teacher: str | None = Field(default=None, max_length=512)
    room: str | None = Field(default=None, max_length=128)
    weekday: ScheduleWeekday | None = None
    start_time: datetime | None = None
    end_time: datetime | None = None
    parity: ScheduleParity | None = None
    lesson_type: str | None = Field(default=None, max_length=50)

    @model_validator(mode="before")
    @classmethod
    def _ignore_null_storage_fields(cls, value: object) -> object:
        if not isinstance(value, Mapping):
            return value

        normalized = dict(value)
        required_fields = (
            "group_id",
            "subject",
            "weekday",
            "start_time",
            "end_time",
            "parity",
        )
        for field in required_fields:
            if field in normalized and normalized[field] is None:
                normalized.pop(field)
        return normalized

    @model_validator(mode="after")
    def _validate_schedule_times(self) -> ScheduleUpdate:
        if self.start_time is not None and self.end_time is not None:
            _validate_time_order(self.start_time, self.end_time)
        return self


class ScheduleOut(OrmModel, ScheduleBase):
    id: uuid.UUID
    lesson_type_display: str | None = None
