"""Behaviour of ``app.services.ical``."""

from __future__ import annotations

from datetime import UTC, date, datetime, time, tzinfo
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from app.services import ical
from app.services.ical import (
    _ensure_time,
    _resolve_campus_occurrence,
    generate_schedule_ics,
)


def _freeze_clock(monkeypatch: pytest.MonkeyPatch, fixed_now: datetime) -> None:
    class _FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> datetime:
            if tz is None:
                return fixed_now.astimezone().replace(tzinfo=None)
            return fixed_now.astimezone(tz)

    monkeypatch.setattr(ical, "datetime", _FrozenDateTime)


def test_ensure_time_clears_fold_to_zero() -> None:
    second_fold = _ensure_time(time(1, 30, fold=1))
    first_fold = _ensure_time(time(1, 30, fold=0))

    assert second_fold == time(1, 30)
    assert second_fold is not None
    assert second_fold.fold == 0
    assert second_fold.tzinfo is None
    assert first_fold is not None
    assert first_fold.fold == 0


def test_resolve_campus_occurrence_ignores_tzinfo_on_lesson_time() -> None:
    campus_tz = ZoneInfo("America/New_York")
    occurrence = _resolve_campus_occurrence(
        date(2026, 3, 9),
        time(9, 0, tzinfo=UTC),
        campus_tz,
    )

    assert occurrence == datetime(2026, 3, 9, 9, 0, tzinfo=campus_tz)


def test_generate_schedule_ics_headers_locale_defaults_and_utc_dtstamp() -> None:
    group = SimpleNamespace(name="CS-101")
    minimal_lesson = SimpleNamespace(
        weekday="monday",
        start_time=time(9, 0),
        end_time=time(10, 30),
    )

    ics = generate_schedule_ics(group, [minimal_lesson], weeks=1, locale="ru")

    assert ics.endswith("\r\n")
    lines = ics[:-2].split("\r\n")
    assert lines[0] == "BEGIN:VCALENDAR"
    assert lines[1] == "PRODID:-//University Ecosystem//Schedule//RU"
    assert lines[2] == "VERSION:2.0"
    assert lines[3] == "CALSCALE:GREGORIAN"
    assert lines[4] == "NAME:Расписание CS-101"
    assert lines[5] == "X-WR-CALNAME:Расписание CS-101"
    assert lines[-1] == "END:VCALENDAR"

    dtstamp_line = next(line for line in lines if line.startswith("DTSTAMP:"))
    dtstamp_value = dtstamp_line.removeprefix("DTSTAMP:")
    assert len(dtstamp_value) == 16
    assert dtstamp_value.endswith("Z")
    assert dtstamp_value[:8].isdigit()

    uid_line = next(line for line in lines if line.startswith("UID:"))
    assert uid_line.startswith("UID:lesson-x-")
    assert uid_line.endswith("@university-ecosystem")
    assert "SUMMARY:Занятие" in lines


def test_generate_schedule_ics_nameless_group_uses_generic_localized_name() -> None:
    ics = generate_schedule_ics(SimpleNamespace(), [], weeks=1, locale="ru")
    lines = ics[:-2].split("\r\n")

    assert "NAME:Расписание" in lines
    assert "X-WR-CALNAME:Расписание" in lines


def test_generate_schedule_ics_skips_incomplete_lessons_and_continues() -> None:
    lessons = [
        SimpleNamespace(start_time=time(9, 0), end_time=time(10, 0)),
        SimpleNamespace(weekday="monday", end_time=time(10, 0)),
        SimpleNamespace(weekday="monday", start_time=time(9, 0)),
        SimpleNamespace(
            id="ok",
            weekday="monday",
            start_time=time(9, 0),
            end_time=time(10, 0),
            subject="Physics",
        ),
    ]

    ics = generate_schedule_ics(
        SimpleNamespace(name="G1"), lessons, weeks=1, locale="en"
    )
    lines = ics[:-2].split("\r\n")

    assert "SUMMARY:Physics" in lines
    assert any(line.startswith("UID:lesson-ok-") for line in lines)


def test_generate_schedule_ics_computes_start_monday_in_campus_timezone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    lesson = SimpleNamespace(
        id="mon",
        weekday="monday",
        start_time=time(9, 0),
        end_time=time(10, 0),
        subject="Math",
    )

    # Wednesday 2026-03-04 -> start_monday must be Monday 2026-03-02, not +2 days.
    monkeypatch.setattr(ical.settings, "campus_timezone", "UTC")
    _freeze_clock(monkeypatch, datetime(2026, 3, 4, 12, 0, tzinfo=UTC))
    wed_ics = generate_schedule_ics(
        SimpleNamespace(name="G1"), [lesson], weeks=1, locale="en"
    )
    assert "UID:lesson-mon-20260302@university-ecosystem" in wed_ics

    # Sunday 10:30 UTC is already Monday 00:30 in Pacific/Kiritimati (UTC+14).
    monkeypatch.setattr(ical.settings, "campus_timezone", "Pacific/Kiritimati")
    _freeze_clock(monkeypatch, datetime(2026, 3, 1, 10, 30, tzinfo=UTC))
    tz_ics = generate_schedule_ics(
        SimpleNamespace(name="G1"), [lesson], weeks=1, locale="en"
    )
    assert "UID:lesson-mon-20260302@university-ecosystem" in tz_ics


def test_generate_schedule_ics_continues_past_dst_spring_forward_gap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ical.settings, "campus_timezone", "America/New_York")
    _freeze_clock(monkeypatch, datetime(2026, 3, 2, 12, 0, tzinfo=UTC))
    dst_lesson = SimpleNamespace(
        id="dst",
        weekday="sunday",
        start_time=time(2, 30),
        end_time=time(3, 30),
        subject="Early Lab",
    )

    ics = generate_schedule_ics(
        SimpleNamespace(name="G1"), [dst_lesson], weeks=2, locale="en"
    )

    assert "UID:lesson-dst-20260308@university-ecosystem" not in ics
    assert "UID:lesson-dst-20260315@university-ecosystem" in ics


def test_generate_schedule_ics_localizes_room_and_odd_even_parity_descriptions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ical.settings, "campus_timezone", "UTC")
    # 2026-03-02 is ISO week 10 (even); 2026-03-09 is ISO week 11 (odd).
    _freeze_clock(monkeypatch, datetime(2026, 3, 2, 12, 0, tzinfo=UTC))
    odd_lesson = SimpleNamespace(
        id="odd1",
        weekday="monday",
        start_time=time(9, 0),
        end_time=time(10, 0),
        subject="Algebra",
        room="404",
        parity="Odd",
    )
    even_lesson = SimpleNamespace(
        id="even1",
        weekday="tuesday",
        start_time=time(11, 0),
        end_time=time(12, 0),
        subject="Geometry",
        parity="Even",
    )

    ics = generate_schedule_ics(
        SimpleNamespace(name="G1"),
        [odd_lesson, even_lesson],
        weeks=2,
        locale="ru",
    )
    lines = ics[:-2].split("\r\n")

    assert "UID:lesson-odd1-20260309@university-ecosystem" in lines
    assert r"DESCRIPTION:Аудитория: 404\nНечётные недели" in lines
    assert "UID:lesson-even1-20260303@university-ecosystem" in lines
    assert "DESCRIPTION:Чётные недели" in lines


def test_generate_schedule_ics_holds_a_lesson_without_parity_every_week(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ical.settings, "campus_timezone", "UTC")
    _freeze_clock(monkeypatch, datetime(2026, 3, 2, 12, 0, tzinfo=UTC))
    lesson = SimpleNamespace(
        id="weekly",
        weekday="tuesday",
        start_time=time(9, 0),
        end_time=time(10, 0),
        subject="Algebra",
    )

    ics = generate_schedule_ics(SimpleNamespace(name="G1"), [lesson], weeks=2)
    lines = ics.split("\r\n")

    assert [line for line in lines if line.startswith("UID:")] == [
        "UID:lesson-weekly-20260303@university-ecosystem",
        "UID:lesson-weekly-20260310@university-ecosystem",
    ]
