"""Edge-case runtime behaviour of MFA lifecycle helpers."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request

from app.auth.mfa import lifecycle
from app.models import ActiveSession, PushSubscription, User

_EXPIRES_AT = datetime(2030, 6, 15, 12, 0, tzinfo=UTC)
_EARLIER_REVOKED_AT = datetime(2025, 1, 1, 0, 0, tzinfo=UTC)


def _unique() -> str:
    return uuid.uuid4().hex


def _http_request() -> Request:
    return Request({"type": "http", "method": "GET", "path": "/", "headers": []})


def _record_statements(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> list[Any]:
    recorded: list[Any] = []
    original_execute = db_session.execute

    async def recording_execute(statement: Any, *args: Any, **kwargs: Any) -> Any:
        recorded.append(statement)
        return await original_execute(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "execute", recording_execute)
    return recorded


async def _account(db: AsyncSession) -> User:
    user = User(email=f"{_unique()}@example.com", hashed_password=_unique())
    db.add(user)
    await db.flush()
    return user


async def _session(
    db: AsyncSession,
    user: User,
    *,
    jti: str | None = None,
    signing_key: str | None = None,
    expires_at: datetime = _EXPIRES_AT,
    revoked_at: datetime | None = None,
) -> ActiveSession:
    row = ActiveSession(
        user_id=user.id,
        jti=jti if jti is not None else _unique(),
        signing_key=signing_key if signing_key is not None else _unique(),
        expires_at=expires_at,
        revoked_at=revoked_at,
    )
    db.add(row)
    await db.flush()
    return row


async def _push(
    db: AsyncSession,
    user: User,
    session_id: uuid.UUID | None,
) -> str:
    endpoint = f"https://push.example.com/{_unique()}"
    db.add(
        PushSubscription(
            user_id=user.id,
            endpoint=endpoint,
            p256dh="p256dh",
            auth="auth",
            topics=[],
            session_id=session_id,
        )
    )
    await db.flush()
    return endpoint


async def _push_endpoints(db: AsyncSession, *user_ids: uuid.UUID) -> set[str]:
    result = await db.execute(
        select(PushSubscription.endpoint).where(PushSubscription.user_id.in_(user_ids))
    )
    return set(result.scalars())


def test_current_sign_in_id_missing_active_session_returns_none() -> None:
    request = _http_request()
    assert lifecycle.current_sign_in_id(request) is None


def test_current_sign_in_id_none_active_session_returns_none() -> None:
    request = _http_request()
    request.state.active_session = None
    assert lifecycle.current_sign_in_id(request) is None


def test_current_sign_in_id_session_without_id_returns_none() -> None:
    request = _http_request()
    request.state.active_session = SimpleNamespace()
    assert lifecycle.current_sign_in_id(request) is None


def test_current_sign_in_id_valid_uuid_returns_id() -> None:
    session_id = uuid.uuid4()
    request = _http_request()
    request.state.active_session = SimpleNamespace(id=session_id)
    assert lifecycle.current_sign_in_id(request) == session_id


@pytest.mark.parametrize(
    "invalid_id",
    ["01950000-0000-7000-8000-000000000001", 12345, object()],
    ids=["uuid-string", "integer", "plain-object"],
)
def test_current_sign_in_id_non_uuid_returns_none(invalid_id: object) -> None:
    request = _http_request()
    request.state.active_session = SimpleNamespace(id=invalid_id)
    assert lifecycle.current_sign_in_id(request) is None


async def test_lock_account_keeps_pending_session_dirty_and_locks_user_row(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await _account(db_session)
    session = await _session(db_session, user)
    session.user_agent = "pending-change"
    assert session in db_session.dirty

    recorded = _record_statements(db_session, monkeypatch)
    await lifecycle._lock_account(db_session, user.id)

    assert session in db_session.dirty
    assert len(recorded) == 1
    expected_lock = select(User.id).where(User.id == user.id).with_for_update()
    assert recorded[0].compare(expected_lock)
    assert recorded[0].get_execution_options().get("autoflush") is False


async def test_retire_push_subscriptions_keeps_selected_session_and_locks_account(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = await _account(db_session)
    other = await _account(db_session)
    kept = await _session(db_session, target)
    ended = await _session(db_session, target)
    other_session = await _session(db_session, other)
    kept_endpoint = await _push(db_session, target, kept.id)
    await _push(db_session, target, ended.id)
    await _push(db_session, target, None)
    other_endpoint = await _push(db_session, other, other_session.id)

    recorded = _record_statements(db_session, monkeypatch)
    await lifecycle.retire_push_subscriptions(
        db_session, user_id=target.id, keep_session_id=kept.id
    )

    assert len(recorded) == 2
    expected_lock = select(User.id).where(User.id == target.id).with_for_update()
    assert recorded[0].compare(expected_lock)
    assert recorded[0].get_execution_options().get("autoflush") is False
    assert await _push_endpoints(db_session, target.id, other.id) == {
        kept_endpoint,
        other_endpoint,
    }


async def test_retire_push_subscriptions_without_keep_session_removes_all_target_rows(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = await _account(db_session)
    other = await _account(db_session)
    kept = await _session(db_session, target)
    ended = await _session(db_session, target)
    other_session = await _session(db_session, other)
    await _push(db_session, target, kept.id)
    await _push(db_session, target, ended.id)
    await _push(db_session, target, None)
    other_endpoint = await _push(db_session, other, other_session.id)

    recorded = _record_statements(db_session, monkeypatch)
    await lifecycle.retire_push_subscriptions(
        db_session, user_id=target.id, keep_session_id=None
    )

    assert len(recorded) == 2
    expected_lock = select(User.id).where(User.id == target.id).with_for_update()
    assert recorded[0].compare(expected_lock)
    assert recorded[0].get_execution_options().get("autoflush") is False
    assert await _push_endpoints(db_session, target.id, other.id) == {other_endpoint}


async def test_retire_sign_in_push_subscriptions_removes_ended_and_unlinked_rows(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = await _account(db_session)
    other = await _account(db_session)
    kept = await _session(db_session, target)
    ended = await _session(db_session, target)
    other_session = await _session(db_session, other)
    kept_endpoint = await _push(db_session, target, kept.id)
    await _push(db_session, target, ended.id)
    await _push(db_session, target, None)
    other_endpoint = await _push(db_session, other, other_session.id)

    recorded = _record_statements(db_session, monkeypatch)
    await lifecycle.retire_sign_in_push_subscriptions(
        db_session, user_id=target.id, session_id=ended.id
    )

    assert len(recorded) == 2
    expected_lock = select(User.id).where(User.id == target.id).with_for_update()
    assert recorded[0].compare(expected_lock)
    assert recorded[0].get_execution_options().get("autoflush") is False
    assert await _push_endpoints(db_session, target.id, other.id) == {
        kept_endpoint,
        other_endpoint,
    }


async def test_collect_mfa_session_revocations_revokes_siblings_and_locks_for_update(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 8)
    target = await _account(db_session)
    other = await _account(db_session)
    current = await _session(db_session, target)
    sibling_jti = _unique()
    initial_signing_key = _unique()
    sibling = await _session(
        db_session,
        target,
        jti=sibling_jti,
        signing_key=initial_signing_key,
    )
    already_revoked = await _session(
        db_session,
        target,
        revoked_at=_EARLIER_REVOKED_AT,
    )
    foreign = await _session(db_session, other)

    recorded = _record_statements(db_session, monkeypatch)
    pending = await lifecycle.collect_mfa_session_revocations(
        db_session, user_id=target.id, current_session_id=current.id
    )

    assert pending == [
        lifecycle.MfaSessionRevocation(jti=sibling_jti, expires_at=_EXPIRES_AT)
    ]
    assert sibling.revoked_at is not None
    assert sibling.signing_key != initial_signing_key
    assert len(sibling.signing_key) == 43
    assert current.revoked_at is None
    assert already_revoked.revoked_at == _EARLIER_REVOKED_AT
    assert foreign.revoked_at is None
    expected_lock = select(User.id).where(User.id == target.id).with_for_update()
    assert recorded[0].compare(expected_lock)
    assert recorded[0].get_execution_options().get("autoflush") is False
    expected_stmt = (
        select(ActiveSession)
        .where(ActiveSession.user_id == target.id)
        .where(ActiveSession.revoked_at.is_(None))
        .with_for_update(nowait=False)
        .where(ActiveSession.id != current.id)
    )
    expected_froms = expected_stmt.get_final_froms()
    session_selects = [
        stmt
        for stmt in recorded
        if isinstance(stmt, Select) and stmt.get_final_froms() == expected_froms
    ]
    assert len(session_selects) == 1
    assert session_selects[0].compare(expected_stmt)


async def test_collect_mfa_session_revocations_with_device_session_keeps_device_push(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 8)
    target = await _account(db_session)
    other = await _account(db_session)
    kept_jti = _unique()
    kept_initial_key = _unique()
    kept = await _session(
        db_session,
        target,
        jti=kept_jti,
        signing_key=kept_initial_key,
    )
    other_jti = _unique()
    other_initial_key = _unique()
    other_target_session = await _session(
        db_session,
        target,
        jti=other_jti,
        signing_key=other_initial_key,
    )
    foreign = await _session(db_session, other)
    kept_endpoint = await _push(db_session, target, kept.id)
    await _push(db_session, target, other_target_session.id)
    await _push(db_session, target, None)
    foreign_endpoint = await _push(db_session, other, foreign.id)

    recorded = _record_statements(db_session, monkeypatch)
    pending = await lifecycle.collect_mfa_session_revocations(
        db_session,
        user_id=target.id,
        current_session_id=None,
        device_session_id=kept.id,
    )

    assert set(pending) == {
        lifecycle.MfaSessionRevocation(jti=kept_jti, expires_at=_EXPIRES_AT),
        lifecycle.MfaSessionRevocation(jti=other_jti, expires_at=_EXPIRES_AT),
    }
    assert kept.revoked_at is not None
    assert other_target_session.revoked_at is not None
    assert kept.signing_key != kept_initial_key
    assert len(kept.signing_key) == 43
    assert other_target_session.signing_key != other_initial_key
    assert len(other_target_session.signing_key) == 43
    assert foreign.revoked_at is None
    expected_lock = select(User.id).where(User.id == target.id).with_for_update()
    assert recorded[0].compare(expected_lock)
    assert recorded[0].get_execution_options().get("autoflush") is False
    expected_stmt = (
        select(ActiveSession)
        .where(ActiveSession.user_id == target.id)
        .where(ActiveSession.revoked_at.is_(None))
        .with_for_update(nowait=False)
    )
    expected_froms = expected_stmt.get_final_froms()
    session_selects = [
        stmt
        for stmt in recorded
        if isinstance(stmt, Select) and stmt.get_final_froms() == expected_froms
    ]
    assert len(session_selects) == 1
    assert session_selects[0].compare(expected_stmt)
    assert await _push_endpoints(db_session, target.id, other.id) == {
        kept_endpoint,
        foreign_endpoint,
    }
