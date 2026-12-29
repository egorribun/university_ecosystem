import sqlite3
import uuid
from typing import Any

from fastapi import Request
from sqlalchemy.exc import IntegrityError

from app.auth.security import get_password_hash, validate_password_hibp
from app.core.config import settings
from app.core.exceptions.domain import (
    BusinessRuleViolation,
    EntityAlreadyExists,
    EntityNotFound,
    PermissionDenied,
)
from app.core.logging import get_logger
from app.core.protocols import UserLike, extract_user_id
from app.models.enums import UserRole
from app.repositories.unit_of_work import UnitOfWork
from app.schemas import schemas
from app.schemas.dtos import UserDTO
from app.services.audit_service import AuditService, SecurityEvent, auditable
from app.services.user.logic import anonymize_user_data
from app.services.user.media_service import UserMediaService

logger = get_logger(__name__)


def _is_registration_email_conflict(exc: IntegrityError) -> bool:
    """Recognize only the users email uniqueness constraints from our schemas."""
    names = {
        "ix_users_email",
        "uq_users_email",
        "users_email_key",
        "ux_users_lower_email",
    }
    current: BaseException | None = exc.orig
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        diagnostic = getattr(current, "diag", current)
        sqlstate = getattr(current, "sqlstate", None) or getattr(
            current, "pgcode", None
        )
        if (
            sqlstate == "23505"
            and getattr(diagnostic, "constraint_name", None) in names
            and getattr(diagnostic, "table_name", None) in (None, "users")
        ):
            return True
        if (
            isinstance(current, sqlite3.IntegrityError)
            and getattr(current, "sqlite_errorcode", None)
            == sqlite3.SQLITE_CONSTRAINT_UNIQUE
            and str(current)
            in {
                "UNIQUE constraint failed: users.email",
                "UNIQUE constraint failed: index 'ux_users_lower_email'",
            }
        ):
            return True
        current = current.__cause__
    return False


class UserComplianceService:
    def __init__(self, uow: UnitOfWork, audit: AuditService) -> None:
        self.uow = uow
        self.repo = uow.users
        self.audit = audit

    async def _revoke_user_sessions(self, user_id: uuid.UUID) -> int:
        """W136 SW2: revoke all active sessions for a user before DB delete.

        Closes the immediate-effect part of W135 §Honesty #2. Without this,
        delete_sensitive_data DELETEs ActiveSession rows but the gateway's L1
        cache continues to report ``revoked:jti:{jti}`` as missing for up to
        30s — deactivated user keeps access until cache TTL expires.

        revoke_sessions_matching does three things per active session:
        1. Marks session.revoked_at=now in DB (committed by parent transaction)
        2. Calls RedisSessionBackend.revoke_session(jti) which:
           - Atomically SETs revoked:jti:{jti} with TTL (gateway L2 EXISTS hit)
             before deleting the Redis session key
           - Publishes JTI to session:revocations channel (gateway L1 update
             via existing ListenForRevocations subscriber at
             services/gateway/middleware/auth.go:362-416)
        3. Rotates signing_key (defence-in-depth against in-flight requests)

        Returns count of sessions revoked. No-op if user has 0 active sessions.
        """
        from sqlalchemy import and_

        from app.models import ActiveSession
        from app.services.session_cleanup import revoke_sessions_matching

        return await revoke_sessions_matching(
            db=self.repo.db,
            whereclause=and_(
                ActiveSession.user_id == user_id,
                ActiveSession.revoked_at.is_(None),
            ),
        )

    @auditable(SecurityEvent.ADMIN_USER_DELETE, user_id_param="user_id")
    async def admin_delete_user(
        self,
        user_id: uuid.UUID | str,
        request: Request,
        current_user: UserLike,
    ) -> dict[str, Any]:
        if getattr(current_user, "role", None) != "admin":
            raise PermissionDenied()

        # Fetch ORM user
        db_user = await self.repo.get_orm_for_anonymization(user_id)
        if db_user is None:
            raise EntityNotFound("User", user_id)

        if db_user.id == extract_user_id(current_user):
            raise BusinessRuleViolation("errors.users.cannot_delete_self")

        # Perform anonymization
        original_email = getattr(db_user, "email", None)
        old_avatar_url = db_user.profile.avatar_url if db_user.profile else None
        await anonymize_user_data(db_user)
        # W136 SW2: revoke active sessions through Redis pub/sub BEFORE
        # delete_sensitive_data DROPs the rows so gateway picks up revocation.
        await self._revoke_user_sessions(db_user.id)
        await self.repo.delete_sensitive_data(db_user.id, original_email=original_email)

        async with self.uow:
            await self.uow.commit()
        await UserMediaService(self.uow).cleanup_anonymized_profile_media(
            db_user.id, avatar_url=old_avatar_url
        )
        return {"deleted": True, "user_id": user_id}

    async def register_user(self, user_in: schemas.UserCreate) -> UserDTO:
        from app.core.tenant import require_mvp_tenant

        tenant_id = await require_mvp_tenant(self.uow.session)
        # The HIBP lookup and password hashing below are slow, and hashing waits
        # for a bounded CPU slot. End the tenant lookup transaction first so
        # queued registrations do not hold pooled connections while they wait;
        # the login path releases its lookup the same way. Holding them can
        # exhaust the per-worker pool, and the gateway then answers 502.
        await self.uow.commit()
        requested_role = UserRole(user_in.role)
        if requested_role not in (UserRole.STUDENT, UserRole.TEACHER, UserRole.ADMIN):
            raise BusinessRuleViolation("errors.users.create_failed")
        normalized_email = user_in.email.strip().lower()

        # Perform password policy and hashing for both new and existing emails,
        # before locking an invite so slow hashing never holds its row lock.
        if settings.password_hibp_check_enabled:
            await validate_password_hibp(user_in.password)
        hashed_password = await get_password_hash(user_in.password)

        if (
            user_in.group_id is not None
            and not await self.repo.registration_group_exists(user_in.group_id)
        ):
            raise BusinessRuleViolation("errors.users.create_failed")

        code = None
        if hasattr(user_in, "invite_code") and requested_role in (
            UserRole.TEACHER,
            UserRole.ADMIN,
        ):
            code_obj = await self.repo.get_invite_code(str(user_in.invite_code))
            if (
                not code_obj
                or code_obj.role != requested_role.value
                or not code_obj.is_active
                or code_obj.is_used
            ):
                raise BusinessRuleViolation("errors.users.invalid_invite")
            code = code_obj

        # Validate the invitation before checking the email, or an invalid
        # invitation would make occupied and available addresses distinguishable.
        if await self.repo.check_email_exists(normalized_email):
            raise EntityAlreadyExists("User", normalized_email)

        user_data = user_in.model_dump(
            exclude={
                "invite_code",
                "password",
                "avatar_url",
            }
        )
        if tenant_id is not None:
            user_data["tenant_id"] = tenant_id
        user_data.update(
            {
                "hashed_password": hashed_password,
                "role": requested_role.value,
                "email": normalized_email,
                # Global MFA policy must not create a factorless account.
                # Enrollment/verified-email enablement sets these atomically.
                "mfa_required": False,
                "mfa_default_method": None,
            }
        )
        try:
            # LOW-W19: The invite code is marked as used inside
            # ``repo.create_with_invite()``.  That method sets
            # ``code_obj.is_used = True`` (and optionally ``used_by``) within
            # the same DB transaction as the new user row, so the mark-as-used
            # is atomic with user creation.  Do NOT move this logic here —
            # marking the code used before the user row is written would allow
            # a race window where the code is consumed but no user is created.
            db_user = await self.repo.create_with_invite(user_data, code)
            async with self.uow:
                await self.uow.commit()
            return db_user
        except IntegrityError as exc:
            await self.uow.rollback()
            if _is_registration_email_conflict(exc):
                raise EntityAlreadyExists("User", normalized_email) from exc
            logger.error("user_registration_failed", exception_type=type(exc).__name__)
            raise BusinessRuleViolation("errors.users.create_failed") from exc
        except Exception as exc:  # RZ-22-01-JUSTIFIED: convert-to-domain — wraps errors into BusinessRuleViolation (reviewed TD-27-04)
            # Database exceptions can embed password hashes in SQL parameters.
            # Keep diagnostics stable without rendering parameters or tracebacks.
            logger.error(
                "user_registration_failed",
                exception_type=type(exc).__name__,
            )
            await self.uow.rollback()
            raise BusinessRuleViolation("errors.users.create_failed") from exc

    async def create_user(
        self,
        data: schemas.UserCreate,
        request: Request,
        current_user: UserLike,
    ) -> UserDTO:
        from app.services.user.admin_creation import create_admin_user

        try:
            return await create_admin_user(
                self.uow, self.audit, data, request, current_user
            )
        except PermissionDenied:
            actor_id = getattr(current_user, "id", None)
            self.audit.log(
                SecurityEvent.ACCESS_DENIED,
                request=request,
                user_id=actor_id,
                reason="permission_denied",
                action=str(SecurityEvent.ADMIN_USER_CREATE),
            )
            raise
