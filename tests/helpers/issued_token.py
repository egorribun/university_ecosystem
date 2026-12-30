"""Read an attendance token the server issued, the way a scanner would."""

import base64
import hashlib
import hmac
import json
import uuid
from typing import Any

from app.services import attendance_tokens


def read_issued_token(
    token: str, attendance: Any
) -> attendance_tokens.AttendanceTokenPayload:
    """Return the payload of ``token`` after proving it belongs to ``attendance``."""
    payload_bytes, signature = (
        base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))
        for part in token.split(".")
    )
    assert (
        signature
        == hmac.new(
            attendance_tokens._server_secret(), payload_bytes, hashlib.sha256
        ).digest()
    )
    fields = json.loads(payload_bytes)
    assert fields["sub"] == attendance_tokens.TOKEN_PURPOSE
    assert fields["eid"] == str(attendance.event_id)
    assert fields["uid"] == str(attendance.user_id)
    assert attendance_tokens.compute_secret_hmac(fields["sec"]) == attendance.qr_hmac
    return attendance_tokens.AttendanceTokenPayload(
        purpose=fields["sub"],
        event_id=uuid.UUID(fields["eid"]),
        user_id=uuid.UUID(fields["uid"]),
        secret=fields["sec"],
        issued_at=fields["iat"],
        expires_at=fields["exp"],
    )
