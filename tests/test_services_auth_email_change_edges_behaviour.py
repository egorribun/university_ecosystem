"""Edge behaviour for confirming a pending email-change link."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from unittest.mock import MagicMock

import pytest
from sqlalchemy import select
from starlette.requests import Request

from app.models import EmailChangeToken, User
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.services.auth.email_change import confirm_email_change_locked
from app.services.auth_service import AuthService, _hash_token

if TYPE_CHECKING:
    import fakeredis.aioredis
    from sqlalchemy.ext.asyncio import AsyncSession


def _make_request(accept_language: str = "en") -> Request:
    return Request(
        scope={
            "type": "http",
            "method": "POST",
            "path": "/api/v1/users/me/email/confirm",
            "query_string": b"",
            "headers": [(b"accept-language", accept_language.encode("latin-1"))],
        }
    )


def _make_service(db_session: AsyncSession) -> AuthService:
    return AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db_session),
        user_repo=UserRepository(db_session),
        session_repo=ActiveSessionRepository(db_session),
        uow=uow_from_session(db_session),
    )


@pytest.mark.asyncio
async def test_confirming_own_current_email_succeeds_without_conflict(
    db_session: AsyncSession,
    test_user: User,
    mock_global_redis: fakeredis.aioredis.FakeRedis,
) -> None:
    user_id = test_user.id
    original_email = test_user.email
    test_user.email_verified_at = None
    test_user.mfa_epoch = 2
    token = secrets.token_urlsafe(32)
    db_session.add(
        EmailChangeToken(
            user_id=user_id,
            new_email=original_email,
            token_hash=_hash_token(token),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            used=False,
        )
    )
    await db_session.commit()
    test_user.pending_email = original_email
    service = _make_service(db_session)
    request = _make_request()
    before = datetime.now(UTC)

    result = await confirm_email_change_locked(service, test_user, token, request)

    after = datetime.now(UTC)
    verified_at = result.email_verified_at
    assert verified_at is not None
    if verified_at.tzinfo is None:
        verified_at = verified_at.replace(tzinfo=UTC)
    assert result.email == original_email
    assert (
        await db_session.scalar(select(User.email).where(User.id == user_id))
        == original_email
    )
    assert before <= verified_at <= after
    assert result.mfa_epoch == 3
    assert result.pending_email is None
    used_flags = list(
        await db_session.scalars(
            select(EmailChangeToken.used).where(EmailChangeToken.user_id == user_id)
        )
    )
    assert used_flags == [True]
    assert request.state.rotate_csrf is True
    service.audit.log.assert_called_once_with(
        "users.email.changed", request, user_id=user_id, reason="confirmed"
    )
