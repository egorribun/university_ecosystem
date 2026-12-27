"""What the notification templates make of room labels and of odd time values."""

from __future__ import annotations

import importlib
import sys
from datetime import UTC, datetime, timedelta, tzinfo
from types import ModuleType

import pytest

import app.services
from app.services import notification_templates

_MODULE = "app.services.notification_templates"


@pytest.fixture
def imported_anew(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    """The module as a process that has just started sees it.

    The room label prefixes are read from the dictionary while the module is
    imported. Both the module table and the package attribute are restored
    after the test.
    """
    monkeypatch.setattr(app.services, "notification_templates", notification_templates)
    monkeypatch.delitem(sys.modules, _MODULE)
    return importlib.import_module(_MODULE)


@pytest.mark.parametrize(
    "written",
    [
        "Ауд. 305",
        "Ауд 305",
        "ауд. 305",
        "Room 305",
        "Aud 305",
    ],
)
def test_a_room_that_already_names_itself_gets_no_second_label(
    imported_anew: ModuleType,
    written: str,
) -> None:
    rendered = imported_anew.render_notification_template(
        "schedule.change", {"room": written}, locale="ru"
    )

    assert rendered["body"] == written


@pytest.mark.parametrize(
    ("locale", "labelled"),
    [("ru", "ауд. 305"), ("en", "room 305")],
)
def test_a_bare_room_number_is_labelled_in_the_language_of_the_reader(
    imported_anew: ModuleType,
    locale: str,
    labelled: str,
) -> None:
    rendered = imported_anew.render_notification_template(
        "schedule.change", {"room": "305"}, locale=locale
    )

    assert rendered["body"] == labelled


class _ServerFiveHoursEast(datetime):
    """A clock of a host whose own zone is five hours ahead of UTC."""

    @classmethod
    def fromtimestamp(cls, timestamp: float, tz: tzinfo | None = None) -> datetime:
        if tz is not None:
            return datetime.fromtimestamp(timestamp, tz)
        wall = datetime.fromtimestamp(timestamp, UTC) + timedelta(hours=5)
        return wall.replace(tzinfo=None)


@pytest.mark.parametrize("seconds", [1_778_409_000, 1_778_409_000.0])
def test_a_time_in_seconds_is_the_same_instant_on_any_host(
    monkeypatch: pytest.MonkeyPatch,
    seconds: float,
) -> None:
    monkeypatch.setattr(notification_templates.settings, "campus_timezone", "UTC")
    monkeypatch.setattr(notification_templates, "datetime", _ServerFiveHoursEast)

    rendered = notification_templates.render_notification_template(
        "events.new", {"starts_at": seconds}, locale="ru"
    )

    assert rendered is not None
    assert rendered["data"]["startsAt"] == "2026-05-10T10:30:00+00:00"
    assert rendered["data"]["startText"] == "10.05 · 10:30"


def test_a_time_in_seconds_outside_the_calendar_is_left_out() -> None:
    rendered = notification_templates.render_notification_template(
        "events.new", {"starts_at": 10**20}, locale="ru"
    )

    assert rendered is not None
    assert "startsAt" not in rendered["data"]


def test_a_date_marked_as_utc_is_read_like_a_plain_date(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(notification_templates.settings, "campus_timezone", "UTC")

    rendered = notification_templates.render_notification_template(
        "events.new", {"starts_at": "2026-05-10Z"}, locale="ru"
    )

    assert rendered is not None
    assert rendered["data"]["startsAt"] == "2026-05-10T00:00:00+00:00"


@pytest.mark.parametrize("key", ["schedule_id", "lesson_id"])
def test_a_changed_lesson_is_identified_by_the_key_it_came_with(key: str) -> None:
    rendered = notification_templates.render_notification_template(
        "schedule.change", {key: 41}, locale="en"
    )

    assert rendered is not None
    assert rendered["data"]["lessonId"] == "41"
    assert rendered["tag"] == "schedule-change:41"
