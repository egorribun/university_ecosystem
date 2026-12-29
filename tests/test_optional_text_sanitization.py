"""Tests verifying optional-text sanitization strips control characters."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from app.schemas.events import EventCreate, EventUpdate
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


def test_event_title_en_strips_control_chars() -> None:
    starts_at = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    ends_at = datetime(2026, 1, 1, 11, 0, tzinfo=UTC)

    created = EventCreate(
        title="Event",
        starts_at=starts_at,
        ends_at=ends_at,
        title_en="Hi\x00A\x07B\x1fC",
    )
    assert created.title_en == "HiABC"

    cleared = EventCreate(
        title="Event",
        starts_at=starts_at,
        ends_at=ends_at,
        title_en="\x00\x07",
    )
    assert cleared.title_en is None

    updated = EventUpdate(title_en="Hi\x00A\x07B\x1fC")
    assert updated.title_en == "HiABC"

    updated_cleared = EventUpdate(title_en="\x00\x07")
    assert updated_cleared.title_en is None


def test_story_title_en_strips_control_chars() -> None:
    created = StoryCreate(
        title="Story",
        short_text="Summary",
        title_en="Hi\x00A\x07B\x1fC",
    )
    assert created.title_en == "HiABC"

    cleared = StoryCreate(
        title="Story",
        short_text="Summary",
        title_en="\x00\x07",
    )
    assert cleared.title_en is None

    updated = StoryUpdate(title_en="Hi\x00A\x07B\x1fC")
    assert updated.title_en == "HiABC"

    updated_cleared = StoryUpdate(title_en="\x00\x07")
    assert updated_cleared.title_en is None
