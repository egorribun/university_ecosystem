"""Behavioural edge-case tests for MFA challenge consumption against a real DB."""

from __future__ import annotations

import hashlib
import hmac
import uuid
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Protocol

import pyotp
import pytest
from fastapi import HTTPException
from sqlalchemy import update

from app.auth.constants import (
    CHALLENGE_TYPE_RECOVERY_CODE,
    CHALLENGE_TYPE_TOTP_AUTH,
    CHALLENGE_TYPE_TOTP_VERIFY,
    MFA_METHOD_RECOVERY_CODE,
    MFA_METHOD_TOTP,
)
from app.auth.mfa.challenge import consume_challenge, issue_challenge
from app.auth.mfa.email_otp import _digest_message
from app.auth.security import get_password_hash
from app.core.config import settings
from app.models import (
    ActiveSession,
    MfaChallenge,
    MfaTotpEnrollment,
    RecoveryCode,
    User,
)
from app.models.auth import ChallengeState

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession
    from sqlalchemy.sql import Executable

    from app.auth.mfa.challenge import IssuedChallenge

_CLIENT_FINGERPRINT = "a" * 64
_LOGIN_SESSION_ID = "edge-login-session"
_STEP_UP_SESSION_ID = "edge-step-up-session"
_OTHER_LOGIN_SESSION_ID = "different-login-session"
_RECOVERY_CODE_CANONICAL = "1122334455667788"
_RECOVERY_CODE_FORMATTED = "1122-3344-5566-7788"
_WRONG_RECOVERY_CODE = "9999-8888-7777-6666"
_INVALID_EN = "Invalid or expired verification challenge."
_INVALID_RU = "Недействительный или просроченный запрос проверки."
_INVALID_CODE_RU = "Неверный код подтверждения."


class _UserFactory(Protocol):
    async def __call__(self) -> User: ...


def _token_digest_for_user(issued: IssuedChallenge, user_id: uuid.UUID) -> str:
    challenge = issued.challenge
    return hmac.new(
        settings.secret_key.encode("utf-8"),
        _digest_message(
            purpose="challenge-token",
            user_id=user_id,
            challenge_id=challenge.id,
            flow=challenge.flow,
            session_identifier=challenge.session_identifier,
            client_fingerprint=challenge.client_fingerprint,
            method=challenge.method,
            revision=challenge.revision,
            secret_value=issued.challenge_token,
        ),
        hashlib.sha256,
    ).hexdigest()


async def _create_session(db_session: AsyncSession, user: User) -> ActiveSession:
    session = ActiveSession(
        user_id=user.id,
        jti=str(uuid.uuid4()),
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    db_session.add(session)
    await db_session.flush()
    return session


async def test_locked_reread_hides_lock_when_challenge_moves_to_another_user(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    other_user = await user_factory()
    session = await _create_session(db_session, user)
    issued = await issue_challenge(
        db_session,
        user_id=user.id,
        session_id=session.id,
        challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
        flow="login",
        session_identifier=_LOGIN_SESSION_ID,
        client_fingerprint=_CLIENT_FINGERPRINT,
        method=MFA_METHOD_TOTP,
    )
    reassigned_digest = _token_digest_for_user(issued, other_user.id)
    original_execute = db_session.execute
    change_applied = False

    async def reassign_before_lock(
        statement: Executable, *args: object, **kwargs: object
    ) -> object:
        nonlocal change_applied
        result = await original_execute(statement, *args, **kwargs)
        descriptions = getattr(statement, "column_descriptions", ())
        if (
            not change_applied
            and descriptions
            and descriptions[0].get("entity") is User
        ):
            change_applied = True
            await original_execute(
                update(MfaChallenge)
                .where(MfaChallenge.id == issued.id)
                .values(
                    user_id=other_user.id,
                    token_digest=reassigned_digest,
                    locked_at=datetime.now(UTC),
                    state=ChallengeState.LOCKED,
                )
                .execution_options(synchronize_session=False)
            )
        return result

    monkeypatch.setattr(db_session, "execute", reassign_before_lock)

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db_session,
            challenge_token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            user_id=user.id,
            session_id=session.id,
            client_fingerprint=_CLIENT_FINGERPRINT,
            login_session_identifier=_LOGIN_SESSION_ID,
            locale="ru",
        )

    assert change_applied is True
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == _INVALID_RU
    await db_session.refresh(issued.challenge)
    assert issued.challenge.user_id == other_user.id
    assert issued.challenge.state == ChallengeState.LOCKED
    assert issued.challenge.consumed_at is None


async def test_locked_reread_hides_lock_when_challenge_moves_to_another_session(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    session = await _create_session(db_session, user)
    other_session = await _create_session(db_session, user)
    issued = await issue_challenge(
        db_session,
        user_id=user.id,
        session_id=session.id,
        challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
        flow="login",
        session_identifier=_LOGIN_SESSION_ID,
        client_fingerprint=_CLIENT_FINGERPRINT,
        method=MFA_METHOD_TOTP,
    )
    original_execute = db_session.execute
    change_applied = False

    async def reassign_before_lock(
        statement: Executable, *args: object, **kwargs: object
    ) -> object:
        nonlocal change_applied
        result = await original_execute(statement, *args, **kwargs)
        descriptions = getattr(statement, "column_descriptions", ())
        if (
            not change_applied
            and descriptions
            and descriptions[0].get("entity") is User
        ):
            change_applied = True
            await original_execute(
                update(MfaChallenge)
                .where(MfaChallenge.id == issued.id)
                .values(
                    session_id=other_session.id,
                    locked_at=datetime.now(UTC),
                    state=ChallengeState.LOCKED,
                )
                .execution_options(synchronize_session=False)
            )
        return result

    monkeypatch.setattr(db_session, "execute", reassign_before_lock)

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db_session,
            challenge_token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            user_id=user.id,
            session_id=session.id,
            client_fingerprint=_CLIENT_FINGERPRINT,
            login_session_identifier=_LOGIN_SESSION_ID,
            locale="ru",
        )

    assert change_applied is True
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == _INVALID_RU
    await db_session.refresh(issued.challenge)
    assert issued.challenge.session_id == other_session.id
    assert issued.challenge.state == ChallengeState.LOCKED
    assert issued.challenge.consumed_at is None


async def test_step_up_totp_challenge_accepts_matching_active_session_identifier(
    db_session: AsyncSession,
    user_factory: _UserFactory,
) -> None:
    user = await user_factory()
    active_session = await _create_session(db_session, user)
    totp_key = pyotp.random_base32()
    db_session.add(
        MfaTotpEnrollment(
            user_id=user.id,
            secret=totp_key,
            label="primary",
            is_active=True,
            confirmed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    issued = await issue_challenge(
        db_session,
        user_id=user.id,
        session_id=active_session.id,
        challenge_type=CHALLENGE_TYPE_TOTP_VERIFY,
        flow="step_up",
        session_identifier=_STEP_UP_SESSION_ID,
        client_fingerprint=_CLIENT_FINGERPRINT,
        method=MFA_METHOD_TOTP,
    )

    consumed, mfa_session = await consume_challenge(
        db_session,
        challenge_token=issued.challenge_token,
        challenge_type=CHALLENGE_TYPE_TOTP_VERIFY,
        user_id=user.id,
        session_id=active_session.id,
        provided_method=MFA_METHOD_TOTP,
        provided_code=pyotp.TOTP(totp_key).now(),
        client_fingerprint=_CLIENT_FINGERPRINT,
        login_session_identifier=_OTHER_LOGIN_SESSION_ID,
        active_session_identifier=_STEP_UP_SESSION_ID,
        locale="en",
    )

    assert consumed.id == issued.id
    assert consumed.state == ChallengeState.CONSUMED
    assert consumed.consumed_at is not None
    assert mfa_session is not None
    assert mfa_session.id == active_session.id
    await db_session.refresh(issued.challenge)
    assert issued.challenge.state == ChallengeState.CONSUMED
    assert issued.challenge.consumed_at is not None


@pytest.mark.parametrize("flow", ["email_verification", "email_mfa_enablement"])
@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [("ru", _INVALID_RU), ("en", _INVALID_EN)],
)
async def test_recovery_code_is_rejected_for_email_only_flows_in_request_locale(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    flow: str,
    locale: str,
    expected_detail: str,
) -> None:
    user = await user_factory()
    issued = await issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
        flow=flow,
        session_identifier=_STEP_UP_SESSION_ID,
        client_fingerprint=_CLIENT_FINGERPRINT,
        method=MFA_METHOD_RECOVERY_CODE,
    )

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db_session,
            challenge_token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
            user_id=user.id,
            provided_method=MFA_METHOD_RECOVERY_CODE,
            provided_code=_RECOVERY_CODE_FORMATTED,
            client_fingerprint=_CLIENT_FINGERPRINT,
            active_session_identifier=_STEP_UP_SESSION_ID,
            locale=locale,
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == expected_detail
    await db_session.refresh(issued.challenge)
    assert issued.challenge.state == ChallengeState.PENDING
    assert issued.challenge.consumed_at is None
    assert issued.challenge.attempt_count == 0


async def test_valid_recovery_code_consumes_challenge_and_marks_code_used(
    db_session: AsyncSession,
    user_factory: _UserFactory,
) -> None:
    user = await user_factory()
    code_hash = await get_password_hash(_RECOVERY_CODE_CANONICAL, validate_policy=False)
    recovery = RecoveryCode(user_id=user.id, code_hash=code_hash, is_used=False)
    db_session.add(recovery)
    await db_session.flush()
    issued = await issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
        flow="login",
        session_identifier=_LOGIN_SESSION_ID,
        client_fingerprint=_CLIENT_FINGERPRINT,
        method=MFA_METHOD_RECOVERY_CODE,
    )

    consumed, mfa_session = await consume_challenge(
        db_session,
        challenge_token=issued.challenge_token,
        challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
        user_id=user.id,
        provided_method=MFA_METHOD_RECOVERY_CODE,
        provided_code=_RECOVERY_CODE_FORMATTED,
        client_fingerprint=_CLIENT_FINGERPRINT,
        login_session_identifier=_LOGIN_SESSION_ID,
        locale="en",
    )

    assert consumed.id == issued.id
    assert consumed.state == ChallengeState.CONSUMED
    assert consumed.consumed_at is not None
    assert consumed.attempt_count == 0
    assert mfa_session is None
    await db_session.refresh(issued.challenge)
    assert issued.challenge.state == ChallengeState.CONSUMED
    assert issued.challenge.consumed_at is not None
    await db_session.refresh(recovery)
    assert recovery.is_used is True


async def test_wrong_recovery_code_counts_attempt_and_keeps_code_unused(
    db_session: AsyncSession,
    user_factory: _UserFactory,
) -> None:
    user = await user_factory()
    code_hash = await get_password_hash(_RECOVERY_CODE_CANONICAL, validate_policy=False)
    recovery = RecoveryCode(user_id=user.id, code_hash=code_hash, is_used=False)
    db_session.add(recovery)
    await db_session.flush()
    issued = await issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
        flow="login",
        session_identifier=_LOGIN_SESSION_ID,
        client_fingerprint=_CLIENT_FINGERPRINT,
        method=MFA_METHOD_RECOVERY_CODE,
        attempt_limit=3,
    )

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db_session,
            challenge_token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
            user_id=user.id,
            provided_method=MFA_METHOD_RECOVERY_CODE,
            provided_code=_WRONG_RECOVERY_CODE,
            client_fingerprint=_CLIENT_FINGERPRINT,
            login_session_identifier=_LOGIN_SESSION_ID,
            locale="ru",
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == _INVALID_CODE_RU
    await db_session.refresh(issued.challenge)
    assert issued.challenge.state == ChallengeState.PENDING
    assert issued.challenge.consumed_at is None
    assert issued.challenge.attempt_count == 1
    await db_session.refresh(recovery)
    assert recovery.is_used is False
