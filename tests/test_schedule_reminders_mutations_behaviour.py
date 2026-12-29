"""Behavioral tests for localized schedule reminder date and time formatting."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest

from app.core.config import settings
from app.services.notifications import schedule_reminders

OCCURRENCE_UTC = datetime(2026, 1, 5, 2, 5, 37, tzinfo=UTC)
EXPECTED_EN_START = "Jan 4 · 21:05"
EXPECTED_RU_START = "04.01 · 21:05"
EXPECTED_EN_BODY = f"Starts at: {EXPECTED_EN_START}\nLecture · room 101 · Prof. Ivanov"
EXPECTED_RU_BODY = f"Начало: {EXPECTED_RU_START}\nЛекция · ауд. 101 · Prof. Ivanov"
EXPECTED_BODY_TRANSLATIONS = {
    "en": EXPECTED_EN_BODY,
    "ru": EXPECTED_RU_BODY,
}


def _make_lesson() -> Any:
    return SimpleNamespace(
        id=uuid.uuid4(),
        group_id=uuid.uuid4(),
        group=None,
        subject="Algebra",
        lesson_type="lecture",
        room="101",
        teacher="Prof. Ivanov",
        start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
    )


@pytest.mark.parametrize(
    ("locale", "expected_start", "expected_body"),
    [
        (None, EXPECTED_EN_START, EXPECTED_EN_BODY),
        ("en", EXPECTED_EN_START, EXPECTED_EN_BODY),
        ("ru", EXPECTED_RU_START, EXPECTED_RU_BODY),
    ],
    ids=["default", "english", "russian"],
)
def test_reminder_message_formats_start_text_per_locale_without_template(
    monkeypatch: pytest.MonkeyPatch,
    locale: str | None,
    expected_start: str,
    expected_body: str,
) -> None:
    monkeypatch.setattr(settings, "campus_timezone", "America/New_York")
    monkeypatch.setattr(
        schedule_reminders,
        "render_notification_template",
        lambda *_args, **_kwargs: None,
    )

    (
        _title,
        body,
        _tag,
        data_payload,
        _title_translations,
        body_translations,
        _dedupe_key,
    ) = schedule_reminders.build_schedule_reminder_message(
        _make_lesson(),
        locale=locale,
        occurrence_at=OCCURRENCE_UTC,
    )

    assert body == expected_body
    assert data_payload["startText"] == expected_start
    assert body_translations == EXPECTED_BODY_TRANSLATIONS


@pytest.mark.parametrize(
    ("locale", "expected_date", "expected_start", "expected_body"),
    [
        (None, "Jan 4", EXPECTED_EN_START, EXPECTED_EN_BODY),
        ("en", "Jan 4", EXPECTED_EN_START, EXPECTED_EN_BODY),
        ("ru", "04.01", EXPECTED_RU_START, EXPECTED_RU_BODY),
    ],
    ids=["default", "english", "russian"],
)
def test_reminder_message_passes_localized_date_to_template_and_renders_it(
    monkeypatch: pytest.MonkeyPatch,
    locale: str | None,
    expected_date: str,
    expected_start: str,
    expected_body: str,
) -> None:
    monkeypatch.setattr(settings, "campus_timezone", "America/New_York")
    real_render = schedule_reminders.render_notification_template
    recorded: dict[str | None, dict[str, Any] | None] = {}

    def _record_render(
        notification_type: str | None,
        data: Mapping[str, Any] | None,
        *,
        locale: str | None = None,
    ) -> dict[str, Any] | None:
        recorded[locale] = dict(data) if data is not None else None
        return real_render(notification_type, data, locale=locale)

    monkeypatch.setattr(
        schedule_reminders,
        "render_notification_template",
        _record_render,
    )

    (
        _title,
        body,
        _tag,
        data_payload,
        _title_translations,
        body_translations,
        _dedupe_key,
    ) = schedule_reminders.build_schedule_reminder_message(
        _make_lesson(),
        locale=locale,
        occurrence_at=OCCURRENCE_UTC,
    )

    requested_payload = recorded[locale]
    english_payload = recorded["en"]
    russian_payload = recorded["ru"]
    assert requested_payload is not None
    assert english_payload is not None
    assert russian_payload is not None
    assert requested_payload["date"] == expected_date
    assert english_payload["date"] == "Jan 4"
    assert russian_payload["date"] == "04.01"
    assert body == expected_body
    assert data_payload["startText"] == expected_start
    assert body_translations == EXPECTED_BODY_TRANSLATIONS
