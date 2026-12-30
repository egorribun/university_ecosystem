"""Confirming an email change: what is accepted, refused and left behind."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pyotp
import pytest
from fastapi import HTTPException, Request
from sqlalchemy import inspect, select

from app.auth.mfa import MFA_METHOD_EMAIL_OTP
from app.core.exceptions.domain import EntityNotFound
from app.models import (
    ActiveSession,
    EmailChangeToken,
    MfaChallenge,
    MfaTotpEnrollment,
    TrustedDevice,
    User,
)
from app.models.user_loaders import USER_MFA_RELATIONSHIP_NAMES
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.services.auth import email_change
from app.services.auth_service import AuthService, _hash_token
from tests.fixtures.auth.auth_fixtures import create_access_token

_INVALID_EN = "The email confirmation link is invalid or has expired"
_CONFLICT_EN = "That email is already used by another account"
_INVALID_RU = "Ссылка для подтверждения email недействительна или устарела"


def _request(accept_language: str = "en") -> Request:
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/v1/users/me/email/confirm",
            "query_string": b"",
            "headers": [(b"accept-language", accept_language.encode())],
        }
    )


def _service(db_session: Any) -> AuthService:
    return AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db_session),
        user_repo=UserRepository(db_session),
        session_repo=ActiveSessionRepository(db_session),
        uow=uow_from_session(db_session),
    )


async def _link(
    db_session: Any,
    user_id: Any,
    *,
    new_email: str | None = None,
    expires_at: datetime | None = None,
    used: bool = False,
) -> str:
    """Store one pending email change and return the token of its link."""
    token = secrets.token_urlsafe(32)
    db_session.add(
        EmailChangeToken(
            user_id=user_id,
            new_email=new_email or f"moved-{uuid4().hex}@example.net",
            token_hash=_hash_token(token),
            expires_at=expires_at or datetime.now(UTC) + timedelta(hours=1),
            used=used,
        )
    )
    await db_session.commit()
    return token


async def _used_flags(db_session: Any, user_id: Any) -> list[bool]:
    rows = await db_session.scalars(
        select(EmailChangeToken.used).where(EmailChangeToken.user_id == user_id)
    )
    return list(rows)


def _challenge(user_id: Any, method: str) -> MfaChallenge:
    return MfaChallenge(
        user_id=user_id,
        challenge_type="otp",
        flow="login",
        session_identifier=uuid4().hex,
        client_fingerprint=uuid4().hex,
        method=method,
        recipient_digest=uuid4().hex if method == MFA_METHOD_EMAIL_OTP else None,
        token_digest=uuid4().hex,
        token_key_id="test",
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
    )


def _device(user_id: Any) -> TrustedDevice:
    return TrustedDevice(
        user_id=user_id,
        token_hash=uuid4().hex,
        token_key_id="test",
        binding_digest=uuid4().hex,
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("epoch", [0, 3])
async def test_confirmation_moves_the_address_and_ends_email_based_trust(
    db_session,
    test_user,
    mock_global_redis,
    epoch: int,
) -> None:
    test_user.mfa_epoch = epoch
    test_user.mfa_default_method = MFA_METHOD_EMAIL_OTP
    test_user.email_mfa_enabled_at = datetime.now(UTC)
    user_id = test_user.id
    new_email = f"moved-{uuid4().hex}@example.net"
    token = await _link(db_session, user_id, new_email=new_email)
    await _link(db_session, user_id)
    test_user.pending_email = new_email
    service = _service(db_session)
    request = _request()
    before = datetime.now(UTC)

    result = await email_change.confirm_email_change_locked(
        service, test_user, token, request
    )

    assert result.email == new_email
    assert before <= result.email_verified_at.replace(tzinfo=UTC)
    assert result.email_verified_at.replace(tzinfo=UTC) <= datetime.now(UTC)
    assert result.email_mfa_enabled_at is None
    assert result.mfa_epoch == epoch + 1
    assert result.mfa_default_method is None
    assert result.pending_email is None
    assert not set(USER_MFA_RELATIONSHIP_NAMES) & inspect(result).unloaded
    assert await _used_flags(db_session, user_id) == [True, True]
    assert request.state.rotate_csrf is True
    service.audit.log.assert_called_once_with(
        "users.email.changed", request, user_id=user_id, reason="confirmed"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("authenticator", "expected"), [(True, (True, "totp")), (False, (False, None))]
)
async def test_only_a_factor_independent_of_the_old_address_stays_required(
    db_session,
    test_user,
    mock_global_redis,
    authenticator: bool,
    expected: tuple[bool, str | None],
) -> None:
    test_user.mfa_required = True
    test_user.mfa_default_method = MFA_METHOD_EMAIL_OTP
    test_user.email_mfa_enabled_at = datetime.now(UTC)
    if authenticator:
        db_session.add(
            MfaTotpEnrollment(
                user_id=test_user.id,
                secret=pyotp.random_base32(),
                is_active=True,
                confirmed_at=datetime.now(UTC),
            )
        )
    user_id = test_user.id
    token = await _link(db_session, user_id)

    result = await email_change.confirm_email_change_locked(
        _service(db_session), test_user, token, _request()
    )

    stored = await db_session.execute(
        select(User.mfa_required, User.mfa_default_method).where(User.id == user_id)
    )
    assert stored.tuples().one() == expected
    assert len(result.totp_enrollments) == (1 if authenticator else 0)


@pytest.mark.asyncio
async def test_confirmation_drops_only_the_owners_email_challenges_and_devices(
    db_session, test_user, user_factory, mock_global_redis
) -> None:
    other = await user_factory()
    email_mine = _challenge(test_user.id, MFA_METHOD_EMAIL_OTP)
    totp_mine = _challenge(test_user.id, "totp")
    email_other = _challenge(other.id, MFA_METHOD_EMAIL_OTP)
    device_mine, device_other = _device(test_user.id), _device(other.id)
    db_session.add_all([email_mine, totp_mine, email_other, device_mine, device_other])
    token = await _link(db_session, test_user.id)
    kept_challenges = {totp_mine.id, email_other.id}
    kept_device = device_other.id

    await email_change.confirm_email_change_locked(
        _service(db_session), test_user, token, _request()
    )

    assert set(await db_session.scalars(select(MfaChallenge.id))) == kept_challenges
    assert list(await db_session.scalars(select(TrustedDevice.id))) == [kept_device]


@pytest.mark.asyncio
async def test_every_session_is_tombstoned_before_the_change_is_committed(
    db_session, test_user, mock_global_redis, monkeypatch
) -> None:
    user_id = test_user.id
    sessions = [await create_access_token(str(user_id), db_session) for _ in range(2)]
    jtis = [str(session.jti) for _, session in sessions]
    token = await _link(db_session, user_id)
    tombstones_at_commit: list[list[int]] = []
    real_commit = db_session.commit

    async def observe_commit() -> None:
        tombstones_at_commit.append(
            [await mock_global_redis.exists(f"revoked:jti:{jti}") for jti in jtis]
        )
        await real_commit()

    monkeypatch.setattr(db_session, "commit", observe_commit)
    await email_change.confirm_email_change_locked(
        _service(db_session), test_user, token, _request()
    )
    monkeypatch.setattr(db_session, "commit", real_commit)

    assert tombstones_at_commit == [[1, 1]]
    revoked = await db_session.scalars(
        select(ActiveSession.revoked_at).where(ActiveSession.user_id == user_id)
    )
    assert all(moment is not None for moment in revoked)


@pytest.mark.asyncio
async def test_a_separate_caller_object_no_longer_shows_a_pending_address(
    db_session, test_user, mock_global_redis
) -> None:
    token = await _link(db_session, test_user.id)
    caller = User(id=test_user.id)
    caller.pending_email = "pending@example.net"

    result = await email_change.confirm_email_change_locked(
        _service(db_session), caller, token, _request()
    )

    assert result is not caller
    assert caller.pending_email is None


@pytest.mark.asyncio
async def test_a_missing_account_is_reported_by_its_identifier(db_session) -> None:
    missing = uuid4()

    with pytest.raises(EntityNotFound) as raised:
        await email_change.confirm_email_change_locked(
            _service(db_session), SimpleNamespace(id=missing), "token", _request()
        )

    assert raised.value.details == {"entity": "User", "identifier": missing}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("header", "account", "detail"),
    [
        ("ru", None, _INVALID_RU),
        ("en", None, _INVALID_EN),
        ("ru", "en", _INVALID_EN),
    ],
)
@pytest.mark.parametrize(
    "link", ["unknown", "of another account", "expired", "already used"]
)
async def test_an_unusable_link_is_refused_in_the_callers_language(
    db_session,
    test_user,
    user_factory,
    link: str,
    header: str,
    account: str | None,
    detail: str,
) -> None:
    other = await user_factory()
    if link == "unknown":
        token = "no-such-link"
    elif link == "expired":
        token = await _link(
            db_session,
            test_user.id,
            expires_at=datetime.now(UTC) - timedelta(minutes=1),
        )
    elif link == "already used":
        token = await _link(db_session, test_user.id, used=True)
    else:
        token = await _link(db_session, other.id)
    caller = SimpleNamespace(id=test_user.id)
    caller.preferred_language = account
    request = _request(header)
    old_email = test_user.email

    with pytest.raises(HTTPException) as raised:
        await email_change.confirm_email_change_locked(
            _service(db_session), caller, token, request
        )

    assert (raised.value.status_code, raised.value.detail) == (400, detail)
    await db_session.refresh(test_user)
    assert test_user.email == old_email


@pytest.mark.asyncio
async def test_the_same_link_confirms_only_once(
    db_session, test_user, mock_global_redis
) -> None:
    token = await _link(db_session, test_user.id)
    service = _service(db_session)
    first = await email_change.confirm_email_change_locked(
        service, test_user, token, _request()
    )
    changed_to, epoch = first.email, first.mfa_epoch

    with pytest.raises(HTTPException) as again:
        await email_change.confirm_email_change_locked(
            service, test_user, token, _request()
        )

    assert (again.value.status_code, again.value.detail) == (400, _INVALID_EN)
    await db_session.refresh(test_user)
    assert (test_user.email, test_user.mfa_epoch) == (changed_to, epoch)


@pytest.mark.asyncio
async def test_a_link_expiring_this_instant_is_already_expired(
    db_session, test_user, monkeypatch
) -> None:
    instant = datetime.now(UTC) + timedelta(minutes=10)
    token = await _link(db_session, test_user.id, expires_at=instant)

    class _Stopped(datetime):
        @classmethod
        def now(cls, tz: Any = None) -> datetime:
            return instant

    monkeypatch.setattr(email_change, "datetime", _Stopped)

    with pytest.raises(HTTPException) as raised:
        await email_change.confirm_email_change_locked(
            _service(db_session), test_user, token, _request()
        )

    assert (raised.value.status_code, raised.value.detail) == (400, _INVALID_EN)


@pytest.mark.asyncio
async def test_an_address_taken_meanwhile_consumes_every_pending_link(
    db_session, test_user, user_factory
) -> None:
    other = await user_factory()
    token = await _link(db_session, test_user.id, new_email=other.email)
    await _link(db_session, test_user.id)
    await _link(db_session, other.id)
    user_id, other_id, old_email = test_user.id, other.id, test_user.email
    test_user.pending_email = other.email

    with pytest.raises(HTTPException) as raised:
        await email_change.confirm_email_change_locked(
            _service(db_session), test_user, token, _request()
        )

    assert (raised.value.status_code, raised.value.detail) == (400, _CONFLICT_EN)
    assert test_user.pending_email is None
    await db_session.rollback()
    assert await _used_flags(db_session, user_id) == [True, True]
    assert await _used_flags(db_session, other_id) == [False]
    assert (
        await db_session.scalar(select(User.email).where(User.id == user_id))
        == old_email
    )


@pytest.mark.asyncio
async def test_an_address_taken_at_write_time_is_refused_and_nothing_is_kept(
    db_session, test_user, user_factory, monkeypatch
) -> None:
    other = await user_factory()
    token = await _link(db_session, test_user.id, new_email=other.email)
    user_id, old_email = test_user.id, test_user.email
    service = _service(db_session)
    # The other account takes the address between the check and the write.
    monkeypatch.setattr(
        service.user_repo, "check_email_exists", AsyncMock(return_value=False)
    )

    with pytest.raises(HTTPException) as raised:
        await email_change.confirm_email_change_locked(
            service, test_user, token, _request()
        )

    assert (raised.value.status_code, raised.value.detail) == (400, _CONFLICT_EN)
    assert await _used_flags(db_session, user_id) == [False]
    assert (
        await db_session.scalar(select(User.email).where(User.id == user_id))
        == old_email
    )
    service.audit.log.assert_not_called()
