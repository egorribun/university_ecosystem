"""Admin user creation service helper (BE-SVC-001).

Isolated from the Semgrep-pinned ``compliance_service.py`` companion so live
``POST /api/v1/users`` enforces tenant propagation, email normalization,
lock-free HIBP/Argon2id hashing, and full invite-code validation/consumption.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from sqlalchemy.exc import IntegrityError

from app.auth.security import get_password_hash, validate_password_hibp
from app.core.config import settings
from app.core.exceptions.domain import (
    BusinessRuleViolation,
    EntityAlreadyExists,
    PermissionDenied,
)
from app.core.tenant import require_mvp_tenant
from app.models.enums import UNASSIGNABLE_ROLES, UserRole
from app.services.audit_service import SecurityEvent

if TYPE_CHECKING:
    from fastapi import Request

    from app.core.protocols import UserLike
    from app.repositories.unit_of_work import UnitOfWork
    from app.schemas import schemas
    from app.schemas.dtos import UserDTO
    from app.services.audit_service import AuditService


def _is_email_conflict(exc: IntegrityError) -> bool:
    error_str = str(exc.orig).lower() if exc.orig else str(exc).lower()
    return (
        "email" in error_str
        or "users_email_key" in error_str
        or "ux_users_lower_email" in error_str
    )


async def create_admin_user(
    uow: UnitOfWork,
    audit: AuditService,
    data: schemas.UserCreate,
    request: Request,
    current_user: UserLike,
) -> UserDTO:
    """Create a user on behalf of an authenticated administrator."""
    if getattr(current_user, "role", None) != UserRole.ADMIN:
        raise PermissionDenied()

    requested_role = UserRole(data.role) if data.role else UserRole.STUDENT
    if requested_role in UNASSIGNABLE_ROLES:
        raise BusinessRuleViolation("errors.users.role_not_assignable")

    # Resolve tenant and release the lookup transaction before slow HIBP/Argon2id
    # work so queued admin creations never pin DB pool connections or row locks.
    tenant_id = await require_mvp_tenant(uow.session)
    await uow.commit()
    normalized_email = data.email.strip().lower()

    if settings.password_hibp_check_enabled:
        await validate_password_hibp(data.password)
    hashed = await get_password_hash(data.password)

    code_obj: Any = None
    if data.invite_code:
        code_obj = await uow.users.get_invite_code(data.invite_code)
        if (
            not code_obj
            or not code_obj.is_active
            or code_obj.is_used
            or code_obj.role != requested_role.value
        ):
            raise BusinessRuleViolation("errors.users.invalid_invite_code")
    elif requested_role == UserRole.TEACHER:
        raise BusinessRuleViolation("errors.users.invite_code_required")

    user_data = data.model_dump(
        exclude={
            "invite_code",
            "password",
            "spotify_connected",
            "avatar_url",
            "cover_url",
        }
    )
    if tenant_id is not None:
        user_data["tenant_id"] = tenant_id
    user_data.update(
        {
            "hashed_password": hashed,
            "email": normalized_email,
            "role": requested_role.value,
            "mfa_required": False,
            "mfa_default_method": None,
        }
    )

    try:
        user = await uow.users.create_with_invite(user_data, code_obj)
        async with uow:
            await uow.commit()
    except IntegrityError as exc:
        await uow.rollback()
        if _is_email_conflict(exc):
            raise EntityAlreadyExists("User", normalized_email) from exc
        raise BusinessRuleViolation("errors.users.create_failed") from exc

    audit.log(
        SecurityEvent.ADMIN_USER_CREATE,
        request,
        user_id=user.id,
        reason="admin_created",
    )
    return user
