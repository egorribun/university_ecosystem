"""Behaviour tests for ActiveSessionRepository queries and revocations."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models import ActiveSession, User
from app.repositories.active_session_repository import ActiveSessionRepository


async def _insert_session(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    jti: str,
    created_at: datetime,
    expires_at: datetime,
    revoked_at: datetime | None = None,
) -> ActiveSession:
    row = ActiveSession(
        user_id=user_id,
        jti=jti,
        created_at=created_at,
        expires_at=expires_at,
        revoked_at=revoked_at,
        last_seen_at=created_at,
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.add(row)
    await db.flush()
    return row


@pytest.mark.asyncio
async def test_create_and_get_by_jti_roundtrip(
    db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    repo = ActiveSessionRepository(db_session)
    user = await user_factory()
    now = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)

    created = await repo.create(
        {
            "user_id": user.id,
            "jti": "session-roundtrip",
            "created_at": now,
            "expires_at": now + timedelta(hours=1),
        }
    )

    assert created.user_id == user.id
    assert created.jti == "session-roundtrip"
    fetched = await repo.get_by_jti("session-roundtrip")
    assert fetched is not None
    assert fetched.id == created.id
    assert await repo.get_by_jti("missing-jti") is None


@pytest.mark.asyncio
async def test_get_active_count_enforces_strict_expiry_and_revocation_bounds(
    db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    repo = ActiveSessionRepository(db_session)
    user = await user_factory()
    other_user = await user_factory()
    now = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)

    await _insert_session(
        db_session,
        user.id,
        jti="active-soon",
        created_at=now,
        expires_at=now + timedelta(seconds=1),
    )
    await _insert_session(
        db_session,
        user.id,
        jti="active-later",
        created_at=now,
        expires_at=now + timedelta(hours=1),
    )
    await _insert_session(
        db_session,
        user.id,
        jti="boundary-now",
        created_at=now - timedelta(hours=1),
        expires_at=now,
    )
    await _insert_session(
        db_session,
        user.id,
        jti="expired-before",
        created_at=now - timedelta(hours=1),
        expires_at=now - timedelta(seconds=1),
    )
    await _insert_session(
        db_session,
        user.id,
        jti="revoked",
        created_at=now,
        expires_at=now + timedelta(hours=1),
        revoked_at=now,
    )
    await _insert_session(
        db_session,
        other_user.id,
        jti="other-user-active",
        created_at=now,
        expires_at=now + timedelta(hours=1),
    )

    assert await repo.get_active_count_for_user(user.id, now) == 2


@pytest.mark.asyncio
async def test_get_active_session_with_user_loads_options_and_filters_inactive(
    db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    repo = ActiveSessionRepository(db_session)
    user = await user_factory()
    inactive = await user_factory(is_active=False)
    now = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)

    active = await _insert_session(
        db_session,
        user.id,
        jti="join-with-options",
        created_at=now,
        expires_at=now + timedelta(hours=1),
    )
    await _insert_session(
        db_session,
        user.id,
        jti="join-revoked",
        created_at=now,
        expires_at=now + timedelta(hours=1),
        revoked_at=now,
    )
    await _insert_session(
        db_session,
        inactive.id,
        jti="join-inactive-user",
        created_at=now,
        expires_at=now + timedelta(hours=1),
    )

    user_id = user.id
    inactive_id = inactive.id
    active_id = active.id
    db_session.expire_all()

    found = await repo.get_active_session_with_user(
        user_id, "join-with-options", load_options=[selectinload(User.sessions)]
    )
    assert found is not None
    fetched_user, fetched_session = found
    assert fetched_user.id == user_id
    assert fetched_session.id == active_id
    assert active_id in {item.id for item in fetched_user.sessions}

    assert await repo.get_active_session_with_user(user_id, "join-revoked") is None
    assert await repo.get_active_session_with_user(user_id, "unknown") is None
    assert (
        await repo.get_active_session_with_user(inactive_id, "join-inactive-user")
        is None
    )


@pytest.mark.asyncio
async def test_revoke_all_except_and_revoke_all_for_user(
    db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    repo = ActiveSessionRepository(db_session)
    user = await user_factory()
    now = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)

    keep = await _insert_session(
        db_session,
        user.id,
        jti="keep-current",
        created_at=now,
        expires_at=now + timedelta(hours=1),
    )
    await _insert_session(
        db_session,
        user.id,
        jti="revoke-one",
        created_at=now,
        expires_at=now + timedelta(hours=1),
    )
    await _insert_session(
        db_session,
        user.id,
        jti="revoke-two",
        created_at=now,
        expires_at=now + timedelta(hours=1),
    )

    assert await repo.revoke_all_except(user.id, keep.id) == 2
    assert await repo.get_active_count_for_user(user.id, now) == 1
    assert await repo.revoke_all_for_user(user.id) == 1
    assert await repo.get_active_count_for_user(user.id, now) == 0
