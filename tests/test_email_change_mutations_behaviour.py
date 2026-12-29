"""Behavioral tests for push retention when confirming an email change."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import Request
from sqlalchemy import select

from app.models import ActiveSession, EmailChangeToken, PushSubscription
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.services.auth import email_change
from app.services.auth_service import AuthService, _hash_token
from tests.fixtures.auth.auth_fixtures import create_access_token


def _request() -> Request:
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/v1/users/me/email/confirm",
            "query_string": b"",
            "headers": [(b"accept-language", b"en")],
        }
    )


def _service(db_session) -> AuthService:
    return AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db_session),
        user_repo=UserRepository(db_session),
        session_repo=ActiveSessionRepository(db_session),
        uow=uow_from_session(db_session),
    )


@pytest.mark.asyncio
async def test_confirmation_ends_every_session_and_keeps_only_confirming_browsers_push(
    db_session,
    test_user,
    user_factory,
    mock_global_redis,
) -> None:
    user_id = test_user.id
    other = await user_factory()
    other_id = other.id
    _, current_session = await create_access_token(str(user_id), db_session)
    _, other_session = await create_access_token(str(user_id), db_session)
    current_session_id = current_session.id
    other_session_id = other_session.id
    jtis = [str(current_session.jti), str(other_session.jti)]

    subscriptions = {
        "keep": PushSubscription(
            user_id=user_id,
            session_id=current_session_id,
            endpoint="https://push.example.test/email-keep",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "other_session": PushSubscription(
            user_id=user_id,
            session_id=other_session_id,
            endpoint="https://push.example.test/email-other-session",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "unbound": PushSubscription(
            user_id=user_id,
            session_id=None,
            endpoint="https://push.example.test/email-unbound",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "foreign_same": PushSubscription(
            user_id=other_id,
            session_id=current_session_id,
            endpoint="https://push.example.test/email-foreign-same",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "foreign_unbound": PushSubscription(
            user_id=other_id,
            session_id=None,
            endpoint="https://push.example.test/email-foreign-unbound",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
    }
    token = secrets.token_urlsafe(32)
    db_session.add_all(subscriptions.values())
    db_session.add(
        EmailChangeToken(
            user_id=user_id,
            new_email="confirmed-next@example.net",
            token_hash=_hash_token(token),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )
    )
    await db_session.flush()
    sub_ids = {name: row.id for name, row in subscriptions.items()}
    await db_session.commit()

    request = _request()
    request.state.active_session = current_session

    await email_change.confirm_email_change_locked(
        _service(db_session), test_user, token, request
    )

    await db_session.rollback()
    remaining = set(await db_session.scalars(select(PushSubscription.id)))
    assert remaining == {
        sub_ids["keep"],
        sub_ids["foreign_same"],
        sub_ids["foreign_unbound"],
    }
    rows = await db_session.execute(
        select(ActiveSession.jti, ActiveSession.revoked_at).where(
            ActiveSession.jti.in_(jtis)
        )
    )
    revoked_by_jti = dict(rows.tuples().all())
    assert set(revoked_by_jti) == set(jtis)
    assert all(revoked_by_jti[jti] is not None for jti in jtis)
    for jti in jtis:
        assert await mock_global_redis.exists(f"revoked:jti:{jti}") == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("session_state", ["absent", "none", "non_uuid"])
async def test_confirmation_without_active_sign_in_retires_all_owners_push_rows(
    db_session,
    test_user,
    user_factory,
    mock_global_redis,
    session_state: str,
) -> None:
    user_id = test_user.id
    other = await user_factory()
    other_id = other.id
    _, own_session = await create_access_token(str(user_id), db_session)
    own_session_id = own_session.id
    own_jti = str(own_session.jti)

    subscriptions = {
        "own": PushSubscription(
            user_id=user_id,
            session_id=own_session_id,
            endpoint="https://push.example.test/email-nosession-own",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "unbound": PushSubscription(
            user_id=user_id,
            session_id=None,
            endpoint="https://push.example.test/email-nosession-unbound",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "foreign": PushSubscription(
            user_id=other_id,
            session_id=own_session_id,
            endpoint="https://push.example.test/email-nosession-foreign",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
    }
    token = secrets.token_urlsafe(32)
    db_session.add_all(subscriptions.values())
    db_session.add(
        EmailChangeToken(
            user_id=user_id,
            new_email="confirmed-nosession@example.net",
            token_hash=_hash_token(token),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )
    )
    await db_session.flush()
    sub_ids = {name: row.id for name, row in subscriptions.items()}
    await db_session.commit()

    request = _request()
    if session_state == "none":
        request.state.active_session = None
    elif session_state == "non_uuid":
        request.state.active_session = SimpleNamespace(id="not-a-uuid")

    await email_change.confirm_email_change_locked(
        _service(db_session), test_user, token, request
    )

    await db_session.rollback()
    remaining = set(await db_session.scalars(select(PushSubscription.id)))
    assert remaining == {sub_ids["foreign"]}
    revoked_at = await db_session.scalar(
        select(ActiveSession.revoked_at).where(ActiveSession.id == own_session_id)
    )
    assert revoked_at is not None
    assert await mock_global_redis.exists(f"revoked:jti:{own_jti}") == 1
