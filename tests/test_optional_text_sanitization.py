"""Tests verifying optional-text sanitization strips control characters."""

from __future__ import annotations

import pytest

from app.schemas.events import EventUpdate
from app.schemas.news import NewsCreate, NewsUpdate
from app.schemas.stories import StoryCreate, StoryUpdate
from app.utils.sanitization import sanitize_optional_text


class _Printed:
    def __init__(self, text: str) -> None:
        self._text = text

    def __str__(self) -> str:
        return self._text


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("Hi\x00There", "HiThere"),
        ("\x00", None),
        ("A\x07\x08\x0b\x0c\x1f\x7fB", "AB"),
        ("line1\nline2\ttabbed", "line1\nline2\ttabbed"),
        (" \x00\x07 ", None),
        (b"Hi\x00There", "HiThere"),
        (b"\x00\x07", None),
        (bytearray(b"A\x07B"), "AB"),
        (_Printed("A\x00B"), "AB"),
    ],
    ids=[
        "nul-inside",
        "nul-only",
        "c0-and-del",
        "newlines-and-tabs",
        "whitespace-and-controls",
        "bytes-nul",
        "bytes-controls-only",
        "bytearray-control",
        "object-nul",
    ],
)
def test_optional_text_strips_control_chars_and_keeps_newlines_and_tabs(
    value: object, expected: str | None
) -> None:
    assert sanitize_optional_text(value) == expected


def test_news_title_en_strips_control_chars() -> None:
    created = NewsCreate(
        title="Headline",
        content="Body",
        title_en="Hi\x00There",
    )
    assert created.title_en == "HiThere"

    cleared = NewsCreate(
        title="Headline",
        content="Body",
        title_en="\x00",
    )
    assert cleared.title_en is None

    updated = NewsUpdate(title_en="A\x07B")
    assert updated.title_en == "AB"

    preserved = NewsUpdate(title_en="line1\nline2\ttabbed")
    assert preserved.title_en == "line1\nline2\ttabbed"


@pytest.mark.parametrize(
    ("model_cls", "base_fields"),
    [
        (StoryCreate, {"title": "Заголовок", "short_text": "Текст"}),
        (StoryUpdate, {}),
        (EventUpdate, {}),
    ],
    ids=["story-create", "story-update", "event-update"],
)
def test_optional_title_en_sanitizes_control_chars_and_blank_text(
    model_cls: type[StoryCreate | StoryUpdate | EventUpdate],
    base_fields: dict[str, object],
) -> None:
    cleaned = model_cls.model_validate({**base_fields, "title_en": "\x00Hello\x07"})
    assert cleaned.title_en == "Hello"

    blank = model_cls.model_validate({**base_fields, "title_en": "   "})
    assert blank.title_en is None
