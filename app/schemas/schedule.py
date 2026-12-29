"""Timetable schemas."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from datetime import datetime, timedelta
from typing import Literal

from pydantic import ValidationInfo, field_validator, model_validator

from app.schemas.common import BaseModel, OrmModel

ScheduleWeekday = Literal[
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
]
_VALID_WEEKDAYS: frozenset[str] = frozenset(
    {
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
    }
)
_VALID_PARITIES: frozenset[str] = frozenset({"odd", "even", "both"})
_MAX_TEXT_FIELD_LENGTHS: dict[str, int] = {
    "subject": 512,
    "teacher": 512,
    "room": 128,
    "lesson_type": 50,
}


def _validate_time_order(start_time: datetime, end_time: datetime) -> None:
    if (start_time.tzinfo is None) != (end_time.tzinfo is None):
        raise ValueError(
            "start_time and end_time must both be timezone-aware or both be naive"
        )
    if end_time <= start_time:
        raise ValueError("end_time must be strictly after start_time")
    if end_time - start_time >= timedelta(hours=24):
        raise ValueError("lesson duration must be shorter than 24 hours")


def _reject_utc_offset(value: datetime | None) -> None:
    """A lesson time is a campus wall clock: naive, or the same clock labelled UTC.

    Storage converts an offset to UTC, and the timetable and the reminders would
    read the shifted clock as the campus time.
    """
    if value is not None and value.utcoffset():
        raise ValueError("lesson times must have no UTC offset, or UTC")


def _check_weekday_str(value: str) -> str:
    if value not in _VALID_WEEKDAYS:
        raise ValueError(f"weekday must be one of {sorted(_VALID_WEEKDAYS)}")
    return value


def _check_parity_opt(value: str | None) -> str | None:
    if value is not None and value not in _VALID_PARITIES:
        raise ValueError(f"parity must be one of {sorted(_VALID_PARITIES)}")
    return value


def _check_text_length(
    value: str | None, *, field_name: str, require_non_empty: bool = False
) -> str | None:
    if value is None:
        return None
    if require_non_empty and len(value) < 1:
        raise ValueError(f"{field_name} must not be empty")
    max_len = _MAX_TEXT_FIELD_LENGTHS[field_name]
    if len(value) > max_len:
        raise ValueError(f"{field_name} must be at most {max_len} characters")
    return value


class ScheduleBase(BaseModel):
    group_id: uuid.UUID
    subject: str
    teacher: str | None = None
    # The teacher's account, if the lesson is linked to one. Grants no right.
    teacher_id: uuid.UUID | None = None
    room: str | None = None
    weekday: ScheduleWeekday
    start_time: datetime
    end_time: datetime
    parity: str | None = "both"
    lesson_type: str | None = None


class ScheduleCreate(ScheduleBase):
    @field_validator("weekday", mode="before")
    @classmethod
    def _validate_weekday(cls, value: object) -> object:
        if isinstance(value, str):
            return _check_weekday_str(value)
        return value

    @field_validator("parity")
    @classmethod
    def _validate_parity(cls, value: str | None) -> str | None:
        return _check_parity_opt(value)

    @field_validator("subject")
    @classmethod
    def _validate_subject(cls, value: str) -> str:
        _check_text_length(value, field_name="subject", require_non_empty=True)
        return value

    @field_validator("teacher", "room", "lesson_type")
    @classmethod
    def _validate_optional_text(
        cls, value: str | None, info: ValidationInfo
    ) -> str | None:
        return _check_text_length(value, field_name=info.field_name or "subject")

    @field_validator("start_time", "end_time")
    @classmethod
    def _validate_wall_clock(cls, value: datetime) -> datetime:
        _reject_utc_offset(value)
        return value

    @model_validator(mode="after")
    def _validate_schedule_times(self) -> ScheduleCreate:
        _validate_time_order(self.start_time, self.end_time)
        return self


class ScheduleUpdate(BaseModel):
    # Keep nullable input types for older PATCH clients. Explicit null means
    # "leave unchanged" for fields that must be stored as non-null.
    group_id: uuid.UUID | None = None
    subject: str | None = None
    teacher: str | None = None
    # Left out: unchanged. Explicit null: unlink.
    teacher_id: uuid.UUID | None = None
    room: str | None = None
    weekday: ScheduleWeekday | None = None
    start_time: datetime | None = None
    end_time: datetime | None = None
    parity: str | None = None
    lesson_type: str | None = None

    @field_validator("weekday", mode="before")
    @classmethod
    def _validate_weekday(cls, value: object) -> object:
        if isinstance(value, str):
            return _check_weekday_str(value)
        return value

    @field_validator("parity")
    @classmethod
    def _validate_parity(cls, value: str | None) -> str | None:
        return _check_parity_opt(value)

    @field_validator("subject")
    @classmethod
    def _validate_subject(cls, value: str | None) -> str | None:
        return _check_text_length(value, field_name="subject", require_non_empty=True)

    @field_validator("teacher", "room", "lesson_type")
    @classmethod
    def _validate_optional_text(
        cls, value: str | None, info: ValidationInfo
    ) -> str | None:
        return _check_text_length(value, field_name=info.field_name or "subject")

    @field_validator("start_time", "end_time")
    @classmethod
    def _validate_wall_clock(cls, value: datetime | None) -> datetime | None:
        _reject_utc_offset(value)
        return value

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
    # Who created the lesson. A non-admin may change only their own lessons.
    # Reads redact it, and teacher_id, for viewers who cannot change lessons.
    creator_id: uuid.UUID | None = None


class MyScheduleOut(ScheduleOut):
    """A lesson of the signed-in teacher, named by its group."""

    group_name: str


class TeacherAccountOut(BaseModel):
    id: uuid.UUID
    full_name: str
    email: str


class UnlinkedTeacherOut(BaseModel):
    """A teacher name that lessons without an account carry."""

    teacher: str
    lessons: int
    groups: list[str]


class TeacherLinkCreate(BaseModel):
    teacher: str
    teacher_id: uuid.UUID

    @field_validator("teacher")
    @classmethod
    def _validate_teacher(cls, value: str) -> str:
        _check_text_length(value, field_name="teacher", require_non_empty=True)
        return value


class TeacherLinkOut(BaseModel):
    linked: int
