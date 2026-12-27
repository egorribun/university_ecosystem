"""Runtime-path tests for app/auth/mfa/challenge.py.

Direct-call tests (no ASGI) for the MFA challenge module, targeting the
previously-uncovered line ranges from the fresh coverage run:

- L90-91         ``_extract_attempt_limit`` int() coercion failure -> None
- L232           ``_register_failed_attempt`` lock-raise when UPDATE..RETURNING
                 reports ``locked_at`` was just set by this very update
- L284-292       ``issue_dummy_challenge`` timing-normalization write
- L314           ``get_challenge`` list-typed challenge_type filter (real DB)
- L331, 334      ``get_challenge`` naive expires_at / consumed_at normalization
- L386-387       ``consume_challenge`` revoked-session guard
- L395-403       ``consume_challenge`` v_method inference branches
- L407, 413-416  TOTP code-required + user-not-found guards
- L428, 442      TOTP empty-secret skip + invalid-code raise
- L447-465       recovery-code branch (code required / user missing / invalid
                 code / success fall-through)

Harness mirrors tests/test_compliance_service_coverage.py (AsyncMock +
module-level monkeypatch.setattr) and tests/test_mfa_challenge_cleanup.py
(real ``db_session`` + ``user_factory`` for the FK-backed rows).
"""

from __future__ import annotations

import json
import time
import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pyotp
import pytest
from fastapi import HTTPException
from sqlalchemy import select, update

import app.auth.mfa.challenge as challenge_module
import app.auth.mfa.recovery as recovery_module
from app.auth.constants import (
    CHALLENGE_TYPE_RECOVERY_CODE,
    CHALLENGE_TYPE_TOTP_AUTH,
    CHALLENGE_TYPE_TOTP_VERIFY,
    MFA_METHOD_RECOVERY_CODE,
    MFA_METHOD_TOTP,
)
from app.auth.mfa.challenge import (
    _challenge_epoch_matches_user,
    _enforce_totp_attempt_budget,
    _extract_attempt_limit,
    _register_failed_attempt,
    consume_challenge,
    get_challenge,
    issue_challenge,
    issue_dummy_challenge,
    purge_expired_challenges,
    validate_challenge_binding,
)
from app.core.ratelimit import RateLimitExceeded, RateLimitInfo
from app.models import ActiveSession, MfaChallenge, User
from app.models.auth import ChallengeState, MfaTotpEnrollment


def _fake_challenge(**overrides: Any) -> SimpleNamespace:
    """Plain attribute bag standing in for an ORM MfaChallenge row."""
    defaults: dict[str, Any] = {
        "id": uuid.uuid4(),
        "user_id": uuid.uuid4(),
        "session_id": None,
        "challenge_type": CHALLENGE_TYPE_TOTP_AUTH,
        "token": "fake-challenge-token",  # pragma: allowlist secret
        "expires_at": datetime.now(UTC) + timedelta(minutes=5),
        "consumed_at": None,
        "locked_at": None,
        "payload": None,
        "attempt_count": 0,
        "state": ChallengeState.PENDING,
        "flow": "login",
        "session_identifier": "bound-login-session",
        "client_fingerprint": "f" * 64,
        "method": MFA_METHOD_TOTP,
        "token_digest": "d" * 64,
        "token_key_id": "app-primary",
        "revision": 1,
    }
    defaults.update(overrides)
    if (
        defaults["challenge_type"] == CHALLENGE_TYPE_RECOVERY_CODE
        and "method" not in overrides
    ):
        defaults["method"] = MFA_METHOD_RECOVERY_CODE
    return SimpleNamespace(**defaults)


def _result_with_challenge(challenge: SimpleNamespace | None) -> MagicMock:
    """Mimic ``(await db.execute(stmt)).scalars().first()`` chains."""
    result = MagicMock()
    result.scalars.return_value.first.return_value = challenge
    return result


def _locked_user_result(
    challenge: SimpleNamespace, *, present: bool = True
) -> MagicMock:
    result = MagicMock()
    result.scalars.return_value.first.return_value = (
        SimpleNamespace(id=challenge.user_id) if present else None
    )
    return result


def _binding(challenge: SimpleNamespace) -> dict[str, str]:
    return {
        "client_fingerprint": challenge.client_fingerprint,
        "login_session_identifier": challenge.session_identifier,
    }


@pytest.fixture
def patched_get_challenge(monkeypatch: pytest.MonkeyPatch):
    """Patch the module-global ``get_challenge`` used by consume_challenge."""

    def _patch(challenge: SimpleNamespace) -> AsyncMock:
        stub = AsyncMock(return_value=challenge)
        monkeypatch.setattr(challenge_module, "get_challenge", stub)
        return stub

    return _patch


@pytest.fixture
def failed_attempt_spy(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    """Replace the atomic UPDATE..RETURNING helper so failure paths no-op."""
    spy = AsyncMock(return_value=None)
    monkeypatch.setattr(challenge_module, "_register_failed_attempt", spy)
    return spy


# ---------------------------------------------------------------------------
# _extract_attempt_limit (L90-91)
# ---------------------------------------------------------------------------


def test_extract_attempt_limit_swallows_uncoercible_fallback() -> None:
    """A fallback that int() rejects returns None instead of raising."""
    assert _extract_attempt_limit(None, fallback="not-an-int") is None  # type: ignore[arg-type]
    assert _extract_attempt_limit(None, fallback=object()) is None  # type: ignore[arg-type]


def test_extract_attempt_limit_rejects_non_positive() -> None:
    assert _extract_attempt_limit(None, fallback=0) is None
    assert _extract_attempt_limit(None, fallback=-3) is None


def test_challenge_epoch_rejects_malformed_marker() -> None:
    """Malformed epoch metadata must fail closed instead of being coerced."""

    challenge = _fake_challenge(payload={"mfa_epoch": "not-an-integer"})
    user = SimpleNamespace(mfa_epoch=4)

    assert _challenge_epoch_matches_user(challenge, user) is False


# ---------------------------------------------------------------------------
# _register_failed_attempt (L232)
# ---------------------------------------------------------------------------


async def test_register_failed_attempt_raises_when_lock_just_acquired() -> None:
    """RETURNING row with a non-null locked_at must raise the locked error."""
    db = AsyncMock()
    result = MagicMock()
    result.one_or_none.return_value = (3, datetime.now(UTC))
    db.execute = AsyncMock(return_value=result)

    with pytest.raises(HTTPException) as exc_info:
        await _register_failed_attempt(
            db,
            _fake_challenge(),
            method=MFA_METHOD_TOTP,
            limit=3,
            locale="en",
        )

    assert exc_info.value.status_code == 429
    db.flush.assert_awaited_once()


async def test_register_failed_attempt_noop_when_row_already_finalized() -> None:
    """No RETURNING row (already consumed/locked concurrently) is a no-op."""
    db = AsyncMock()
    result = MagicMock()
    result.one_or_none.return_value = None
    db.execute = AsyncMock(return_value=result)

    await _register_failed_attempt(
        db,
        _fake_challenge(),
        method=MFA_METHOD_TOTP,
        limit=3,
        locale="en",
    )

    db.flush.assert_awaited_once()


# ---------------------------------------------------------------------------
# issue_dummy_challenge (L284-292)
# ---------------------------------------------------------------------------


async def test_issue_dummy_challenge_executes_deterministic_delay() -> None:
    db = AsyncMock()

    await issue_dummy_challenge(db)

    db.execute.assert_awaited_once()
    executed = db.execute.await_args.args[0]
    assert "pg_sleep" in str(executed)
    db.flush.assert_awaited_once()


# ---------------------------------------------------------------------------
# get_challenge (L314 real DB; L331 / L334 naive-datetime normalization)
# ---------------------------------------------------------------------------


async def test_get_challenge_accepts_list_of_challenge_types(
    db_session, user_factory
) -> None:
    """List-typed challenge_type applies the IN() filter (L314)."""
    user = await user_factory()
    issued = await issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
        flow="login",
        session_identifier="list-challenge-session",
        client_fingerprint="f" * 64,
        method=MFA_METHOD_TOTP,
    )

    found = await get_challenge(
        db_session,
        token=issued.challenge_token,
        challenge_type=[CHALLENGE_TYPE_TOTP_AUTH, CHALLENGE_TYPE_RECOVERY_CODE],
        user_id=user.id,
        locale="en",
    )

    assert found.id == issued.challenge.id


async def test_get_challenge_normalizes_naive_expires_at(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Naive (tz-less) expires_at is coerced to UTC before comparison (L331)."""
    naive_future = datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=5)
    challenge = _fake_challenge(expires_at=naive_future)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_result_with_challenge(challenge))
    monkeypatch.setattr(challenge_module, "_parse_challenge_id", lambda _: challenge.id)
    monkeypatch.setattr(challenge_module.hmac, "compare_digest", lambda *_: True)

    found = await get_challenge(
        db,
        token=challenge.token,
        challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
        locale="en",
    )

    assert found is challenge


async def test_get_challenge_rejects_naive_consumed_at(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Naive consumed_at is coerced to UTC and still rejects the challenge (L334)."""
    naive_past = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
    challenge = _fake_challenge(consumed_at=naive_past)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_result_with_challenge(challenge))
    monkeypatch.setattr(challenge_module, "_parse_challenge_id", lambda _: challenge.id)
    monkeypatch.setattr(challenge_module.hmac, "compare_digest", lambda *_: True)

    with pytest.raises(HTTPException) as exc_info:
        await get_challenge(
            db,
            token=challenge.token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            locale="en",
        )

    assert exc_info.value.status_code == 400


# ---------------------------------------------------------------------------
# consume_challenge — session guard + method inference (L386-387, L395-403)
# ---------------------------------------------------------------------------


async def test_consume_challenge_rejects_revoked_session(
    patched_get_challenge,
) -> None:
    challenge = _fake_challenge(session_id=uuid.uuid4())
    patched_get_challenge(challenge)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge))
    db.get = AsyncMock(return_value=SimpleNamespace(revoked_at=datetime.now(UTC)))

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db,
            challenge_token=challenge.token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            **_binding(challenge),
        )

    assert exc_info.value.status_code == 400


async def test_consume_challenge_infers_totp_and_requires_code(
    patched_get_challenge,
) -> None:
    """TOTP_AUTH type infers MFA_METHOD_TOTP and demands a code (L395-399, 407)."""
    challenge = _fake_challenge(challenge_type=CHALLENGE_TYPE_TOTP_AUTH)
    patched_get_challenge(challenge)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge))

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db,
            challenge_token=challenge.token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            **_binding(challenge),
        )

    assert exc_info.value.status_code == 400


async def test_consume_challenge_infers_recovery_and_requires_code(
    patched_get_challenge,
) -> None:
    """RECOVERY_CODE type infers recovery method and demands a code (L402-403, 447-450)."""
    challenge = _fake_challenge(challenge_type=CHALLENGE_TYPE_RECOVERY_CODE)
    patched_get_challenge(challenge)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge))

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db,
            challenge_token=challenge.token,
            challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
            **_binding(challenge),
        )

    assert exc_info.value.status_code == 400


# ---------------------------------------------------------------------------
# consume_challenge — TOTP branch (L413-415, L428, L442)
# ---------------------------------------------------------------------------


async def test_consume_challenge_totp_user_missing(patched_get_challenge) -> None:
    challenge = _fake_challenge()
    patched_get_challenge(challenge)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge, present=False))

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db,
            challenge_token=challenge.token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            provided_method=MFA_METHOD_TOTP,
            provided_code="123456",
            **_binding(challenge),
        )

    assert exc_info.value.status_code == 400


async def test_consume_challenge_totp_invalid_code_registers_failed_attempt(
    patched_get_challenge, failed_attempt_spy, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Empty-secret enrollment is skipped (L428); a wrong code raises (L442)."""
    secret = pyotp.random_base32()
    totp = pyotp.TOTP(secret)
    now_ts = time.time()
    valid_codes = {totp.at(now_ts - 30), totp.at(now_ts), totp.at(now_ts + 30)}
    wrong_code = next(
        code
        for code in ("000000", "111111", "222222", "333333")
        if code not in valid_codes
    )

    challenge = _fake_challenge()
    patched_get_challenge(challenge)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge))

    async def reject_totp(*_args, **_kwargs):
        await failed_attempt_spy(
            db, challenge, method=MFA_METHOD_TOTP, limit=5, locale="en"
        )
        raise HTTPException(400, "invalid code")

    monkeypatch.setattr(
        "app.auth.mfa.totp.verify_totp_for_user", AsyncMock(side_effect=reject_totp)
    )

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db,
            challenge_token=challenge.token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            provided_method=MFA_METHOD_TOTP,
            provided_code=wrong_code,
            **_binding(challenge),
        )

    assert exc_info.value.status_code == 400
    failed_attempt_spy.assert_awaited_once()
    assert failed_attempt_spy.await_args.kwargs["method"] == MFA_METHOD_TOTP


# ---------------------------------------------------------------------------
# consume_challenge — recovery-code branch (L447-465 + success fall-through)
# ---------------------------------------------------------------------------


async def test_consume_challenge_recovery_user_missing(
    patched_get_challenge,
) -> None:
    challenge = _fake_challenge(challenge_type=CHALLENGE_TYPE_RECOVERY_CODE)
    patched_get_challenge(challenge)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge, present=False))

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db,
            challenge_token=challenge.token,
            challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
            provided_method=MFA_METHOD_RECOVERY_CODE,
            provided_code="AAAA-BBBB",
            **_binding(challenge),
        )

    assert exc_info.value.status_code == 400


async def test_consume_challenge_recovery_invalid_code_registers_failed_attempt(
    patched_get_challenge,
    failed_attempt_spy,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    challenge = _fake_challenge(challenge_type=CHALLENGE_TYPE_RECOVERY_CODE)
    patched_get_challenge(challenge)
    monkeypatch.setattr(
        recovery_module, "verify_recovery_code", AsyncMock(return_value=False)
    )
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge))

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db,
            challenge_token=challenge.token,
            challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
            provided_method=MFA_METHOD_RECOVERY_CODE,
            provided_code="AAAA-BBBB",
            **_binding(challenge),
        )

    assert exc_info.value.status_code == 400
    failed_attempt_spy.assert_awaited_once()
    assert failed_attempt_spy.await_args.kwargs["method"] == MFA_METHOD_RECOVERY_CODE


@pytest.mark.parametrize("flow", ["email_verification", "email_mfa_enablement"])
async def test_consume_challenge_rejects_recovery_for_email_only_flows(
    flow: str,
    patched_get_challenge,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    challenge = _fake_challenge(
        challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
        flow=flow,
    )
    patched_get_challenge(challenge)
    verify = AsyncMock(return_value=True)
    monkeypatch.setattr(recovery_module, "verify_recovery_code", verify)
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge))

    with pytest.raises(HTTPException) as exc_info:
        await consume_challenge(
            db,
            challenge_token=challenge.token,
            challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
            provided_method=MFA_METHOD_RECOVERY_CODE,
            provided_code="AAAA-BBBB",
            client_fingerprint=challenge.client_fingerprint,
            active_session_identifier=challenge.session_identifier,
        )

    assert exc_info.value.status_code == 400
    verify.assert_not_awaited()


async def test_consume_challenge_recovery_success_consumes_challenge(
    patched_get_challenge, monkeypatch: pytest.MonkeyPatch
) -> None:
    challenge = _fake_challenge(challenge_type=CHALLENGE_TYPE_RECOVERY_CODE)
    patched_get_challenge(challenge)
    monkeypatch.setattr(
        recovery_module, "verify_recovery_code", AsyncMock(return_value=True)
    )
    db = AsyncMock()
    db.execute = AsyncMock(return_value=_locked_user_result(challenge))

    consumed, session = await consume_challenge(
        db,
        challenge_token=challenge.token,
        challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
        provided_method=MFA_METHOD_RECOVERY_CODE,
        provided_code="AAAA-BBBB",
        **_binding(challenge),
    )

    assert consumed is challenge
    assert session is None
    assert challenge.consumed_at is not None
    assert challenge.state == ChallengeState.CONSUMED
    db.flush.assert_awaited_once()


async def test_get_challenge_rejects_locked_and_non_pending_without_consuming(
    db_session, user_factory
) -> None:
    """get_challenge must honor LOCKED/non-PENDING status and not consume."""
    user = await user_factory()
    issued = await issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
        flow="login",
        session_identifier="locked-check-session",
        client_fingerprint="f" * 64,
        method=MFA_METHOD_TOTP,
    )
    issued.challenge.locked_at = datetime.now(UTC)
    issued.challenge.state = ChallengeState.LOCKED
    await db_session.flush()

    with pytest.raises(HTTPException) as exc_info:
        await get_challenge(
            db_session,
            token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            user_id=user.id,
            consume=True,
            locale="en",
        )

    assert exc_info.value.status_code == 429
    assert issued.challenge.state == ChallengeState.LOCKED
    assert issued.challenge.consumed_at is None

    # Locked by state alone (even if locked_at is unset) must also fail with 429
    issued.challenge.locked_at = None
    issued.challenge.state = ChallengeState.LOCKED
    await db_session.flush()
    with pytest.raises(HTTPException) as state_locked_exc:
        await get_challenge(
            db_session,
            token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            user_id=user.id,
            locale="en",
        )
    assert state_locked_exc.value.status_code == 429

    # Non-PENDING state (e.g. EXPIRED without expires_at check) must fail with 400
    issued.challenge.state = ChallengeState.EXPIRED
    await db_session.flush()
    with pytest.raises(HTTPException) as expired_state_exc:
        await get_challenge(
            db_session,
            token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            user_id=user.id,
            locale="en",
        )
    assert expired_state_exc.value.status_code == 400


async def test_verify_totp_for_user_accepts_totp_auth_challenge_type(
    db_session, user_factory
) -> None:
    """verify_totp_for_user must accept CHALLENGE_TYPE_TOTP_AUTH."""
    from app.auth.mfa.totp import verify_totp_for_user
    from app.models.auth import MfaTotpEnrollment

    user = await user_factory()
    secret = pyotp.random_base32()
    enrollment = MfaTotpEnrollment(
        user_id=user.id,
        secret=secret,
        label="primary",
        is_active=True,
        confirmed_at=datetime.now(UTC),
    )
    db_session.add(enrollment)
    await db_session.flush()

    totp = pyotp.TOTP(secret)
    fp = "a" * 64
    sess_id = "totp-auth-flow-session"

    # 1. Passing preloaded challenge with CHALLENGE_TYPE_TOTP_AUTH (e.g., from consume_challenge)
    issued_a = await issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
        flow="login",
        session_identifier=sess_id,
        client_fingerprint=fp,
        method=MFA_METHOD_TOTP,
    )
    await db_session.flush()

    matched_a, consumed_a = await verify_totp_for_user(
        db_session,
        user=user,
        code=totp.at(time.time() - 30),
        challenge=issued_a.challenge,
        client_fingerprint=fp,
        login_session_identifier=sess_id,
    )
    assert matched_a.id == enrollment.id
    assert consumed_a is not None
    assert consumed_a.state == ChallengeState.CONSUMED

    # 2. Passing challenge_token directly for CHALLENGE_TYPE_TOTP_AUTH
    issued_b = await issue_challenge(
        db_session,
        user_id=user.id,
        challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
        flow="login",
        session_identifier=sess_id,
        client_fingerprint=fp,
        method=MFA_METHOD_TOTP,
    )
    await db_session.flush()

    matched_b, consumed_b = await verify_totp_for_user(
        db_session,
        user=user,
        code=totp.now(),
        challenge_token=issued_b.challenge_token,
        client_fingerprint=fp,
        login_session_identifier=sess_id,
    )
    assert matched_b.id == enrollment.id
    assert consumed_b is not None
    assert consumed_b.state == ChallengeState.CONSUMED


# ---------------------------------------------------------------------------
# Whole-flow behaviour against the real database: localized errors, defaults,
# boundaries and the state each outcome leaves behind.
# ---------------------------------------------------------------------------

_SESSION_IDENTIFIER = "behaviour-session"
_FINGERPRINT = "a" * 64
_INVALID_EN = "Invalid or expired verification challenge."
_INVALID_RU = "Недействительный или просроченный запрос проверки."
_LOCKED_EN = "Too many incorrect verification attempts. Request a new challenge."
_LOCKED_RU = "Превышено число попыток подтверждения. Запросите новый челлендж."
_CODE_REQUIRED_EN = "Confirmation code is required."
_CODE_REQUIRED_RU = "Введите код подтверждения."


async def _issue(db_session, user, **overrides: Any):
    values: dict[str, Any] = {
        "user_id": user.id,
        "challenge_type": CHALLENGE_TYPE_TOTP_AUTH,
        "flow": "login",
        "session_identifier": _SESSION_IDENTIFIER,
        "client_fingerprint": _FINGERPRINT,
    }
    values.update(overrides)
    return await issue_challenge(db_session, **values)


async def _consume(db_session, issued, **overrides: Any):
    values: dict[str, Any] = {
        "challenge_token": issued.challenge_token,
        "challenge_type": issued.challenge.challenge_type,
        "client_fingerprint": _FINGERPRINT,
        "login_session_identifier": _SESSION_IDENTIFIER,
        "active_session_identifier": _SESSION_IDENTIFIER,
    }
    values.update(overrides)
    return await consume_challenge(db_session, **values)


def _assert_http(exc_info, status_code: int, detail: str) -> None:
    assert exc_info.value.status_code == status_code
    assert exc_info.value.detail == detail


@pytest.mark.parametrize(
    ("locale", "detail"),
    [(None, "Too many requests"), ("ru", "Слишком много запросов")],
)
async def test_totp_attempt_budget_answers_in_the_request_locale(
    monkeypatch: pytest.MonkeyPatch, locale: str | None, detail: str
) -> None:
    async def exhausted(**_: object) -> None:
        raise RateLimitExceeded(
            RateLimitInfo(allowed=False, remaining=0, retry_after=7)
        )

    monkeypatch.setattr(challenge_module, "enforce_rate_limit", exhausted)

    with pytest.raises(HTTPException) as exc_info:
        await _enforce_totp_attempt_budget(user_id=uuid.uuid4(), locale=locale)

    _assert_http(exc_info, 429, detail)


def test_attempt_limit_ignores_a_payload_that_is_not_a_mapping() -> None:
    challenge = _fake_challenge(payload=["attempt_limit", 1])

    assert _extract_attempt_limit(challenge, 4) == 4


@pytest.mark.parametrize(("locale", "detail"), [(None, _LOCKED_EN), ("ru", _LOCKED_RU)])
async def test_exhausted_challenge_is_locked_and_audited(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    locale: str | None,
    detail: str,
) -> None:
    audit = MagicMock()
    monkeypatch.setattr(challenge_module, "audit_logger", audit)
    user = await user_factory()
    issued = await _issue(db_session, user, attempt_limit=2)
    issued.challenge.attempt_count = 2
    await db_session.flush()

    with pytest.raises(HTTPException) as exc_info:
        await _consume(
            db_session, issued, **({} if locale is None else {"locale": locale})
        )

    _assert_http(exc_info, 429, detail)
    await db_session.refresh(issued.challenge)
    assert issued.challenge.state == ChallengeState.LOCKED
    assert issued.challenge.locked_at is not None
    assert issued.challenge.consumed_at == issued.challenge.locked_at
    (record,), _ = audit.warning.call_args
    assert json.loads(record) == {
        "event": "auth.mfa.challenge.locked",
        "user_id": str(user.id),
        "challenge_id": str(issued.id),
    }


@pytest.mark.parametrize(("locale", "detail"), [(None, _LOCKED_EN), ("ru", _LOCKED_RU)])
async def test_failed_attempt_counts_up_and_locks_at_the_limit(
    db_session, user_factory, locale: str | None, detail: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    attempt = {"method": MFA_METHOD_TOTP, "limit": 2, "locale": locale}

    await _register_failed_attempt(db_session, issued.challenge, **attempt)
    await db_session.refresh(issued.challenge)
    assert issued.challenge.attempt_count == 1
    assert issued.challenge.state == ChallengeState.PENDING
    assert issued.challenge.locked_at is None

    with pytest.raises(HTTPException) as exc_info:
        await _register_failed_attempt(db_session, issued.challenge, **attempt)

    _assert_http(exc_info, 429, detail)
    await db_session.refresh(issued.challenge)
    assert issued.challenge.attempt_count == 2
    assert issued.challenge.state == ChallengeState.LOCKED
    assert issued.challenge.locked_at is not None


async def test_failed_attempt_without_a_limit_is_counted_and_never_locks(
    db_session, user_factory
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)

    await _register_failed_attempt(
        db_session,
        issued.challenge,
        method=MFA_METHOD_TOTP,
        limit=None,
        locale="en",
    )

    await db_session.refresh(issued.challenge)
    assert issued.challenge.attempt_count == 1
    assert issued.challenge.state == ChallengeState.PENDING
    assert issued.challenge.locked_at is None


@pytest.mark.parametrize(
    ("overrides", "bound_identifier"),
    [
        ({"flow": "login"}, "login_session_identifier"),
        ({"flow": "step_up"}, "active_session_identifier"),
        ({"flow": "email_verification"}, "active_session_identifier"),
        ({"flow": "email_mfa_enablement"}, "active_session_identifier"),
    ],
)
def test_binding_compares_the_session_that_belongs_to_the_flow(
    overrides: dict[str, str], bound_identifier: str
) -> None:
    challenge = _fake_challenge(**overrides)
    identifiers = {
        "login_session_identifier": "someone-else",
        "active_session_identifier": "someone-else",
        bound_identifier: challenge.session_identifier,
    }

    validate_challenge_binding(
        challenge,
        client_fingerprint=challenge.client_fingerprint,
        **identifiers,
        locale="en",
    )


@pytest.mark.parametrize(
    ("fingerprint", "identifier"),
    [
        pytest.param("b" * 64, "bound-login-session", id="other-fingerprint"),
        pytest.param("f" * 64, "other-session", id="other-session"),
        pytest.param(None, "bound-login-session", id="no-fingerprint"),
        pytest.param("f" * 64, None, id="no-session"),
        pytest.param("f" * 64, "", id="empty-session"),
    ],
)
@pytest.mark.parametrize(
    ("locale", "detail"), [("en", _INVALID_EN), ("ru", _INVALID_RU)]
)
def test_binding_rejects_any_single_mismatch(
    fingerprint: str | None,
    identifier: str | None,
    locale: str,
    detail: str,
) -> None:
    with pytest.raises(HTTPException) as exc_info:
        validate_challenge_binding(
            _fake_challenge(),
            client_fingerprint=fingerprint,
            login_session_identifier=identifier,
            active_session_identifier=None,
            locale=locale,
        )

    _assert_http(exc_info, 400, detail)


@pytest.mark.parametrize(
    ("locale", "detail"), [("en", _INVALID_EN), ("ru", _INVALID_RU)]
)
async def test_get_challenge_rejects_a_token_without_a_stored_row(
    db_session, user_factory, locale: str, detail: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    await db_session.delete(issued.challenge)
    await db_session.flush()

    with pytest.raises(HTTPException) as exc_info:
        await get_challenge(
            db_session,
            token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            locale=locale,
        )

    _assert_http(exc_info, 400, detail)


async def test_only_a_locking_read_reloads_a_row_the_session_already_holds(
    db_session, user_factory
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    lookup = {
        "token": issued.challenge_token,
        "challenge_type": CHALLENGE_TYPE_TOTP_AUTH,
        "locale": "en",
    }
    await db_session.refresh(issued.challenge)
    # Another writer consumes the challenge behind the back of this session.
    await db_session.execute(
        update(MfaChallenge)
        .where(MfaChallenge.id == issued.id)
        .values(consumed_at=datetime.now(UTC), state=ChallengeState.CONSUMED)
        .execution_options(synchronize_session=False)
    )

    assert (await get_challenge(db_session, **lookup)) is issued.challenge

    with pytest.raises(HTTPException) as exc_info:
        await get_challenge(db_session, for_update=True, **lookup)
    _assert_http(exc_info, 400, _INVALID_EN)


async def test_get_challenge_keeps_the_instant_of_an_offset_expiry(
    db_session, user_factory
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    west = timezone(timedelta(hours=-6))
    issued.challenge.expires_at = datetime.now(west) + timedelta(minutes=5)

    found = await get_challenge(
        db_session,
        token=issued.challenge_token,
        challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
        locale="en",
    )

    assert found is issued.challenge


async def test_get_challenge_expires_exactly_at_the_deadline(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)
    monkeypatch.setattr(challenge_module, "_utcnow", lambda: now)
    user = await user_factory()
    issued = await _issue(db_session, user)
    lookup = {
        "token": issued.challenge_token,
        "challenge_type": CHALLENGE_TYPE_TOTP_AUTH,
        "locale": "en",
    }

    issued.challenge.expires_at = now + timedelta(microseconds=1)
    assert (await get_challenge(db_session, **lookup)) is issued.challenge

    issued.challenge.expires_at = now
    with pytest.raises(HTTPException) as exc_info:
        await get_challenge(db_session, **lookup)
    _assert_http(exc_info, 400, _INVALID_EN)


async def _enroll(db_session, user) -> str:
    secret = pyotp.random_base32()
    db_session.add(
        MfaTotpEnrollment(
            user_id=user.id,
            secret=secret,
            label="primary",
            is_active=True,
            confirmed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    return secret


@pytest.mark.parametrize(
    "challenge_type", [CHALLENGE_TYPE_TOTP_AUTH, CHALLENGE_TYPE_TOTP_VERIFY]
)
async def test_totp_challenge_is_consumed_without_a_named_method(
    db_session, user_factory, challenge_type: str
) -> None:
    user = await user_factory()
    secret = await _enroll(db_session, user)
    issued = await _issue(db_session, user, challenge_type=challenge_type)

    consumed, session = await _consume(
        db_session, issued, provided_code=pyotp.TOTP(secret).now()
    )

    assert consumed.id == issued.id
    assert consumed.state == ChallengeState.CONSUMED
    assert consumed.consumed_at is not None
    assert session is None


@pytest.mark.parametrize(
    ("locale", "detail"), [(None, _CODE_REQUIRED_EN), ("ru", _CODE_REQUIRED_RU)]
)
@pytest.mark.parametrize(
    "challenge_type", [CHALLENGE_TYPE_TOTP_AUTH, CHALLENGE_TYPE_RECOVERY_CODE]
)
async def test_consume_asks_for_the_missing_code(
    db_session,
    user_factory,
    challenge_type: str,
    locale: str | None,
    detail: str,
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user, challenge_type=challenge_type)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(
            db_session, issued, **({} if locale is None else {"locale": locale})
        )

    _assert_http(exc_info, 400, detail)


async def test_wrong_totp_code_is_reported_in_the_request_locale(
    db_session, user_factory
) -> None:
    user = await user_factory()
    secret = await _enroll(db_session, user)
    issued = await _issue(db_session, user)
    valid = {pyotp.TOTP(secret).at(time.time() + step * 30) for step in (-1, 0, 1)}
    wrong = next(c for c in ("000000", "111111", "222222", "333333") if c not in valid)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(db_session, issued, provided_code=wrong, locale="ru")

    _assert_http(exc_info, 400, "Неверный код подтверждения.")
    await db_session.refresh(issued.challenge)
    assert issued.challenge.attempt_count == 1
    assert issued.challenge.state == ChallengeState.PENDING


@pytest.mark.parametrize(
    ("locale", "detail"),
    [(None, "Invalid confirmation code."), ("ru", "Неверный код подтверждения.")],
)
async def test_wrong_recovery_code_counts_an_attempt(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    locale: str | None,
    detail: str,
) -> None:
    monkeypatch.setattr(
        recovery_module, "verify_recovery_code", AsyncMock(return_value=False)
    )
    user = await user_factory()
    issued = await _issue(db_session, user, challenge_type=CHALLENGE_TYPE_RECOVERY_CODE)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(
            db_session,
            issued,
            provided_recovery_code="AAAA-BBBB",
            **({} if locale is None else {"locale": locale}),
        )

    _assert_http(exc_info, 400, detail)
    await db_session.refresh(issued.challenge)
    assert issued.challenge.attempt_count == 1


async def test_step_up_challenge_accepts_a_recovery_code(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    verify = AsyncMock(return_value=True)
    monkeypatch.setattr(recovery_module, "verify_recovery_code", verify)
    user = await user_factory()
    issued = await _issue(
        db_session, user, challenge_type=CHALLENGE_TYPE_RECOVERY_CODE, flow="step_up"
    )

    consumed, _ = await _consume(db_session, issued, provided_code="AAAA-BBBB")

    assert consumed.state == ChallengeState.CONSUMED
    assert verify.await_args.kwargs["code"] == "AAAA-BBBB"


@pytest.mark.parametrize(
    ("locale", "detail"), [(None, _INVALID_EN), ("ru", _INVALID_RU)]
)
async def test_consume_refuses_a_method_it_cannot_verify(
    db_session, user_factory, locale: str | None, detail: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(
            db_session,
            issued,
            provided_method="email_otp",
            provided_code="000000",
            **({} if locale is None else {"locale": locale}),
        )

    _assert_http(exc_info, 400, detail)
    await db_session.refresh(issued.challenge)
    assert issued.challenge.state == ChallengeState.PENDING


@pytest.mark.parametrize(
    ("locale", "detail"),
    [
        (None, "Associated session has been revoked"),
        ("ru", "Связанная сессия была отозвана"),
    ],
)
async def test_consume_refuses_a_revoked_session_in_the_request_locale(
    db_session, user_factory, locale: str | None, detail: str
) -> None:
    user = await user_factory()
    session = ActiveSession(
        user_id=user.id,
        jti=str(uuid.uuid4()),
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        revoked_at=datetime.now(UTC),
    )
    db_session.add(session)
    await db_session.flush()
    issued = await _issue(db_session, user, session_id=session.id)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(
            db_session,
            issued,
            session_id=session.id,
            **({} if locale is None else {"locale": locale}),
        )

    _assert_http(exc_info, 400, detail)


async def test_purge_without_a_grace_period_uses_the_given_instant(
    db_session, user_factory
) -> None:
    now = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)
    user = await user_factory()
    due = await _issue(db_session, user)
    live = await _issue(db_session, user)
    due.challenge.expires_at = now - timedelta(milliseconds=500)
    live.challenge.expires_at = now + timedelta(seconds=1)
    await db_session.flush()

    assert await purge_expired_challenges(db_session, now=now) == 1

    remaining = await db_session.scalars(select(MfaChallenge.id))
    assert remaining.all() == [live.id]


@pytest.mark.parametrize(
    ("locale", "detail"), [("en", _INVALID_EN), ("ru", _INVALID_RU)]
)
@pytest.mark.parametrize("fault", ["malformed", "forged", "expired", "consumed"])
async def test_get_challenge_rejects_an_unusable_token_in_the_request_locale(
    db_session, user_factory, fault: str, locale: str, detail: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    token = issued.challenge_token
    if fault == "malformed":
        token = "not-a-challenge"
    elif fault == "forged":
        token = token[:-1] + ("A" if token[-1] != "A" else "B")
    elif fault == "expired":
        issued.challenge.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    else:
        issued.challenge.consumed_at = datetime.now(UTC)

    with pytest.raises(HTTPException) as exc_info:
        await get_challenge(
            db_session,
            token=token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            locale=locale,
        )

    _assert_http(exc_info, 400, detail)


@pytest.mark.parametrize(("locale", "detail"), [("en", _LOCKED_EN), ("ru", _LOCKED_RU)])
async def test_get_challenge_reports_a_locked_challenge_in_the_request_locale(
    db_session, user_factory, locale: str, detail: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    issued.challenge.locked_at = datetime.now(UTC)

    with pytest.raises(HTTPException) as exc_info:
        await get_challenge(
            db_session,
            token=issued.challenge_token,
            challenge_type=CHALLENGE_TYPE_TOTP_AUTH,
            locale=locale,
        )

    _assert_http(exc_info, 429, detail)


@pytest.mark.parametrize("narrowing", ["user_id", "session_id"])
async def test_consume_refuses_a_challenge_of_another_account_or_session(
    db_session, user_factory, narrowing: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(db_session, issued, **{narrowing: uuid.uuid4()})

    _assert_http(exc_info, 400, _INVALID_EN)
    await db_session.refresh(issued.challenge)
    assert issued.challenge.state == ChallengeState.PENDING


@pytest.mark.parametrize("narrowing", ["user_id", "session_id"])
async def test_consume_hides_the_lock_from_another_account_or_session(
    db_session, user_factory, narrowing: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    issued.challenge.locked_at = datetime.now(UTC)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(db_session, issued, **{narrowing: uuid.uuid4()})

    _assert_http(exc_info, 400, _INVALID_EN)


async def test_consume_rejects_an_expired_challenge_in_the_request_locale(
    db_session, user_factory
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    issued.challenge.expires_at = datetime.now(UTC) - timedelta(seconds=1)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(db_session, issued, locale="ru")

    _assert_http(exc_info, 400, _INVALID_RU)


@pytest.mark.parametrize(
    ("fault", "detail"),
    [
        ("fingerprint", _INVALID_RU),
        ("stale_epoch", _INVALID_RU),
        ("unsupported_method", _INVALID_RU),
        ("no_enrollment", "Настройка многофакторной аутентификации не найдена"),
        ("account_gone", _INVALID_RU),
    ],
)
async def test_consume_refusals_use_the_request_locale(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch, fault: str, detail: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    overrides: dict[str, Any] = {"locale": "ru", "provided_code": "000000"}
    if fault == "fingerprint":
        overrides["client_fingerprint"] = "b" * 64
    elif fault == "stale_epoch":
        issued.challenge.payload = {"mfa_epoch": "not-a-number"}
    elif fault == "unsupported_method":
        overrides["provided_method"] = "email_otp"
    elif fault == "account_gone":
        execute = db_session.execute

        async def account_deleted_before_the_lock(statement, *args, **kwargs):
            if statement.column_descriptions[0]["entity"] is User:
                statement = statement.where(User.id.is_(None))
            return await execute(statement, *args, **kwargs)

        monkeypatch.setattr(db_session, "execute", account_deleted_before_the_lock)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(db_session, issued, **overrides)

    _assert_http(exc_info, 400, detail)


# ---------------------------------------------------------------------------
# Limits, boundaries and the values a challenge is stored with.
# ---------------------------------------------------------------------------


def _record_rate_limits(
    monkeypatch: pytest.MonkeyPatch, *, retry_after: float | None = None
) -> list[dict[str, Any]]:
    """Record each charge; with ``retry_after`` every budget is exhausted."""

    charges: list[dict[str, Any]] = []

    async def record(**kwargs: Any) -> None:
        charges.append(kwargs)
        if retry_after is not None:
            raise RateLimitExceeded(
                RateLimitInfo(allowed=False, remaining=0, retry_after=retry_after)
            )

    monkeypatch.setattr(challenge_module, "enforce_rate_limit", record)
    monkeypatch.setattr(
        challenge_module,
        "get_default_strategy",
        lambda namespace: f"strategy:{namespace}",
    )
    return charges


def _set_limits(monkeypatch: pytest.MonkeyPatch, **values: int) -> None:
    for name, value in values.items():
        monkeypatch.setattr(challenge_module.settings, name, value)


@pytest.mark.parametrize(
    ("scope", "prefix"),
    [
        ({}, "mfa:totp-attempts"),
        ({"scope": "verify"}, "mfa:totp-attempts"),
        ({"scope": "setup"}, "mfa:totp-setup-attempts"),
    ],
)
async def test_totp_budget_charges_a_short_and_an_hourly_window_per_account(
    monkeypatch: pytest.MonkeyPatch, scope: dict[str, str], prefix: str
) -> None:
    _set_limits(
        monkeypatch,
        mfa_totp_attempt_limit=1,
        mfa_totp_attempt_hourly_limit=1,
        mfa_challenge_ttl_seconds=1,
    )
    charges = _record_rate_limits(monkeypatch)
    user_id = uuid.uuid4()

    await _enforce_totp_attempt_budget(user_id=user_id, **scope)

    assert charges == [
        {
            "identifier": f"{prefix}:{user_id}",
            "limit": 1,
            "window_seconds": 1,
            "strategy": "strategy:mfa",
        },
        {
            "identifier": f"{prefix}-hourly:{user_id}",
            "limit": 1,
            "window_seconds": 3600,
            "strategy": "strategy:mfa",
        },
    ]


async def test_issuing_a_challenge_is_charged_to_the_account_and_type(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_limits(monkeypatch, mfa_challenge_max_attempts=1, mfa_challenge_ttl_seconds=1)
    charges = _record_rate_limits(monkeypatch)
    user = await user_factory()

    await _issue(db_session, user, challenge_type=CHALLENGE_TYPE_RECOVERY_CODE)

    assert charges == [
        {
            "identifier": f"mfa:{CHALLENGE_TYPE_RECOVERY_CODE}:{user.id}",
            "limit": 1,
            "window_seconds": 1,
            "strategy": "strategy:mfa",
        }
    ]


@pytest.mark.parametrize(("limit", "window"), [(0, 30), (5, 0)])
async def test_issuing_is_not_charged_when_the_budget_is_switched_off(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    limit: int,
    window: int,
) -> None:
    _set_limits(
        monkeypatch,
        mfa_challenge_max_attempts=limit,
        mfa_challenge_ttl_seconds=window,
    )
    charges = _record_rate_limits(monkeypatch)
    user = await user_factory()

    await _issue(db_session, user, ttl_seconds=60)

    assert charges == []


@pytest.mark.parametrize(
    ("locale", "detail"),
    [(None, "Too many requests"), ("ru", "Слишком много запросов")],
)
@pytest.mark.parametrize(("retry_after", "header"), [(7.9, "7"), (0, "0")])
async def test_too_many_challenges_are_refused_with_the_wait_time(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    retry_after: float,
    header: str,
    locale: str | None,
    detail: str,
) -> None:
    user = await user_factory()
    _record_rate_limits(monkeypatch, retry_after=retry_after)

    with pytest.raises(HTTPException) as exc_info:
        await _issue(db_session, user, **({} if locale is None else {"locale": locale}))

    _assert_http(exc_info, 429, detail)
    assert exc_info.value.headers == {"Retry-After": header}


async def test_totp_budget_never_reports_a_negative_or_padded_wait(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _record_rate_limits(monkeypatch, retry_after=0)

    with pytest.raises(HTTPException) as exc_info:
        await _enforce_totp_attempt_budget(user_id=uuid.uuid4())

    assert exc_info.value.headers == {"Retry-After": "0"}


@pytest.mark.parametrize(
    "overrides",
    [
        {"flow": "step_up"},
        {"flow": "email_verification"},
        {"flow": "email_mfa_enablement"},
        {"session_identifier": "s" * 128},
    ],
)
async def test_every_complete_binding_is_accepted(
    db_session, user_factory, overrides: dict[str, str]
) -> None:
    user = await user_factory()

    issued = await _issue(db_session, user, **overrides)

    assert {name: getattr(issued.challenge, name) for name in overrides} == overrides


@pytest.mark.parametrize(
    "overrides",
    [
        {"flow": "password_reset"},
        {"session_identifier": ""},
        {"session_identifier": "s" * 129},
        {"client_fingerprint": "a" * 63},
        {"client_fingerprint": "a" * 65},
    ],
)
async def test_an_incomplete_binding_is_not_issued(
    db_session, user_factory, overrides: dict[str, str]
) -> None:
    user = await user_factory()

    with pytest.raises(ValueError) as exc_info:
        await _issue(db_session, user, **overrides)

    assert str(exc_info.value) == "complete MFA challenge binding is required"
    assert (await db_session.scalars(select(MfaChallenge.id))).all() == []


@pytest.mark.parametrize(
    ("ttl_seconds", "expected"), [(None, 300), (0, 300), (-5, 300), (1, 1), (90, 90)]
)
async def test_the_lifetime_is_the_requested_one_or_the_configured_one(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    ttl_seconds: int | None,
    expected: int,
) -> None:
    now = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)
    monkeypatch.setattr(challenge_module, "_utcnow", lambda: now)
    _set_limits(monkeypatch, mfa_challenge_ttl_seconds=300)
    user = await user_factory()

    issued = await _issue(db_session, user, ttl_seconds=ttl_seconds)

    assert issued.expires_at == now + timedelta(seconds=expected)


@pytest.mark.parametrize(
    ("overrides", "stored"),
    [
        (
            {},
            {"payload": {}, "trust_device_requested": False, "method": MFA_METHOD_TOTP},
        ),
        (
            {
                "challenge_type": CHALLENGE_TYPE_RECOVERY_CODE,
                "payload": {"trust_device": True},
                "attempt_limit": 1,
            },
            {
                "payload": {"trust_device": True, "attempt_limit": 1},
                "trust_device_requested": True,
                "method": MFA_METHOD_RECOVERY_CODE,
            },
        ),
        (
            {"attempt_limit": 0},
            {"payload": {}, "trust_device_requested": False, "method": MFA_METHOD_TOTP},
        ),
        (
            {"payload": {"attempt_limit": 4}, "attempt_limit": 9},
            {
                "payload": {"attempt_limit": 4},
                "trust_device_requested": False,
                "method": MFA_METHOD_TOTP,
            },
        ),
    ],
    ids=["defaults", "recovery-trusted", "no-limit", "payload-limit-wins"],
)
async def test_an_issued_challenge_is_stored_with_its_derived_values(
    db_session, user_factory, overrides: dict[str, Any], stored: dict[str, Any]
) -> None:
    user = await user_factory()

    issued = await _issue(db_session, user, **overrides)
    await db_session.refresh(issued.challenge)

    assert {name: getattr(issued.challenge, name) for name in stored} == stored
    assert issued.challenge.revision == 1
    assert len(issued.challenge.token_digest) == 64
    assert issued.challenge.token_digest != "0" * 64


@pytest.mark.parametrize(
    ("attempt_count", "payload", "expected"),
    [
        (0, {"attempt_limit": 1}, (0, 1, 1)),
        (1, {"attempt_limit": 1}, (1, 1, 0)),
        (3, {"attempt_limit": 2}, (3, 2, 0)),
        (2, {}, (2, None, None)),
        (None, None, (0, None, None)),
    ],
)
def test_attempts_are_described_as_used_allowed_and_left(
    attempt_count: int | None,
    payload: dict[str, int] | None,
    expected: tuple[int, int | None, int | None],
) -> None:
    challenge = _fake_challenge(attempt_count=attempt_count, payload=payload)

    assert challenge_module.describe_challenge_attempts(challenge) == expected


async def test_the_configured_limit_locks_a_challenge_that_names_none(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_limits(monkeypatch, mfa_challenge_max_attempts=2)
    user = await user_factory()
    issued = await _issue(db_session, user)
    issued.challenge.attempt_count = 2
    await db_session.flush()

    with pytest.raises(HTTPException) as exc_info:
        await _consume(db_session, issued)

    _assert_http(exc_info, 429, _LOCKED_EN)


async def test_the_first_attempt_under_a_limit_of_one_is_still_allowed(
    db_session, user_factory
) -> None:
    user = await user_factory()
    secret = await _enroll(db_session, user)
    issued = await _issue(db_session, user, attempt_limit=1)

    consumed, _ = await _consume(
        db_session, issued, provided_code=pyotp.TOTP(secret).now()
    )

    assert consumed.state == ChallengeState.CONSUMED


async def test_the_last_wrong_recovery_code_locks_the_challenge(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        recovery_module, "verify_recovery_code", AsyncMock(return_value=False)
    )
    user = await user_factory()
    issued = await _issue(
        db_session,
        user,
        challenge_type=CHALLENGE_TYPE_RECOVERY_CODE,
        attempt_limit=1,
    )

    with pytest.raises(HTTPException) as exc_info:
        await _consume(
            db_session, issued, provided_recovery_code="AAAA-BBBB", locale="ru"
        )

    _assert_http(exc_info, 429, _LOCKED_RU)


@pytest.mark.parametrize("finished_by", ["consumed_at", "locked_at"])
async def test_a_finished_challenge_takes_no_further_attempts(
    db_session, user_factory, finished_by: str
) -> None:
    user = await user_factory()
    issued = await _issue(db_session, user)
    setattr(issued.challenge, finished_by, datetime.now(UTC))
    await db_session.flush()

    await _register_failed_attempt(
        db_session,
        issued.challenge,
        method=MFA_METHOD_TOTP,
        limit=1,
        locale="en",
    )

    await db_session.refresh(issued.challenge)
    assert issued.challenge.attempt_count == 0


async def test_a_challenge_used_while_waiting_for_the_account_lock_is_refused(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await user_factory()
    secret = await _enroll(db_session, user)
    issued = await _issue(db_session, user)
    execute = db_session.execute

    async def used_by_another_request(statement, *args, **kwargs):
        result = await execute(statement, *args, **kwargs)
        if getattr(statement, "column_descriptions", [{}])[0].get("entity") is User:
            await execute(
                update(MfaChallenge)
                .where(MfaChallenge.id == issued.id)
                .values(consumed_at=datetime.now(UTC), state=ChallengeState.CONSUMED)
                .execution_options(synchronize_session=False)
            )
        return result

    monkeypatch.setattr(db_session, "execute", used_by_another_request)

    with pytest.raises(HTTPException) as exc_info:
        await _consume(db_session, issued, provided_code=pyotp.TOTP(secret).now())

    _assert_http(exc_info, 400, _INVALID_EN)


async def test_purge_removes_rows_used_exactly_at_the_cutoff(
    db_session, user_factory
) -> None:
    now = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)
    user = await user_factory()
    used_at_cutoff = await _issue(db_session, user)
    used_later = await _issue(db_session, user)
    for issued, used in (
        (used_at_cutoff, now - timedelta(seconds=60)),
        (used_later, now - timedelta(seconds=59)),
    ):
        issued.challenge.expires_at = now - timedelta(seconds=60)
        issued.challenge.consumed_at = used
    await db_session.flush()

    purged = await purge_expired_challenges(
        db_session, grace_period_seconds=60, now=now
    )

    assert purged == 1
    remaining = await db_session.scalars(select(MfaChallenge.id))
    assert remaining.all() == [used_later.id]


def test_session_identifier_outside_ascii_does_not_match_the_challenge() -> None:
    challenge = _fake_challenge()

    with pytest.raises(HTTPException) as caught:
        validate_challenge_binding(
            challenge,
            client_fingerprint=challenge.client_fingerprint,
            login_session_identifier="bound-login-session\u00e9",
            active_session_identifier=None,
            locale="en",
        )

    assert caught.value.status_code == 400
