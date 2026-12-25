"""Tells whether a code arrives after the session that asked for it has ended."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.constants import MFA_METHOD_EMAIL_OTP
from app.auth.mfa.challenge import challenge_token_matches, validate_challenge_binding
from app.auth.mfa.email_otp import (
    EmailOtpService,
    MfaOtpRejected,
    _parse_challenge_id,
)
from app.models import ActiveSession, MfaChallenge

# A challenge of these flows is bound to a signed-in session, not to a sign-in.
SESSION_BOUND_FLOWS = frozenset(
    {"email_verification", "step_up", "email_mfa_enablement"}
)


def _session_is_over(session: ActiveSession | None) -> bool:
    if session is None or session.revoked_at is not None:
        return True
    expires_at = session.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    return expires_at <= datetime.now(UTC)


async def challenge_session_ended(
    db: AsyncSession,
    email_otp: EmailOtpService,
    *,
    challenge_token: str,
    client_fingerprint: str,
) -> bool:
    """Return whether this caller's own challenge outlived its session.

    True only for the holder of the challenge token on the same client, and only
    once the session is over, so nobody else learns anything from the answer.
    Reads only: no attempt is counted and no challenge is consumed.
    """

    try:
        challenge = (
            await db.execute(
                select(MfaChallenge).where(
                    MfaChallenge.id == _parse_challenge_id(challenge_token)
                )
            )
        ).scalar_one_or_none()
        if challenge is None or challenge.flow not in SESSION_BOUND_FLOWS:
            return False
        bound_to = challenge.session_identifier
        if not _session_is_over(await db.get(ActiveSession, uuid.UUID(bound_to))):
            return False
        if challenge.method == MFA_METHOD_EMAIL_OTP:
            await email_otp._load_opaque_challenge(
                db,
                challenge_token=challenge_token,
                client_fingerprint=client_fingerprint,
                login_session_identifier=None,
                active_session_identifier=bound_to,
            )
        else:
            # Token and binding only, as for e-mail codes: a challenge that has
            # also expired must still name the ended session.
            if not challenge_token_matches(challenge, challenge_token):
                return False
            validate_challenge_binding(
                challenge,
                client_fingerprint=client_fingerprint,
                login_session_identifier=None,
                active_session_identifier=bound_to,
                # The answer is a boolean; a refusal text is never shown.
                locale=None,
            )
    except (MfaOtpRejected, HTTPException):
        return False
    return True
