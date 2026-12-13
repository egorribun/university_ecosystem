"""Lessons stored the way the schedule API stores them: one reference week."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from zoneinfo import ZoneInfo

from app.core.config import settings

_WEEKDAYS = (
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
)
# 1970-01-05 is a Monday: the reference week the schedule editor writes into.
_REFERENCE_MONDAY = datetime(1970, 1, 5)


def reference_week_fields(starts_at: datetime) -> dict[str, Any]:
    """Return the weekday and reference-week times of a campus-local occurrence."""
    local = starts_at.astimezone(ZoneInfo(settings.campus_timezone))
    day = _REFERENCE_MONDAY + timedelta(days=local.weekday())
    start = day.replace(hour=local.hour, minute=local.minute, second=local.second)
    return {
        "weekday": _WEEKDAYS[local.weekday()],
        "parity": None,
        "start_time": start,
        "end_time": start + timedelta(hours=1),
    }


def lesson_starting_in(minutes: int, **fields: Any) -> SimpleNamespace:
    """Build a lesson whose next occurrence starts ``minutes`` from now."""
    starts_at = datetime.now(UTC) + timedelta(minutes=minutes)
    return SimpleNamespace(
        id=fields.pop("id", uuid.uuid4()),
        **reference_week_fields(starts_at),
        **fields,
    )
