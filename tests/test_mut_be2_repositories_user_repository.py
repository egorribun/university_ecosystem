"""Behavioral tests for UserRepository MFA export summary ordering."""

from __future__ import annotations

import secrets
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.repositories.user_repository import UserRepository


@pytest.mark.asyncio
async def test_mfa_export_summary_orders_by_created_at_before_id(
    user_factory: Callable[[], Awaitable[models.User]],
    db_session: AsyncSession,
) -> None:
    user = await user_factory()
    user_id = user.id
    earlier_time = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    later_time = earlier_time + timedelta(days=2)
    smaller_id, larger_id = sorted((uuid4(), uuid4()))

    db_session.add_all(
        [
            models.MfaTotpEnrollment(
                id=smaller_id,
                user_id=user_id,
                secret=secrets.token_urlsafe(24),
                label="newer-smaller-id",
                is_active=True,
                confirmed_at=later_time,
                created_at=later_time,
            ),
            models.MfaTotpEnrollment(
                id=larger_id,
                user_id=user_id,
                secret=secrets.token_urlsafe(24),
                label="older-larger-id",
                is_active=True,
                confirmed_at=earlier_time,
                created_at=earlier_time,
            ),
        ]
    )
    await db_session.commit()
    db_session.expunge_all()

    challenge_count, enrollments = await UserRepository(
        db_session
    ).get_user_mfa_export_summary(user_id)

    assert challenge_count == 0
    assert [row["id"] for row in enrollments] == [larger_id, smaller_id]
    assert [row["label"] for row in enrollments] == [
        "older-larger-id",
        "newer-smaller-id",
    ]
