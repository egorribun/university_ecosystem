from uuid import UUID

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.orm import aliased

import app.models as models
from app.api.deps import get_current_admin_user_from_dishka
from app.core.protocols import AsyncDatabaseSession
from app.models.logs import DataAccessLog
from app.schemas import schemas
from app.services.audit_service import SecureAuditService

router = APIRouter(prefix="/audit", tags=["admin-audit"])

# TD-W5-03: Whitelist for audit filter params prevents enumeration of
# arbitrary DB column values and self-documents the data model. The parameters
# stay plain strings in OpenAPI (an enum there is a breaking request change);
# the admin UI's filter selects read the same sets from
# frontend/src/features/admin/auditFilterOptions.json, which
# tests/test_admin_audit_closure.py pins to these sets.
_ALLOWED_RESOURCE_TYPES: frozenset[str] = frozenset(
    {"event", "profile", "semester", "file", "chat", "news", "notification", "session"}
)
_ALLOWED_ACTIONS: frozenset[str] = frozenset(
    {
        "auth.login.success",
        "auth.login.failure",
        "auth.logout",
        "auth.logout.revoked",
        "auth.register",
        "auth.token.refresh",
        "mfa.enroll.start",
        "mfa.enroll.complete",
        "mfa.verify.success",
        "mfa.verify.failure",
        "mfa.disable",
        "mfa.recovery_code.used",
        "password.change",
        "password.reset.request",
        "password.reset.complete",
        "users.profile.update",
        "users.email.change",
        "users.avatar.upload",
        "users.delete",
        "admin.user.create",
        "admin.user.modify",
        "admin.user.delete",
        "admin.role.change",
        "access.denied",
        "access.rate_limit",
        "data.view",
        "data.export",
        "data.modify",
        "data.delete",
        # Values emitted by app.services.data_access.log_data_access and
        # batch_log_data_access for profile reads, exports, and deletions.
        "read",
        "export",
        "delete",
    }
)


@router.get("", response_model=schemas.AuditLogListOut)
@inject
async def list_audit_logs(
    db: FromDishka[AsyncDatabaseSession],
    secure_audit: FromDishka[SecureAuditService],
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    actor_id: UUID | None = None,
    subject_id: UUID | None = None,
    resource_type: str | None = None,
    action: str | None = None,
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> schemas.AuditLogListOut:
    """List audit logs with filtering and integrity verification."""

    # Aliases for joining users and their profiles for both actor and subject
    Actor = aliased(models.User)
    ActorProfile = aliased(models.UserProfile)
    Subject = aliased(models.User)
    SubjectProfile = aliased(models.UserProfile)

    stmt = (
        select(
            DataAccessLog,
            ActorProfile.full_name.label("actor_name"),
            SubjectProfile.full_name.label("subject_name"),
        )
        .outerjoin(Actor, DataAccessLog.actor_user_id == Actor.id)
        .outerjoin(ActorProfile, Actor.id == ActorProfile.user_id)
        .outerjoin(Subject, DataAccessLog.subject_user_id == Subject.id)
        .outerjoin(SubjectProfile, Subject.id == SubjectProfile.user_id)
        .order_by(DataAccessLog.created_at.desc(), DataAccessLog.id.desc())
        .offset(offset)
        .limit(limit)
    )

    if actor_id:
        stmt = stmt.where(DataAccessLog.actor_user_id == actor_id)
    if subject_id:
        stmt = stmt.where(DataAccessLog.subject_user_id == subject_id)
    if resource_type:
        if resource_type not in _ALLOWED_RESOURCE_TYPES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "invalid_resource_type",
                    "message": "Invalid resource_type filter",
                    "allowed": sorted(_ALLOWED_RESOURCE_TYPES),
                },
            )
        stmt = stmt.where(DataAccessLog.resource_type == resource_type)
    if action:
        if action not in _ALLOWED_ACTIONS:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "error": "invalid_action",
                    "message": "Invalid action filter",
                    "allowed": sorted(_ALLOWED_ACTIONS),
                },
            )
        stmt = stmt.where(DataAccessLog.action == action)

    # Count total — filters mirror stmt exactly (no silent coercion above)
    count_stmt = select(func.count(DataAccessLog.id))
    if actor_id:
        count_stmt = count_stmt.where(DataAccessLog.actor_user_id == actor_id)
    if subject_id:
        count_stmt = count_stmt.where(DataAccessLog.subject_user_id == subject_id)
    if resource_type:
        count_stmt = count_stmt.where(DataAccessLog.resource_type == resource_type)
    if action:
        count_stmt = count_stmt.where(DataAccessLog.action == action)

    # Execute queries
    result = await db.execute(stmt)
    total_result = await db.execute(count_stmt)
    total = total_result.scalar_one()

    items = []

    for row in result:
        log, actor_name, subject_name = row

        # Return explicit signature coverage so the UI does not overstate which
        # historical fields were included in a valid legacy signature.
        signature_status = secure_audit.signature_status(log)
        authenticated_fields = signature_status.authenticated_fields

        items.append(
            schemas.AuditLogOut(
                id=log.id,
                actor_user_id=log.actor_user_id,
                actor_name=actor_name,
                subject_user_id=log.subject_user_id,
                subject_name=subject_name,
                resource_type=log.resource_type,
                resource_id=log.resource_id,
                action=log.action,
                context=(log.context if "context" in authenticated_fields else None),
                ip_address=(
                    log.ip_address if "ip_address" in authenticated_fields else None
                ),
                user_agent=(
                    log.user_agent if "user_agent" in authenticated_fields else None
                ),
                created_at=log.created_at,
                is_valid=signature_status.is_valid,
                signature_scheme=signature_status.signature_scheme,
                authenticated_fields=list(authenticated_fields),
                unauthenticated_fields=list(signature_status.unauthenticated_fields),
            )
        )

    return schemas.AuditLogListOut(items=items, total=total)
