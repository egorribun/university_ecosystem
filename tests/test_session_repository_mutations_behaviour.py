"""Behaviour tests for SessionRepository batch activity updates and exports."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ActiveSession, User
from app.repositories import session_repository
from app.repositories.session_repository import SessionRepository


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


async def _add_session(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    jti: str,
    created_at: datetime,
    expires_at: datetime,
    last_seen_at: datetime,
) -> ActiveSession:
    row = ActiveSession(
        user_id=user_id,
        jti=jti,
        created_at=created_at,
        expires_at=expires_at,
        last_seen_at=last_seen_at,
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.add(row)
    await db.flush()
    return row


def test_session_repository_exports_only_repository_class() -> None:
    assert session_repository.__all__ == ["SessionRepository"]
    assert not hasattr(session_repository, "get_session_repository")


@pytest.mark.asyncio
async def test_touch_by_jtis_updates_only_matching_rows_and_flushes(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    user_id = user.id
    initial = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    expires_at = initial + timedelta(hours=2)
    seen_at = datetime(2026, 6, 1, 11, 30, 0, tzinfo=UTC)

    for jti in ("touch-jti-1", "touch-jti-2", "touch-jti-3"):
        await _add_session(
            db_session,
            user_id,
            jti=jti,
            created_at=initial,
            expires_at=expires_at,
            last_seen_at=initial,
        )

    real_execute = db_session.execute
    real_flush = db_session.flush
    operations: list[str] = []

    async def observe_execute(statement: Any, *args: Any, **kwargs: Any) -> Any:
        operations.append("execute")
        return await real_execute(statement, *args, **kwargs)

    async def observe_flush() -> None:
        operations.append("flush")
        await real_flush()

    repo = SessionRepository(db_session)
    monkeypatch.setattr(db_session, "execute", observe_execute)
    monkeypatch.setattr(db_session, "flush", observe_flush)
    try:
        await repo.touch_by_jtis(("touch-jti-1", "touch-jti-2"), seen_at)
    finally:
        monkeypatch.setattr(db_session, "execute", real_execute)
        monkeypatch.setattr(db_session, "flush", real_flush)

    assert operations == ["execute", "flush"]

    result = await db_session.execute(
        select(
            ActiveSession.jti,
            ActiveSession.last_seen_at,
            ActiveSession.created_at,
            ActiveSession.expires_at,
            ActiveSession.revoked_at,
        ).where(ActiveSession.user_id == user_id)
    )
    rows_by_jti = {
        row.jti: (
            _as_utc(row.last_seen_at),
            _as_utc(row.created_at),
            _as_utc(row.expires_at),
            row.revoked_at,
        )
        for row in result.all()
    }
    assert rows_by_jti == {
        "touch-jti-1": (seen_at, initial, expires_at, None),
        "touch-jti-2": (seen_at, initial, expires_at, None),
        "touch-jti-3": (initial, initial, expires_at, None),
    }


@pytest.mark.asyncio
async def test_touch_by_jtis_with_empty_sequence_leaves_rows_unchanged(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user = await user_factory()
    user_id = user.id
    initial = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    expires_at = initial + timedelta(hours=2)
    seen_at = datetime(2026, 6, 1, 11, 30, 0, tzinfo=UTC)
    await _add_session(
        db_session,
        user_id,
        jti="touch-empty-keep",
        created_at=initial,
        expires_at=expires_at,
        last_seen_at=initial,
    )

    repo = SessionRepository(db_session)
    await repo.touch_by_jtis((), seen_at)

    result = await db_session.execute(
        select(ActiveSession.jti, ActiveSession.last_seen_at).where(
            ActiveSession.user_id == user_id
        )
    )
    rows_by_jti = {row.jti: _as_utc(row.last_seen_at) for row in result.all()}
    assert rows_by_jti == {"touch-empty-keep": initial}
