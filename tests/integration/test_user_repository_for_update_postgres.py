"""PostgreSQL contract for locking a user with optional joined relationships."""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime

import pyotp
import pytest
from sqlalchemy import select, text, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

import app.core.database as database
from app.models import MfaTotpEnrollment, User, UserProfile
from app.repositories.user_repository import UserRepository

pytestmark = pytest.mark.integration


def _require_postgres() -> None:
    if database.engine.dialect.name != "postgresql":
        # SQLite shards cannot validate PostgreSQL FOR UPDATE behavior.
        # QUALITY-2509 @egorribun: required PostgreSQL lane runs this contract.
        pytest.skip("user row-lock regression requires PostgreSQL")


async def test_get_with_for_update_locks_user_and_loads_optional_relations(
    user_factory,
) -> None:
    _require_postgres()
    user = await user_factory()

    async with database.async_session() as session:
        locked_user = await UserRepository(session).get(user.id, with_for_update=True)
        assert locked_user is not None
        assert locked_user.id == user.id
        assert locked_user.full_name == "Test User"
        assert locked_user.preferences is None

        async with database.async_session() as competing_session:
            profile_update = await competing_session.execute(
                update(UserProfile)
                .where(UserProfile.user_id == user.id)
                .values(full_name="Updated while account is locked")
            )
            assert profile_update.rowcount == 1
            await competing_session.commit()

            await competing_session.execute(text("SET LOCAL lock_timeout = '250ms'"))
            with pytest.raises(DBAPIError) as blocked:
                await UserRepository(competing_session).get(
                    user.id, with_for_update=True
                )
            assert getattr(blocked.value.orig, "sqlstate", None) == "55P03"


async def _wait_until_blocked(observer: AsyncSession, backend_pid: int) -> None:
    async with asyncio.timeout(10):
        while not await observer.scalar(
            text("SELECT cardinality(pg_blocking_pids(:pid))"), {"pid": backend_pid}
        ):
            await asyncio.sleep(0.01)


async def test_locked_read_shows_what_another_request_committed_meanwhile(
    user_factory,
) -> None:
    """The waiting request has loaded the account already, without its factors."""
    _require_postgres()
    user = await user_factory()

    async with (
        database.async_session() as waiting_session,
        database.async_session() as writer,
        database.async_session() as observer,
    ):
        # Held for the whole request, as authentication holds the current user.
        loaded = await waiting_session.scalar(select(User).where(User.id == user.id))
        backend_pid = await waiting_session.scalar(text("SELECT pg_backend_pid()"))

        await UserRepository(writer).get_orm_for_update_with_relations(user.id)
        enrollment_id = uuid.uuid4()
        writer.add(
            MfaTotpEnrollment(
                id=enrollment_id,
                user_id=user.id,
                secret=pyotp.random_base32(),
                label="authenticator",
                is_active=True,
                confirmed_at=datetime.now(UTC),
            )
        )
        await writer.execute(
            update(UserProfile)
            .where(UserProfile.user_id == user.id)
            .values(full_name="Committed by the other request")
        )
        await writer.flush()

        read = asyncio.create_task(
            UserRepository(waiting_session).get_orm_for_update_with_relations(user.id)
        )
        await _wait_until_blocked(observer, backend_pid)
        await writer.commit()
        seen = await read

        assert seen is loaded
        assert seen.profile.full_name == "Committed by the other request"
        assert [item.id for item in seen.totp_enrollments] == [enrollment_id]
