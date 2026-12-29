"""Behaviour tests for localized date formatting."""

from __future__ import annotations

from datetime import date

from app.core.localization.formatting import format_day_month


def test_format_day_month_uses_exact_english_month_abbreviations_for_all_twelve_months() -> (
    None
):
    expected = [
        "Jan 7",
        "Feb 7",
        "Mar 7",
        "Apr 7",
        "May 7",
        "Jun 7",
        "Jul 7",
        "Aug 7",
        "Sep 7",
        "Oct 7",
        "Nov 7",
        "Dec 7",
    ]

    actual = [
        format_day_month(date(2026, month, 7), locale="en") for month in range(1, 13)
    ]

    assert actual == expected
