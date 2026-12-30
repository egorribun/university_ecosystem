"""Keyed references that let an operator find the record behind a log line.

Some best-effort failures have no outbox or retry: a SpiceDB relationship
write after its commit, an object cleanup after an event delete, a dropped
chat notification. Their log lines must not carry account, group, event,
message or object identifiers, yet an operator still has to find the
affected record to repair it by hand.

A reference is an HMAC-SHA256 of the record's own identifiers under a key
derived from ``SECRET_KEY`` for this purpose only, cut to 64 bits and spelled
with the letters ``a``-``p`` (one per hex digit): log redaction masks digit
runs that look like phone numbers, and a letters-only value passes intact. A log
reader without the server secret cannot link it to a person or a record. An
operator with the secret recomputes ``log_reference`` for candidate records
(for example every ``group#participant`` relationship SpiceDB still holds, or
every key in the bucket) and matches the logged value. Pass the identifiers
in the same order and form as the call site does.
"""

from __future__ import annotations

import hashlib
import hmac
from typing import Final

from app.core.config import settings

_PURPOSE: Final = b"ue-log-reference-v1"
_SEPARATOR: Final = "\x1f"
REFERENCE_LENGTH: Final = 16
_LETTERS: Final = dict(zip("0123456789abcdef", "abcdefghijklmnop", strict=True))


def _key() -> bytes:
    # Use symmetric settings.secret_key rather than settings.jwt_signing_active_secret
    # (which resolves to the asymmetric RS256 private key PEM in production/staging).
    secret = settings.secret_key
    raw = secret.encode() if isinstance(secret, str) else secret
    return hmac.new(raw, _PURPOSE, hashlib.sha256).digest()


def log_reference(kind: str, *identifiers: object) -> str:
    """Return ``"<kind>:<16 letters a-p>"`` for one record's identifiers."""
    message = _SEPARATOR.join([kind, *(str(value) for value in identifiers)])
    digest = hmac.new(_key(), message.encode(), hashlib.sha256).hexdigest()
    letters = "".join(_LETTERS[digit] for digit in digest[:REFERENCE_LENGTH])
    return f"{kind}:{letters}"


__all__ = ["REFERENCE_LENGTH", "log_reference"]
