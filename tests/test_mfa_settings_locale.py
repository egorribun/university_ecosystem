"""The signed-in MFA routes answer in the language of the reader."""

from __future__ import annotations

from collections.abc import Awaitable
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.api.auth import mfa as mfa_api
from app.auth.mfa.email_otp import MfaOtpRejected, MfaSecurityUnavailable
from app.core.ratelimit import RateLimitExceeded
from app.core.ratelimit.models import RateLimitInfo

LANGUAGES = ("ru", "en")
REJECTED = {"ru": "Запрос MFA отклонён", "en": "MFA request rejected"}
UNAVAILABLE = {
    "ru": "Служба MFA временно недоступна",
    "en": "MFA service unavailable",
}
NOT_FOUND = {
    "ru": "Настройка приложения-аутентификатора не найдена",
    "en": "Enrollment not found",
}
NOT_PENDING = {
    "ru": "Настройка уже завершена или отменена",
    "en": "Enrollment is not pending",
}
FAILED = {"ru": "Не удалось пройти проверку MFA", "en": "MFA verification failed"}


def _request(language: str, session: object | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        state=SimpleNamespace(active_session=session),
        headers={"Accept-Language": language},
        query_params={},
        cookies={},
        client=SimpleNamespace(host="127.0.0.1"),
        scope={"type": "http"},
    )


def _user() -> SimpleNamespace:
    return SimpleNamespace(id=uuid4(), mfa_epoch=0, mfa_default_method=None)


def _rate_limited() -> RateLimitExceeded:
    return RateLimitExceeded(RateLimitInfo(allowed=False, remaining=0, retry_after=7))


FAILURES = (
    (_rate_limited, 429, REJECTED),
    (MfaSecurityUnavailable, 503, UNAVAILABLE),
    (MfaOtpRejected, 400, REJECTED),
)


async def _refusal(call: Awaitable[object]) -> HTTPException:
    with pytest.raises(HTTPException) as caught:
        await call
    return caught.value


@pytest.mark.asyncio
@pytest.mark.parametrize("language", LANGUAGES)
@pytest.mark.parametrize(("failure", "status_code", "text"), FAILURES)
async def test_email_challenge_refusals(language, failure, status_code, text) -> None:
    service = SimpleNamespace(issue=AsyncMock(side_effect=failure()))
    with patch.object(mfa_api, "extract_request_fingerprint", return_value="print"):
        error = await _refusal(
            mfa_api._issue_email_challenge_for_session(
                flow="email_verification",
                request=_request(language, SimpleNamespace(id=uuid4())),
                db=AsyncMock(),
                login_service=MagicMock(
                    get_email_otp_service=MagicMock(return_value=service)
                ),
                user=_user(),
            )
        )

    assert (error.status_code, error.detail) == (status_code, text[language])


@pytest.mark.asyncio
@pytest.mark.parametrize("language", LANGUAGES)
async def test_email_challenge_without_a_session(language) -> None:
    error = await _refusal(
        mfa_api._issue_email_challenge_for_session(
            flow="email_verification",
            request=_request(language),
            db=AsyncMock(),
            login_service=MagicMock(),
            user=_user(),
        )
    )

    assert (error.status_code, error.detail) == (400, REJECTED[language])


@pytest.mark.asyncio
@pytest.mark.parametrize("language", LANGUAGES)
@pytest.mark.parametrize(("failure", "status_code", "text"), FAILURES)
async def test_step_up_refusals(language, failure, status_code, text) -> None:
    login_service = SimpleNamespace(
        _resolve_mfa_capabilities=AsyncMock(return_value={"totp": True}),
        _collect_mfa_challenges=AsyncMock(side_effect=failure()),
    )
    error = await _refusal(
        mfa_api.request_step_up.__dishka_orig_func__(
            request=_request(language),
            db=AsyncMock(),
            audit=MagicMock(),
            login_service=login_service,
            user=_user(),
        )
    )

    assert (error.status_code, error.detail) == (status_code, text[language])


@pytest.mark.asyncio
@pytest.mark.parametrize("language", LANGUAGES)
async def test_confirming_and_cancelling_refusals(language) -> None:
    user = _user()
    missing = AsyncMock()
    missing.get.return_value = None
    payload = SimpleNamespace(enrollment_id=uuid4(), code="123456")
    confirm = mfa_api.confirm_totp_enrollment.__dishka_orig_func__
    cancel = mfa_api.delete_pending_totp_enrollment.__dishka_orig_func__

    error = await _refusal(
        confirm(payload, _request(language), db=missing, audit=MagicMock(), user=user)
    )
    assert (error.status_code, error.detail) == (404, NOT_FOUND[language])
    error = await _refusal(
        cancel(uuid4(), _request(language), db=missing, audit=MagicMock(), user=user)
    )
    assert (error.status_code, error.detail) == (404, NOT_FOUND[language])

    done = AsyncMock()
    done.get.return_value = SimpleNamespace(
        user_id=user.id, confirmed_at=object(), revoked_at=None
    )
    error = await _refusal(
        cancel(uuid4(), _request(language), db=done, audit=MagicMock(), user=user)
    )
    assert (error.status_code, error.detail) == (400, NOT_PENDING[language])

    with (
        patch.object(mfa_api.mfa, "complete_totp_enrollment", AsyncMock()),
        patch.object(mfa_api.mfa, "refresh_user_mfa_preferences", AsyncMock()),
    ):
        done.get.return_value = SimpleNamespace(user_id=user.id, confirmed_at=None)
        error = await _refusal(
            confirm(payload, _request(language), db=done, audit=MagicMock(), user=user)
        )
    assert (error.status_code, error.detail) == (400, FAILED[language])
