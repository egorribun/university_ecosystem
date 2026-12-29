"""Behavioral tests for plain-text angle handling in notification core helpers."""

from __future__ import annotations

import pytest

from app.services.notifications import core


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("Use <name> for the room", "Use <name> for the room"),
        ("<b>a <x and y> b</b>", "a <x and y> b"),
    ],
)
def test_plain_text_preserves_non_tag_angle_brackets(raw: str, expected: str) -> None:
    assert core._plain_text(raw) == expected


def test_plain_text_separates_adjacent_tags_with_a_single_space() -> None:
    assert core._plain_text("<p>Hello</p><p>world</p>") == "Hello world"


def test_plain_text_decodes_escaped_tags_without_stripping_them() -> None:
    assert core._plain_text("Use &lt;b&gt;bold&lt;/b&gt;") == "Use <b>bold</b>"


def test_plain_text_strips_unknown_tag_with_active_attribute() -> None:
    assert core._plain_text("<custom onclick=x>Notice") == "Notice"


def test_plain_text_accepts_non_string_value() -> None:
    assert core._plain_text(42) == "42"
