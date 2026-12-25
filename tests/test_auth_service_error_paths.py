"""Error-path and lifecycle tests for app/services/auth_service.py.

AsyncMock repo + MagicMock-UoW harness (mirrors tests/test_auth_service_coverage.py
style) targeting the previously-uncovered branches:

- perform_password_reset: token-invalid audit path (L160-166), naive expires_at
  normalization (L172), HIBP ValueError wrap (L204-205)
- initiate_email_change: wrong password (L233), invalid email (L239-240),
  same-email guard (L243), missing db user + full success path (L252-296)
- confirm_email_change: invalid record (L313), naive expires_at (L320),
  missing user after update (L346-347), full success path (L354-374)
- change_password: wrong current password (L387), same password (L389),
  HIBP ValueError wrap (L396-397), no-active-session revoke-all branch (L411)
- _hash_token production guard (L457)
- attach_pending_email: None user (L478), DetachedInstanceError fallback +
  DB-query path (L485-488, L501-505), unexpected inspect error re-raise
  (L489-496), attach_pending_email_sync non-pydantic assignment (L517)
"""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException, Request
from sqlalchemy.orm import exc as orm_exc

import app.auth.security as security_module
import app.core.csrf as csrf_module
import app.models as models
import app.services.auth_service as auth_module
from app.auth.constants import MFA_METHOD_EMAIL_OTP
from app.core.exceptions.domain import EntityNotFound
from app.schemas import schemas
from app.services.auth_service import (
    AuthService,
    _hash_token,
    attach_pending_email,
    attach_pending_email_sync,
)


@pytest.fixture
def auth_service():
    audit = MagicMock()
    auth_repo = MagicMock()
    user_repo = MagicMock()
    user_repo.change_password_if_current = AsyncMock(return_value=1)
    session_repo = MagicMock()
    session_repo.update = AsyncMock()
    uow = MagicMock()
    uow.__aenter__.return_value = uow
    uow.__aexit__.return_value = None
    uow.commit = AsyncMock()
    uow.session = MagicMock()
    uow.session.refresh = AsyncMock()

    return AuthService(
        audit=audit,
        auth_repo=auth_repo,
        user_repo=user_repo,
        session_repo=session_repo,
        uow=uow,
    )


@pytest.fixture
def request_mock():
    req = MagicMock(spec=Request)
    req.state = MagicMock()
    req.headers = {"accept-language": "en"}
    return req


def _spec_user(email: str = "old@example.com") -> MagicMock:
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.email = email
    user.hashed_password = "argon2-hash"  # pragma: allowlist secret
    return user


# ---------------------------------------------------------------------------
# perform_password_reset — token-invalid / naive-expiry / HIBP error (L160-205)
# ---------------------------------------------------------------------------


async def test_perform_password_reset_token_invalid(auth_service, request_mock):
    """Missing token record logs token_invalid and raises 400 (L160-166)."""
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(return_value=None)

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "missing-token", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    auth_service.audit.log.assert_called_with(
        "password.reset.failed",
        request_mock,
        level=logging.WARNING,
        reason="token_invalid",
    )


async def test_perform_password_reset_naive_expired_token(auth_service, request_mock):
    """Naive expires_at gets UTC attached (L172) before the expiry comparison."""
    rec = MagicMock()
    rec.user_id = uuid.uuid4()
    rec.expires_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=5)
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(return_value=rec)

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "naive-token", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    auth_service.audit.log.assert_called_with(
        "password.reset.failed",
        request_mock,
        level=logging.WARNING,
        user_id=rec.user_id,
        reason="token_expired",
    )


async def test_perform_password_reset_rejects_token_expiring_at_discovery(
    auth_service, request_mock, monkeypatch
):
    """An expiry equal to the current instant is not a valid reset link."""
    now = datetime(2030, 1, 1, tzinfo=UTC)

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now if tz is None else now.astimezone(tz)

    monkeypatch.setattr(auth_module, "datetime", FrozenDateTime)
    rec = MagicMock()
    rec.user_id = uuid.uuid4()
    rec.expires_at = now
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(return_value=rec)
    auth_service.user_repo.get = AsyncMock(
        side_effect=AssertionError("expired token reached the user lock")
    )

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "boundary-token", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    auth_service.audit.log.assert_called_with(
        "password.reset.failed",
        request_mock,
        level=logging.WARNING,
        user_id=rec.user_id,
        reason="token_expired",
    )
    auth_service.user_repo.get.assert_not_awaited()


async def test_perform_password_reset_locked_token_disappears(
    auth_service, request_mock
):
    """A token consumed during the user-lock handoff must be rejected (L269-278)."""

    user_id = uuid.uuid4()
    discovered = MagicMock()
    discovered.user_id = user_id
    discovered.expires_at = datetime.now(UTC) + timedelta(minutes=5)
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[discovered, None]
    )
    user = MagicMock(spec=models.User)
    user.id = user_id
    user.is_active = True
    auth_service.user_repo.get = AsyncMock(return_value=user)

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "consumed-in-flight", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    auth_service.audit.log.assert_called_with(
        "password.reset.failed",
        request_mock,
        level=logging.WARNING,
        reason="token_invalid",
    )


async def test_perform_password_reset_locked_token_belongs_to_other_user(
    auth_service, request_mock
):
    """A token re-read for another account must fail closed (the RHS of L268)."""

    user_id = uuid.uuid4()
    discovered = MagicMock()
    discovered.user_id = user_id
    discovered.expires_at = datetime.now(UTC) + timedelta(minutes=5)
    locked = MagicMock()
    locked.user_id = uuid.uuid4()
    locked.expires_at = datetime.now(UTC) + timedelta(minutes=5)
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[discovered, locked]
    )
    user = MagicMock(spec=models.User)
    user.id = user_id
    user.is_active = True
    auth_service.user_repo.get = AsyncMock(return_value=user)

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "cross-account-token", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    auth_service.audit.log.assert_called_with(
        "password.reset.failed",
        request_mock,
        level=logging.WARNING,
        reason="token_invalid",
    )


async def test_perform_password_reset_hibp_rejection(
    auth_service, request_mock, monkeypatch
):
    """ValueError from the HIBP check maps to a 400 bad_request (L204-205)."""
    rec = MagicMock()
    rec.id = 7
    rec.user_id = uuid.uuid4()
    rec.expires_at = datetime.now(UTC) + timedelta(minutes=30)
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(return_value=rec)

    user = MagicMock()
    user.is_active = True
    user.id = rec.user_id
    auth_service.user_repo.get = AsyncMock(return_value=user)
    auth_service.user_repo.update = AsyncMock()

    monkeypatch.setattr(
        security_module,
        "validate_password_hibp",
        AsyncMock(side_effect=ValueError("breached password")),
    )

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "valid-token", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    # The template names the rejection reason instead of an unfilled slot.
    assert exc.value.detail == "Bad request: breached password"
    auth_service.user_repo.update.assert_not_called()


async def test_perform_password_reset_rechecks_expiry_after_user_lock(
    auth_service, request_mock
):
    """The locked second read must reject a token that expired in-flight."""

    user_id = uuid.uuid4()
    discovered = MagicMock()
    discovered.user_id = user_id
    discovered.expires_at = datetime.now(UTC) + timedelta(minutes=5)
    locked = MagicMock()
    locked.user_id = user_id
    locked.expires_at = datetime.now(UTC) - timedelta(minutes=1)
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[discovered, locked]
    )
    user = MagicMock(spec=models.User)
    user.id = user_id
    user.is_active = True
    auth_service.user_repo.get = AsyncMock(return_value=user)

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "rotated-token", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    auth_service.audit.log.assert_called_with(
        "password.reset.failed",
        request_mock,
        level=logging.WARNING,
        user_id=user_id,
        reason="token_expired",
    )


async def test_perform_password_reset_rechecks_naive_expiry_after_user_lock(
    auth_service, request_mock
):
    """Legacy naive timestamps are normalized on the locked second read."""
    user_id = uuid.uuid4()
    discovered = MagicMock()
    discovered.user_id = user_id
    discovered.expires_at = datetime.now(UTC) + timedelta(minutes=5)
    locked = MagicMock()
    locked.user_id = user_id
    locked.expires_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[discovered, locked]
    )
    user = MagicMock(spec=models.User)
    user.id = user_id
    user.is_active = True
    auth_service.user_repo.get = AsyncMock(return_value=user)

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "naive-locked-token", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    auth_service.audit.log.assert_called_with(
        "password.reset.failed",
        request_mock,
        level=logging.WARNING,
        user_id=user_id,
        reason="token_expired",
    )
    auth_service.user_repo.update.assert_not_called()


async def test_perform_password_reset_rejects_token_expiring_at_locked_read(
    auth_service, request_mock, monkeypatch
):
    """The second expiry check rejects equality before password work starts."""
    now = datetime(2030, 1, 1, tzinfo=UTC)

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now if tz is None else now.astimezone(tz)

    monkeypatch.setattr(auth_module, "datetime", FrozenDateTime)
    user_id = uuid.uuid4()
    discovered = MagicMock()
    discovered.user_id = user_id
    discovered.expires_at = now + timedelta(minutes=5)
    locked = MagicMock()
    locked.user_id = user_id
    locked.expires_at = now
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[discovered, locked]
    )
    user = MagicMock(spec=models.User)
    user.id = user_id
    user.is_active = True
    auth_service.user_repo.get = AsyncMock(return_value=user)
    monkeypatch.setattr(
        security_module,
        "validate_password_hibp",
        AsyncMock(
            side_effect=AssertionError("expired token reached password validation")
        ),
    )

    with pytest.raises(HTTPException) as exc:
        await auth_service.perform_password_reset(
            "boundary-token", "new-password-888", request_mock
        )

    assert exc.value.status_code == 400
    auth_service.audit.log.assert_called_with(
        "password.reset.failed",
        request_mock,
        level=logging.WARNING,
        user_id=user_id,
        reason="token_expired",
    )
    security_module.validate_password_hibp.assert_not_awaited()
    auth_service.user_repo.update.assert_not_called()


async def test_perform_password_reset_awaits_fallback_session_revoke(
    auth_service, request_mock, monkeypatch
):
    """Lightweight repository doubles still exercise the awaitable fallback."""

    user_id = uuid.uuid4()
    record = MagicMock()
    record.id = 7
    record.user_id = user_id
    record.expires_at = datetime.now(UTC) + timedelta(minutes=10)
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[record, record]
    )
    auth_service.auth_repo.db = MagicMock()
    auth_service.auth_repo.mark_password_reset_token_used = AsyncMock()
    auth_service.auth_repo.invalidate_all_user_password_reset_tokens = AsyncMock()
    user = MagicMock(spec=models.User)
    user.id = user_id
    user.is_active = True
    user.mfa_epoch = 0
    auth_service.user_repo.get = AsyncMock(return_value=user)
    auth_service.user_repo.update = AsyncMock()
    auth_service.session_repo.revoke_all_for_user = AsyncMock(return_value=4)
    monkeypatch.setattr(
        security_module, "validate_password_hibp", AsyncMock(return_value=None)
    )
    monkeypatch.setattr(
        auth_module, "get_password_hash", AsyncMock(return_value="new-hash")
    )

    await auth_service.perform_password_reset(
        "fallback-token", "new-password-888", request_mock
    )

    auth_service.session_repo.revoke_all_for_user.assert_awaited_once_with(
        user_id=user_id
    )
    auth_service.audit.log.assert_called_with(
        "password.reset.completed",
        request_mock,
        user_id=user_id,
        reason="completed",
        extra={"revoked_sessions": 4, "mfa_epoch": 1},
    )


async def test_perform_password_reset_awaits_rollback_after_fallback_failure(
    auth_service, request_mock, monkeypatch
):
    """Any fallback revoke failure must trigger the async unit-of-work rollback."""

    user_id = uuid.uuid4()
    record = MagicMock()
    record.id = 8
    record.user_id = user_id
    record.expires_at = datetime.now(UTC) + timedelta(minutes=10)
    auth_service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[record, record]
    )
    auth_service.auth_repo.db = MagicMock()
    auth_service.user_repo.get = AsyncMock(
        return_value=MagicMock(
            spec=models.User, id=user_id, is_active=True, mfa_epoch=0
        )
    )
    auth_service.user_repo.update = AsyncMock()
    auth_service.session_repo.revoke_all_for_user = AsyncMock(
        side_effect=RuntimeError("revoke failed")
    )
    auth_service.uow.rollback = AsyncMock()
    monkeypatch.setattr(
        security_module, "validate_password_hibp", AsyncMock(return_value=None)
    )
    monkeypatch.setattr(
        auth_module, "get_password_hash", AsyncMock(return_value="new-hash")
    )

    with pytest.raises(RuntimeError, match="revoke failed"):
        await auth_service.perform_password_reset(
            "rollback-token", "new-password-888", request_mock
        )

    auth_service.uow.rollback.assert_awaited_once_with()


# ---------------------------------------------------------------------------
# initiate_email_change — guard clauses + success path (L233-296)
# ---------------------------------------------------------------------------


async def test_initiate_email_change_wrong_password(
    auth_service, request_mock, monkeypatch
):
    """Wrong current password raises invalid_password (L233)."""
    user = _spec_user()
    payload = schemas.UserEmailChangeIn(
        email="new@example.com",
        password="wrong-password",  # pragma: allowlist secret
    )
    monkeypatch.setattr(
        security_module, "verify_password", AsyncMock(return_value=False)
    )

    with pytest.raises(HTTPException) as exc:
        await auth_service.initiate_email_change(
            user, payload, request_mock, MagicMock()
        )

    assert exc.value.status_code == 400


async def test_initiate_email_change_invalid_email(
    auth_service, request_mock, monkeypatch
):
    """Email that fails EmailStr re-validation raises invalid_email (L239-240)."""
    user = _spec_user()
    # model_construct bypasses schema validation so the service-level
    # TypeAdapter(EmailStr) re-validation branch executes.
    payload = schemas.UserEmailChangeIn.model_construct(
        email="not an email",
        password="pw",  # pragma: allowlist secret
    )
    monkeypatch.setattr(
        security_module, "verify_password", AsyncMock(return_value=True)
    )

    with pytest.raises(HTTPException) as exc:
        await auth_service.initiate_email_change(
            user, payload, request_mock, MagicMock()
        )

    assert exc.value.status_code == 400


async def test_initiate_email_change_same_email(
    auth_service, request_mock, monkeypatch
):
    """Requesting a change to the current email raises email_same (L243)."""
    user = _spec_user(email="same@example.com")
    payload = schemas.UserEmailChangeIn(
        email="same@example.com",
        password="correct-password",  # pragma: allowlist secret
    )
    monkeypatch.setattr(
        security_module, "verify_password", AsyncMock(return_value=True)
    )

    with pytest.raises(HTTPException) as exc:
        await auth_service.initiate_email_change(
            user, payload, request_mock, MagicMock()
        )

    assert exc.value.status_code == 400


async def test_initiate_email_change_missing_db_user(
    auth_service, request_mock, monkeypatch
):
    """Refetch returning no user raises EntityNotFound (L252-253)."""
    user = _spec_user()
    payload = schemas.UserEmailChangeIn(
        email="new@example.com",
        password="correct-password",  # pragma: allowlist secret
    )
    monkeypatch.setattr(
        security_module, "verify_password", AsyncMock(return_value=True)
    )
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=False)
    auth_service.user_repo.get = AsyncMock(return_value=None)

    with pytest.raises(EntityNotFound):
        await auth_service.initiate_email_change(
            user, payload, request_mock, MagicMock()
        )


async def test_initiate_email_change_success(auth_service, request_mock, monkeypatch):
    """Full happy path: token creation, commit+refresh, email send, audit
    (L255-296)."""
    user = _spec_user()
    user.profile.full_name = "Test User"
    payload = schemas.UserEmailChangeIn(
        email="New.Address@Example.com",
        password="correct-password",  # pragma: allowlist secret
    )

    db_user = MagicMock(spec=models.User)
    db_user.id = user.id

    loaded_user = MagicMock()
    enriched_user = MagicMock()

    monkeypatch.setattr(
        security_module, "verify_password", AsyncMock(return_value=True)
    )
    monkeypatch.setattr(
        auth_module,
        "ensure_mfa_relationships_loaded",
        AsyncMock(return_value=loaded_user),
    )
    attach_mock = AsyncMock(return_value=enriched_user)
    monkeypatch.setattr(auth_module, "attach_pending_email", attach_mock)
    kick_mock = AsyncMock()
    monkeypatch.setattr(auth_module.send_auth_email, "kick", kick_mock)

    auth_service.user_repo.check_email_exists = AsyncMock(return_value=False)
    auth_service.user_repo.get = AsyncMock(return_value=db_user)
    auth_service.auth_repo.create_email_change_token = AsyncMock()

    result = await auth_service.initiate_email_change(
        user, payload, request_mock, MagicMock()
    )

    assert result is enriched_user
    auth_service.auth_repo.create_email_change_token.assert_awaited_once()
    create_kwargs = auth_service.auth_repo.create_email_change_token.await_args.kwargs
    assert create_kwargs["new_email"] == "new.address@example.com"
    # db_user is spec'd (no model_dump) so the ORM refresh branch executes (L269)
    auth_service.uow.session.refresh.assert_awaited_once_with(db_user)
    # enriched_user is not the original user → second attach call fires (L274-275)
    assert attach_mock.await_count == 2
    kick_mock.assert_awaited_once()
    assert kick_mock.await_args.args[0] == "new.address@example.com"
    auth_service.audit.log.assert_called_with(
        "users.email.change_requested",
        request_mock,
        user_id=user.id,
        reason="pending_confirmation",
    )


# ---------------------------------------------------------------------------
# confirm_email_change — guards + success path (L313-374)
# ---------------------------------------------------------------------------


async def test_confirm_email_change_missing_record(auth_service, request_mock):
    """No matching token record raises email_confirmation_invalid (L313)."""
    user = _spec_user()
    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=None)

    with pytest.raises(HTTPException) as exc:
        await auth_service.confirm_email_change(user, "token", request_mock)

    assert exc.value.status_code == 400


async def test_confirm_email_change_naive_expired_token(auth_service, request_mock):
    """Naive expires_at gets UTC attached (L320) before the expiry check."""
    user = _spec_user()
    record = MagicMock()
    record.user_id = user.id
    record.used = False
    record.expires_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=5)
    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=record)

    with pytest.raises(HTTPException) as exc:
        await auth_service.confirm_email_change(user, "token", request_mock)

    assert exc.value.status_code == 400


async def test_confirm_email_change_update_missing_user(auth_service, request_mock):
    """Update returning no user raises EntityNotFound (L346-347)."""
    user = _spec_user()
    record = MagicMock()
    record.id = 11
    record.user_id = user.id
    record.used = False
    record.new_email = "confirmed@example.com"
    record.expires_at = datetime.now(UTC) + timedelta(minutes=30)

    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=record)
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=False)
    auth_service.user_repo._get_orm = AsyncMock(return_value=None)

    with pytest.raises(EntityNotFound):
        await auth_service.confirm_email_change(user, "token", request_mock)


async def test_confirm_email_change_success(auth_service, request_mock, monkeypatch):
    """Full happy path: token consumed, CSRF rotated, audit logged (L343-374)."""
    user = _spec_user()
    record = MagicMock()
    record.id = 12
    record.user_id = user.id
    record.used = False
    record.new_email = "confirmed@example.com"
    record.expires_at = datetime.now(UTC) + timedelta(minutes=30)

    db_user = MagicMock(spec=models.User)
    db_user.id = user.id
    db_user.mfa_epoch = 0
    db_user.mfa_default_method = MFA_METHOD_EMAIL_OTP

    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=record)
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=False)
    auth_service.user_repo._get_orm = AsyncMock(return_value=db_user)
    auth_service.auth_repo.mark_email_change_token_used = AsyncMock()
    auth_service.auth_repo.invalidate_other_email_change_tokens = AsyncMock()
    auth_service.auth_repo.db = MagicMock()
    auth_service.auth_repo.db.execute = AsyncMock()

    attach_mock = AsyncMock()
    monkeypatch.setattr(auth_module, "attach_pending_email", attach_mock)
    monkeypatch.setattr(auth_module, "ensure_mfa_relationships_loaded", AsyncMock())
    monkeypatch.setattr(auth_module, "refresh_user_mfa_preferences", AsyncMock())
    revocation = object()
    revocations = [revocation]
    lifecycle_events: list[str] = []
    collect_revocations = AsyncMock(
        side_effect=lambda *args, **kwargs: (
            lifecycle_events.append("collect"),
            revocations,
        )[1]
    )
    publish_revocations = AsyncMock(
        side_effect=lambda pending: lifecycle_events.append("publish")
    )
    monkeypatch.setattr(
        auth_module,
        "collect_mfa_session_revocations",
        collect_revocations,
        raising=False,
    )
    monkeypatch.setattr(
        auth_module,
        "publish_mfa_session_revocations",
        publish_revocations,
        raising=False,
    )
    auth_service.uow.commit.side_effect = lambda: lifecycle_events.append("commit")
    csrf_mock = MagicMock()
    monkeypatch.setattr(csrf_module, "signal_csrf_rotation", csrf_mock)

    result = await auth_service.confirm_email_change(user, "token", request_mock)

    assert result is db_user
    assert db_user.email == record.new_email
    assert db_user.email_verified_at <= datetime.now(UTC)
    assert db_user.email_verified_at >= datetime.now(UTC) - timedelta(seconds=2)
    assert db_user.mfa_default_method is None
    auth_service.auth_repo.mark_email_change_token_used.assert_awaited_once_with(12)
    collect_revocations.assert_awaited_once_with(
        auth_service.auth_repo.db,
        user_id=db_user.id,
        current_session_id=None,
    )
    publish_revocations.assert_awaited_once_with(revocations)
    assert lifecycle_events.index("collect") < lifecycle_events.index("commit")
    assert lifecycle_events.index("publish") < lifecycle_events.index("commit")
    # db_user is not the original user → second attach call fires (L359-360)
    assert attach_mock.await_count == 2
    csrf_mock.assert_called_once_with(request_mock)
    auth_service.audit.log.assert_called_with(
        "users.email.changed",
        request_mock,
        user_id=user.id,
        reason="confirmed",
    )


# ---------------------------------------------------------------------------
# change_password — guards + revoke-all branch (L387-411)
# ---------------------------------------------------------------------------


async def test_change_password_wrong_current_password(
    auth_service, request_mock, monkeypatch
):
    """Wrong current password raises invalid_password (L387)."""
    user = MagicMock()
    user.id = uuid.uuid4()
    user.hashed_password = "argon2-hash"  # pragma: allowlist secret
    payload = schemas.UserPasswordChangeIn(
        current_password="wrong-password",  # pragma: allowlist secret
        new_password="new-password-888",  # pragma: allowlist secret
    )
    monkeypatch.setattr(auth_module, "verify_password", AsyncMock(return_value=False))

    with pytest.raises(HTTPException) as exc:
        await auth_service.change_password(user, payload, request_mock)

    assert exc.value.status_code == 400


async def test_change_password_same_password(auth_service, request_mock, monkeypatch):
    """New password equal to the current one raises password_same (L389)."""
    user = MagicMock()
    user.id = uuid.uuid4()
    user.hashed_password = "argon2-hash"  # pragma: allowlist secret
    payload = schemas.UserPasswordChangeIn(
        current_password="current-pass-888",  # pragma: allowlist secret
        new_password="current-pass-888",  # pragma: allowlist secret
    )
    monkeypatch.setattr(
        auth_module, "verify_password", AsyncMock(side_effect=[True, True])
    )

    with pytest.raises(HTTPException) as exc:
        await auth_service.change_password(user, payload, request_mock)

    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_change_password_rejects_same_runtime_argon2_password_without_writes(
    auth_service, request_mock, monkeypatch
):
    password = f"Q7!{uuid.uuid4().hex}z"
    hashed_password = await security_module.get_password_hash(password)
    user = SimpleNamespace(id=uuid.uuid4(), hashed_password=hashed_password)
    payload = schemas.UserPasswordChangeIn(
        current_password=password, new_password=password
    )
    request_mock.state.active_session = None
    request_mock.headers = {"Accept-Language": "en"}
    monkeypatch.setattr(auth_module, "validate_password_hibp", AsyncMock())
    monkeypatch.setattr(
        auth_module,
        "get_password_hash",
        AsyncMock(return_value="replacement-hash"),
    )
    monkeypatch.setattr(csrf_module, "signal_csrf_rotation", MagicMock())
    auth_service.session_repo.revoke_all_for_user = AsyncMock(return_value=0)

    denied = None
    try:
        await auth_service.change_password(user, payload, request_mock)
    except HTTPException as exc:
        denied = (exc.status_code, exc.detail)

    assert denied == (
        400,
        "Choose a new password that's different from the current one",
    )
    auth_service.user_repo.change_password_if_current.assert_not_awaited()
    auth_service.uow.commit.assert_not_awaited()


async def test_change_password_hibp_rejection(auth_service, request_mock, monkeypatch):
    """ValueError from the HIBP check maps to a 400 bad_request (L396-397)."""
    user = MagicMock()
    user.id = uuid.uuid4()
    user.hashed_password = "argon2-hash"  # pragma: allowlist secret
    payload = schemas.UserPasswordChangeIn(
        current_password="current-pass-888",  # pragma: allowlist secret
        new_password="new-password-888",  # pragma: allowlist secret
    )
    monkeypatch.setattr(
        auth_module, "verify_password", AsyncMock(side_effect=[True, False])
    )
    monkeypatch.setattr(
        auth_module,
        "validate_password_hibp",
        AsyncMock(side_effect=ValueError("breached password")),
    )

    with pytest.raises(HTTPException) as exc:
        await auth_service.change_password(user, payload, request_mock)

    assert exc.value.status_code == 400
    # The template names the rejection reason instead of an unfilled slot.
    assert exc.value.detail == "Bad request: breached password"
    auth_service.user_repo.update.assert_not_called()


async def test_change_password_without_active_session_revokes_all(
    auth_service, request_mock, monkeypatch
):
    """No active session on the request revokes every session (L411)."""
    user = MagicMock()
    user.id = uuid.uuid4()
    user.hashed_password = "argon2-hash"  # pragma: allowlist secret
    request_mock.state.active_session = None
    payload = schemas.UserPasswordChangeIn(
        current_password="current-pass-888",  # pragma: allowlist secret
        new_password="new-password-888",  # pragma: allowlist secret
    )
    monkeypatch.setattr(
        auth_module, "verify_password", AsyncMock(side_effect=[True, False])
    )
    monkeypatch.setattr(auth_module, "validate_password_hibp", AsyncMock())
    monkeypatch.setattr(
        auth_module, "get_password_hash", AsyncMock(return_value="new-hash")
    )
    monkeypatch.setattr(csrf_module, "signal_csrf_rotation", MagicMock())

    auth_service.user_repo.update = AsyncMock()
    auth_service.session_repo.revoke_all_for_user = AsyncMock(return_value=3)

    ok, revoked = await auth_service.change_password(user, payload, request_mock)

    assert ok is True
    assert revoked == 3
    auth_service.session_repo.revoke_all_for_user.assert_awaited_once_with(
        user_id=user.id
    )


# ---------------------------------------------------------------------------
# _hash_token production guard (L457)
# ---------------------------------------------------------------------------


def test_hash_token_requires_secret_in_production(monkeypatch):
    """Unset TOKEN_HMAC_SECRET in production raises RuntimeError (L457)."""
    fake_settings = SimpleNamespace(
        token_hmac_secret=None,
        environment="production",
        secret_key="fallback-secret",  # pragma: allowlist secret
    )
    monkeypatch.setattr(auth_module, "settings", fake_settings)

    with pytest.raises(RuntimeError, match="TOKEN_HMAC_SECRET"):
        _hash_token("some-token")


# ---------------------------------------------------------------------------
# attach_pending_email / attach_pending_email_sync (L478, L485-505, L517)
# ---------------------------------------------------------------------------


async def test_attach_pending_email_none_user():
    """None user short-circuits to None (L478)."""
    assert await attach_pending_email(MagicMock(), None) is None


async def test_attach_pending_email_detached_instance_falls_back_to_db(monkeypatch):
    """DetachedInstanceError falls through to the DB query path
    (L485-488, L501-505) and sets pending_email on the ORM user (L517)."""
    user = models.User()
    user.id = uuid.uuid4()

    def _raise_detached(_obj):
        raise orm_exc.DetachedInstanceError("instance is detached")

    monkeypatch.setattr(auth_module, "inspect", _raise_detached)

    repo = MagicMock()
    repo.get_active_email_change_request = AsyncMock(
        return_value=SimpleNamespace(new_email="pending@example.com")
    )
    monkeypatch.setattr(auth_module, "AuthRepository", MagicMock(return_value=repo))

    result = await attach_pending_email(MagicMock(), user)

    assert result is user
    assert result.pending_email == "pending@example.com"
    repo.get_active_email_change_request.assert_awaited_once_with(user.id)


async def test_attach_pending_email_unexpected_inspect_error_reraises(monkeypatch):
    """Unexpected inspect() errors re-raise as RuntimeError (L489-496)."""
    user = models.User()
    user.id = uuid.uuid4()

    def _raise_value(_obj):
        raise ValueError("boom")

    monkeypatch.setattr(auth_module, "inspect", _raise_value)

    with pytest.raises(RuntimeError, match="unexpected inspect error"):
        await attach_pending_email(MagicMock(), user)


def test_attach_pending_email_sync_sets_attribute_for_plain_object():
    """Non-pydantic objects get pending_email assigned directly (L516-517)."""
    obj = SimpleNamespace()

    result = attach_pending_email_sync(obj, "direct@example.com")

    assert result is obj
    assert result.pending_email == "direct@example.com"


# ---------------------------------------------------------------------------
# Extended localization, boundary, and database-state checks
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("locale_headers", "user_locale", "expected_detail"),
    [
        (
            {},
            "ru",
            "Ссылка для подтверждения email недействительна или устарела",
        ),
        (
            {"accept-language": "en"},
            None,
            "The email confirmation link is invalid or has expired",
        ),
    ],
)
@pytest.mark.parametrize(
    "case", ["missing", "wrong-user", "used", "expired", "exact-boundary"]
)
async def test_confirm_email_change_invalid_cases_localize_from_user_or_header(
    auth_service, monkeypatch, locale_headers, user_locale, expected_detail, case
):
    frozen_now = datetime(2030, 6, 1, 12, 0, tzinfo=UTC)

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return frozen_now if tz is None else frozen_now.astimezone(tz)

    monkeypatch.setattr(auth_module, "datetime", FrozenDateTime)
    user = SimpleNamespace(
        id=uuid.uuid4(),
        email="old@example.com",
        preferred_locale=user_locale,
    )
    req = MagicMock(spec=Request)
    req.state = MagicMock()
    req.headers = locale_headers

    if case == "missing":
        record = None
    elif case == "wrong-user":
        record = SimpleNamespace(
            id=1,
            user_id=uuid.uuid4(),
            used=False,
            expires_at=frozen_now + timedelta(minutes=5),
        )
    elif case == "used":
        record = SimpleNamespace(
            id=1,
            user_id=user.id,
            used=True,
            expires_at=frozen_now + timedelta(minutes=5),
        )
    elif case == "expired":
        record = SimpleNamespace(
            id=1,
            user_id=user.id,
            used=False,
            expires_at=frozen_now - timedelta(seconds=1),
        )
    else:
        record = SimpleNamespace(
            id=1,
            user_id=user.id,
            used=False,
            expires_at=frozen_now,
        )

    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=record)

    with pytest.raises(HTTPException) as exc:
        await auth_service.confirm_email_change(user, "token", req)

    assert exc.value.status_code == 400
    assert exc.value.detail == expected_detail


@pytest.mark.parametrize(
    ("locale_headers", "user_locale", "expected_detail"),
    [
        ({}, "ru", "Этот email уже используется другим аккаунтом"),
        (
            {"accept-language": "en"},
            None,
            "That email is already used by another account",
        ),
    ],
)
async def test_confirm_email_change_conflict_localizes_and_invalidates_tokens(
    auth_service, monkeypatch, locale_headers, user_locale, expected_detail
):
    user = SimpleNamespace(
        id=uuid.uuid4(),
        email="old@example.com",
        preferred_locale=user_locale,
    )
    req = MagicMock(spec=Request)
    req.state = MagicMock()
    req.headers = locale_headers
    record = SimpleNamespace(
        id=42,
        user_id=user.id,
        used=False,
        new_email="taken@example.com",
        expires_at=datetime.now(UTC) + timedelta(minutes=30),
    )
    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=record)
    auth_service.auth_repo.mark_email_change_token_used = AsyncMock()
    auth_service.auth_repo.invalidate_other_email_change_tokens = AsyncMock()
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=True)
    monkeypatch.setattr(auth_module, "attach_pending_email", AsyncMock())

    with pytest.raises(HTTPException) as exc:
        await auth_service.confirm_email_change(user, "token", req)

    assert exc.value.status_code == 400
    assert exc.value.detail == expected_detail
    auth_service.auth_repo.mark_email_change_token_used.assert_awaited_once_with(42)
    auth_service.auth_repo.invalidate_other_email_change_tokens.assert_awaited_once_with(
        user.id, exclude_token_id=42
    )
    auth_service.uow.commit.assert_awaited_once()


@pytest.mark.parametrize(
    ("initial_epoch", "expected_epoch"), [(None, 1), (0, 1), (3, 4)]
)
@pytest.mark.parametrize(
    ("default_method", "expected_method"),
    [(MFA_METHOD_EMAIL_OTP, None), ("totp", "totp")],
)
async def test_confirm_email_change_updates_epoch_locks_and_loads_relationships(
    auth_service,
    request_mock,
    monkeypatch,
    initial_epoch,
    expected_epoch,
    default_method,
    expected_method,
):
    user = _spec_user()
    record = SimpleNamespace(
        id=19,
        user_id=user.id,
        used=False,
        new_email="updated@example.com",
        expires_at=datetime.now(UTC) + timedelta(minutes=15),
    )
    db_user = MagicMock(spec=models.User)
    db_user.id = user.id
    db_user.mfa_epoch = initial_epoch
    db_user.email_mfa_enabled_at = datetime(2026, 1, 1, tzinfo=UTC)
    db_user.mfa_default_method = default_method

    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=record)
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=False)
    auth_service.user_repo._get_orm = AsyncMock(return_value=db_user)
    auth_service.auth_repo.mark_email_change_token_used = AsyncMock()
    auth_service.auth_repo.invalidate_other_email_change_tokens = AsyncMock()
    auth_service.auth_repo.db = MagicMock()
    auth_service.auth_repo.db.execute = AsyncMock()

    ensure_loaded = AsyncMock(return_value=db_user)
    monkeypatch.setattr(auth_module, "ensure_mfa_relationships_loaded", ensure_loaded)
    monkeypatch.setattr(auth_module, "refresh_user_mfa_preferences", AsyncMock())
    monkeypatch.setattr(auth_module, "attach_pending_email", AsyncMock())
    monkeypatch.setattr(
        auth_module, "collect_mfa_session_revocations", AsyncMock(return_value=[])
    )
    monkeypatch.setattr(auth_module, "publish_mfa_session_revocations", AsyncMock())
    monkeypatch.setattr(csrf_module, "signal_csrf_rotation", MagicMock())

    result = await auth_service.confirm_email_change(user, "token", request_mock)

    assert result is db_user
    auth_service.user_repo._get_orm.assert_awaited_once_with(
        record.user_id, with_for_update=True
    )
    assert db_user.email_mfa_enabled_at is None
    assert db_user.mfa_epoch == expected_epoch
    assert db_user.mfa_default_method == expected_method
    auth_service.auth_repo.invalidate_other_email_change_tokens.assert_awaited_once_with(
        user.id, exclude_token_id=19
    )
    ensure_loaded.assert_awaited_once_with(auth_service.auth_repo.db, db_user)


@pytest.mark.asyncio
async def test_confirm_email_change_deletes_only_target_users_email_otp_and_devices(
    db_session, user_factory, monkeypatch
):
    from sqlalchemy import select

    from app.repositories.active_session_repository import ActiveSessionRepository
    from app.repositories.auth_repository import AuthRepository
    from app.repositories.unit_of_work import uow_from_session
    from app.repositories.user_repository import UserRepository

    target_user = await user_factory(email="target-before@example.com")
    other_user = await user_factory(email="other-keep@example.com")
    target_id = target_user.id
    other_id = other_user.id
    now = datetime.now(UTC)
    raw_token = "confirm-token-value-for-db-check"
    token_hash = _hash_token(raw_token)
    sibling_hash = _hash_token("sibling-token-value-for-db-check")
    other_hash = _hash_token("other-token-value-for-db-check")

    target_email_otp = models.MfaChallenge(
        user_id=target_id,
        challenge_type="email_otp",
        flow="login",
        session_identifier="target-email-otp",
        client_fingerprint="1" * 64,
        method=MFA_METHOD_EMAIL_OTP,
        token_digest="a" * 64,
        token_key_id="k1",
        recipient_digest="7" * 64,
        otp_digest="8" * 64,
        otp_key_id="k1",
        expires_at=now + timedelta(minutes=10),
    )
    target_totp = models.MfaChallenge(
        user_id=target_id,
        challenge_type="totp",
        flow="login",
        session_identifier="target-totp",
        client_fingerprint="2" * 64,
        method="totp",
        token_digest="b" * 64,
        token_key_id="k1",
        expires_at=now + timedelta(minutes=10),
    )
    other_email_otp = models.MfaChallenge(
        user_id=other_id,
        challenge_type="email_otp",
        flow="login",
        session_identifier="other-email-otp",
        client_fingerprint="3" * 64,
        method=MFA_METHOD_EMAIL_OTP,
        token_digest="c" * 64,
        token_key_id="k1",
        recipient_digest="9" * 64,
        otp_digest="6" * 64,
        otp_key_id="k1",
        expires_at=now + timedelta(minutes=10),
    )
    target_device = models.TrustedDevice(
        user_id=target_id,
        token_hash="d" * 64,
        token_key_id="k1",
        binding_digest="e" * 64,
        expires_at=now + timedelta(days=1),
    )
    other_device = models.TrustedDevice(
        user_id=other_id,
        token_hash="f" * 64,
        token_key_id="k1",
        binding_digest="0" * 64,
        expires_at=now + timedelta(days=1),
    )
    confirm_token = models.EmailChangeToken(
        user_id=target_id,
        new_email="target-after@example.com",
        token_hash=token_hash,
        expires_at=now + timedelta(minutes=30),
        used=False,
    )
    sibling_token = models.EmailChangeToken(
        user_id=target_id,
        new_email="target-sibling@example.com",
        token_hash=sibling_hash,
        expires_at=now + timedelta(minutes=30),
        used=False,
    )
    other_token = models.EmailChangeToken(
        user_id=other_id,
        new_email="other-after@example.com",
        token_hash=other_hash,
        expires_at=now + timedelta(minutes=30),
        used=False,
    )
    db_session.add_all(
        [
            target_email_otp,
            target_totp,
            other_email_otp,
            target_device,
            other_device,
            confirm_token,
            sibling_token,
            other_token,
        ]
    )
    await db_session.commit()
    target_email_otp_id = target_email_otp.id
    target_totp_id = target_totp.id
    other_email_otp_id = other_email_otp.id
    target_device_id = target_device.id
    other_device_id = other_device.id
    confirm_token_id = confirm_token.id
    sibling_token_id = sibling_token.id
    other_token_id = other_token.id

    monkeypatch.setattr(auth_module, "publish_mfa_session_revocations", AsyncMock())
    monkeypatch.setattr(csrf_module, "signal_csrf_rotation", MagicMock())

    service = AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db_session),
        user_repo=UserRepository(db_session),
        session_repo=ActiveSessionRepository(db_session),
        uow=uow_from_session(db_session),
    )
    req = MagicMock(spec=Request)
    req.state = MagicMock()
    req.headers = {"accept-language": "en"}

    updated = await service.confirm_email_change(target_user, raw_token, req)
    assert updated.email == "target-after@example.com"

    db_session.expire_all()
    refreshed_target = await db_session.get(models.User, target_id)
    assert refreshed_target is not None
    assert refreshed_target.email == "target-after@example.com"
    assert refreshed_target.mfa_epoch == 1

    remaining_challenges = set(
        (await db_session.scalars(select(models.MfaChallenge.id))).all()
    )
    assert target_email_otp_id not in remaining_challenges
    assert target_totp_id in remaining_challenges
    assert other_email_otp_id in remaining_challenges

    remaining_devices = set(
        (await db_session.scalars(select(models.TrustedDevice.id))).all()
    )
    assert target_device_id not in remaining_devices
    assert other_device_id in remaining_devices

    db_confirm = await db_session.get(models.EmailChangeToken, confirm_token_id)
    db_sibling = await db_session.get(models.EmailChangeToken, sibling_token_id)
    db_other = await db_session.get(models.EmailChangeToken, other_token_id)
    assert db_confirm is not None and db_confirm.used is True
    assert db_sibling is not None and db_sibling.used is True
    assert db_other is not None and db_other.used is False


@pytest.mark.parametrize(
    ("profile", "expected_name"),
    [
        (None, ""),
        (SimpleNamespace(full_name=None), ""),
        (SimpleNamespace(full_name=""), ""),
        (SimpleNamespace(full_name="Ada Lovelace"), "Ada Lovelace"),
    ],
    ids=["no-profile", "none-name", "empty-name", "present-name"],
)
async def test_initiate_email_change_passes_safe_recipient_name(
    auth_service, request_mock, monkeypatch, profile, expected_name
):
    user = _spec_user()
    user.profile = profile
    submitted_value = "correct-value"
    payload = schemas.UserEmailChangeIn(
        email="next@example.com",
        password=submitted_value,
    )
    db_user = MagicMock(spec=models.User)
    db_user.id = user.id
    kick_mock = AsyncMock()
    monkeypatch.setattr(
        security_module, "verify_password", AsyncMock(return_value=True)
    )
    monkeypatch.setattr(
        auth_module, "ensure_mfa_relationships_loaded", AsyncMock(return_value=db_user)
    )
    monkeypatch.setattr(
        auth_module, "attach_pending_email", AsyncMock(return_value=db_user)
    )
    monkeypatch.setattr(auth_module.send_auth_email, "kick", kick_mock)
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=False)
    auth_service.user_repo.get = AsyncMock(return_value=db_user)
    auth_service.auth_repo.create_email_change_token = AsyncMock()

    await auth_service.initiate_email_change(user, payload, request_mock, MagicMock())

    kick_mock.assert_awaited_once()
    assert kick_mock.await_args.args[2] == expected_name
    assert kick_mock.await_args.kwargs == {
        "encrypted_link": True,
        "template": "email_change",
    }


@pytest.mark.parametrize(
    ("locale_headers", "user_locale", "case", "expected_status", "expected_detail"),
    [
        ({}, "ru", "wrong-current", 400, "Текущий пароль указан неверно"),
        (
            {},
            "ru",
            "same-password",
            400,
            "Новый пароль должен отличаться от текущего",
        ),
        ({}, "ru", "hibp", 400, "Некорректный запрос: weak-choice"),
        ({}, "ru", "stale-hash", 401, "Не удалось подтвердить учётные данные"),
        (
            {"accept-language": "en"},
            None,
            "same-password",
            400,
            "Choose a new password that's different from the current one",
        ),
    ],
)
async def test_change_password_errors_use_resolved_locale(
    auth_service,
    monkeypatch,
    locale_headers,
    user_locale,
    case,
    expected_status,
    expected_detail,
):
    stored_value = "stored-value"
    user = SimpleNamespace(
        id=uuid.uuid4(),
        hashed_password=stored_value,
        preferred_locale=user_locale,
    )
    req = MagicMock(spec=Request)
    req.state = MagicMock()
    req.state.active_session = None
    req.headers = locale_headers
    old_value = "old-value-123"
    new_value = "new-value-456"
    payload = schemas.UserPasswordChangeIn(
        current_password=old_value,
        new_password=new_value,
    )

    if case == "wrong-current":
        monkeypatch.setattr(
            auth_module, "verify_password", AsyncMock(return_value=False)
        )
    elif case == "same-password":
        monkeypatch.setattr(
            auth_module, "verify_password", AsyncMock(side_effect=[True, True])
        )
    elif case == "hibp":
        monkeypatch.setattr(
            auth_module, "verify_password", AsyncMock(side_effect=[True, False])
        )
        monkeypatch.setattr(
            auth_module,
            "validate_password_hibp",
            AsyncMock(side_effect=ValueError("weak-choice")),
        )
    else:
        monkeypatch.setattr(
            auth_module, "verify_password", AsyncMock(side_effect=[True, False])
        )
        monkeypatch.setattr(auth_module, "validate_password_hibp", AsyncMock())
        monkeypatch.setattr(
            auth_module, "get_password_hash", AsyncMock(return_value="new-value")
        )
        auth_service.user_repo.change_password_if_current = AsyncMock(return_value=None)

    with pytest.raises(HTTPException) as exc:
        await auth_service.change_password(user, payload, req)

    assert exc.value.status_code == expected_status
    assert exc.value.detail == expected_detail


async def test_change_password_with_active_session_updates_epoch_and_invalidates_cache(
    auth_service, request_mock, monkeypatch
):
    import app.services.auth.redis_session as redis_session_module

    session_id = uuid.uuid4()
    session_jti = uuid.uuid4()
    active_session = SimpleNamespace(id=session_id, jti=session_jti, mfa_epoch=1)
    request_mock.state.active_session = active_session
    stored_value = "stored-value"
    user = SimpleNamespace(
        id=uuid.uuid4(),
        hashed_password=stored_value,
        preferred_locale="en",
    )
    old_value = "old-value-123"
    new_value = "new-value-456"
    payload = schemas.UserPasswordChangeIn(
        current_password=old_value,
        new_password=new_value,
    )
    auth_service.user_repo.change_password_if_current = AsyncMock(return_value=2)
    auth_service.session_repo.revoke_all_except = AsyncMock(return_value=4)
    invalidate = AsyncMock()
    redis_instance = SimpleNamespace(invalidate_session_cache=invalidate)
    csrf_mock = MagicMock()

    monkeypatch.setattr(
        auth_module, "verify_password", AsyncMock(side_effect=[True, False])
    )
    monkeypatch.setattr(auth_module, "validate_password_hibp", AsyncMock())
    monkeypatch.setattr(
        auth_module, "get_password_hash", AsyncMock(return_value="new-stored")
    )
    monkeypatch.setattr(
        redis_session_module, "RedisSessionService", lambda: redis_instance
    )
    monkeypatch.setattr(csrf_module, "signal_csrf_rotation", csrf_mock)

    ok, revoked = await auth_service.change_password(user, payload, request_mock)

    assert (ok, revoked) == (True, 4)
    auth_service.session_repo.update.assert_awaited_once_with(
        session_id, {"mfa_epoch": 2}
    )
    auth_service.session_repo.revoke_all_except.assert_awaited_once_with(
        user_id=user.id, current_session_id=session_id
    )
    assert active_session.mfa_epoch == 2
    invalidate.assert_awaited_once_with(str(session_jti))
    csrf_mock.assert_called_once_with(request_mock)
    auth_service.audit.log.assert_called_once_with(
        "users.password.changed",
        request_mock,
        user_id=user.id,
        reason="user_update",
        extra={"revoked_sessions": 4},
    )
