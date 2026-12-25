"""Password-reset links must not outlive an email, password or epoch change."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import HTTPException, Request, status
from sqlalchemy import select

from app.auth.mfa import (
    disable_email_mfa,
    publish_mfa_session_revocations,
    reset_user_mfa,
)
from app.auth.security import get_password_hash
from app.core.localization import resolve_locale, translate
from app.models import EmailChangeToken, PasswordResetToken, User
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.schemas.schemas import UserAdminUpdate, UserPasswordChangeIn
from app.services.auth.email_change import confirm_email_change_locked
from app.services.auth_service import AuthService, _hash_token
from app.services.user.profile_service import UserProfileService
from tests.helpers.synthetic_credentials import make_test_password


def _request(path: str) -> Request:
    request = Request(
        {
            "type": "http",
            "headers": [],
            "query_string": b"",
            "path": path,
            "method": "POST",
        }
    )
    request.state.active_session = None
    return request


def _auth_service(db_session) -> AuthService:
    return AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db_session),
        user_repo=UserRepository(db_session),
        session_repo=ActiveSessionRepository(db_session),
        uow=uow_from_session(db_session),
    )


def _profile_service(db_session) -> UserProfileService:
    return UserProfileService(uow_from_session(db_session), MagicMock(), AsyncMock())


def _admin() -> SimpleNamespace:
    return SimpleNamespace(id=uuid4(), role="admin")


async def _issue_reset_link(db_session, user: User) -> str:
    link_token = secrets.token_urlsafe(48)
    await AuthRepository(db_session).create_password_reset_token(
        user_id=user.id,
        token_hash=_hash_token(link_token),
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    await db_session.commit()
    return link_token


async def _stored_hash(db_session, user_id) -> str:
    stored = await db_session.scalar(
        select(User.hashed_password).where(User.id == user_id)
    )
    assert stored is not None
    return stored


async def _unused_links(db_session, user_id) -> int:
    rows = await db_session.scalars(
        select(PasswordResetToken.id).where(
            PasswordResetToken.user_id == user_id,
            PasswordResetToken.used.is_(False),
        )
    )
    return len(rows.all())


async def _assert_link_rejected(db_session, user_id, link_token: str) -> None:
    before = await _stored_hash(db_session, user_id)
    request = _request("/auth/password/reset")
    with patch("app.auth.security.validate_password_hibp", AsyncMock()):
        with pytest.raises(HTTPException) as rejected:
            await _auth_service(db_session).perform_password_reset(
                link_token, make_test_password(), request
            )

    assert rejected.value.status_code == status.HTTP_400_BAD_REQUEST
    assert rejected.value.detail == translate(
        "errors.password.invalid_or_expired_link",
        locale=resolve_locale(request=request),
    )
    assert await _stored_hash(db_session, user_id) == before


async def test_confirmed_email_change_invalidates_prior_reset_link(
    db_session, test_user, user_factory
) -> None:
    user_id = test_user.id
    bystander = await user_factory()
    await _issue_reset_link(db_session, bystander)
    link_token = await _issue_reset_link(db_session, test_user)
    confirmation = secrets.token_urlsafe(32)
    db_session.add(
        EmailChangeToken(
            user_id=user_id,
            new_email=f"moved-{uuid4().hex}@example.net",
            token_hash=_hash_token(confirmation),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )
    )
    await db_session.commit()

    await confirm_email_change_locked(
        _auth_service(db_session),
        test_user,
        confirmation,
        _request("/auth/email/confirm"),
    )

    await _assert_link_rejected(db_session, user_id, link_token)
    assert await _unused_links(db_session, user_id) == 0
    # Invalidation is scoped to the changed account.
    assert await _unused_links(db_session, bystander.id) == 1


async def test_password_change_invalidates_prior_reset_link(
    db_session, test_user
) -> None:
    user_id = test_user.id
    current = make_test_password()
    replacement = make_test_password(excluding=(current,))
    test_user.hashed_password = await get_password_hash(current)
    await db_session.commit()
    link_token = await _issue_reset_link(db_session, test_user)

    with patch("app.services.auth_service.validate_password_hibp", AsyncMock()):
        assert await _auth_service(db_session).change_password(
            test_user,
            UserPasswordChangeIn(current_password=current, new_password=replacement),
            _request("/users/me/password"),
        ) == (True, 0)

    await _assert_link_rejected(db_session, user_id, link_token)
    assert await _unused_links(db_session, user_id) == 0


async def test_admin_email_change_invalidates_prior_reset_link(
    db_session, test_user
) -> None:
    user_id = test_user.id
    link_token = await _issue_reset_link(db_session, test_user)
    new_email = f"admin-moved-{uuid4().hex}@example.net"

    updated = await _profile_service(db_session).admin_update_user(
        user_id,
        UserAdminUpdate(email=new_email),
        _request(f"/users/{user_id}"),
        _admin(),
    )

    assert updated.email == new_email
    await _assert_link_rejected(db_session, user_id, link_token)
    assert await _unused_links(db_session, user_id) == 0


@pytest.mark.parametrize("change", ["full_name", "same_email"])
async def test_admin_update_without_email_change_keeps_reset_link(
    db_session, test_user, change: str
) -> None:
    user_id = test_user.id
    link_token = await _issue_reset_link(db_session, test_user)
    update = (
        UserAdminUpdate(full_name="Renamed Person")
        if change == "full_name"
        else UserAdminUpdate(email=test_user.email.upper())
    )

    await _profile_service(db_session).admin_update_user(
        user_id, update, _request(f"/users/{user_id}"), _admin()
    )

    assert await _unused_links(db_session, user_id) == 1
    before = await _stored_hash(db_session, user_id)
    with patch("app.auth.security.validate_password_hibp", AsyncMock()):
        await _auth_service(db_session).perform_password_reset(
            link_token, make_test_password(), _request("/auth/password/reset")
        )
    assert await _stored_hash(db_session, user_id) != before


async def test_mfa_reset_invalidates_prior_reset_link(db_session, test_user) -> None:
    user_id = test_user.id
    link_token = await _issue_reset_link(db_session, test_user)

    stats = await reset_user_mfa(db_session, user=test_user)
    await publish_mfa_session_revocations(stats.session_revocations)
    await db_session.commit()

    await _assert_link_rejected(db_session, user_id, link_token)
    assert await _unused_links(db_session, user_id) == 0


async def test_email_factor_disable_invalidates_prior_reset_link(
    db_session, test_user
) -> None:
    """Other epoch-advancing transitions share the same invalidation point."""
    user_id = test_user.id
    link_token = await _issue_reset_link(db_session, test_user)

    pending = await disable_email_mfa(db_session, user=test_user)
    await publish_mfa_session_revocations(pending)
    await db_session.commit()

    await _assert_link_rejected(db_session, user_id, link_token)


async def test_password_reset_invalidates_a_pending_email_change_link(
    async_client, db_session, test_user
) -> None:
    user_id, email = test_user.id, test_user.email
    replacement = make_test_password()
    reset_link = await _issue_reset_link(db_session, test_user)
    email_link = secrets.token_urlsafe(32)
    db_session.add(
        EmailChangeToken(
            user_id=user_id,
            new_email=f"moved-{uuid4().hex}@example.net",
            token_hash=_hash_token(email_link),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )
    )
    await db_session.commit()

    with (
        patch("app.services.auth_service.validate_password_hibp", AsyncMock()),
        patch("app.auth.security.validate_password_hibp", AsyncMock()),
    ):
        reset = await async_client.post(
            "/password/reset", json={"token": reset_link, "password": replacement}
        )
    assert reset.status_code == status.HTTP_200_OK, reset.text
    signed_in = await async_client.post(
        "/auth/login", data={"username": email, "password": replacement}
    )
    assert signed_in.status_code == status.HTTP_200_OK, signed_in.text
    headers = {"Authorization": f"Bearer {signed_in.cookies.get('access_token_v2')}"}
    async_client.cookies.clear()

    confirmed = await async_client.post(
        "/users/me/email/confirm", json={"token": email_link}, headers=headers
    )

    assert confirmed.status_code == status.HTTP_400_BAD_REQUEST, confirmed.text
    stored = await db_session.scalar(select(User.email).where(User.id == user_id))
    assert stored == email
