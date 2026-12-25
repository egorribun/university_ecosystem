"""A code typed after the session ended asks to sign in again, not "wrong code"."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import BackgroundTasks, HTTPException, Response
from sqlalchemy import select
from starlette.requests import Request

from app.api.auth import login as login_api
from app.auth import constants, mfa
from app.auth.mfa.email_otp import EmailOtpService
from app.auth.schemas import EmailOtpResendIn, MfaVerifyIn
from app.core.fingerprint import extract_request_fingerprint
from app.core.localization import translate
from app.models import ActiveSession, MfaChallenge
from app.services.auth.login_service import LoginService

_AUTHENTICATED_FLOWS = ("email_verification", "step_up", "email_mfa_enablement")
_CODE = "482913"


def _request(language: str = "en") -> Request:
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/v1/auth/mfa/verify",
            "headers": [
                (b"user-agent", b"Mozilla/5.0"),
                (b"accept-language", language.encode()),
            ],
            "query_string": b"",
            "client": ("203.0.113.8", 4321),
            "scheme": "https",
            "server": ("testserver", 443),
        }
    )


def _otp_service() -> EmailOtpService:
    return EmailOtpService(
        hmac_keys={"test-hmac": b"h" * 32},
        active_hmac_key_id="test-hmac",
        delivery_keks={"test-kek": b"k" * 32},
        active_kek_id="test-kek",
        rate_limiter=AsyncMock(),
    )


async def _email_challenge(
    db_session, user_factory, monkeypatch, *, flow: str, **session_state
):
    now = datetime.now(UTC)
    user = await user_factory(
        email=f"ended-{flow}@example.com",
        email_verified_at=(
            None if flow == "email_verification" else now - timedelta(days=1)
        ),
        email_mfa_enabled_at=(now - timedelta(hours=1) if flow == "step_up" else None),
        mfa_epoch=1,
    )
    session = ActiveSession(
        user_id=user.id,
        jti=f"ended-{flow}",
        mfa_epoch=1,
        expires_at=session_state.pop("expires_at", now + timedelta(hours=1)),
        **session_state,
    )
    db_session.add(session)
    await db_session.commit()
    service = _otp_service()
    monkeypatch.setattr("app.auth.mfa.email_otp._generate_otp", lambda: _CODE)
    issued = await service.issue(
        db_session,
        user_id=user.id,
        expected_mfa_epoch=1,
        flow=flow,
        session_identifier=str(session.id),
        client_fingerprint=extract_request_fingerprint(_request()),
        client_ip="203.0.113.8",
        locale="en",
    )
    await db_session.commit()
    login_service = LoginService(MagicMock(), MagicMock(), MagicMock(), db_session)
    monkeypatch.setattr(login_service, "get_email_otp_service", lambda: service)
    return issued.challenge_token, login_service


async def _verify(db_session, login_service, token: str, *, language: str = "en"):
    with pytest.raises(HTTPException) as caught:
        await login_api.verify_mfa_challenge.__dishka_orig_func__(
            MfaVerifyIn(method="email_otp", challenge_token=token, code=_CODE),
            Response(),
            _request(language),
            BackgroundTasks(),
            login_service,
            db_session,
        )
    return caught.value


async def _challenge_state(db_session):
    row = (
        await db_session.execute(
            select(MfaChallenge).execution_options(populate_existing=True)
        )
    ).scalar_one()
    return row.state, row.attempt_count, row.consumed_at, row.locked_at


@pytest.mark.parametrize("language", ["ru", "en"])
@pytest.mark.parametrize("flow", _AUTHENTICATED_FLOWS)
@pytest.mark.asyncio
async def test_revoked_session_asks_to_sign_in_again(
    db_session, user_factory, monkeypatch, flow, language
) -> None:
    token, login_service = await _email_challenge(
        db_session,
        user_factory,
        monkeypatch,
        flow=flow,
        revoked_at=datetime.now(UTC),
    )
    before = await _challenge_state(db_session)

    error = await _verify(db_session, login_service, token, language=language)

    assert error.status_code == 401
    assert error.detail == translate("errors.auth.session_ended", locale=language)
    assert error.headers == {"WWW-Authenticate": "Bearer"}
    # The code and its attempts are left as they were.
    assert await _challenge_state(db_session) == before


@pytest.mark.asyncio
async def test_expired_session_asks_to_sign_in_again(
    db_session, user_factory, monkeypatch
) -> None:
    token, login_service = await _email_challenge(
        db_session,
        user_factory,
        monkeypatch,
        flow="step_up",
        expires_at=datetime.now(UTC) - timedelta(seconds=1),
    )

    error = await _verify(db_session, login_service, token)

    assert error.status_code == 401


@pytest.mark.parametrize("case", ["live_session", "forged_token", "foreign_token"])
@pytest.mark.asyncio
async def test_caller_without_the_ended_session_learns_nothing(
    db_session, user_factory, monkeypatch, case
) -> None:
    state = {} if case == "live_session" else {"revoked_at": datetime.now(UTC)}
    token, login_service = await _email_challenge(
        db_session, user_factory, monkeypatch, flow="step_up", **state
    )
    if case == "forged_token":
        token = token.split(".")[0] + "." + "x" * 43
    elif case == "foreign_token":
        token = "A" * 22 + "." + "x" * 43

    error = await _verify(db_session, login_service, token)

    assert (error.status_code, error.detail) == (400, "MFA verification failed")


@pytest.mark.parametrize("ended", [True, False])
@pytest.mark.asyncio
async def test_authenticator_step_up_after_the_session_ended(
    db_session, user_factory, ended
) -> None:
    user = await user_factory(email=f"ended-totp-{ended}@example.com", mfa_epoch=1)
    session = ActiveSession(
        user_id=user.id,
        jti=f"ended-totp-{ended}",
        mfa_epoch=1,
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        revoked_at=datetime.now(UTC) if ended else None,
    )
    db_session.add(session)
    await db_session.commit()
    issued = await mfa.issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=constants.CHALLENGE_TYPE_TOTP_VERIFY,
        session_id=session.id,
        flow="step_up",
        client_fingerprint=extract_request_fingerprint(_request()),
        session_identifier=str(session.id),
    )
    await db_session.commit()
    login_service = LoginService(MagicMock(), MagicMock(), MagicMock(), db_session)
    login_service.get_email_otp_service = _otp_service
    before = await _challenge_state(db_session)

    with pytest.raises(HTTPException) as caught:
        await login_api.verify_mfa_challenge.__dishka_orig_func__(
            MfaVerifyIn(
                method="totp", challenge_token=issued.challenge_token, code="000000"
            ),
            Response(),
            _request(),
            BackgroundTasks(),
            login_service,
            db_session,
        )

    assert caught.value.status_code == (401 if ended else 400)
    assert await _challenge_state(db_session) == before


async def _resend(db_session, login_service, token: str):
    with pytest.raises(HTTPException) as caught:
        await login_api.resend_email_mfa_challenge.__dishka_orig_func__(
            EmailOtpResendIn(challenge_token=token),
            _request(),
            login_service,
            db_session,
        )
    return caught.value


@pytest.mark.parametrize("flow", _AUTHENTICATED_FLOWS)
@pytest.mark.asyncio
async def test_new_email_code_after_the_session_ended_asks_to_sign_in_again(
    db_session, user_factory, monkeypatch, flow
) -> None:
    token, login_service = await _email_challenge(
        db_session,
        user_factory,
        monkeypatch,
        flow=flow,
        revoked_at=datetime.now(UTC),
    )
    resend = AsyncMock()
    monkeypatch.setattr(login_service.get_email_otp_service(), "resend_opaque", resend)
    before = await _challenge_state(db_session)

    error = await _resend(db_session, login_service, token)

    assert error.status_code == 401
    assert error.detail == translate("errors.auth.session_ended", locale="en")
    # Nothing is counted, consumed or mailed.
    resend.assert_not_awaited()
    assert await _challenge_state(db_session) == before


@pytest.mark.parametrize("case", ["live_session", "forged_token", "foreign_token"])
@pytest.mark.asyncio
async def test_new_email_code_tells_nothing_to_anyone_else(
    db_session, user_factory, monkeypatch, case
) -> None:
    state = {} if case == "live_session" else {"revoked_at": datetime.now(UTC)}
    token, login_service = await _email_challenge(
        db_session, user_factory, monkeypatch, flow="step_up", **state
    )
    if case == "forged_token":
        token = token.split(".")[0] + "." + "x" * 43
    elif case == "foreign_token":
        token = "A" * 22 + "." + "x" * 43

    error = await _resend(db_session, login_service, token)

    assert (error.status_code, error.detail) == (400, "MFA request rejected")


@pytest.mark.parametrize(
    ("ended", "forged", "expected"),
    [(True, False, 401), (False, False, 400), (True, True, 400)],
)
@pytest.mark.asyncio
async def test_expired_authenticator_challenge(
    db_session, user_factory, ended, forged, expected
) -> None:
    user = await user_factory(
        email=f"expired-totp-{ended}-{forged}@example.com", mfa_epoch=1
    )
    session = ActiveSession(
        user_id=user.id,
        jti=f"expired-totp-{ended}-{forged}",
        mfa_epoch=1,
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        revoked_at=datetime.now(UTC) if ended else None,
    )
    db_session.add(session)
    await db_session.commit()
    issued = await mfa.issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=constants.CHALLENGE_TYPE_TOTP_VERIFY,
        session_id=session.id,
        flow="step_up",
        client_fingerprint=extract_request_fingerprint(_request()),
        session_identifier=str(session.id),
    )
    issued.challenge.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    await db_session.commit()
    login_service = LoginService(MagicMock(), MagicMock(), MagicMock(), db_session)
    login_service.get_email_otp_service = _otp_service
    token = issued.challenge_token
    if forged:
        token = token.split(".")[0] + "." + "x" * 43

    with pytest.raises(HTTPException) as caught:
        await login_api.verify_mfa_challenge.__dishka_orig_func__(
            MfaVerifyIn(method="totp", challenge_token=token, code="000000"),
            Response(),
            _request(),
            BackgroundTasks(),
            login_service,
            db_session,
        )

    assert caught.value.status_code == expected
