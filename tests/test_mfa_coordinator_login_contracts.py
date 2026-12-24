"""The second-factor step of a sign-in, against a real database.

The repository, the TOTP challenge, the email code service and the trusted
device records are the real ones.
"""

from __future__ import annotations

import secrets
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from http.cookies import SimpleCookie
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.mfa.email_otp import EmailOtpService
from app.auth.mfa.trusted_device import create_trusted_device_token
from app.core.config import settings
from app.core.localization import translate
from app.models import (
    ActiveSession,
    MfaChallenge,
    MfaEmailDelivery,
    MfaTotpEnrollment,
    TrustedDevice,
    User,
)
from app.repositories.auth_repository import AuthRepository
from app.services.auth.mfa_coordinator import MfaCoordinator
from tests.helpers.synthetic_credentials import make_test_totp_secret

_AGENT = "coordinator-test-agent"
_ADDRESS = "203.0.113.44"
_PREAUTH = "mfa_pre_auth_v1"

UserFactory = Callable[..., Awaitable[User]]


class _Limiter:
    def __init__(self) -> None:
        self.identifiers: list[str] = []

    async def enforce(self, *, action: str, identifier: str) -> None:
        self.identifiers.append(identifier)


@pytest.fixture
def limiter() -> _Limiter:
    return _Limiter()


@pytest.fixture
def coordinator(db_session: AsyncSession, limiter: _Limiter) -> MfaCoordinator:
    email_codes = EmailOtpService(
        hmac_keys={"active": b"h" * 32},
        active_hmac_key_id="active",
        delivery_keks={"active": b"k" * 32},
        active_kek_id="active",
        rate_limiter=limiter,
    )
    return MfaCoordinator(MagicMock(), AuthRepository(db_session), email_codes)


@pytest.fixture(autouse=True)
def cookie_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "strict_security_headers_enabled", True)
    monkeypatch.setattr(settings, "security_cookie_samesite_override", "strict")
    monkeypatch.setattr(settings, "mfa_challenge_ttl_seconds", 321)
    monkeypatch.setattr(settings, "trusted_device_expire_days", 7)


def _request(language: str = "en", cookies: str = "") -> Request:
    headers = [
        (b"user-agent", _AGENT.encode()),
        (b"accept-language", language.encode()),
    ]
    if cookies:
        headers.append((b"cookie", cookies.encode()))
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/auth/login",
            "query_string": b"",
            "headers": headers,
            "client": (_ADDRESS, 4321),
        }
    )


def _cookies(response: Response) -> dict[str, Any]:
    jar: SimpleCookie = SimpleCookie()
    for header in response.headers.getlist("set-cookie"):
        jar.load(header)
    return dict(jar)


def _assert_cookie(morsel: Any, *, max_age: int) -> None:
    assert morsel["httponly"] is True
    assert morsel["secure"] is True
    assert morsel["samesite"] == "strict"
    assert morsel["max-age"] == str(max_age)
    assert morsel["path"] == "/"


async def _member(
    db: AsyncSession,
    user_factory: UserFactory,
    *,
    totp: bool = False,
    email: bool = False,
    preferred: str | None = None,
    required: bool = True,
    epoch: int = 0,
) -> User:
    user = await user_factory(
        mfa_required=required,
        mfa_default_method=preferred,
        mfa_epoch=epoch,
        email_mfa_enabled_at=datetime.now(UTC) if email else None,
        email_verified_at=datetime.now(UTC) if email else None,
    )
    if totp:
        db.add(
            MfaTotpEnrollment(
                user_id=user.id,
                secret=make_test_totp_secret(),
                is_active=True,
                confirmed_at=datetime.now(UTC),
            )
        )
        await db.flush()
    return user


async def _challenges(db: AsyncSession, user: User) -> dict[str, MfaChallenge]:
    rows = await db.scalars(select(MfaChallenge).where(MfaChallenge.user_id == user.id))
    return {row.method: row for row in rows.all()}


async def test_account_without_a_factor_is_signed_in_directly(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory, required=False)
    response = Response()

    pending = await coordinator.check_and_issue_challenges(
        user, _request(), response, "en"
    )

    assert pending is None
    assert response.status_code == 200
    assert _cookies(response) == {}


async def test_enrolled_factor_is_asked_for_even_when_not_required(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory, totp=True, required=False)

    pending = await coordinator.check_and_issue_challenges(
        user, _request(), Response(), "en"
    )

    assert [method.method for method in pending.methods] == ["totp"]


@pytest.mark.parametrize(
    ("totp", "email", "preferred", "default"),
    [
        (True, True, None, "totp"),
        (True, True, "email_otp", "email_otp"),
        (True, True, "totp", "totp"),
        (True, True, "webauthn", "totp"),
        (True, False, "email_otp", "totp"),
        (False, True, None, "email_otp"),
        (False, True, "totp", "email_otp"),
    ],
)
async def test_default_method_is_the_preferred_one_only_while_it_is_enrolled(
    db_session, user_factory, coordinator, totp, email, preferred, default
) -> None:
    user = await _member(
        db_session, user_factory, totp=totp, email=email, preferred=preferred
    )

    pending = await coordinator.check_and_issue_challenges(
        user, _request(), Response(), "en"
    )

    assert pending.default_method == default
    assert [method.method for method in pending.methods] == [
        method for method, on in (("totp", totp), ("email_otp", email)) if on
    ]


async def test_factor_the_store_does_not_report_is_not_preferred(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory, totp=True, preferred="email_otp")
    coordinator.repo.get_user_mfa_capabilities = AsyncMock(return_value={"totp": True})

    pending = await coordinator.check_and_issue_challenges(
        user, _request(), Response(), "en"
    )

    assert pending.default_method == "totp"


async def test_login_challenges_are_bound_to_one_new_pre_auth_cookie(
    db_session, user_factory, coordinator, limiter, monkeypatch
) -> None:
    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 8)
    user = await _member(db_session, user_factory, totp=True, email=True, epoch=3)
    response = Response()

    pending = await coordinator.check_and_issue_challenges(
        user, _request(), response, "ru"
    )

    assert response.status_code == 202
    assert pending.status == "mfa_required"
    assert pending.user_id == user.id
    cookie = _cookies(response)[_PREAUTH]
    _assert_cookie(cookie, max_age=321)
    assert len(cookie.value) == 32
    rows = await _challenges(db_session, user)
    assert sorted(rows) == ["email_otp", "totp"]
    for row in rows.values():
        assert row.flow == "login"
        assert row.session_identifier == cookie.value
        assert row.session_id is None
        assert row.trust_device_requested is False
        assert row.payload["mfa_epoch"] == 3
    fingerprints = {row.client_fingerprint for row in rows.values()}
    assert len(fingerprints) == 1
    assert fingerprints != {"0" * 64}
    assert rows["totp"].payload["trust_device"] is False
    assert f"ip:{_ADDRESS}" in limiter.identifiers
    [delivery] = (await db_session.scalars(select(MfaEmailDelivery))).all()
    assert delivery.locale == "ru"


async def test_issued_methods_describe_their_own_challenge(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory, totp=True, email=True)
    before = datetime.now(UTC)

    pending = await coordinator.check_and_issue_challenges(
        user, _request(), Response(), "en", trust_device=True
    )

    totp, email = pending.methods
    rows = await _challenges(db_session, user)
    assert [rows["totp"].trust_device_requested, rows["totp"].payload] == [
        True,
        {**rows["totp"].payload, "trust_device": True},
    ]
    assert rows["email_otp"].trust_device_requested is True
    for method in (totp, email):
        assert method.attempt_count == 0
        assert method.attempt_limit == 5
        assert method.remaining_attempts == 5
        assert method.revision == 1
        assert method.challenge_token
        assert method.challenge_expires_at > before
    assert totp.delivery_hint is None
    assert totp.resend_available_at is None
    assert "***" in email.delivery_hint
    assert email.delivery_hint != user.email
    assert email.delivery_hint.endswith(".com")
    assert email.resend_available_at > before
    assert totp.challenge_token != email.challenge_token


async def test_missing_factor_is_reported_in_the_requested_language(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory)
    response = Response()

    with pytest.raises(HTTPException) as raised:
        await coordinator.check_and_issue_challenges(user, _request(), response, "ru")

    assert raised.value.status_code == 400
    assert raised.value.detail == translate("errors.auth.mfa_totp_missing", locale="ru")
    assert _cookies(response) == {}


async def test_pending_sign_in_without_a_response_object_sets_no_cookie(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory, totp=True)

    pending = await coordinator.check_and_issue_challenges(user, _request(), None, "en")

    assert [method.method for method in pending.methods] == ["totp"]


async def _trusted(db: AsyncSession, user: User) -> str:
    token, _ = await create_trusted_device_token(
        db, user=user, user_agent=_AGENT, ip_address=_ADDRESS
    )
    return f"{settings.trusted_device_cookie_name}={token}"


async def test_trusted_device_skips_the_second_factor_and_rotates_its_cookie(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory, totp=True)
    cookie = await _trusted(db_session, user)
    response = Response()

    pending = await coordinator.check_and_issue_challenges(
        user, _request(cookies=cookie), response, "en"
    )

    assert pending is None
    assert response.status_code == 200
    assert await _challenges(db_session, user) == {}
    jar = _cookies(response)
    assert list(jar) == [settings.trusted_device_cookie_name]
    rotated = jar[settings.trusted_device_cookie_name]
    _assert_cookie(rotated, max_age=7 * 86400)
    assert f"{settings.trusted_device_cookie_name}={rotated.value}" != cookie
    again = await coordinator.check_and_issue_challenges(
        user,
        _request(cookies=f"{settings.trusted_device_cookie_name}={rotated.value}"),
        Response(),
        "en",
    )
    assert again is None


async def test_unknown_device_token_still_needs_the_second_factor(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory, totp=True)
    cookie = f"{settings.trusted_device_cookie_name}={secrets.token_urlsafe(48)}"
    response = Response()

    pending = await coordinator.check_and_issue_challenges(
        user, _request(cookies=cookie), response, "en"
    )

    assert [method.method for method in pending.methods] == ["totp"]
    assert list(_cookies(response)) == [_PREAUTH]
    assert (await db_session.scalars(select(TrustedDevice.id))).all() == []


# Challenges issued for a signed-in session or without a request


async def test_step_up_challenges_are_bound_to_the_session(
    db_session, user_factory, coordinator
) -> None:
    user = await _member(db_session, user_factory, totp=True, email=True)
    session = ActiveSession(
        user_id=user.id,
        jti=str(uuid.uuid4()),
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        mfa_epoch=0,
    )
    db_session.add(session)
    await db_session.flush()

    await coordinator._collect_mfa_challenges(
        user,
        "en",
        {"totp": True, "email_otp": True},
        session=session,
        request=_request(),
        flow="step_up",
    )

    rows = await _challenges(db_session, user)
    assert rows["totp"].session_id == session.id
    for row in rows.values():
        assert row.flow == "step_up"
        assert row.session_identifier == str(session.id)
        assert row.trust_device_requested is False


async def test_challenges_without_a_request_carry_neutral_bindings(
    db_session, user_factory, coordinator, limiter, monkeypatch
) -> None:
    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 8)
    user = await _member(db_session, user_factory, totp=True, email=True)

    await coordinator._collect_mfa_challenges(
        user, "en", {"totp": True, "email_otp": True}
    )

    rows = await _challenges(db_session, user)
    for row in rows.values():
        assert row.client_fingerprint == "0" * 64
        assert len(row.session_identifier) == 32
    assert rows["totp"].session_identifier == rows["email_otp"].session_identifier
    assert limiter.identifiers == [f"user:{user.id}", "ip:unknown"]


async def test_client_without_an_address_shares_the_unknown_rate_limit_bucket(
    db_session, user_factory, coordinator, limiter, monkeypatch
) -> None:
    monkeypatch.setattr("app.core.ratelimit.resolve_client_ip", lambda _: "")
    user = await _member(db_session, user_factory, email=True)

    await coordinator._collect_mfa_challenges(
        user, "en", {"email_otp": True}, request=_request()
    )

    assert limiter.identifiers == [f"user:{user.id}", "ip:unknown"]


async def test_challenge_limit_is_reported_in_the_requested_language(
    db_session, user_factory, coordinator, monkeypatch
) -> None:
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(settings, "mfa_challenge_max_attempts", 1)
    user = await _member(db_session, user_factory, totp=True)
    await coordinator._collect_mfa_challenges(user, "ru", {"totp": True})

    with pytest.raises(HTTPException) as raised:
        await coordinator._collect_mfa_challenges(user, "ru", {"totp": True})

    assert raised.value.status_code == 429
    assert raised.value.detail == translate("errors.rate_limit.generic", locale="ru")
