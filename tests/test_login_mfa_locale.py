"""Every MFA answer on the sign-in path speaks the reader's language."""

from __future__ import annotations

import datetime as dt
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pyotp
import pytest
from fastapi import HTTPException
from sqlalchemy import select

import app.models as models
from app.api.auth import login as login_api
from app.auth import mfa
from app.auth.mfa.email_otp import (
    MfaOtpCooldown,
    MfaOtpRejected,
    MfaSecurityUnavailable,
    _parse_challenge_id,
)
from app.auth.security import get_password_hash
from app.core.config import settings
from app.core.localization.dictionary import TRANSLATIONS
from app.core.ratelimit import RateLimitExceeded
from tests.test_auth_mfa import _enroll_totp, _get_method_entry
from tests.test_login_tier0 import _request_with_services

_LOCALES = ("ru", "en")
_FAILED = "errors.mfa.verification_failed"
_REJECTED = "errors.mfa.request_rejected"
_UNAVAILABLE = "errors.mfa.service_unavailable"


def _text(key: str, locale: str) -> str:
    return TRANSLATIONS[key][locale]


def _wrong_code(secret: str) -> str:
    totp = pyotp.TOTP(secret)
    now = dt.datetime.now(dt.UTC)
    accepted = {totp.at(now, offset) for offset in (-1, 0, 1, 2)}
    return next(
        code for code in (f"{n:06d}" for n in range(10)) if code not in accepted
    )


async def _pending_totp_token(async_client, user, password: str) -> str:
    pending = await async_client.post(
        "/auth/login/json", json={"email": user.email, "password": password}
    )
    assert pending.status_code == 202, pending.text
    return _get_method_entry(pending.json(), mfa.MFA_METHOD_TOTP)["challenge_token"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", _LOCALES)
async def test_wrong_expired_and_too_many_codes(
    locale, async_client, user_factory, db_session, monkeypatch
):
    password = f"Aa1!{uuid4().hex}"
    user = await user_factory(
        email=f"mfa-locale-{locale}@example.com",
        hashed_password=await get_password_hash(password),
    )
    secret = await _enroll_totp(async_client, user, password, db_session)
    monkeypatch.setattr(settings, "mfa_totp_attempt_limit", 2)
    headers = {"Accept-Language": locale}

    async def verify(token: str):
        return await async_client.post(
            "/auth/mfa/verify",
            json={
                "method": mfa.MFA_METHOD_TOTP,
                "challenge_token": token,
                "code": _wrong_code(secret),
            },
            headers=headers,
        )

    token = await _pending_totp_token(async_client, user, password)
    wrong = await verify(token)
    assert (wrong.status_code, wrong.json()["detail"]) == (400, _text(_FAILED, locale))

    too_many = await verify(token)
    locked_text = _text("errors.auth.mfa_challenge_locked", locale)
    assert (too_many.status_code, too_many.json()["detail"]) == (429, locked_text)
    again = await verify(token)
    assert (again.status_code, again.json()["detail"]) == (429, locked_text)

    monkeypatch.setattr(settings, "mfa_totp_attempt_limit", 50)
    expired_token = await _pending_totp_token(async_client, user, password)
    challenge = (
        await db_session.execute(
            select(models.MfaChallenge).where(
                models.MfaChallenge.id == _parse_challenge_id(expired_token)
            )
        )
    ).scalar_one()
    challenge.expires_at = dt.datetime.now(dt.UTC) - dt.timedelta(minutes=1)
    await db_session.commit()
    expired = await verify(expired_token)
    assert (expired.status_code, expired.json()["detail"]) == (
        400,
        _text(_FAILED, locale),
    )


def _request(locale: str, login_service: object | None = None) -> MagicMock:
    request = _request_with_services(login_service=login_service)
    request.query_params = {}
    request.headers = {"Accept-Language": locale}
    request.cookies = {}
    return request


def _rate_limited() -> RateLimitExceeded:
    return RateLimitExceeded(SimpleNamespace(retry_after=7))  # type: ignore[arg-type]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", _LOCALES)
@pytest.mark.parametrize("route", ["login", "login_json"])
@pytest.mark.parametrize(
    ("failure", "status_code", "key"),
    [
        (_rate_limited(), 429, _REJECTED),
        (MfaSecurityUnavailable(), 503, _UNAVAILABLE),
    ],
)
async def test_sign_in_step(locale, route, failure, status_code, key):
    service = AsyncMock()
    service.perform_login.side_effect = failure
    request = _request(locale, service)
    arguments = {"response": MagicMock(), "request": request, "bg_tasks": MagicMock()}
    if route == "login":
        arguments["form_data"] = MagicMock(username="u@example.com", password="x")
        arguments["trust_device"] = False
    else:
        arguments["payload"] = MagicMock(email="u@example.com", trust_device=False)

    with pytest.raises(HTTPException) as caught:
        await getattr(login_api, route)(**arguments)

    assert (caught.value.status_code, caught.value.detail) == (
        status_code,
        _text(key, locale),
    )


async def _verify_directly(request, **consume):
    payload = MagicMock(method="totp", challenge_token="a" * 32, code="123456")
    with (
        patch.object(
            login_api, "get_current_user_optional", AsyncMock(return_value=None)
        ),
        patch.object(
            login_api, "challenge_session_ended", AsyncMock(return_value=False)
        ),
        patch.object(login_api.mfa, "consume_challenge", AsyncMock(**consume)),
        pytest.raises(HTTPException) as caught,
    ):
        await login_api.verify_mfa_challenge(
            payload=payload,
            response=MagicMock(),
            request=request,
            bg_tasks=MagicMock(),
        )
    return caught.value


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", _LOCALES)
@pytest.mark.parametrize(
    ("failure", "status_code", "key"),
    [
        (_rate_limited(), 429, _FAILED),
        (MfaSecurityUnavailable(), 503, _UNAVAILABLE),
        (MfaOtpRejected(), 400, _FAILED),
    ],
)
async def test_code_check_failures(locale, failure, status_code, key):
    error = await _verify_directly(_request(locale), side_effect=failure)

    assert (error.status_code, error.detail) == (status_code, _text(key, locale))


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", _LOCALES)
async def test_code_accepted_for_a_vanished_account(locale):
    request = _request(locale)
    db = await request.state.dishka_container.get("database")
    db.get.return_value = None

    error = await _verify_directly(
        request, return_value=(MagicMock(user_id=uuid4()), None)
    )

    assert (error.status_code, error.detail) == (400, _text(_FAILED, locale))


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", _LOCALES)
async def test_device_cannot_be_remembered(locale):
    request = _request(locale)
    challenge = MagicMock(user_id=uuid4(), trust_device_requested=True)
    with patch.object(
        login_api.mfa,
        "create_trusted_device_token",
        AsyncMock(side_effect=MfaSecurityUnavailable()),
    ):
        error = await _verify_directly(request, return_value=(challenge, None))

    assert (error.status_code, error.detail) == (503, _text(_UNAVAILABLE, locale))


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", _LOCALES)
@pytest.mark.parametrize(
    ("failure", "status_code", "key"),
    [
        (_rate_limited(), 429, _REJECTED),
        (MfaOtpCooldown(), 429, _REJECTED),
        (MfaSecurityUnavailable(), 503, _UNAVAILABLE),
        (MfaOtpRejected(), 400, _REJECTED),
    ],
)
async def test_resend_failures(locale, failure, status_code, key):
    service = AsyncMock()
    service.get_email_otp_service = MagicMock()
    service.get_email_otp_service.return_value.resend_opaque = AsyncMock(
        side_effect=failure
    )
    request = _request(locale, service)

    with (
        patch.object(
            login_api, "get_current_user_optional", AsyncMock(return_value=None)
        ),
        patch.object(
            login_api, "challenge_session_ended", AsyncMock(return_value=False)
        ),
        pytest.raises(HTTPException) as caught,
    ):
        await login_api.resend_email_mfa_challenge(
            payload=MagicMock(challenge_token="a" * 32), request=request
        )

    assert (caught.value.status_code, caught.value.detail) == (
        status_code,
        _text(key, locale),
    )
