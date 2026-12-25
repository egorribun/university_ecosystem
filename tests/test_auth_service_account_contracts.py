"""Password change, email change and password reset against a real database.

The service runs with its real repositories and unit of work. Only the outer
boundaries are replaced: the breached-password lookup, the mail queue and the
audit sink.
"""

from __future__ import annotations

import asyncio
import logging
import secrets
import time
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, call
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import BackgroundTasks, HTTPException, Request
from sqlalchemy import delete, select

import app.services.auth_service as auth_module
from app.auth.constants import MFA_METHOD_EMAIL_OTP
from app.auth.security import get_password_hash, verify_password
from app.core.config import settings
from app.core.exceptions.domain import EntityNotFound
from app.core.localization import translate
from app.core.ratelimit.exceptions import RateLimitExceeded
from app.models import (
    ActiveSession,
    EmailChangeToken,
    MfaChallenge,
    MfaTotpEnrollment,
    PasswordResetToken,
    TrustedDevice,
    User,
    UserProfile,
)
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.schemas import schemas
from app.services.auth_service import (
    AuthService,
    _hash_token,
    attach_pending_email,
    attach_pending_email_sync,
)
from app.tasks import email as email_tasks
from tests.fixtures.auth.auth_fixtures import create_access_token
from tests.helpers.synthetic_credentials import (
    make_test_password,
    make_test_totp_secret,
)

_CURRENT = make_test_password()
_REPLACEMENT = make_test_password()


@pytest.fixture(autouse=True)
def breach_lookup(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    lookup = AsyncMock(return_value=None)
    monkeypatch.setattr(auth_module, "validate_password_hibp", lookup)
    monkeypatch.setattr("app.auth.security.validate_password_hibp", lookup)
    return lookup


@pytest.fixture
def mail(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    queued = AsyncMock()
    monkeypatch.setattr(email_tasks.send_auth_email, "kick", queued)
    return queued


def _service(db: Any) -> AuthService:
    return AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db),
        user_repo=UserRepository(db),
        session_repo=ActiveSessionRepository(db),
        uow=uow_from_session(db),
    )


def _request(language: str | None = None, session: Any = None) -> Request:
    headers = [] if language is None else [(b"accept-language", language.encode())]
    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/account",
            "query_string": b"",
            "headers": headers,
        }
    )
    request.state.active_session = session
    return request


async def _account(db: Any, **fields: Any) -> User:
    fields.setdefault("email", f"owner-{uuid.uuid4().hex}@example.com")
    user = User(hashed_password=await get_password_hash(_CURRENT), **fields)
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user


async def _column(db: Any, column: Any, *where: Any) -> list[Any]:
    return list((await db.scalars(select(column).where(*where))).all())


async def _stored(db: Any, user_id: uuid.UUID, column: Any) -> Any:
    return await db.scalar(select(column).where(User.id == user_id))


def _refused(
    raised: pytest.ExceptionInfo[HTTPException], key: str, locale: str
) -> None:
    assert raised.value.detail == translate(key, locale=locale)


# Password change


def _change(current: str = _CURRENT, new: str = _REPLACEMENT) -> Any:
    return schemas.UserPasswordChangeIn(current_password=current, new_password=new)


@pytest.mark.parametrize(
    ("knows_current", "key"),
    [
        (False, "errors.users.invalid_password"),
        (True, "errors.users.password_same"),
    ],
)
async def test_password_change_is_refused_in_the_account_language(
    db_session, breach_lookup, knows_current, key
) -> None:
    user = await _account(db_session)
    user.preferred_locale = "ru"
    given = _CURRENT if knows_current else _REPLACEMENT
    service = _service(db_session)
    original = user.hashed_password

    with pytest.raises(HTTPException) as raised:
        await service.change_password(user, _change(given, given), _request("en"))

    assert raised.value.status_code == 400
    _refused(raised, key, "ru")
    assert await _stored(db_session, user.id, User.hashed_password) == original
    breach_lookup.assert_not_awaited()
    service.audit.log.assert_not_called()


async def test_breached_password_is_refused_in_the_request_language(
    db_session, breach_lookup
) -> None:
    breach_lookup.side_effect = ValueError("seen in a breach")
    user = await _account(db_session)
    service = _service(db_session)
    original = user.hashed_password

    with pytest.raises(HTTPException) as raised:
        await service.change_password(user, _change(), _request("ru"))

    assert raised.value.status_code == 400
    assert raised.value.detail == translate(
        "errors.common.bad_request", locale="ru", reason="seen in a breach"
    )
    breach_lookup.assert_awaited_once_with(_REPLACEMENT, locale="ru")
    assert await _stored(db_session, user.id, User.hashed_password) == original
    assert await _stored(db_session, user.id, User.mfa_epoch) == 0


async def test_password_change_keeps_only_the_session_that_asked(
    db_session, mock_global_redis
) -> None:
    user = await _account(db_session)
    _, current = await create_access_token(str(user.id), db_session)
    _, other = await create_access_token(str(user.id), db_session)
    await mock_global_redis.set(f"session:v2:{current.jti}", "cached")
    service = _service(db_session)
    request = _request(session=current)

    result = await service.change_password(user, _change(), request)

    assert result == (True, 1)
    stored_hash = await _stored(db_session, user.id, User.hashed_password)
    assert await verify_password(_REPLACEMENT, stored_hash)
    assert user.hashed_password == stored_hash
    assert user.mfa_epoch == 1
    assert current.mfa_epoch == 1
    assert await _column(
        db_session, ActiveSession.id, ActiveSession.revoked_at.is_(None)
    ) == [current.id]
    assert await _column(
        db_session, ActiveSession.mfa_epoch, ActiveSession.id == current.id
    ) == [1]
    assert await mock_global_redis.exists(f"revoked:jti:{other.jti}") == 1
    assert await mock_global_redis.exists(f"revoked:jti:{current.jti}") == 0
    assert await mock_global_redis.exists(f"session:v2:{current.jti}") == 0
    assert request.state.rotate_csrf is True
    assert service.audit.log.call_args_list == [
        call(
            "users.password.changed",
            request,
            user_id=user.id,
            reason="user_update",
            extra={"revoked_sessions": 1},
        )
    ]


async def test_password_change_without_a_session_ends_every_session(
    db_session, mock_global_redis
) -> None:
    user = await _account(db_session)
    await create_access_token(str(user.id), db_session)
    await create_access_token(str(user.id), db_session)

    result = await _service(db_session).change_password(user, _change(), _request())

    assert result == (True, 2)
    assert (
        await _column(db_session, ActiveSession.id, ActiveSession.revoked_at.is_(None))
        == []
    )


async def test_password_change_loses_to_a_concurrent_change(db_session) -> None:
    user = await _account(db_session)
    _, session = await create_access_token(str(user.id), db_session)
    stale = SimpleNamespace(id=user.id, hashed_password=user.hashed_password)
    winner = await get_password_hash(make_test_password())
    user.hashed_password = winner
    await db_session.commit()
    user_id, session_id = user.id, session.id
    service = _service(db_session)

    with pytest.raises(HTTPException) as raised:
        await service.change_password(stale, _change(), _request("ru"))

    assert raised.value.status_code == 401
    _refused(raised, "errors.auth.credentials_invalid", "ru")
    assert await _stored(db_session, user_id, User.hashed_password) == winner
    assert await _column(
        db_session, ActiveSession.id, ActiveSession.revoked_at.is_(None)
    ) == [session_id]
    service.audit.log.assert_not_called()


# Email change request


def _email_change(email: str, password: str = _CURRENT) -> Any:
    # The service validates the address itself, so the input is not pre-validated.
    return SimpleNamespace(email=email, password=password)


async def _pending_rows(db: Any, user_id: uuid.UUID) -> list[EmailChangeToken]:
    rows = await db.scalars(
        select(EmailChangeToken).where(EmailChangeToken.user_id == user_id)
    )
    return list(rows.all())


# Only the signed-in owner who proved the password learns that an address is taken.
@pytest.mark.parametrize(
    ("email", "knows_password", "key"),
    [
        ("not-an-address", False, "errors.users.invalid_password"),
        ("not-an-address", True, "errors.users.invalid_email"),
        ("  OWNER@example.com ", True, "errors.users.email_same"),
        ("Taken@Example.com", True, "errors.users.email_in_use"),
    ],
)
async def test_email_change_request_refusals(
    db_session, mail, email, knows_password, key
) -> None:
    await _account(db_session, email="taken@example.com")
    user = await _account(db_session, email="owner@example.com")
    user.preferred_locale = "ru"
    password = _CURRENT if knows_password else _REPLACEMENT
    service = _service(db_session)

    with pytest.raises(HTTPException) as raised:
        await service.initiate_email_change(
            user, _email_change(email, password), _request("en"), BackgroundTasks()
        )

    assert raised.value.status_code == 400
    _refused(raised, key, "ru")
    assert await _pending_rows(db_session, user.id) == []
    mail.assert_not_awaited()
    service.audit.log.assert_not_called()


async def test_email_change_request_uses_the_language_of_the_request(
    db_session, mail
) -> None:
    user = await _account(db_session)

    with pytest.raises(HTTPException) as raised:
        await _service(db_session).initiate_email_change(
            user,
            _email_change("new@example.com", _REPLACEMENT),
            _request("ru"),
            BackgroundTasks(),
        )

    _refused(raised, "errors.users.invalid_password", "ru")


async def test_owner_may_change_the_letter_case_of_the_own_address(
    db_session, mail
) -> None:
    user = await _account(db_session, email="Mixed@example.com")

    await _service(db_session).initiate_email_change(
        user, _email_change("mixed@example.com"), _request(), BackgroundTasks()
    )

    assert [row.new_email for row in await _pending_rows(db_session, user.id)] == [
        "mixed@example.com"
    ]


async def test_email_change_request_of_a_removed_account_is_not_found(
    db_session, mail
) -> None:
    user = await _account(db_session)
    principal = SimpleNamespace(
        id=uuid.uuid4(), email=user.email, hashed_password=user.hashed_password
    )

    with pytest.raises(EntityNotFound) as raised:
        await _service(db_session).initiate_email_change(
            principal,
            _email_change("new@example.com"),
            _request(),
            BackgroundTasks(),
        )

    assert raised.value.details == {"entity": "User", "identifier": principal.id}
    mail.assert_not_awaited()


@pytest.mark.parametrize(
    ("profile_name", "mailed_name"), [("Ada Lovelace", "Ada Lovelace"), (None, "")]
)
async def test_email_change_request_mails_a_one_time_link_to_the_new_address(
    db_session, mail, monkeypatch, profile_name, mailed_name
) -> None:
    # The strength of the link must not follow the default of the library.
    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 8)
    user = await _account(db_session)
    principal = SimpleNamespace(
        id=user.id,
        email=user.email,
        hashed_password=user.hashed_password,
        preferred_locale="ru",
        profile=UserProfile(full_name=profile_name),
        pending_email=None,
    )
    service = _service(db_session)
    request = _request("en")
    lifetime = timedelta(minutes=auth_module.RESET_TOKEN_EXPIRY_MINUTES)
    before = datetime.now(UTC)

    result = await service.initiate_email_change(
        principal,
        _email_change(" New@Example.com "),
        request,
        BackgroundTasks(),
    )

    after = datetime.now(UTC)
    assert result.id == user.id
    assert result.pending_email == "new@example.com"
    mail.assert_awaited_once()
    recipient, envelope, name, locale = mail.await_args.args
    assert (recipient, name, locale) == ("new@example.com", mailed_name, "ru")
    assert mail.await_args.kwargs == {
        "encrypted_link": True,
        "template": "email_change",
    }
    link, expires, _ = email_tasks._read_auth_email_link(
        envelope, auth_module._token_hmac_secret()
    )
    assert link.startswith(
        f"{settings.app_base_url_clean}/settings/email-confirm?token="
    )
    token = parse_qs(urlsplit(link).query)["token"][0]
    assert len(token) == 43
    [row] = await _pending_rows(db_session, user.id)
    assert (row.new_email, row.token_hash, row.used) == (
        "new@example.com",
        _hash_token(token),
        False,
    )
    assert before + lifetime <= expires <= after + lifetime
    assert row.expires_at.replace(tzinfo=UTC) == expires
    assert service.audit.log.call_args_list == [
        call(
            "users.email.change_requested",
            request,
            user_id=user.id,
            reason="pending_confirmation",
        )
    ]


async def test_email_change_request_updates_the_signed_in_instance(
    db_session, mail
) -> None:
    user = await _account(db_session)
    principal = User(id=user.id, email=user.email, hashed_password=user.hashed_password)
    principal.profile = None

    await _service(db_session).initiate_email_change(
        principal,
        _email_change("new@example.com"),
        _request(),
        BackgroundTasks(),
    )

    assert principal.pending_email == "new@example.com"


async def test_email_change_request_refreshes_an_account_given_as_a_row(
    db_session, mail
) -> None:
    user = await _account(db_session)
    service = _service(db_session)
    service.user_repo.get = AsyncMock(return_value=user)

    result = await service.initiate_email_change(
        user, _email_change("new@example.com"), _request(), BackgroundTasks()
    )

    assert result is user
    assert user.pending_email == "new@example.com"


# The pending address of an account


def _pending(user: User, address: str, expires_at: datetime) -> EmailChangeToken:
    return EmailChangeToken(
        user_id=user.id,
        new_email=address,
        token_hash=uuid.uuid4().hex,
        expires_at=expires_at,
        used=False,
        created_at=datetime.now(UTC),
    )


async def test_loaded_links_answer_without_a_query() -> None:
    user = User(id=uuid.uuid4(), email="owner@example.com")
    later = datetime.now(UTC) + timedelta(hours=1)
    user.email_change_tokens = [_pending(user, "new@example.com", later)]

    result = await attach_pending_email(None, user)

    assert result is user
    assert result.pending_email == "new@example.com"


def test_link_that_expires_at_this_instant_is_no_longer_pending(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    instant = datetime(2030, 1, 1, tzinfo=UTC)

    class _Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            return instant

    monkeypatch.setattr(auth_module, "datetime", _Frozen)
    user = User(id=uuid.uuid4(), email="owner@example.com")
    user.email_change_tokens = [_pending(user, "new@example.com", instant)]

    assert attach_pending_email_sync(user, None).pending_email is None


async def test_unreadable_account_state_is_reported_with_the_account(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = User(id=uuid.uuid4(), email="owner@example.com")
    cause = LookupError("broken state")
    monkeypatch.setattr(auth_module, "inspect", MagicMock(side_effect=cause))

    with pytest.raises(RuntimeError, match=str(user.id)) as raised:
        await attach_pending_email(None, user)

    assert raised.value.__cause__ is cause


# Email change confirmation


async def _change_token(
    db: Any, user_id: uuid.UUID, new_email: str, **fields: Any
) -> tuple[str, EmailChangeToken]:
    token = secrets.token_urlsafe(32)
    fields.setdefault("expires_at", datetime.now(UTC) + timedelta(hours=1))
    row = EmailChangeToken(
        user_id=user_id,
        new_email=new_email,
        token_hash=_hash_token(token),
        **fields,
    )
    db.add(row)
    await db.commit()
    return token, row


def _principal(user: User) -> User:
    """A second, detached instance of the signed-in account."""
    principal = User(id=user.id, email=user.email)
    principal.pending_email = "stale@example.com"
    return principal


@pytest.mark.parametrize("fault", ["unknown", "foreign", "used", "expired"])
async def test_email_change_confirmation_refuses_an_unusable_token(
    db_session, fault
) -> None:
    user = await _account(db_session)
    other = await _account(db_session)
    owner = other if fault == "foreign" else user
    past = datetime.now(UTC) - timedelta(seconds=1)
    fields = {"used": {"used": True}, "expired": {"expires_at": past}}.get(fault, {})
    token, _ = await _change_token(db_session, owner.id, "new@example.com", **fields)
    if fault == "unknown":
        token = secrets.token_urlsafe(32)
    user.preferred_locale = "ru"
    service = _service(db_session)
    address = user.email

    with pytest.raises(HTTPException) as raised:
        await service.confirm_email_change(user, token, _request("en"))

    assert raised.value.status_code == 400
    _refused(raised, "errors.users.email_confirmation_invalid", "ru")
    assert await _stored(db_session, user.id, User.email) == address
    service.audit.log.assert_not_called()


@pytest.mark.parametrize("fault", ["unknown", "naive_expired"])
async def test_email_change_confirmation_uses_the_language_of_the_request(
    db_session, fault
) -> None:
    user = await _account(db_session)
    service = _service(db_session)
    record = None
    if fault == "naive_expired":
        expired = datetime.now(UTC).replace(tzinfo=None) - timedelta(seconds=1)
        record = SimpleNamespace(user_id=user.id, used=False, expires_at=expired)
    service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=record)

    with pytest.raises(HTTPException) as raised:
        await service.confirm_email_change(user, "link", _request("ru"))

    _refused(raised, "errors.users.email_confirmation_invalid", "ru")


async def test_email_change_to_an_address_taken_meanwhile_burns_every_link(
    db_session,
) -> None:
    user = await _account(db_session)
    await _account(db_session, email="taken@example.com")
    token, _ = await _change_token(db_session, user.id, "taken@example.com")
    await _change_token(db_session, user.id, "other@example.com")
    principal = _principal(user)
    service = _service(db_session)
    user_id, address = user.id, user.email
    principal.preferred_locale = "ru"

    with pytest.raises(HTTPException) as raised:
        await service.confirm_email_change(principal, token, _request("en"))

    assert raised.value.status_code == 400
    _refused(raised, "errors.users.email_confirmation_conflict", "ru")
    assert principal.pending_email is None
    assert await _stored(db_session, user_id, User.email) == address
    await db_session.rollback()
    assert [row.used for row in await _pending_rows(db_session, user_id)] == [
        True,
        True,
    ]


async def test_email_change_of_a_removed_account_is_not_found(db_session) -> None:
    user = await _account(db_session)
    token, _ = await _change_token(db_session, user.id, "new@example.com")
    user_id = user.id
    service = _service(db_session)
    lookup = service.user_repo.check_email_exists

    async def removed_meanwhile(*args: Any, **kwargs: Any) -> bool:
        taken = await lookup(*args, **kwargs)
        await db_session.execute(delete(User).where(User.id == user_id))
        return taken

    service.user_repo.check_email_exists = removed_meanwhile

    with pytest.raises(EntityNotFound) as raised:
        await service.confirm_email_change(user, token, _request())

    assert raised.value.details == {"entity": "User", "identifier": user_id}


def _challenge(user_id: uuid.UUID, method: str) -> MfaChallenge:
    return MfaChallenge(
        user_id=user_id,
        method=method,
        recipient_digest="0" * 64 if method == MFA_METHOD_EMAIL_OTP else None,
        otp_digest="1" * 64 if method == MFA_METHOD_EMAIL_OTP else None,
        otp_key_id="test-key" if method == MFA_METHOD_EMAIL_OTP else None,
        challenge_type="login",
        flow="login",
        session_identifier=uuid.uuid4().hex,
        client_fingerprint=uuid.uuid4().hex,
        token_digest=uuid.uuid4().hex,
        token_key_id="test-key",
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
    )


def _device(user_id: uuid.UUID) -> TrustedDevice:
    return TrustedDevice(
        user_id=user_id,
        token_hash=uuid.uuid4().hex,
        token_key_id="test-key",
        binding_digest=uuid.uuid4().hex,
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )


@pytest.mark.parametrize(
    ("default_method", "kept_method"),
    [(MFA_METHOD_EMAIL_OTP, None), ("totp", "totp")],
)
async def test_confirmed_email_change_drops_everything_bound_to_the_old_address(
    db_session, mock_global_redis, default_method, kept_method
) -> None:
    moment = datetime.now(UTC) - timedelta(days=1)
    user = await _account(
        db_session,
        email_mfa_enabled_at=moment,
        mfa_default_method=default_method,
        mfa_epoch=4,
    )
    other = await _account(db_session)
    db_session.add_all(
        [
            _challenge(user.id, MFA_METHOD_EMAIL_OTP),
            _challenge(user.id, "totp"),
            _challenge(other.id, MFA_METHOD_EMAIL_OTP),
            _device(user.id),
            _device(other.id),
        ]
    )
    if kept_method:
        db_session.add(
            MfaTotpEnrollment(
                user_id=user.id,
                secret=make_test_totp_secret(),
                is_active=True,
                confirmed_at=moment,
            )
        )
    _, session = await create_access_token(str(user.id), db_session)
    token, _ = await _change_token(db_session, user.id, "new@example.com")
    await _change_token(db_session, user.id, "second@example.com")
    principal = _principal(user)
    user_id, other_id = user.id, other.id
    jti = session.jti
    service = _service(db_session)
    request = _request()
    before = datetime.now(UTC)

    changed = await service.confirm_email_change(principal, token, request)

    assert changed.id == user_id
    assert changed.email == "new@example.com"
    assert changed.pending_email is None
    assert principal.pending_email is None
    await db_session.rollback()
    await db_session.refresh(user)
    assert user.email == "new@example.com"
    assert user.email_verified_at.replace(tzinfo=UTC) >= before
    assert user.email_mfa_enabled_at is None
    assert user.mfa_default_method == kept_method
    assert user.mfa_epoch == 5
    assert sorted(
        await _column(db_session, MfaChallenge.method, MfaChallenge.user_id == user_id)
    ) == ["totp"]
    assert await _column(
        db_session, MfaChallenge.method, MfaChallenge.user_id == other_id
    ) == [MFA_METHOD_EMAIL_OTP]
    assert await _column(db_session, TrustedDevice.user_id) == [other_id]
    assert [row.used for row in await _pending_rows(db_session, user_id)] == [
        True,
        True,
    ]
    assert (
        await _column(db_session, ActiveSession.id, ActiveSession.revoked_at.is_(None))
        == []
    )
    assert await mock_global_redis.exists(f"revoked:jti:{jti}") == 1
    assert request.state.rotate_csrf is True
    assert service.audit.log.call_args_list == [
        call("users.email.changed", request, user_id=user_id, reason="confirmed")
    ]


# Password reset request


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Time that only moves when the test or the service sleeps."""
    now = [100.0]
    monkeypatch.setattr(time, "perf_counter", lambda: now[0])
    return now


@pytest.fixture
def naps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    slept: list[float] = []

    async def record(seconds: float) -> None:
        slept.append(seconds)

    monkeypatch.setattr(asyncio, "sleep", record)
    return slept


async def _reset_rows(db: Any) -> list[PasswordResetToken]:
    return list((await db.scalars(select(PasswordResetToken))).all())


@pytest.mark.parametrize("full_name", ["Ada Lovelace", None])
async def test_reset_request_mails_a_one_time_link(
    db_session, monkeypatch, clock, naps, full_name
) -> None:
    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 8)
    user = await _account(db_session, email="owner@example.com")
    if full_name:
        db_session.add(UserProfile(user_id=user.id, full_name=full_name))
        await db_session.commit()
    # A request reads the account afresh, with its profile.
    db_session.expunge_all()
    service = _service(db_session)
    request = _request("ru")
    background = BackgroundTasks()
    lifetime = timedelta(minutes=auth_module.RESET_TOKEN_EXPIRY_MINUTES)
    before = datetime.now(UTC)

    await service.initiate_password_reset(" Owner@Example.com ", request, background)

    after = datetime.now(UTC)
    [task] = background.tasks
    assert task.func == email_tasks.send_auth_email.kick
    recipient, envelope, name, locale = task.args
    assert (recipient, name, locale) == ("owner@example.com", full_name or "", "ru")
    assert task.kwargs == {"encrypted_link": True}
    link, expires, _ = email_tasks._read_auth_email_link(
        envelope, auth_module._token_hmac_secret()
    )
    assert link.startswith(f"{settings.app_base_url_clean}/reset-password#token=")
    token = urlsplit(link).fragment.removeprefix("token=")
    assert len(token) == 64
    [row] = await _reset_rows(db_session)
    assert (row.user_id, row.token_hash, row.used) == (
        user.id,
        _hash_token(token),
        False,
    )
    assert before + lifetime <= expires <= after + lifetime
    assert row.expires_at.replace(tzinfo=UTC) == expires
    assert service.audit.log.call_args_list == [
        call("password.reset.initiated", request, user_id=user.id, reason="initiated")
    ]


async def test_reset_link_quotes_every_reserved_character(
    db_session, monkeypatch, clock, naps
) -> None:
    monkeypatch.setattr(auth_module.secrets, "token_urlsafe", lambda _: "a/b c")
    await _account(db_session, email="owner@example.com")
    background = BackgroundTasks()

    await _service(db_session).initiate_password_reset(
        "owner@example.com", _request(), background
    )

    link, _, _ = email_tasks._read_auth_email_link(
        background.tasks[0].args[1], auth_module._token_hmac_secret()
    )
    assert link.endswith("#token=a%2Fb%20c")


async def test_reset_mail_prefers_the_language_of_the_account(
    db_session, clock, naps
) -> None:
    user = await _account(db_session, email="owner@example.com")
    service = _service(db_session)
    account = SimpleNamespace(
        id=user.id, email=user.email, full_name="", preferred_locale="ru"
    )
    service.user_repo.get_by_email = AsyncMock(return_value=account)
    background = BackgroundTasks()

    await service.initiate_password_reset(user.email, _request("en"), background)

    assert background.tasks[0].args[3] == "ru"


@pytest.mark.parametrize(
    ("environment", "spent", "nap"),
    [
        ("testing", 0.5, [2.0]),
        ("testing", 2.5, []),
        ("production", 0.125, [0.375]),
        ("production", 0.75, []),
    ],
)
@pytest.mark.parametrize("known", [True, False])
async def test_reset_request_takes_the_same_time_for_any_address(
    db_session, monkeypatch, clock, naps, environment, spent, nap, known
) -> None:
    monkeypatch.setenv("ENVIRONMENT", environment)
    await _account(db_session, email="owner@example.com")
    service = _service(db_session)
    lookup = service.user_repo.get_by_email

    async def slow_lookup(email: str) -> Any:
        clock[0] += spent
        return await lookup(email)

    service.user_repo.get_by_email = slow_lookup
    address = "owner@example.com" if known else "nobody@example.com"

    await service.initiate_password_reset(address, _request(), BackgroundTasks())

    assert naps == nap


async def test_reset_request_for_an_unknown_address_only_leaves_an_audit_record(
    db_session, clock, naps
) -> None:
    service = _service(db_session)
    request = _request()
    background = BackgroundTasks()

    await service.initiate_password_reset("nobody@example.com", request, background)

    assert background.tasks == []
    assert await _reset_rows(db_session) == []
    assert service.audit.log.call_args_list == [
        call(
            "password.reset.initiated",
            request,
            level=logging.WARNING,
            reason="user_not_found",
        )
    ]


async def test_reset_requests_are_limited_to_three_an_hour_per_address(
    db_session, monkeypatch, clock, naps
) -> None:
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    service = _service(db_session)

    async def ask(email: str) -> None:
        await service.initiate_password_reset(email, _request(), BackgroundTasks())

    for spelling in ("nobody@example.com", "NOBODY@example.com", " nobody@example.com"):
        await ask(spelling)
    naps.clear()

    with pytest.raises(RateLimitExceeded) as raised:
        await ask("nobody@example.com")

    assert 3500 < raised.value.info.retry_after <= 3600
    assert service.audit.log.call_count == 3
    # The refusal is held back like every other answer.
    assert len(naps) == 1
    await ask("somebody@example.com")


# Password reset


async def _reset_token(
    db: Any, user_id: uuid.UUID, **fields: Any
) -> tuple[str, PasswordResetToken]:
    token = secrets.token_urlsafe(48)
    fields.setdefault("expires_at", datetime.now(UTC) + timedelta(hours=1))
    row = PasswordResetToken(user_id=user_id, token_hash=_hash_token(token), **fields)
    db.add(row)
    await db.commit()
    return token, row


async def test_reset_rotates_the_password_and_ends_everything_old(
    db_session, mock_global_redis
) -> None:
    user = await _account(db_session, mfa_epoch=2)
    other = await _account(db_session)
    db_session.add_all(
        [
            _challenge(user.id, "totp"),
            _challenge(other.id, "totp"),
            _device(user.id),
            _device(other.id),
        ]
    )
    _, session = await create_access_token(str(user.id), db_session)
    _, foreign = await create_access_token(str(other.id), db_session)
    token, _ = await _reset_token(db_session, user.id)
    await _reset_token(db_session, user.id)
    await _reset_token(db_session, other.id)
    user_id, other_id = user.id, other.id
    jti = session.jti
    foreign_id = foreign.id
    service = _service(db_session)
    request = _request()

    await service.perform_password_reset(token, _REPLACEMENT, request)

    await db_session.rollback()
    await db_session.refresh(user)
    assert await verify_password(_REPLACEMENT, user.hashed_password)
    assert user.mfa_epoch == 3
    assert await _column(db_session, MfaChallenge.user_id) == [other_id]
    assert await _column(db_session, TrustedDevice.user_id) == [other_id]
    assert await _column(
        db_session, ActiveSession.id, ActiveSession.revoked_at.is_(None)
    ) == [foreign_id]
    assert await mock_global_redis.exists(f"revoked:jti:{jti}") == 1
    assert await _column(
        db_session, PasswordResetToken.user_id, PasswordResetToken.used.is_(False)
    ) == [other_id]
    assert service.audit.log.call_args_list == [
        call(
            "password.reset.completed",
            request,
            user_id=user_id,
            reason="completed",
            extra={"revoked_sessions": 1, "mfa_epoch": 3},
        )
    ]


async def test_reset_without_an_account_reports_in_the_request_language(
    db_session,
) -> None:
    with pytest.raises(HTTPException) as raised:
        await _service(db_session).perform_password_reset(
            "no-such-link", _REPLACEMENT, _request("ru")
        )

    _refused(raised, "errors.password.invalid_or_expired_link", "ru")


# Only the holder of the mailed link learns that the account is disabled.
async def test_reset_is_refused_for_a_disabled_account(db_session) -> None:
    user = await _account(db_session, is_active=False)
    token, _ = await _reset_token(db_session, user.id)
    service = _service(db_session)
    request = _request("ru")

    with pytest.raises(HTTPException) as raised:
        await service.perform_password_reset(token, _REPLACEMENT, request)

    assert raised.value.status_code == 400
    _refused(raised, "errors.password.invalid_link", "ru")
    assert await _column(db_session, PasswordResetToken.used) == [False]
    assert service.audit.log.call_args_list == [
        call(
            "password.reset.failed",
            request,
            level=logging.WARNING,
            user_id=user.id,
            reason="user_inactive",
        )
    ]
