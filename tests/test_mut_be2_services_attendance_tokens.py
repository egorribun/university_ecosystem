"""Behavioral tests for attendance token short codes and ticket TTL windows."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from app.services import attendance_tokens


def _make_attendance(
    *,
    event_id: uuid.UUID,
    user_id: uuid.UUID,
    badge_material: str,
) -> SimpleNamespace:
    return SimpleNamespace(
        event_id=event_id,
        user_id=user_id,
        qr_secret=badge_material,
        qr_hmac=attendance_tokens.compute_secret_hmac(badge_material),
    )


def test_short_code_matches_deterministic_crockford_vector_and_binds_inputs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    signing_material = "campus-attendance-signing-alpha"
    monkeypatch.setattr(
        attendance_tokens.settings,
        "attendance_token_secret",
        signing_material,
    )
    event_id = uuid.UUID("11111111-1111-4111-8111-111111111111")
    user_id = uuid.UUID("22222222-2222-4222-8222-222222222222")
    badge_material = "attendee-badge-material-alpha"
    attendance = _make_attendance(
        event_id=event_id,
        user_id=user_id,
        badge_material=badge_material,
    )

    code = attendance_tokens.issue_short_code(attendance)

    assert code == "BCQ9H-MA2G6"

    other_event = _make_attendance(
        event_id=uuid.UUID("33333333-3333-4333-8333-333333333333"),
        user_id=user_id,
        badge_material=badge_material,
    )
    other_user = _make_attendance(
        event_id=event_id,
        user_id=uuid.UUID("44444444-4444-4444-8444-444444444444"),
        badge_material=badge_material,
    )
    other_material = _make_attendance(
        event_id=event_id,
        user_id=user_id,
        badge_material="attendee-badge-material-beta",
    )
    assert attendance_tokens.issue_short_code(other_event) != code
    assert attendance_tokens.issue_short_code(other_user) != code
    assert attendance_tokens.issue_short_code(other_material) != code


def test_issue_ticket_honors_explicit_ttl_different_from_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    signing_material = "campus-attendance-signing-alpha"
    monkeypatch.setattr(
        attendance_tokens.settings,
        "attendance_token_secret",
        signing_material,
    )
    monkeypatch.setattr(
        attendance_tokens.settings,
        "attendance_token_ttl_seconds",
        300,
    )
    attendance = _make_attendance(
        event_id=uuid.UUID("11111111-1111-4111-8111-111111111111"),
        user_id=uuid.UUID("22222222-2222-4222-8222-222222222222"),
        badge_material="attendee-badge-material-alpha",
    )
    moment = datetime(2026, 12, 7, 10, 2, 30, tzinfo=UTC)

    ticket = attendance_tokens.issue_ticket(attendance, now=moment, ttl_seconds=120)

    expected_refresh_at = datetime(2026, 12, 7, 10, 4, 0, tzinfo=UTC)
    assert ticket.refresh_at == expected_refresh_at
    payload = attendance_tokens.verify_token(ticket.token, attendance, now=moment)
    assert payload.expires_at == int(expected_refresh_at.timestamp())
    assert ticket.short_code == "BCQ9H-MA2G6"
