"""Behaviour checks for Playwright evidence bounds and status line matching."""

from __future__ import annotations

from scripts import live_stand_playwright_evidence as evidence


def test_new_chat_diagnostic_accepts_exact_upper_bounds_for_status_and_results() -> (
    None
):
    payload: dict[str, object] = {
        "schema": 5,
        "scenario": "new-chat-search",
        "project": "desktop",
        "attempt": 0,
        "dialogs": 0,
        "searchKept": None,
        "options": 0,
        "matching": 0,
        "alerts": 0,
        "statuses": 0,
        "searches": [{"status": 599, "results": 32}],
        "identity": [{"status": 599, "afterDialog": True}],
    }

    assert evidence._validated_new_chat_diagnostic(payload) == payload


def test_http_status_line_regex_rejects_removed_admin_notifications_queue_check() -> (
    None
):
    line = (
        "UE_LIVE_HTTP_STATUS_V1 project=desktop "
        "check=admin-notifications-queue status=200"
    )

    assert evidence._PLAYWRIGHT_HTTP_STATUS_LINE.fullmatch(line) is None
