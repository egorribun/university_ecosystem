import base64
import hashlib
import hmac
import json
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from app.services import attendance_tokens
from tests.helpers.issued_token import read_issued_token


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
    payload = read_issued_token(ticket.token, attendance)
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
