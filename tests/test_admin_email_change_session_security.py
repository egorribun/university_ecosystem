"""An operator email change is a session-security boundary like a self change."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.api.deps.auth import _resolve_current_user
from app.core.localization import resolve_locale, translate
from app.models import ActiveSession, EmailChangeToken, PasswordResetToken, User
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.schemas.schemas import UserAdminUpdate
from app.services.auth.email_change import confirm_email_change_locked
from app.services.auth_service import AuthService, _hash_token
from app.services.user.profile_service import UserProfileService
from tests.fixtures.auth.auth_fixtures import create_access_token


def _request(method: str, path: str) -> Request:
    request = Request(
        {
            "type": "http",
            "headers": [],
            "query_string": b"",
            "path": path,
            "method": method,
        }
    )
    request.state.active_session = None
    return request


async def _seed_target(db_session, user: User) -> SimpleNamespace:
    """Two live sessions, one pending email change and one reset link."""
    access = [await create_access_token(str(user.id), db_session) for _ in range(2)]
    confirmation = secrets.token_urlsafe(32)
    db_session.add(
        EmailChangeToken(
            user_id=user.id,
            new_email=f"pending-{uuid4().hex}@example.net",
            token_hash=_hash_token(confirmation),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )
    )
    await AuthRepository(db_session).create_password_reset_token(
        user_id=user.id,
        token_hash=_hash_token(secrets.token_urlsafe(48)),
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    await db_session.commit()
    return SimpleNamespace(
        access_tokens=[token for token, _ in access],
        jtis=[str(session.jti) for _, session in access],
        confirmation=confirmation,
        epoch=await db_session.scalar(select(User.mfa_epoch).where(User.id == user.id)),
    )


async def _admin_update(db_session, user_id, update: UserAdminUpdate):
    service = UserProfileService(uow_from_session(db_session), MagicMock(), AsyncMock())
    return await service.admin_update_user(
        user_id,
        update,
        _request("PATCH", f"/users/{user_id}"),
        SimpleNamespace(id=uuid4(), role="admin"),
    )


async def _unused(db_session, model, user_id) -> int:
    rows = await db_session.scalars(
        select(model.id).where(model.user_id == user_id, model.used.is_(False))
    )
    return len(rows.all())


async def _revoked_at(db_session, jtis: list[str]) -> list[datetime | None]:
    rows = await db_session.execute(
        select(ActiveSession.jti, ActiveSession.revoked_at).where(
            ActiveSession.jti.in_(jtis)
        )
    )
    by_jti = dict(rows.tuples().all())
    return [by_jti[jti] for jti in jtis]


async def test_admin_email_change_revokes_sessions_and_pending_links(
    db_session, test_user, mock_global_redis, monkeypatch
) -> None:
    user_id = test_user.id
    target = await _seed_target(db_session, test_user)
    new_email = f"operator-moved-{uuid4().hex}@example.net"
    tombstones_at_commit: list[list[int]] = []
    real_commit = db_session.commit

    async def observe_commit() -> None:
        tombstones_at_commit.append(
            [await mock_global_redis.exists(f"revoked:jti:{j}") for j in target.jtis]
        )
        await real_commit()

    monkeypatch.setattr(db_session, "commit", observe_commit)
    updated = await _admin_update(db_session, user_id, UserAdminUpdate(email=new_email))
    monkeypatch.setattr(db_session, "commit", real_commit)

    # Durable tombstones exist before the security transaction commits.
    assert tombstones_at_commit == [[1, 1]]
    assert updated.email == new_email
    assert await db_session.scalar(
        select(User.mfa_epoch).where(User.id == user_id)
    ) == (target.epoch + 1)
    assert all(
        revoked is not None for revoked in await _revoked_at(db_session, target.jtis)
    )
    assert await _unused(db_session, EmailChangeToken, user_id) == 0
    assert await _unused(db_session, PasswordResetToken, user_id) == 0

    for access_token in target.access_tokens:
        with pytest.raises(HTTPException) as rejected:
            await _resolve_current_user(
                _request("GET", "/protected"), access_token, db_session
            )
        assert rejected.value.status_code == status.HTTP_401_UNAUTHORIZED

    confirm_request = _request("POST", "/auth/email/confirm")
    auth_service = AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db_session),
        user_repo=UserRepository(db_session),
        session_repo=ActiveSessionRepository(db_session),
        uow=uow_from_session(db_session),
    )
    with pytest.raises(HTTPException) as stale_confirmation:
        await confirm_email_change_locked(
            auth_service, test_user, target.confirmation, confirm_request
        )
    assert stale_confirmation.value.status_code == status.HTTP_400_BAD_REQUEST
    assert stale_confirmation.value.detail == translate(
        "errors.users.email_confirmation_invalid",
        locale=resolve_locale(request=confirm_request, user=test_user),
    )
    assert (
        await db_session.scalar(select(User.email).where(User.id == user_id))
        == new_email
    )


@pytest.mark.parametrize("change", ["case_only_email", "profile_only"])
async def test_admin_update_without_new_address_keeps_sessions(
    db_session, test_user, mock_global_redis, change: str
) -> None:
    user_id = test_user.id
    target = await _seed_target(db_session, test_user)
    update = (
        UserAdminUpdate(email=test_user.email.upper(), full_name="Renamed Person")
        if change == "case_only_email"
        else UserAdminUpdate(full_name="Renamed Person")
    )

    await _admin_update(db_session, user_id, update)

    assert (
        await db_session.scalar(select(User.mfa_epoch).where(User.id == user_id))
        == target.epoch
    )
    assert await _revoked_at(db_session, target.jtis) == [None, None]
    for jti in target.jtis:
        assert await mock_global_redis.exists(f"revoked:jti:{jti}") == 0
    assert await _unused(db_session, EmailChangeToken, user_id) == 1
    assert await _unused(db_session, PasswordResetToken, user_id) == 1


@pytest.mark.parametrize("outcome", ["applied", "address-taken", "clash-on-save"])
async def test_confirming_a_new_address(
    db_session, test_user, mock_global_redis, monkeypatch, outcome: str
) -> None:
    user_id = test_user.id
    target = await _seed_target(db_session, test_user)
    auth_service = AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db_session),
        user_repo=UserRepository(db_session),
        session_repo=ActiveSessionRepository(db_session),
        uow=uow_from_session(db_session),
    )
    request = _request("POST", "/auth/email/confirm")
    request.scope["query_string"] = b"lang=ru"
    if outcome == "address-taken":
        monkeypatch.setattr(
            auth_service.user_repo,
            "check_email_exists",
            AsyncMock(return_value=True),
        )
    if outcome == "clash-on-save":
        monkeypatch.setattr(
            auth_service.uow,
            "flush",
            AsyncMock(side_effect=IntegrityError("UPDATE", {}, Exception())),
        )
    if outcome != "applied":
        with pytest.raises(HTTPException) as refused:
            await confirm_email_change_locked(
                auth_service, test_user, target.confirmation, request
            )
        assert refused.value.detail == "Этот email уже используется другим аккаунтом"
    else:
        await confirm_email_change_locked(
            auth_service, test_user, target.confirmation, request
        )
        assert (
            await db_session.scalar(
                select(User.email_verified_at).where(User.id == user_id)
            )
            is not None
        )
