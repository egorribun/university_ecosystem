"""Overnight and midnight-ending lesson tests for ``app.services.ical``."""

from __future__ import annotations

from datetime import UTC, datetime, time, timedelta, tzinfo
from types import SimpleNamespace

import pytest

from app.services import ical
from app.services.ical import generate_schedule_ics


def _freeze_clock(monkeypatch: pytest.MonkeyPatch, fixed_now: datetime) -> None:
    class _AnyDatetime(type):
        # The module also checks stored values against its ``datetime`` name.
        def __instancecheck__(cls, value: object) -> bool:
            return isinstance(value, datetime)

    class _FrozenDateTime(datetime, metaclass=_AnyDatetime):
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> datetime:
            if tz is None:
                return fixed_now.astimezone().replace(tzinfo=None)
            return fixed_now.astimezone(tz)

    monkeypatch.setattr(ical, "datetime", _FrozenDateTime)


def _parse_utc_timestamp(lines: list[str], prefix: str) -> datetime:
    value = next(line for line in lines if line.startswith(prefix)).removeprefix(prefix)
    return datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)


def test_generate_schedule_ics_midnight_ending_lesson_puts_dtend_after_dtstart(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ical.settings, "campus_timezone", "Europe/Moscow")
    _freeze_clock(monkeypatch, datetime(2026, 12, 21, 8, 0, tzinfo=UTC))
    lesson = SimpleNamespace(
        id=99,
        weekday="friday",
        start_time=datetime(1970, 1, 9, 23, 0, tzinfo=UTC),
        end_time=datetime(1970, 1, 10, 0, 0, tzinfo=UTC),
        subject="Night Lab",
    )

    ics = generate_schedule_ics(
        SimpleNamespace(name="G1"), [lesson], weeks=1, locale="en"
    )
    lines = ics[:-2].split("\r\n")
    dtstart = _parse_utc_timestamp(lines, "DTSTART:")
    dtend = _parse_utc_timestamp(lines, "DTEND:")

    assert "UID:lesson-99-20261225@university-ecosystem" in lines
    assert "DTSTART:20261225T200000Z" in lines
    assert "DTEND:20261225T210000Z" in lines
    assert dtend - dtstart == timedelta(hours=1)


def test_generate_schedule_ics_overnight_lesson_rolls_end_date_forward(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ical.settings, "campus_timezone", "UTC")
    _freeze_clock(monkeypatch, datetime(2026, 3, 2, 12, 0, tzinfo=UTC))
    lesson = SimpleNamespace(
        id="ov",
        weekday="monday",
        start_time=time(23, 0),
        end_time=time(1, 30),
        subject="Observatory",
    )

    ics = generate_schedule_ics(
        SimpleNamespace(name="G1"), [lesson], weeks=1, locale="en"
    )
    lines = ics[:-2].split("\r\n")
    dtstart = _parse_utc_timestamp(lines, "DTSTART:")
    dtend = _parse_utc_timestamp(lines, "DTEND:")

    assert "UID:lesson-ov-20260302@university-ecosystem" in lines
    assert "DTSTART:20260302T230000Z" in lines
    assert "DTEND:20260303T013000Z" in lines
    assert dtend - dtstart == timedelta(hours=2, minutes=30)


def test_generate_schedule_ics_overnight_lesson_skips_dst_gap_on_next_day(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ical.settings, "campus_timezone", "America/New_York")
    _freeze_clock(monkeypatch, datetime(2026, 3, 2, 12, 0, tzinfo=UTC))
    lesson = SimpleNamespace(
        id="dst-ov",
        weekday="saturday",
        start_time=time(23, 30),
        end_time=time(2, 30),
        subject="Late Lab",
    )

    ics = generate_schedule_ics(
        SimpleNamespace(name="G1"), [lesson], weeks=2, locale="en"
    )
    lines = ics[:-2].split("\r\n")

    assert "UID:lesson-dst-ov-20260307@university-ecosystem" not in lines
    assert "UID:lesson-dst-ov-20260314@university-ecosystem" in lines
    assert "DTSTART:20260315T033000Z" in lines
    assert "DTEND:20260315T063000Z" in lines


def test_generate_schedule_ics_same_day_lesson_keeps_same_day_dtend_and_uid(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ical.settings, "campus_timezone", "UTC")
    _freeze_clock(monkeypatch, datetime(2026, 3, 2, 12, 0, tzinfo=UTC))
    lesson = SimpleNamespace(
        id="day",
        weekday="monday",
        start_time=time(9, 0),
        end_time=time(10, 30),
        subject="Math",
    )

    ics = generate_schedule_ics(
        SimpleNamespace(name="G1"), [lesson], weeks=1, locale="en"
    )
    lines = ics[:-2].split("\r\n")

    assert "UID:lesson-day-20260302@university-ecosystem" in lines
    assert "DTSTART:20260302T090000Z" in lines
    assert "DTEND:20260302T103000Z" in lines
