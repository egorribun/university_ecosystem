"""Behavioral tests for notification template escaping, locale, and key order."""

from __future__ import annotations

import pytest

from app.services import notification_templates
from app.services.notification_templates import (
    ScenarioContext,
    _sender_time,
    render_notification_template,
)


def _render_required(
    notification_type: str,
    payload: dict[str, object],
    *,
    locale: str = "en",
) -> dict[str, object]:
    rendered = render_notification_template(notification_type, payload, locale=locale)
    assert rendered is not None
    return rendered


def test_inline_tag_between_words_becomes_a_single_space() -> None:
    rendered = _render_required("news.new", {"summary": "alpha<br>beta"}, locale="en")

    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["body"] == "alpha beta"
    assert data["summary"] == "alpha beta"


def test_sender_time_defaults_to_english_day_and_month(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", "Asia/Tokyo"
    )

    date_text, time_text = _sender_time(
        ScenarioContext({"time": "2026-05-10T20:30:00Z"}),
        "time",
    )

    assert (date_text, time_text) == ("May 11", "05:30")


def test_schedule_reminder_formats_sender_timestamp_in_english(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", "Asia/Tokyo"
    )

    rendered = _render_required(
        "schedule.reminder",
        {"start_time_text": "2026-05-10T20:30:00Z"},
        locale="en",
    )

    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["body"] == "Starts at: May 11 · 05:30"
    assert data["startText"] == "May 11 · 05:30"
    assert data["startsAt"] == "05:30"


def test_schedule_reminder_prefers_earlier_sender_time_keys() -> None:
    first = _render_required(
        "schedule.reminder",
        {"time": "09:00", "start_time_text": "10:00", "start_text": "11:00"},
        locale="en",
    )
    first_data = first["data"]
    assert isinstance(first_data, dict)
    assert first_data["startText"] == "09:00"
    assert first_data["startsAt"] == "09:00"

    second = _render_required(
        "schedule.reminder",
        {"start_time_text": "10:00", "start_text": "11:00"},
        locale="en",
    )
    second_data = second["data"]
    assert isinstance(second_data, dict)
    assert second_data["startText"] == "10:00"
    assert second_data["startsAt"] == "10:00"


def test_event_formats_sender_timestamp_in_english(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", "Asia/Tokyo"
    )

    rendered = _render_required(
        "events.new",
        {"start_time_text": "2026-05-10T20:30:00Z"},
        locale="en",
    )

    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["body"] == "May 11 · 05:30"
    assert data["startText"] == "May 11 · 05:30"
    assert data["startsAt"] == "05:30"


def test_event_prefers_time_over_start_time_text() -> None:
    rendered = _render_required(
        "events.new",
        {"time": "09:00", "start_time_text": "18:00"},
        locale="en",
    )

    data = rendered["data"]
    assert isinstance(data, dict)
    assert data["startText"] == "09:00"
    assert data["startsAt"] == "09:00"
