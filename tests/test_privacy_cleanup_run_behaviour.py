"""Behavioural tests for retention cleanup of MFA enrollments and known login devices."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import KnownLoginDevice, MfaTotpEnrollment, User
from app.models.enums import UserRole
from app.services import privacy_cleanup
from app.services.privacy_cleanup import PrivacyCleanupConfig, cleanup_privacy_artifacts


async def _create_user(db_session: AsyncSession) -> User:
    placeholder_hash = "placeholder-hash-value"
    user = User(
        id=uuid4(),
        email=f"cleanup-{uuid4().hex[:8]}@example.edu",
        hashed_password=placeholder_hash,
        role=UserRole.STUDENT,
        is_active=True,
    )
    db_session.add(user)
    await db_session.commit()
    await db_session.refresh(user)
    return user


def _enrollment(
    user_id: UUID,
    label: str,
    *,
    is_active: bool,
    revoked_at: datetime | None,
) -> MfaTotpEnrollment:
    seed_value = f"totp-placeholder-{label}"
    return MfaTotpEnrollment(
        user_id=user_id,
        secret=seed_value,
        label=label,
        is_active=is_active,
        revoked_at=revoked_at,
    )


@pytest.mark.asyncio
async def test_cleanup_mfa_enrollments_deletes_only_strictly_expired_revoked_rows(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC)
    cutoff = fixed_now - timedelta(days=30)
    monkeypatch.setattr(privacy_cleanup, "_now", lambda: fixed_now)
    user = await _create_user(db_session)

    active = _enrollment(user.id, "active", is_active=True, revoked_at=None)
    expired = _enrollment(
        user.id, "expired", is_active=False, revoked_at=cutoff - timedelta(seconds=1)
    )
    boundary = _enrollment(user.id, "boundary", is_active=False, revoked_at=cutoff)
    recent = _enrollment(
        user.id, "recent", is_active=False, revoked_at=cutoff + timedelta(seconds=1)
    )
    db_session.add_all([active, expired, boundary, recent])
    await db_session.commit()

    counts = await cleanup_privacy_artifacts(
        db=db_session, config=PrivacyCleanupConfig(mfa_retention_days=30)
    )

    assert counts["mfa_enrollments"] == 1
    remaining_labels = {
        row.label
        for row in (
            await db_session.execute(
                select(MfaTotpEnrollment).where(MfaTotpEnrollment.user_id == user.id)
            )
        )
        .scalars()
        .all()
    }
    assert remaining_labels == {"active", "boundary", "recent"}


@pytest.mark.asyncio
async def test_cleanup_known_devices_deletes_only_strictly_expired_rows(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC)
    monkeypatch.setattr(privacy_cleanup, "_now", lambda: fixed_now)
    user = await _create_user(db_session)

    expired = KnownLoginDevice(
        user_id=user.id,
        token_hash="a" * 64,
        mfa_epoch=0,
        expires_at=fixed_now - timedelta(seconds=1),
        created_at=fixed_now - timedelta(days=10),
    )
    boundary = KnownLoginDevice(
        user_id=user.id,
        token_hash="b" * 64,
        mfa_epoch=0,
        expires_at=fixed_now,
        created_at=fixed_now - timedelta(days=10),
    )
    valid = KnownLoginDevice(
        user_id=user.id,
        token_hash="c" * 64,
        mfa_epoch=0,
        expires_at=fixed_now + timedelta(seconds=1),
        created_at=fixed_now - timedelta(days=10),
    )
    db_session.add_all([expired, boundary, valid])
    await db_session.commit()

    counts = await cleanup_privacy_artifacts(
        db=db_session, config=PrivacyCleanupConfig(mfa_retention_days=30)
    )

    assert counts["known_devices"] == 1
    remaining_hashes = {
        row.token_hash
        for row in (
            await db_session.execute(
                select(KnownLoginDevice).where(KnownLoginDevice.user_id == user.id)
            )
        )
        .scalars()
        .all()
    }
    assert remaining_hashes == {"b" * 64, "c" * 64}
