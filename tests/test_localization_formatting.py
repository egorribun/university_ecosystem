"""Pure-function tests for app/core/localization/formatting.py.

No DB, no async. Exercises translate (fallback chain + .format) and
translate_lesson_type (alias/canonical/unknown/None/empty). Translation values asserted are read verbatim from
app/core/localization/dictionary.py.
"""

from __future__ import annotations

import pytest

from app.core.localization.formatting import translate, translate_lesson_type


# ── translate ─────────────────────────────────────────────────────────────────
def test_translate_resolved_locale_ru() -> None:
    assert translate("schedule.lesson.type.lecture", locale="ru") == "Лекция"


def test_translate_falls_back_to_default_locale() -> None:
    # "de" is unsupported -> resolve_locale normalizes to "en"
    assert translate("schedule.lesson.type.lecture", locale="de") == "Lecture"


def test_translate_missing_key_returns_default() -> None:
    assert translate("no.such.localization.key", default="FALLBACK") == "FALLBACK"


def test_translate_missing_key_no_default_returns_key() -> None:
    assert translate("no.such.localization.key") == "no.such.localization.key"


def test_translate_format_interpolation() -> None:
    out = translate("errors.already_exists", locale="en", identifier="X42")
    assert out == "Record already exists: X42"


def test_translate_format_missing_kwarg_returns_unformatted() -> None:
    # kwargs present but missing the {identifier} placeholder -> KeyError swallowed
    out = translate("errors.already_exists", locale="en", wrong_kwarg="z")
    assert out == "Record already exists: {identifier}"


def test_translate_no_kwargs_returns_text_unchanged() -> None:
    assert translate("notifications.default_title", locale="en") == "Notification"


# ── translate_lesson_type ─────────────────────────────────────────────────────
def test_translate_lesson_type_none() -> None:
    assert translate_lesson_type(None) is None


def test_translate_lesson_type_empty_returns_empty() -> None:
    assert translate_lesson_type("   ") == ""  # stripped to "" then returned


def test_translate_lesson_type_ru_alias() -> None:
    assert translate_lesson_type("Лекция", locale="ru") == "Лекция"
    assert translate_lesson_type("лк", locale="en") == "Lecture"


def test_translate_lesson_type_canonical_english() -> None:
    assert translate_lesson_type("practice", locale="en") == "Practical class"


def test_translate_lesson_type_canonical_via_translations_fallback() -> None:
    # "lab" is a TRANSLATIONS key but NOT an _LESSON_TYPE_ALIASES key
    # -> exercises the canonical-resolved-from-translations branch
    assert translate_lesson_type("lab", locale="en") == "Lab work"


def test_translate_lesson_type_unknown_returns_raw() -> None:
    assert translate_lesson_type("Physics 101", locale="en") == "Physics 101"


def test_translate_project_lesson_type_matches_public_schedule_labels() -> None:
    assert translate_lesson_type("project", locale="en") == "Project work"
    assert translate_lesson_type("project", locale="ru") == "Проектная работа"


@pytest.mark.parametrize(
    ("raw_label", "target_locale", "expected"),
    [
        ("Practical class", "ru", "Практическое занятие"),
        ("practical class", "ru", "Практическое занятие"),
        ("Lab work", "ru", "Лабораторная работа"),
        ("LAB WORK", "ru", "Лабораторная работа"),
        ("Проектная работа", "en", "Project work"),
        ("проектная работа", "en", "Project work"),
    ],
)
def test_translate_lesson_type_round_trips_dictionary_labels(
    raw_label: str, target_locale: str, expected: str
) -> None:
    assert translate_lesson_type(raw_label, locale=target_locale) == expected
