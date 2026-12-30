"""Lessons stored the way the schedule API stores them: one reference week."""

from __future__ import annotations

import datetime as dt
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
)
# 1970-01-05 is a Monday: the reference week the schedule editor writes into.
_REFERENCE_MONDAY = datetime(1970, 1, 5)
# 2030-01-07 is a Monday (ISO week 2, even), so clock-pinned tests never land on Sunday.
FIXED_MONDAY_UTC = datetime(2030, 1, 7, 9, 0, tzinfo=UTC)


def reference_week_fields(starts_at: datetime) -> dict[str, Any]:
    """Return the weekday and reference-week times of a campus-local occurrence."""
    local = starts_at.astimezone(ZoneInfo(settings.campus_timezone))
    if local.weekday() >= len(_WEEKDAYS):
        raise ValueError("Lessons cannot be scheduled on Sunday")
    day = _REFERENCE_MONDAY + timedelta(days=local.weekday())
    start = day.replace(hour=local.hour, minute=local.minute, second=local.second)
    return {
        "weekday": _WEEKDAYS[local.weekday()],
        "parity": None,
        "start_time": start,
        "end_time": start + timedelta(hours=1),
    }


def lesson_starting_in(
    minutes: int, *, now: datetime | None = None, **fields: Any
) -> SimpleNamespace:
    """Build a lesson whose next occurrence starts ``minutes`` from ``now``."""
    base = now if now is not None else datetime.now(UTC)
    starts_at = base + timedelta(minutes=minutes)
    return SimpleNamespace(
        id=fields.pop("id", uuid.uuid4()),
        **reference_week_fields(starts_at),
        **fields,
    )


def freeze_reminder_clock(monkeypatch: Any, instant: datetime) -> None:
    """Pin the clock that reminder generation and its delivery records read."""
    from app.services.notifications import delivery, schedule_reminders

    class _Clock(datetime):
        @classmethod
        def now(cls, tz: Any = None) -> datetime:
            return instant.astimezone(tz) if tz else instant.replace(tzinfo=None)

    clock = SimpleNamespace(**vars(dt))
    clock.datetime = _Clock
    monkeypatch.setattr(schedule_reminders, "dt", clock)
    monkeypatch.setattr(delivery, "dt", clock)


def freeze_api_clock(monkeypatch: Any, instant: datetime) -> None:
    """Pin ``app.api.notifications.datetime.now`` while preserving isinstance checks."""
    from app.api import notifications as notif_api

    class _AnyDatetime(type):
        def __instancecheck__(cls, value: object) -> bool:
            return isinstance(value, datetime)

    class _Clock(datetime, metaclass=_AnyDatetime):
        @classmethod
        def now(cls, tz: Any = None) -> datetime:
            return instant.astimezone(tz) if tz else instant.replace(tzinfo=None)

    monkeypatch.setattr(notif_api, "datetime", _Clock)
