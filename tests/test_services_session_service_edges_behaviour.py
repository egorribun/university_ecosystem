"""Behavioral tests for SessionService.revoke_other_sessions edge cases."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.sql import Executable, Select

from app.core.database import async_session
from app.models import ActiveSession, KnownLoginDevice, PushSubscription, User
from app.repositories.unit_of_work import uow_from_session
from app.services.session_service import SessionService

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


def _make_service(db_session: AsyncSession) -> SessionService:
    return SessionService(uow_from_session(db_session))


def _make_session(
    user_id: UUID,
    label: str,
    *,
    expires_at: datetime,
    revoked_at: datetime | None = None,
) -> ActiveSession:
    return ActiveSession(
        user_id=user_id,
        jti=f"{label}-{uuid4().hex[:8]}",
        expires_at=expires_at,
        revoked_at=revoked_at,
    )


def _make_push_subscription(
    user_id: UUID,
    session_id: UUID | None,
    label: str,
) -> PushSubscription:
    return PushSubscription(
        user_id=user_id,
        session_id=session_id,
        endpoint=f"https://push.example/{label}-{uuid4().hex}",
        p256dh="synthetic-key",
        auth="synthetic-tag",
    )


def _make_known_device(user_id: UUID, expires_at: datetime) -> KnownLoginDevice:
    return KnownLoginDevice(
        user_id=user_id,
        token_hash=f"{uuid4().hex}{uuid4().hex}",
        expires_at=expires_at,
    )


def _record_session_executes(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> list[Executable]:
    original_execute = db_session.execute
    recorded: list[Executable] = []

    async def _recording_execute(statement: Executable) -> object:
        recorded.append(statement)
        return await original_execute(statement)

    monkeypatch.setattr(db_session, "execute", _recording_execute)
    return recorded


async def _remaining_push_ids() -> set[UUID]:
    async with async_session() as reader:
        result = await reader.execute(select(PushSubscription.id))
        return set(result.scalars().all())


async def _remaining_device_ids() -> set[UUID]:
    async with async_session() as reader:
        result = await reader.execute(select(KnownLoginDevice.id))
        return set(result.scalars().all())


@pytest.mark.asyncio
async def test_revoke_other_sessions_foreign_jti_revokes_target_and_preserves_other(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """A foreign current_jti matches no target session and revokes all target state."""
    target = await user_factory(is_active=True)
    other = await user_factory(is_active=True)
    expires_at = datetime.now(UTC) + timedelta(hours=1)
    target_session = _make_session(target.id, "target", expires_at=expires_at)
    other_session = _make_session(other.id, "other", expires_at=expires_at)
    db_session.add_all([target_session, other_session])
    await db_session.flush()

    sub_target_bound = _make_push_subscription(
        target.id, target_session.id, "target-bound"
    )
    sub_target_unbound = _make_push_subscription(target.id, None, "target-unbound")
    sub_target_foreign = _make_push_subscription(
        target.id, other_session.id, "target-foreign"
    )
    sub_other = _make_push_subscription(other.id, other_session.id, "other")
    target_device = _make_known_device(target.id, expires_at)
    other_device = _make_known_device(other.id, expires_at)
    db_session.add_all(
        [
            sub_target_bound,
            sub_target_unbound,
            sub_target_foreign,
            sub_other,
            target_device,
            other_device,
        ]
    )
    await db_session.commit()

    target_id = target.id
    target_session_id = target_session.id
    target_session_jti = target_session.jti
    target_expires_at = target_session.expires_at
    other_session_id = other_session.id
    foreign_jti = other_session.jti
    sub_other_id = sub_other.id
    other_device_id = other_device.id

    target_session.user_agent = "pending-admin-revoke"
    assert target_session in db_session.dirty

    mock_backend = AsyncMock()
    service = _make_service(db_session)
    with patch(
        "app.services.session_cleanup.get_session_backend",
        new=AsyncMock(return_value=mock_backend),
    ):
        revoked = await service.revoke_other_sessions(
            target_id, current_jti=foreign_jti
        )

    assert revoked == 1
    mock_backend.revoke_session.assert_awaited_once_with(
        target_session_jti, expires_at=target_expires_at
    )
    assert await _remaining_push_ids() == {sub_other_id}
    assert await _remaining_device_ids() == {other_device_id}

    async with async_session() as reader:
        target_row = await reader.get(ActiveSession, target_session_id)
        other_row = await reader.get(ActiveSession, other_session_id)
    assert target_row is not None
    assert target_row.revoked_at is not None
    assert target_row.user_agent == "pending-admin-revoke"
    assert other_row is not None and other_row.revoked_at is None


@pytest.mark.asyncio
async def test_revoke_other_sessions_none_jti_skips_lookup_and_revokes_all_target(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With current_jti=None, omits the jti lookup and revokes active target sessions."""
    target = await user_factory(is_active=True)
    other = await user_factory(is_active=True)
    expires_at = datetime.now(UTC) + timedelta(hours=1)
    prior_revoked_at = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)
    target_one = _make_session(target.id, "target-one", expires_at=expires_at)
    target_two = _make_session(target.id, "target-two", expires_at=expires_at)
    target_already_revoked = _make_session(
        target.id,
        "target-old",
        expires_at=expires_at,
        revoked_at=prior_revoked_at,
    )
    other_session = _make_session(other.id, "other", expires_at=expires_at)
    db_session.add_all([target_one, target_two, target_already_revoked, other_session])
    await db_session.flush()

    sub_target_one = _make_push_subscription(target.id, target_one.id, "target-one")
    sub_target_unbound = _make_push_subscription(target.id, None, "target-unbound")
    sub_other = _make_push_subscription(other.id, other_session.id, "other")
    target_device = _make_known_device(target.id, expires_at)
    other_device = _make_known_device(other.id, expires_at)
    db_session.add_all(
        [sub_target_one, sub_target_unbound, sub_other, target_device, other_device]
    )
    await db_session.commit()

    target_id = target.id
    target_one_id = target_one.id
    target_one_jti = target_one.jti
    target_one_expires_at = target_one.expires_at
    target_two_id = target_two.id
    target_two_jti = target_two.jti
    target_two_expires_at = target_two.expires_at
    target_old_id = target_already_revoked.id
    prior_signing_key = target_already_revoked.signing_key
    other_session_id = other_session.id
    sub_other_id = sub_other.id
    other_device_id = other_device.id

    recorded = _record_session_executes(db_session, monkeypatch)
    mock_backend = AsyncMock()
    service = _make_service(db_session)
    with patch(
        "app.services.session_cleanup.get_session_backend",
        new=AsyncMock(return_value=mock_backend),
    ):
        revoked = await service.revoke_other_sessions(target_id, current_jti=None)

    assert revoked == 2
    select_stmts = [
        " ".join(str(stmt).lower().split())
        for stmt in recorded
        if isinstance(stmt, Select)
    ]
    assert select_stmts
    assert not any(
        "active_sessions.jti" in sql.partition(" where ")[2] for sql in select_stmts
    )

    revoked_calls = {
        (call.args[0], call.kwargs["expires_at"])
        for call in mock_backend.revoke_session.await_args_list
    }
    assert mock_backend.revoke_session.await_count == 2
    assert revoked_calls == {
        (target_one_jti, target_one_expires_at),
        (target_two_jti, target_two_expires_at),
    }
    assert await _remaining_push_ids() == {sub_other_id}
    assert await _remaining_device_ids() == {other_device_id}

    async with async_session() as reader:
        target_one_row = await reader.get(ActiveSession, target_one_id)
        target_two_row = await reader.get(ActiveSession, target_two_id)
        target_old_row = await reader.get(ActiveSession, target_old_id)
        other_row = await reader.get(ActiveSession, other_session_id)
    assert target_one_row is not None and target_one_row.revoked_at is not None
    assert target_two_row is not None and target_two_row.revoked_at is not None
    assert target_old_row is not None
    assert target_old_row.revoked_at is not None
    assert target_old_row.revoked_at.replace(tzinfo=UTC) == prior_revoked_at
    assert target_old_row.signing_key == prior_signing_key
    assert other_row is not None and other_row.revoked_at is None


@pytest.mark.asyncio
async def test_get_active_sessions_for_user_omits_expired_unrevoked_session(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user = await user_factory(is_active=True)
    now = datetime.now(UTC)
    expired = _make_session(
        user.id, "expired", expires_at=now - timedelta(minutes=1), revoked_at=None
    )
    live = _make_session(
        user.id, "live", expires_at=now + timedelta(hours=1), revoked_at=None
    )
    db_session.add_all([expired, live])
    await db_session.commit()

    live_id = live.id
    sessions = await _make_service(db_session).get_active_sessions_for_user(user.id)

    assert [session.id for session in sessions] == [live_id]


@pytest.mark.asyncio
async def test_revoke_other_sessions_skips_expired_unrevoked_session(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user = await user_factory(is_active=True)
    now = datetime.now(UTC)
    expired = _make_session(
        user.id, "expired", expires_at=now - timedelta(minutes=1), revoked_at=None
    )
    live = _make_session(
        user.id, "live", expires_at=now + timedelta(hours=1), revoked_at=None
    )
    db_session.add_all([expired, live])
    await db_session.commit()

    user_id = user.id
    expired_id = expired.id
    expired_signing_key = expired.signing_key
    live_id = live.id
    live_jti = live.jti

    mock_backend = AsyncMock()
    service = _make_service(db_session)
    with patch(
        "app.services.session_cleanup.get_session_backend",
        new=AsyncMock(return_value=mock_backend),
    ):
        revoked = await service.revoke_other_sessions(user_id, current_jti=live_jti)

    assert revoked == 0
    mock_backend.revoke_session.assert_not_awaited()

    async with async_session() as reader:
        expired_row = await reader.get(ActiveSession, expired_id)
        live_row = await reader.get(ActiveSession, live_id)
    assert expired_row is not None
    assert expired_row.revoked_at is None
    assert expired_row.signing_key == expired_signing_key
    assert live_row is not None
    assert live_row.revoked_at is None
