"""Behavioral tests for session limit and push-subscription retirement paths."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import event, func, select

from app.core.config import settings
from app.core.database import async_session
from app.models import ActiveSession, PushSubscription, User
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
) -> ActiveSession:
    return ActiveSession(
        user_id=user_id,
        jti=f"{label}-{uuid4().hex[:8]}",
        expires_at=expires_at,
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


@contextmanager
def _recorded_sql(db_session: AsyncSession) -> Iterator[list[str]]:
    statements: list[str] = []
    engine = db_session.bind
    assert engine is not None
    sync_engine = engine.sync_engine

    def _before_execute(
        _conn: object,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _executemany: bool,
    ) -> None:
        statements.append(" ".join(statement.lower().split()))

    event.listen(sync_engine, "before_cursor_execute", _before_execute)
    try:
        yield statements
    finally:
        event.remove(sync_engine, "before_cursor_execute", _before_execute)


async def _remaining_push_ids() -> set[UUID]:
    async with async_session() as reader:
        result = await reader.execute(select(PushSubscription.id))
        return set(result.scalars().all())


@pytest.mark.asyncio
async def test_create_access_token_uses_configured_session_limit_in_testing(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Testing runs honor max_sessions_per_user instead of a hardcoded cap of two."""
    monkeypatch.setenv("ENVIRONMENT", "testing")
    monkeypatch.setattr(settings, "max_sessions_per_user", 3)
    monkeypatch.setattr(
        "app.services.session_service.register_session_bg",
        AsyncMock(),
    )
    user = await user_factory(is_active=True)
    service = _make_service(db_session)

    _, first = await service.create_access_token(sub=user.id)
    _, second = await service.create_access_token(sub=user.id)
    _, third = await service.create_access_token(sub=user.id)
    assert len({first.id, second.id, third.id}) == 3

    with pytest.raises(HTTPException) as exc_info:
        await service.create_access_token(sub=user.id)

    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == "too_many_sessions"
    async with async_session() as reader:
        count = await reader.scalar(
            select(func.count())
            .select_from(ActiveSession)
            .where(ActiveSession.user_id == user.id)
        )
    assert count == 3


@pytest.mark.asyncio
async def test_create_access_token_allows_sessions_when_configured_limit_is_zero(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A zero max_sessions_per_user disables concurrent-session blocking."""
    monkeypatch.setenv("ENVIRONMENT", "testing")
    monkeypatch.setattr(settings, "max_sessions_per_user", 0)
    monkeypatch.setattr(
        "app.services.session_service.register_session_bg",
        AsyncMock(),
    )
    user = await user_factory(is_active=True)
    existing = _make_session(
        user.id,
        "existing",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    db_session.add(existing)
    await db_session.commit()

    service = _make_service(db_session)
    _, created = await service.create_access_token(sub=user.id)

    assert created.id != existing.id
    async with async_session() as reader:
        count = await reader.scalar(
            select(func.count())
            .select_from(ActiveSession)
            .where(ActiveSession.user_id == user.id)
        )
    assert count == 2


@pytest.mark.asyncio
async def test_revoke_session_by_id_retires_only_matching_and_unbound_push_rows(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Revoking one session commits retirement of that device and unbound rows only."""
    user = await user_factory(is_active=True)
    other_user = await user_factory(is_active=True)
    expires_at = datetime.now(UTC) + timedelta(hours=1)
    target_session = _make_session(user.id, "target", expires_at=expires_at)
    sibling_session = _make_session(user.id, "sibling", expires_at=expires_at)
    db_session.add_all([target_session, sibling_session])
    await db_session.flush()
    sub_target = _make_push_subscription(user.id, target_session.id, "target")
    sub_unbound = _make_push_subscription(user.id, None, "unbound")
    sub_sibling = _make_push_subscription(user.id, sibling_session.id, "sibling")
    sub_other_unbound = _make_push_subscription(other_user.id, None, "other-unbound")
    sub_other_same_session = _make_push_subscription(
        other_user.id, target_session.id, "other-same"
    )
    db_session.add_all(
        [
            sub_target,
            sub_unbound,
            sub_sibling,
            sub_other_unbound,
            sub_other_same_session,
        ]
    )
    await db_session.commit()
    expected_expires_at = target_session.expires_at
    sub_sibling_id = sub_sibling.id
    sub_other_unbound_id = sub_other_unbound.id
    sub_other_same_session_id = sub_other_same_session.id
    target_session_id = target_session.id
    target_session_jti = target_session.jti
    mock_backend = AsyncMock()

    service = _make_service(db_session)
    with patch(
        "app.auth.redis_session.get_session_backend",
        new=AsyncMock(return_value=mock_backend),
    ):
        revoked = await service.revoke_session_by_id(target_session_id)

    assert revoked is not None
    assert revoked.id == target_session_id
    assert revoked.revoked_at is not None
    mock_backend.revoke_session.assert_awaited_once_with(
        target_session_jti, expires_at=expected_expires_at
    )
    assert await _remaining_push_ids() == {
        sub_sibling_id,
        sub_other_unbound_id,
        sub_other_same_session_id,
    }


@pytest.mark.asyncio
async def test_revoke_session_by_id_keeps_push_rows_when_backend_revocation_fails(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Push-subscription retirement rolls back if session revocation fails."""
    user = await user_factory(is_active=True)
    target_session = _make_session(
        user.id,
        "target",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    sub_target = _make_push_subscription(user.id, target_session.id, "target")
    sub_unbound = _make_push_subscription(user.id, None, "unbound")
    db_session.add_all([target_session, sub_target, sub_unbound])
    await db_session.commit()
    sub_target_id = sub_target.id
    sub_unbound_id = sub_unbound.id
    target_session_id = target_session.id
    mock_backend = AsyncMock()
    mock_backend.revoke_session.side_effect = OSError("revocation store down")

    service = _make_service(db_session)
    with (
        patch(
            "app.auth.redis_session.get_session_backend",
            new=AsyncMock(return_value=mock_backend),
        ),
        pytest.raises(OSError, match="revocation store down"),
    ):
        await service.revoke_session_by_id(target_session_id)

    assert await _remaining_push_ids() == {sub_target_id, sub_unbound_id}
    async with async_session() as reader:
        persisted = await reader.get(ActiveSession, target_session_id)
    assert persisted is not None
    assert persisted.revoked_at is None


@pytest.mark.asyncio
async def test_revoke_other_sessions_keeps_only_current_session_push_rows(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Self-revoke keeps the caller session's push row and removes siblings/unbound."""
    user = await user_factory(is_active=True)
    other_user = await user_factory(is_active=True)
    expires_at = datetime.now(UTC) + timedelta(hours=1)
    current = _make_session(user.id, "current", expires_at=expires_at)
    sibling_one = _make_session(user.id, "sib-1", expires_at=expires_at)
    sibling_two = _make_session(user.id, "sib-2", expires_at=expires_at)
    other_session = _make_session(other_user.id, "other", expires_at=expires_at)
    db_session.add_all([current, sibling_one, sibling_two, other_session])
    await db_session.flush()
    sub_current = _make_push_subscription(user.id, current.id, "current")
    sub_sibling_one = _make_push_subscription(user.id, sibling_one.id, "sib-1")
    sub_sibling_two = _make_push_subscription(user.id, sibling_two.id, "sib-2")
    sub_unbound = _make_push_subscription(user.id, None, "unbound")
    sub_other_bound = _make_push_subscription(
        other_user.id, other_session.id, "other-bound"
    )
    sub_other_unbound = _make_push_subscription(other_user.id, None, "other-unbound")
    sub_other_same_session = _make_push_subscription(
        other_user.id, current.id, "other-same"
    )
    db_session.add_all(
        [
            sub_current,
            sub_sibling_one,
            sub_sibling_two,
            sub_unbound,
            sub_other_bound,
            sub_other_unbound,
            sub_other_same_session,
        ]
    )
    await db_session.commit()
    sub_current_id = sub_current.id
    sub_other_bound_id = sub_other_bound.id
    sub_other_unbound_id = sub_other_unbound.id
    sub_other_same_session_id = sub_other_same_session.id
    current_id = current.id
    current_jti = current.jti
    sibling_one_id = sibling_one.id
    sibling_two_id = sibling_two.id
    other_session_id = other_session.id

    service = _make_service(db_session)
    with patch(
        "app.services.session_cleanup.get_session_backend",
        new=AsyncMock(return_value=AsyncMock()),
    ):
        revoked = await service.revoke_other_sessions(user.id, current_jti)

    assert revoked == 2
    assert await _remaining_push_ids() == {
        sub_current_id,
        sub_other_bound_id,
        sub_other_unbound_id,
        sub_other_same_session_id,
    }
    async with async_session() as reader:
        current_row = await reader.get(ActiveSession, current_id)
        sibling_one_row = await reader.get(ActiveSession, sibling_one_id)
        sibling_two_row = await reader.get(ActiveSession, sibling_two_id)
        other_row = await reader.get(ActiveSession, other_session_id)
    assert current_row is not None and current_row.revoked_at is None
    assert sibling_one_row is not None and sibling_one_row.revoked_at is not None
    assert sibling_two_row is not None and sibling_two_row.revoked_at is not None
    assert other_row is not None and other_row.revoked_at is None


@pytest.mark.asyncio
@pytest.mark.parametrize("current_jti_kind", ["none", "empty", "foreign"])
async def test_revoke_other_sessions_retires_all_target_push_rows_without_owned_jti(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    current_jti_kind: str,
) -> None:
    """Missing, empty, or foreign current_jti retires every push row of the target."""
    target_user = await user_factory(is_active=True)
    admin_user = await user_factory(is_active=True)
    expires_at = datetime.now(UTC) + timedelta(hours=1)
    target_session = _make_session(target_user.id, "target", expires_at=expires_at)
    admin_session = _make_session(admin_user.id, "admin", expires_at=expires_at)
    sub_target_bound = _make_push_subscription(
        target_user.id, target_session.id, "target-bound"
    )
    sub_target_unbound = _make_push_subscription(target_user.id, None, "target-unbound")
    sub_target_foreign_session = _make_push_subscription(
        target_user.id, admin_session.id, "target-foreign"
    )
    sub_admin_bound = _make_push_subscription(
        admin_user.id, admin_session.id, "admin-bound"
    )
    db_session.add_all(
        [
            target_session,
            admin_session,
            sub_target_bound,
            sub_target_unbound,
            sub_target_foreign_session,
            sub_admin_bound,
        ]
    )
    await db_session.commit()

    current_jti: str | None
    if current_jti_kind == "none":
        current_jti = None
    elif current_jti_kind == "empty":
        current_jti = ""
    else:
        current_jti = admin_session.jti

    service = _make_service(db_session)
    with (
        patch(
            "app.services.session_cleanup.get_session_backend",
            new=AsyncMock(return_value=AsyncMock()),
        ),
        _recorded_sql(db_session) as statements,
    ):
        revoked = await service.revoke_other_sessions(target_user.id, current_jti)

    assert revoked == 1
    assert await _remaining_push_ids() == {sub_admin_bound.id}
    async with async_session() as reader:
        target_row = await reader.get(ActiveSession, target_session.id)
        admin_row = await reader.get(ActiveSession, admin_session.id)
    assert target_row is not None and target_row.revoked_at is not None
    assert admin_row is not None and admin_row.revoked_at is None
    did_lookup = any(
        stmt.startswith("select active_sessions.id from active_sessions")
        for stmt in statements
    )
    assert did_lookup is (current_jti_kind == "foreign")


@pytest.mark.asyncio
async def test_revoke_other_sessions_locks_account_before_flushing_pending_session(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Looking up current_session_id does not flush dirty session rows before lock."""
    user = await user_factory(is_active=True)
    expires_at = datetime.now(UTC) + timedelta(hours=1)
    current = _make_session(user.id, "current", expires_at=expires_at)
    sibling = _make_session(user.id, "sibling", expires_at=expires_at)
    db_session.add_all([current, sibling])
    await db_session.commit()

    sibling.user_agent = "pending-update"
    service = _make_service(db_session)
    with (
        patch(
            "app.services.session_cleanup.get_session_backend",
            new=AsyncMock(return_value=AsyncMock()),
        ),
        _recorded_sql(db_session) as statements,
    ):
        revoked = await service.revoke_other_sessions(user.id, current.jti)

    assert revoked == 1
    lock_positions = [
        idx
        for idx, stmt in enumerate(statements)
        if stmt.startswith("select users.id from users")
    ]
    update_positions = [
        idx
        for idx, stmt in enumerate(statements)
        if stmt.startswith("update active_sessions ")
    ]
    assert lock_positions
    assert update_positions
    assert lock_positions[0] < update_positions[0]
