from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import secrets
import string
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from app.core.config import settings


class AttendanceTokenError(Exception):
    """Base error for attendance token failures."""


class AttendanceTokenInvalid(AttendanceTokenError):
    """Raised when the token payload or signature is invalid."""


class AttendanceTokenExpired(AttendanceTokenError):
    """Raised when the token has expired."""


TOKEN_PURPOSE = "event_attendance"  # nosec B105  # noqa: S105
SHORT_CODE_PURPOSE = "event_attendance_short_code:v1"
SHORT_CODE_LENGTH = 10
# Crockford base32: digits plus Latin capitals without I, L, O and U.
_SHORT_CODE_ALPHABET = string.digits + "".join(
    letter for letter in string.ascii_uppercase if letter not in "ILOU"
)


def _server_secret() -> bytes:
    secret = settings.attendance_token_secret or settings.secret_key
    normalized = secret.strip()
    if not normalized:
        raise AttendanceTokenError("Attendance token secret is not configured")
    return normalized.encode()


def _b64encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64decode(value: str) -> bytes:
    padding = "=" * (-len(value) % 4)
    return base64.urlsafe_b64decode(value + padding)


def generate_secret() -> str:
    return secrets.token_urlsafe()


def compute_secret_hmac(secret: str) -> str:
    digest = hmac.new(_server_secret(), secret.encode(), hashlib.sha256).digest()
    return _b64encode(digest)


def secret_material_updates(attendance: Any) -> dict[str, str]:
    """Compute repairs without mutating an ORM row or immutable repository DTO."""
    secret = getattr(attendance, "qr_secret", None)
    hmac_value = getattr(attendance, "qr_hmac", None)
    if secret and hmac_value:
        expected = compute_secret_hmac(secret)
        if secrets.compare_digest(expected, hmac_value):
            return {}
    new_secret = secret or generate_secret()
    return {"qr_secret": new_secret, "qr_hmac": compute_secret_hmac(new_secret)}


def ensure_secret_material(attendance: Any) -> bool:
    """Repair a mutable attendance ORM row; DTO callers persist explicit updates."""
    updates = secret_material_updates(attendance)
    for field, value in updates.items():
        setattr(attendance, field, value)
    return bool(updates)


@dataclass(slots=True)
class AttendanceTokenPayload:
    purpose: str
    event_id: uuid.UUID | int
    user_id: uuid.UUID | int
    secret: str
    issued_at: int
    expires_at: int

    def encode(self) -> bytes:
        payload = {
            "sub": self.purpose,
            "eid": str(self.event_id),
            "uid": str(self.user_id),
            "sec": self.secret,
            "iat": self.issued_at,
            "exp": self.expires_at,
        }
        return json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()

    @classmethod
    def decode(cls, data: bytes) -> AttendanceTokenPayload:
        payload = json.loads(data.decode())
        return cls(
            purpose=payload["sub"],
            event_id=uuid.UUID(payload["eid"]),
            user_id=uuid.UUID(payload["uid"]),
            secret=str(payload["sec"]),
            issued_at=int(payload["iat"]),
            expires_at=int(payload["exp"]),
        )


def issue_token(
    attendance: Any, *, now: datetime | None = None, ttl_seconds: int | None = None
) -> str:
    secret = _attendance_secret(attendance)
    issued_at, expires_at = _token_window(now, ttl_seconds)
    return _signed_token(attendance, secret, issued_at, expires_at)


def _signed_token(attendance: Any, secret: str, issued_at: int, expires_at: int) -> str:
    payload = AttendanceTokenPayload(
        purpose=TOKEN_PURPOSE,
        event_id=attendance.event_id,
        user_id=attendance.user_id,
        secret=secret,
        issued_at=issued_at,
        expires_at=expires_at,
    )
    payload_bytes = payload.encode()
    signature = hmac.new(_server_secret(), payload_bytes, hashlib.sha256).digest()
    return f"{_b64encode(payload_bytes)}.{_b64encode(signature)}"


def _attendance_secret(attendance: Any) -> str:
    secret = getattr(attendance, "qr_secret", None)
    if not isinstance(secret, str) or not secret:
        raise AttendanceTokenError("Attendance record is missing QR secret material")
    return secret


def _token_window(now: datetime | None, ttl_seconds: int | None) -> tuple[int, int]:
    """Return the quantised ``(issued_at, expires_at)`` window of ``now``."""
    ttl = ttl_seconds or settings.attendance_token_ttl_seconds
    if ttl <= 0:
        raise AttendanceTokenError("Attendance token TTL must be positive")
    moment_seconds = int(now.timestamp() if now else time.time())
    issued_at = moment_seconds - (moment_seconds % ttl)
    return issued_at, issued_at + ttl


def issue_short_code(attendance: Any) -> str:
    """Derive the registration's manual-entry check-in code.

    The code is an HMAC of the registration identity and its active QR secret
    under the server key, so it cannot be guessed or derived from another
    registration, needs no extra storage, and changes whenever the secret is
    replaced. Crockford base32 avoids the easily confused I, L, O and U.
    """
    secret = _attendance_secret(attendance)
    message = "\x1f".join(
        (
            SHORT_CODE_PURPOSE,
            str(attendance.event_id),
            str(attendance.user_id),
            secret,
        )
    ).encode()
    digest = hmac.new(_server_secret(), message, hashlib.sha256).digest()
    bits = SHORT_CODE_LENGTH * 5
    value = int.from_bytes(digest[:8], "big") >> (64 - bits)
    code = "".join(
        _SHORT_CODE_ALPHABET[(value >> shift) & 0x1F]
        for shift in range(bits - 5, -1, -5)
    )
    half = SHORT_CODE_LENGTH // 2
    return f"{code[:half]}-{code[half:]}"


@dataclass(frozen=True, slots=True)
class AttendanceTicket:
    """What the attendee shows at check-in: a rotating QR token and a stable code."""

    token: str
    short_code: str
    refresh_at: datetime


def issue_ticket(
    attendance: Any, *, now: datetime | None = None, ttl_seconds: int | None = None
) -> AttendanceTicket:
    """Issue the current QR token with the moment the next one replaces it."""
    secret = _attendance_secret(attendance)
    issued_at, expires_at = _token_window(now, ttl_seconds)
    return AttendanceTicket(
        token=_signed_token(attendance, secret, issued_at, expires_at),
        short_code=issue_short_code(attendance),
        refresh_at=datetime.fromtimestamp(expires_at, UTC),
    )


def verify_token(
    token: str,
    attendance: Any,
    *,
    now: datetime | None = None,
) -> AttendanceTokenPayload:
    try:
        payload_b64, signature_b64 = token.split(".", 1)
    except ValueError as exc:
        raise AttendanceTokenInvalid("Token structure is invalid") from exc
    try:
        payload_bytes = _b64decode(payload_b64)
    except (ValueError, binascii.Error) as exc:
        raise AttendanceTokenInvalid("Token payload encoding is invalid") from exc
    if _b64encode(payload_bytes) != payload_b64:
        raise AttendanceTokenInvalid("Token payload encoding is non-canonical")
    expected_signature = hmac.new(
        _server_secret(), payload_bytes, hashlib.sha256
    ).digest()
    try:
        provided_signature = _b64decode(signature_b64)
    except (ValueError, binascii.Error) as exc:
        raise AttendanceTokenInvalid("Token signature encoding is invalid") from exc
    if _b64encode(provided_signature) != signature_b64:
        raise AttendanceTokenInvalid("Token signature encoding is non-canonical")
    if not hmac.compare_digest(expected_signature, provided_signature):
        raise AttendanceTokenInvalid("Token signature mismatch")
    try:
        payload = AttendanceTokenPayload.decode(payload_bytes)
    except (KeyError, ValueError, json.JSONDecodeError) as exc:
        raise AttendanceTokenInvalid("Token payload is invalid") from exc
    if payload.purpose != TOKEN_PURPOSE:
        raise AttendanceTokenInvalid("Token purpose mismatch")
    if str(payload.event_id) != str(attendance.event_id):
        raise AttendanceTokenInvalid("Token event mismatch")
    if str(payload.user_id) != str(attendance.user_id):
        raise AttendanceTokenInvalid("Token user mismatch")
    expected_hmac = getattr(attendance, "qr_hmac", None)
    if not expected_hmac:
        raise AttendanceTokenInvalid("Attendance record missing secret signature")
    calculated = compute_secret_hmac(payload.secret)
    if not hmac.compare_digest(calculated, expected_hmac):
        raise AttendanceTokenInvalid("Token secret is not active")
    # Grace-window explanation.
    # Tokens are issued on quantised TTL boundaries so that all clients
    # scanning the same QR code within one TTL window receive an identical
    # token string (enabling server-side caching / deduplication).  However,
    # this means a token generated at the very end of a window expires
    # moments later from the verifier's perspective.  To avoid false
    # "expired" rejections for tokens scanned just as a window rolls over,
    # verify_token accepts the token for an additional grace period equal to
    # the full TTL (i.e. up to 2× TTL from issued_at).  This is intentional
    # and documented — callers must NOT shorten the grace window without
    # revisiting the QR-refresh rate on the client side.
    ttl_window = max(1, payload.expires_at - payload.issued_at)
    valid_until = payload.expires_at + ttl_window
    seconds = now.timestamp() if now else time.time()
    if seconds >= valid_until:
        raise AttendanceTokenExpired("Token has expired")
    return payload


__all__ = [
    "SHORT_CODE_LENGTH",
    "SHORT_CODE_PURPOSE",
    "TOKEN_PURPOSE",
    "AttendanceTicket",
    "AttendanceTokenError",
    "AttendanceTokenExpired",
    "AttendanceTokenInvalid",
    "AttendanceTokenPayload",
    "compute_secret_hmac",
    "ensure_secret_material",
    "generate_secret",
    "issue_short_code",
    "issue_ticket",
    "issue_token",
    "secret_material_updates",
    "verify_token",
]
