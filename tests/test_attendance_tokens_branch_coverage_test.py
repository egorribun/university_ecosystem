import binascii
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.services import attendance_tokens
from app.services.attendance_tokens import (
    AttendanceTokenInvalid,
    verify_token,
)


def test_verify_token_invalid_structure():
    attendance = MagicMock()
    with pytest.raises(AttendanceTokenInvalid, match="Token structure is invalid"):
        verify_token("invalid_token_no_dot", attendance)


@patch("app.services.attendance_tokens._b64decode")
def test_verify_token_invalid_payload_encoding(mock_b64decode):
    attendance = MagicMock()
    mock_b64decode.side_effect = binascii.Error("invalid base64")
    with pytest.raises(
        AttendanceTokenInvalid, match="Token payload encoding is invalid"
    ):
        verify_token("invalid_base64***.signature", attendance)


@patch("app.services.attendance_tokens._b64encode")
@patch("app.services.attendance_tokens._b64decode")
def test_verify_token_invalid_signature_encoding(mock_b64decode, mock_b64encode):
    attendance = MagicMock()

    # Let the payload pass decode
    def side_effect(val):
        if val == "payload":
            return b"payload"
        if val == "invalid_sig***":
            raise binascii.Error("Invalid sig")
        return b""

    mock_b64decode.side_effect = side_effect
    mock_b64encode.return_value = "payload"

    with pytest.raises(
        AttendanceTokenInvalid, match="Token signature encoding is invalid"
    ):
        verify_token("payload.invalid_sig***", attendance)


@patch("app.services.attendance_tokens.hmac.compare_digest", return_value=True)
@patch("app.services.attendance_tokens._b64decode")
@patch("app.services.attendance_tokens._b64encode")
def test_verify_token_invalid_payload_json(mock_encode, mock_decode, mock_compare):
    attendance = MagicMock()
    # Let decoding pass, but json decode fail
    mock_decode.side_effect = lambda x: b"payload" if x == "payload" else b"sig"
    mock_encode.side_effect = lambda x: "payload" if x == b"payload" else "sig"

    with pytest.raises(AttendanceTokenInvalid, match="Token payload is invalid"):
        verify_token("payload.sig", attendance)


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
