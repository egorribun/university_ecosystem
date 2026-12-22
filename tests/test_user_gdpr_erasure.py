"""Regression tests for GDPR PII erasure and admin create_user delegation."""

from __future__ import annotations

import hashlib
import secrets
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import Column, MetaData, Table, Uuid, select

import app.models as models
from app.core.exceptions.domain import PermissionDenied
from app.models.enums import UserRole
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.schemas import schemas
from app.services.audit_service import AuditService, SecurityEvent
from app.services.user.compliance_service import UserComplianceService
from app.services.user.logic import anonymize_user_data


def _request() -> MagicMock:
    request = MagicMock()
    request.client.host = "127.0.0.1"
    request.headers = {}
    return request


@pytest.mark.asyncio
async def test_anonymize_user_data_clears_email_verification_and_bumps_mfa_epoch() -> (
    None
):
    now = datetime.now(UTC)
    user_id = uuid4()
    stored_digest = "stored-argon2-digest"
    user = SimpleNamespace(
        id=user_id,
        email="alice@example.com",
        pending_email="alice.new@example.com",
        email_verified_at=now,
        email_mfa_enabled_at=now,
        hashed_password=stored_digest,
        is_active=True,
        mfa_required=True,
        mfa_default_method="email_otp",
        mfa_last_verified_at=now,
        mfa_epoch=3,
        profile=SimpleNamespace(
            full_name="Alice",
            avatar_url="/static/avatars/a.png",
            cover_url="/static/covers/c.png",
            about="Bio",
            telegram="@alice",
            achievements="Award",
            position="Student",
            department="CS",
            status="active",
        ),
        education_path=None,
        preferences=None,
    )

    anonymized = await anonymize_user_data(user)

    assert anonymized == f"deleted+{user_id}@deleted.example.com"
    assert user.email == anonymized
    assert user.pending_email is None
    assert user.email_verified_at is None
    assert user.email_mfa_enabled_at is None
    assert user.mfa_epoch == 4
    assert user.is_active is False
    assert user.mfa_required is False
    assert user.mfa_default_method is None
    assert user.mfa_last_verified_at is None
    assert user.profile.status == "deleted"
    assert user.profile.full_name == "Deleted User"

    none_epoch_user = SimpleNamespace(
        id=uuid4(),
        email="bob@example.com",
        pending_email="bob2@example.com",
        email_verified_at=now,
        email_mfa_enabled_at=now,
        mfa_epoch=None,
        profile=None,
        education_path=None,
        preferences=None,
    )
    await anonymize_user_data(none_epoch_user)
    assert none_epoch_user.pending_email is None
    assert none_epoch_user.email_verified_at is None
    assert none_epoch_user.email_mfa_enabled_at is None
    assert none_epoch_user.mfa_epoch == 1


@pytest.mark.asyncio
async def test_delete_sensitive_data_erases_all_thirteen_pii_tables(
    db_session, user_factory
) -> None:
    target = await user_factory(email=f"gdpr-target-{uuid4().hex}@example.com")
    bystander = await user_factory(email=f"gdpr-keep-{uuid4().hex}@example.com")
    now = datetime.now(UTC)

    def _populate(user: models.User, tag: str) -> None:
        db_session.add_all(
            [
                models.ActiveSession(
                    user_id=user.id,
                    jti=f"jti-{tag}-{uuid4().hex[:8]}",
                    expires_at=now + timedelta(hours=1),
                ),
                models.MfaChallenge(
                    user_id=user.id,
                    challenge_type="totp",
                    flow="login",
                    session_identifier=f"sid-{tag}",
                    client_fingerprint="f" * 64,
                    method="totp",
                    token_digest=hashlib.sha256(
                        f"tok-{tag}-{uuid4().hex}".encode()
                    ).hexdigest(),
                    token_key_id="k1",
                    expires_at=now + timedelta(minutes=10),
                ),
                models.MfaTotpEnrollment(
                    user_id=user.id,
                    secret=secrets.token_urlsafe(24),
                    label=f"totp-{tag}",
                    is_active=True,
                ),
                models.Notification(
                    user_id=user.id,
                    title=f"Notice-{tag}",
                    created_at=now,
                ),
                models.DataAccessLog(
                    actor_user_id=user.id,
                    subject_user_id=user.id,
                    resource_type="profile",
                    action="read",
                    created_at=now,
                ),
                models.EmailChangeToken(
                    user_id=user.id,
                    new_email=f"pending-{tag}@example.com",
                    token_hash=hashlib.sha256(
                        f"ect-{tag}-{uuid4().hex}".encode()
                    ).hexdigest(),
                    expires_at=now + timedelta(hours=1),
                ),
                models.LoginHistory(
                    user_id=user.id,
                    ip_address="203.0.113.10",
                    user_agent="pytest-agent",
                    status="success",
                ),
                models.FailedLoginAttempt(
                    user_id=user.id,
                    email=user.email,
                    ip_address="203.0.113.11",
                ),
                models.FailedLoginAttempt(
                    user_id=None,
                    email=user.email.upper(),
                    ip_address="203.0.113.12",
                ),
                models.TrustedDevice(
                    user_id=user.id,
                    token_hash=hashlib.sha256(
                        f"td-{tag}-{uuid4().hex}".encode()
                    ).hexdigest(),
                    token_key_id="k1",
                    binding_digest="b" * 64,
                    expires_at=now + timedelta(days=7),
                ),
                models.PushSubscription(
                    user_id=user.id,
                    endpoint=f"https://push.example.invalid/{tag}/{uuid4().hex}",
                    p256dh=f"p256dh-{tag}",
                    auth=f"sample-{tag}",
                ),
                models.UserPushTopic(
                    user_id=user.id,
                    topics=["news"],
                ),
                models.PasswordResetToken(
                    user_id=user.id,
                    token_hash=hashlib.sha256(
                        f"prt-{tag}-{uuid4().hex}".encode()
                    ).hexdigest(),
                    expires_at=now + timedelta(hours=1),
                ),
                models.RecoveryCode(
                    user_id=user.id,
                    code_hash="argon2-recovery-sample",
                ),
            ]
        )

    _populate(target, "target")
    _populate(bystander, "keep")
    await db_session.commit()

    repo = UserRepository(db_session)
    await repo.delete_sensitive_data(target.id, original_email=f"  {target.email}  ")
    await db_session.commit()

    user_fk_models = (
        models.ActiveSession,
        models.MfaChallenge,
        models.MfaTotpEnrollment,
        models.Notification,
        models.EmailChangeToken,
        models.LoginHistory,
        models.TrustedDevice,
        models.PushSubscription,
        models.UserPushTopic,
        models.PasswordResetToken,
        models.RecoveryCode,
    )
    for model_cls in user_fk_models:
        target_rows = (
            await db_session.scalars(
                select(model_cls).where(model_cls.user_id == target.id)
            )
        ).all()
        keep_rows = (
            await db_session.scalars(
                select(model_cls).where(model_cls.user_id == bystander.id)
            )
        ).all()
        assert target_rows == [], f"{model_cls.__name__} was not erased for target"
        assert len(keep_rows) == 1, f"{model_cls.__name__} erased bystander row"

    target_logs = (
        await db_session.scalars(
            select(models.DataAccessLog).where(
                models.DataAccessLog.subject_user_id == target.id
            )
        )
    ).all()
    keep_logs = (
        await db_session.scalars(
            select(models.DataAccessLog).where(
                models.DataAccessLog.subject_user_id == bystander.id
            )
        )
    ).all()
    assert target_logs == []
    assert len(keep_logs) == 1

    remaining_target_failed = (
        await db_session.scalars(
            select(models.FailedLoginAttempt).where(
                (models.FailedLoginAttempt.user_id == target.id)
                | (models.FailedLoginAttempt.email.ilike(target.email))
            )
        )
    ).all()
    remaining_bystander_failed = (
        await db_session.scalars(
            select(models.FailedLoginAttempt).where(
                (models.FailedLoginAttempt.user_id == bystander.id)
                | (models.FailedLoginAttempt.email.ilike(bystander.email))
            )
        )
    ).all()
    assert remaining_target_failed == []
    assert len(remaining_bystander_failed) == 2


@pytest.mark.asyncio
async def test_compliance_deletions_erase_unlinked_failed_logins_and_clear_email_fields(
    db_session, user_factory
) -> None:
    now = datetime.now(UTC)
    self_user = await user_factory(email=f"self-del-{uuid4().hex}@example.com")
    admin_target = await user_factory(email=f"adm-del-{uuid4().hex}@example.com")
    admin = await user_factory(role=UserRole.ADMIN)

    for account in (self_user, admin_target):
        account.pending_email = f"pending-{account.id.hex[:6]}@example.com"
        account.email_verified_at = now
        account.email_mfa_enabled_at = now
        account.mfa_epoch = 2
        db_session.add(
            models.FailedLoginAttempt(
                user_id=None,
                email=account.email.upper(),
                ip_address="198.51.100.5",
            )
        )
    await db_session.commit()

    self_user_id = self_user.id
    admin_target_id = admin_target.id
    self_orig_email = self_user.email
    admin_target_orig_email = admin_target.email
    service = UserComplianceService(uow_from_session(db_session), AuditService())

    with patch.object(service, "_revoke_user_sessions", new=AsyncMock(return_value=0)):
        await service.delete_user_data(self_user, _request(), confirm=True)
        await service.admin_delete_user(admin_target_id, _request(), admin)

    db_session.expire_all()
    for uid, orig_email in (
        (self_user_id, self_orig_email),
        (admin_target_id, admin_target_orig_email),
    ):
        row = await db_session.get(models.User, uid)
        assert row is not None
        assert row.pending_email is None
        assert row.email_verified_at is None
        assert row.email_mfa_enabled_at is None
        assert row.mfa_epoch == 3
        unlinked = (
            await db_session.scalars(
                select(models.FailedLoginAttempt).where(
                    models.FailedLoginAttempt.email.ilike(orig_email)
                )
            )
        ).all()
        assert unlinked == []


@pytest.mark.asyncio
async def test_compliance_create_user_delegates_without_double_audit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.user import admin_creation

    uow = MagicMock()
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    created_dto = SimpleNamespace(id=uuid4(), email="delegate@example.com")
    uow.users = MagicMock()
    uow.users.create_with_invite = AsyncMock(return_value=created_dto)

    audit = MagicMock()
    service = UserComplianceService(uow, audit)
    admin = SimpleNamespace(id=uuid4(), role=UserRole.ADMIN)
    student = SimpleNamespace(id=uuid4(), role=UserRole.STUDENT)

    sample_cred = f"SampleCred-{uuid4().hex[:8]}A1!"
    payload = schemas.UserCreate(
        email="  Delegate@Example.COM  ",
        password=sample_cred,
        role=UserRole.STUDENT,
    )

    with pytest.raises(PermissionDenied):
        await service.create_user(payload, _request(), student)
    audit.log.assert_called_once()
    assert audit.log.call_args.args[0] == SecurityEvent.ACCESS_DENIED

    audit.reset_mock()
    monkeypatch.setattr(admin_creation.settings, "password_hibp_check_enabled", False)
    monkeypatch.setattr(
        admin_creation,
        "get_password_hash",
        AsyncMock(return_value="argon2-delegate-hash"),
    )
    monkeypatch.setattr(
        admin_creation, "require_mvp_tenant", AsyncMock(return_value=None)
    )

    result = await service.create_user(payload, _request(), admin)

    assert result is created_dto
    uow.users.create_with_invite.assert_awaited_once()
    assert uow.users.create_with_invite.await_args.args[0]["email"] == (
        "delegate@example.com"
    )
    audit.log.assert_called_once()
    assert audit.log.call_args.args[0] == SecurityEvent.ADMIN_USER_CREATE


@pytest.mark.asyncio
async def test_delete_sensitive_data_clears_the_retired_spotify_table(
    db_session,
) -> None:
    """An earlier release can still write a row after the erase (ADR-062)."""
    retired = Table(
        "spotify_integrations",
        MetaData(),
        Column("user_id", Uuid(), primary_key=True),
    )
    leaver, keeper = uuid4(), uuid4()
    connection = await db_session.connection()
    await connection.run_sync(retired.create)
    try:
        await db_session.execute(
            retired.insert(), [{"user_id": leaver}, {"user_id": keeper}]
        )
        await UserRepository(db_session).delete_sensitive_data(leaver)
        remaining = await db_session.scalars(select(retired.c.user_id))
        assert remaining.all() == [keeper]
    finally:
        await connection.run_sync(retired.drop)
        await db_session.commit()
