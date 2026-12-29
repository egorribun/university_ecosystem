from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .core import normalize_locale
from .dictionary import TRANSLATIONS

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import date

_LESSON_TYPE_TRANSLATIONS: Mapping[str, str] = {
    "lecture": "schedule.lesson.type.lecture",
    "practice": "schedule.lesson.type.practice",
    "lab": "schedule.lesson.type.lab",
    "seminar": "schedule.lesson.type.seminar",
    "consultation": "schedule.lesson.type.consultation",
    "project": "schedule.lesson.type.project",
}

_LESSON_TYPE_ALIASES: Mapping[str, str] = {
    "лекция": "lecture",
    "лк": "lecture",
    "лекцияонлайн": "lecture",
    "lecture": "lecture",
    "пз": "practice",
    "практика": "practice",
    "практическоезанятие": "practice",
    "practicalclass": "practice",
    "семинар": "seminar",
    "семинарское": "seminar",
    "семинарскоезанятие": "seminar",
    "лз": "lab",
    "лр": "lab",
    "лаб": "lab",
    "лабораторная": "lab",
    "лабораторнаяработа": "lab",
    "labwork": "lab",
    "консультация": "consultation",
    "consultation": "consultation",
    "project": "project",
    "проектнаядеятельность": "project",
    "проектнаяработа": "project",
    "projectwork": "project",
}


# strftime("%b") follows the process locale, so the English names are written out.
_ENGLISH_MONTHS = (
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
)


def format_day_month(value: date, *, locale: str | None = None) -> str:
    """A day of the year as a reader of the locale writes it: "05.03" or "Mar 5"."""

    if normalize_locale(locale) == "en":
        return f"{_ENGLISH_MONTHS[value.month - 1]} {value.day}"
    return value.strftime("%d.%m")


def translate(
    translation_key: str | None = None,
    /,
    *,
    locale: str | None = None,
    request: Any = None,
    user: Any = None,
    default: str | None = None,
    **kwargs: Any,
) -> str:
    # Keep ``translate(key=...)`` as a legacy translation-key form while allowing
    # ``key`` to remain an interpolation variable when the key is positional.
    if translation_key is None:
        translation_key = kwargs.pop("key", None)
        if translation_key is None:
            raise TypeError("A translation key is required")

    from .core import DEFAULT_LOCALE, resolve_locale

    resolved = resolve_locale(locale=locale, request=request, user=user)
    entry = TRANSLATIONS.get(translation_key)

    text: str | None = None
    if entry:
        for candidate in (resolved, DEFAULT_LOCALE):
            value = entry.get(candidate)
            if value:
                text = value
                break
        if text is None:
            text = next((value for value in entry.values() if value), None)

    if text is None:
        text = default if default is not None else translation_key

    if kwargs and isinstance(text, str):
        try:
            return text.format(**kwargs)
        except KeyError:
            return text
    return text


def translate_lesson_type(
    lesson_type: str | None, *, locale: str | None = None
) -> str | None:
    if lesson_type is None:
        return None

    raw_value = str(lesson_type).strip()
    if not raw_value:
        return raw_value

    normalized = "".join(ch for ch in raw_value.lower() if ch.isalnum())
    canonical = _LESSON_TYPE_ALIASES.get(normalized)
    if canonical is None and normalized in _LESSON_TYPE_TRANSLATIONS:
        canonical = normalized
    if canonical:
        translation_key = _LESSON_TYPE_TRANSLATIONS[canonical]
        return translate(translation_key, locale=locale)

    return raw_value
