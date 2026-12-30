import datetime
import uuid
from dataclasses import dataclass

import pytest

from app.core.config import settings
from app.services.attendance_tokens import (
    TOKEN_PURPOSE,
    AttendanceTokenError,
    AttendanceTokenPayload,
    compute_secret_hmac,
    generate_secret,
    issue_token,
    secret_material_updates,
)
from tests.helpers.issued_token import read_issued_token


@dataclass
class DummyAttendance:
    event_id: uuid.UUID
    user_id: uuid.UUID
    qr_secret: str | None = None
    qr_hmac: str | None = None


def _seed_secret_material(attendance: DummyAttendance) -> None:
    for field, value in secret_material_updates(attendance).items():
        setattr(attendance, field, value)


@pytest.fixture
def sample_attendance():
    return DummyAttendance(
        event_id=uuid.UUID("d03e5d4f-2ebb-48b7-baf6-a2c9676ffc5e"),
        user_id=uuid.UUID("53596bea-03c9-4dc0-a92d-a3960744b14d"),
    )


@pytest.fixture
def fixed_now():
    return datetime.datetime(2026, 1, 1, 12, 0, 15, tzinfo=datetime.UTC)


def test_server_secret_missing_config(monkeypatch):
    monkeypatch.setattr(settings, "attendance_token_secret", "")
    monkeypatch.setattr(settings, "secret_key", "")
    with pytest.raises(
        AttendanceTokenError, match="Attendance token secret is not configured"
    ):
        compute_secret_hmac("some_secret")


def test_generate_secret():
    secret = generate_secret()
    assert isinstance(secret, str)
    assert len(secret) > 0


def test_issue_token_validation(sample_attendance, fixed_now, monkeypatch):
    # Missing QR secret
    with pytest.raises(
        AttendanceTokenError, match="Attendance record is missing QR secret material"
    ):
        issue_token(sample_attendance, now=fixed_now)

    _seed_secret_material(sample_attendance)

    # Positive TTL validation with negative value
    with pytest.raises(
        AttendanceTokenError, match="Attendance token TTL must be positive"
    ):
        issue_token(sample_attendance, now=fixed_now, ttl_seconds=-5)

    # Positive TTL validation with default TTL mocked to 0
    monkeypatch.setattr(settings, "attendance_token_ttl_seconds", 0)
    with pytest.raises(
        AttendanceTokenError, match="Attendance token TTL must be positive"
    ):
        issue_token(sample_attendance, now=fixed_now, ttl_seconds=None)


def test_issued_token_names_the_registration(sample_attendance, fixed_now):
    _seed_secret_material(sample_attendance)
    token = issue_token(sample_attendance, now=fixed_now, ttl_seconds=300)

    payload = read_issued_token(token, sample_attendance)
    assert payload.purpose == TOKEN_PURPOSE
    assert payload.event_id == sample_attendance.event_id
    assert payload.user_id == sample_attendance.user_id
    assert payload.secret == sample_attendance.qr_secret
    # The quantised window of 12:00:15 with a lifetime of 300 seconds.
    assert (payload.issued_at, payload.expires_at) == (1767268800, 1767269100)


def test_server_secret_rejects_whitespace_and_falls_back_to_secret_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "attendance_token_secret", "   ")
    monkeypatch.setattr(settings, "secret_key", "  \t  ")
    with pytest.raises(AttendanceTokenError) as exc_info:
        compute_secret_hmac("badge-material")
    assert str(exc_info.value) == "Attendance token secret is not configured"

    monkeypatch.setattr(settings, "attendance_token_secret", "")
    monkeypatch.setattr(settings, "secret_key", "fallback-signing-key")
    digest_via_fallback = compute_secret_hmac("badge-material")

    monkeypatch.setattr(settings, "attendance_token_secret", "fallback-signing-key")
    monkeypatch.setattr(settings, "secret_key", "unused-other-key")
    assert compute_secret_hmac("badge-material") == digest_via_fallback


def test_payload_encode_outputs_sorted_compact_json_bytes() -> None:
    badge_value = "badge-alpha"
    payload = AttendanceTokenPayload(
        purpose=TOKEN_PURPOSE,
        event_id=uuid.UUID("d03e5d4f-2ebb-48b7-baf6-a2c9676ffc5e"),
        user_id=uuid.UUID("53596bea-03c9-4dc0-a92d-a3960744b14d"),
        secret=badge_value,
        issued_at=100,
        expires_at=400,
    )
    assert payload.encode() == (
        b'{"eid":"d03e5d4f-2ebb-48b7-baf6-a2c9676ffc5e",'
        b'"exp":400,"iat":100,"sec":"badge-alpha",'
        b'"sub":"event_attendance",'
        b'"uid":"53596bea-03c9-4dc0-a92d-a3960744b14d"}'
    )
