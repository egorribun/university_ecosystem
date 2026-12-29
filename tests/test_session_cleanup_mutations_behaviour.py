"""Behavioural tests for signing-key rotation during session revocation."""

from __future__ import annotations

import re
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ActiveSession, User
from app.services.session_cleanup import revoke_sessions_matching

_SIGNING_KEY_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}")


@pytest.mark.asyncio
async def test_revoke_sessions_matching_rotates_keys_for_active_and_revoked(
    db_session: AsyncSession,
    test_user: User,
) -> None:
    now = datetime.now(UTC)
    prior_revoked_at = now - timedelta(minutes=15)
    initial_active_key = "initial-active-value"
    initial_revoked_key = "initial-revoked-value"
    initial_unmatched_key = "initial-unmatched-value"

    active_session = ActiveSession(
        user_id=test_user.id,
        jti=str(uuid.uuid4()),
        expires_at=now + timedelta(hours=1),
        signing_key=initial_active_key,
    )
    already_revoked = ActiveSession(
        user_id=test_user.id,
        jti=str(uuid.uuid4()),
        expires_at=now + timedelta(hours=1),
        revoked_at=prior_revoked_at,
        signing_key=initial_revoked_key,
    )
    unmatched_session = ActiveSession(
        user_id=test_user.id,
        jti=str(uuid.uuid4()),
        expires_at=now + timedelta(hours=1),
        signing_key=initial_unmatched_key,
    )
    db_session.add_all([active_session, already_revoked, unmatched_session])
    await db_session.flush()

    expected_active_expires_at = active_session.expires_at
    expected_prior_revoked_at = already_revoked.revoked_at
    backend = AsyncMock()

    with patch(
        "app.services.session_cleanup.get_session_backend",
        AsyncMock(return_value=backend),
    ):
        matched = await revoke_sessions_matching(
            db=db_session,
            whereclause=ActiveSession.id.in_((active_session.id, already_revoked.id)),
        )

    assert matched == 2
    backend.revoke_session.assert_awaited_once_with(
        active_session.jti,
        expires_at=expected_active_expires_at,
    )
    assert active_session.revoked_at is not None
    assert already_revoked.revoked_at == expected_prior_revoked_at

    rotated_active_key = active_session.signing_key
    rotated_revoked_key = already_revoked.signing_key
    assert rotated_active_key != initial_active_key
    assert rotated_revoked_key != initial_revoked_key
    assert rotated_active_key != rotated_revoked_key
    assert _SIGNING_KEY_PATTERN.fullmatch(rotated_active_key) is not None
    assert _SIGNING_KEY_PATTERN.fullmatch(rotated_revoked_key) is not None
    assert unmatched_session.revoked_at is None
    assert unmatched_session.signing_key == initial_unmatched_key

    await db_session.flush()
    await db_session.refresh(active_session)
    await db_session.refresh(already_revoked)
    await db_session.refresh(unmatched_session)

    assert active_session.signing_key == rotated_active_key
    assert already_revoked.signing_key == rotated_revoked_key
    assert unmatched_session.revoked_at is None
    assert unmatched_session.signing_key == initial_unmatched_key


@pytest.mark.asyncio
async def test_revoke_sessions_matching_rejects_rotate_opt_out_argument() -> None:
    kwargs: dict[str, object] = {"rotate_signing_key": False}
    with pytest.raises(
        TypeError,
        match="unexpected keyword argument 'rotate_signing_key'",
    ):
        await revoke_sessions_matching(
            db=AsyncMock(),
            whereclause=ActiveSession.id == uuid.uuid4(),
            **kwargs,
        )
