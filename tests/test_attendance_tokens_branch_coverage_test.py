import base64
import binascii
import hashlib
import hmac
import json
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


_EVENT_ID = uuid.UUID("11111111-1111-4111-8111-111111111111")
_USER_ID = uuid.UUID("22222222-2222-4222-8222-222222222222")
_MATERIAL = "attendee-badge-material-alpha"
_MOMENT = datetime(2026, 12, 7, 10, 2, 30, tzinfo=UTC)


@pytest.fixture
def signing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        attendance_tokens.settings,
        "attendance_token_secret",
        "campus-attendance-signing-alpha",
    )
    monkeypatch.setattr(attendance_tokens.settings, "attendance_token_ttl_seconds", 300)


def _signed(payload_bytes: bytes) -> str:
    """A token over ``payload_bytes`` that carries a genuine server signature."""
    signature = hmac.new(
        b"campus-attendance-signing-alpha", payload_bytes, hashlib.sha256
    ).digest()
    return ".".join(
        base64.urlsafe_b64encode(part).rstrip(b"=").decode()
        for part in (payload_bytes, signature)
    )


def _payload_bytes(**changes: object) -> bytes:
    fields = {
        "eid": str(_EVENT_ID),
        "exp": 1796637900,
        "iat": 1796637600,
        "sec": _MATERIAL,
        "sub": "event_attendance",
        "uid": str(_USER_ID),
    }
    return json.dumps(fields | changes, separators=(",", ":")).encode()


def _row(**changes: object) -> SimpleNamespace:
    row = _make_attendance(
        event_id=_EVENT_ID, user_id=_USER_ID, badge_material=_MATERIAL
    )
    vars(row).update(changes)
    return row


def test_token_carries_a_compact_payload_with_sorted_keys(signing) -> None:
    token = attendance_tokens.issue_token(_row(), now=_MOMENT)

    assert token == _signed(_payload_bytes())


def _without(row: SimpleNamespace, name: str) -> SimpleNamespace:
    delattr(row, name)
    return row


@pytest.mark.parametrize(
    ("token_of", "row_of", "message"),
    [
        (lambda good: "nodot", _row, "Token structure is invalid"),
        (lambda good: "a.b", _row, "Token payload encoding is invalid"),
        (
            lambda good: good.split(".")[0] + ".a",
            _row,
            "Token signature encoding is invalid",
        ),
        (
            lambda good: good.split(".")[0] + "." + "A" * 43,
            _row,
            "Token signature mismatch",
        ),
        # "X" is a legal digit of the encoding and must not be stripped as padding.
        (lambda good: "AAAX.AAAX", _row, "Token signature mismatch"),
        # "AB" and "AA" decode to the same byte; only "AA" is the canonical form.
        (lambda good: "AB.AA", _row, "Token payload encoding is non-canonical"),
        (
            lambda good: good.split(".")[0] + ".AB",
            _row,
            "Token signature encoding is non-canonical",
        ),
        (lambda good: _signed(b"{}"), _row, "Token payload is invalid"),
        (
            lambda good: _signed(_payload_bytes(sub="password_reset")),
            _row,
            "Token purpose mismatch",
        ),
        (lambda good: good, lambda: _row(event_id=_USER_ID), "Token event mismatch"),
        (lambda good: good, lambda: _row(user_id=_EVENT_ID), "Token user mismatch"),
        (
            lambda good: good,
            lambda: _row(qr_hmac=None),
            "Attendance record missing secret signature",
        ),
        (
            lambda good: good,
            lambda: _without(_row(), "qr_hmac"),
            "Attendance record missing secret signature",
        ),
        (
            lambda good: good,
            lambda: _row(qr_hmac=attendance_tokens.compute_secret_hmac("replaced")),
            "Token secret is not active",
        ),
    ],
)
def test_refused_token_names_what_is_wrong(signing, token_of, row_of, message) -> None:
    token = token_of(attendance_tokens.issue_token(_row(), now=_MOMENT))

    with pytest.raises(AttendanceTokenInvalid) as caught:
        verify_token(token, row_of(), now=_MOMENT)

    assert str(caught.value) == message


@pytest.mark.parametrize("ttl", [0, -1])
def test_token_lifetime_must_be_positive(signing, monkeypatch, ttl) -> None:
    monkeypatch.setattr(attendance_tokens.settings, "attendance_token_ttl_seconds", 0)

    with pytest.raises(attendance_tokens.AttendanceTokenError) as caught:
        attendance_tokens.issue_token(_row(), now=_MOMENT, ttl_seconds=ttl)

    assert str(caught.value) == "Attendance token TTL must be positive"


def test_generated_secret_carries_32_random_bytes() -> None:
    secret = attendance_tokens.generate_secret()

    assert len(secret) == 43
    assert secret != attendance_tokens.generate_secret()


@pytest.mark.parametrize(
    "row",
    [
        SimpleNamespace(),
        SimpleNamespace(qr_secret=None, qr_hmac=None),
        SimpleNamespace(qr_secret=None, qr_hmac="left-over"),
    ],
    ids=["no-columns", "empty", "signature-only"],
)
def test_row_without_a_secret_gets_new_material(signing, row) -> None:
    updates = attendance_tokens.secret_material_updates(row)

    assert len(updates["qr_secret"]) == 43
    assert updates["qr_hmac"] == attendance_tokens.compute_secret_hmac(
        updates["qr_secret"]
    )


@pytest.mark.parametrize("stored", [None, "", "stale"])
def test_secret_with_a_missing_or_stale_signature_is_signed_again(
    signing, stored
) -> None:
    row = SimpleNamespace(qr_secret=_MATERIAL, qr_hmac=stored)

    assert attendance_tokens.secret_material_updates(row) == {
        "qr_secret": _MATERIAL,
        "qr_hmac": attendance_tokens.compute_secret_hmac(_MATERIAL),
    }


def test_blank_server_secret_is_reported_as_missing_configuration(monkeypatch) -> None:
    monkeypatch.setattr(attendance_tokens.settings, "attendance_token_secret", "   ")

    with pytest.raises(attendance_tokens.AttendanceTokenError) as caught:
        attendance_tokens.compute_secret_hmac(_MATERIAL)

    assert str(caught.value) == "Attendance token secret is not configured"
