"""Behavioral tests for SVG sanitization error reporting."""

from __future__ import annotations

import pytest

from app.utils.images import sanitize_svg


def test_sanitize_svg_reports_exact_value_error_message_for_invalid_xml() -> None:
    with pytest.raises(ValueError) as exc_info:
        sanitize_svg(b"<svg><unclosed>")

    assert str(exc_info.value) == "Invalid or malicious SVG data"
