"""Safe email-change confirmation helper (BE-SVC-007).

Isolated from the Semgrep-pinned ``auth_service.py`` companion so live
``POST /api/v1/users/me/email/confirm`` locks ``User`` before
``EmailChangeToken`` (matching ``admin_update_user``) and flushes DB updates
before publishing irreversible Redis session-revocation tombstones.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING

from sqlalchemy import delete
from sqlalchemy.exc import IntegrityError

import app.models as models
from app.api.validation import raise_validation_error
from app.auth.mfa import (
    MFA_METHOD_EMAIL_OTP,
    collect_mfa_session_revocations,
    publish_mfa_session_revocations,
    refresh_user_mfa_preferences,
)
from app.core.csrf import signal_csrf_rotation
from app.core.exceptions.domain import EntityNotFound
from app.core.localization import resolve_locale
from app.models.user_loaders import ensure_mfa_relationships_loaded
from app.services.auth_service import (
    AuthService,
    _hash_token,
    attach_pending_email,
)

if TYPE_CHECKING:
    from fastapi import Request

    from app.schemas.dtos import UserAuthDTO, UserDTO


async def confirm_email_change_locked(
    auth_service: AuthService,
    user: models.User | UserAuthDTO | UserDTO,
    token: str,
    request: Request,
) -> models.User:
    """Confirm a pending email change with User -> Token lock order and DB-first flush."""
    locale = resolve_locale(request=request, user=user)
    token_hash = _hash_token(token)
    now = datetime.now(UTC)

    # Lock User first to match admin_update_user (User -> EmailChangeToken) and
    # avoid AB-BA deadlocks during concurrent email mutations.
    db_user = await auth_service.user_repo.get_orm_for_update(user.id)
    if not db_user:
        raise EntityNotFound("User", user.id)

    record = await auth_service.auth_repo.get_valid_email_change_token(
        token_hash, with_for_update=True
    )
    if record is None or record.user_id != db_user.id or record.used:
        raise_validation_error("errors.users.email_confirmation_invalid", locale)

    expires_at = record.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    if expires_at <= now:
        raise_validation_error("errors.users.email_confirmation_invalid", locale)

    if await auth_service.user_repo.check_email_exists(
        str(record.new_email), exclude_user_id=db_user.id
    ):
        await auth_service.auth_repo.mark_email_change_token_used(record.id)
        await auth_service.auth_repo.invalidate_other_email_change_tokens(
            db_user.id, exclude_token_id=record.id
        )
        async with auth_service.uow:
            await auth_service.uow.commit()
        await attach_pending_email(auth_service.auth_repo.db, user)
        raise_validation_error("errors.users.email_confirmation_conflict", locale)

    db_user.email = record.new_email
    db_user.email_verified_at = now
    db_user.email_mfa_enabled_at = None
    db_user.mfa_epoch = int(db_user.mfa_epoch or 0) + 1
    if db_user.mfa_default_method == MFA_METHOD_EMAIL_OTP:
        db_user.mfa_default_method = None

    # Flush the email uniqueness constraint BEFORE deleting challenges/devices or
    # publishing durable Redis session-revocation tombstones.
    try:
        await auth_service.uow.flush()
    except IntegrityError:
        await auth_service.uow.rollback()
        raise_validation_error("errors.users.email_confirmation_conflict", locale)

    await auth_service.auth_repo.db.execute(
        delete(models.MfaChallenge).where(
            models.MfaChallenge.user_id == db_user.id,
            models.MfaChallenge.method == MFA_METHOD_EMAIL_OTP,
        )
    )
    await auth_service.auth_repo.db.execute(
        delete(models.TrustedDevice).where(models.TrustedDevice.user_id == db_user.id)
    )
    await refresh_user_mfa_preferences(auth_service.auth_repo.db, user=db_user)

    await auth_service.auth_repo.mark_email_change_token_used(record.id)
    await auth_service.auth_repo.invalidate_other_email_change_tokens(
        db_user.id, exclude_token_id=record.id
    )

    async with auth_service.uow:
        await auth_service.uow.flush()
        pending_revocations = await collect_mfa_session_revocations(
            auth_service.auth_repo.db,
            user_id=db_user.id,
            current_session_id=None,
        )
        await publish_mfa_session_revocations(pending_revocations)
        await auth_service.uow.commit()

    await ensure_mfa_relationships_loaded(auth_service.auth_repo.db, db_user)
    await attach_pending_email(auth_service.auth_repo.db, db_user)
    if user is not db_user:
        await attach_pending_email(auth_service.auth_repo.db, user)

    signal_csrf_rotation(request)
    auth_service.audit.log(
        "users.email.changed",
        request,
        user_id=db_user.id,
        reason="confirmed",
    )
    return db_user
