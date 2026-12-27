from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import Request

from app.core.database import async_session
from app.core.protocols import AsyncDatabaseSession
from app.repositories.audit_repository import AuditRepository
from app.schemas.dtos.audit import DataAccessLogDTO


def _audit_client_ip(request: Request) -> str:
    """Audit client address, resolved through the trusted-proxy config."""
    # Local import keeps this audit module independent of the rate-limit package.
    from app.core.ratelimit.utils import resolve_client_ip

    return resolve_client_ip(request) if request.client else "unknown"


async def log_data_access(
    db: AsyncDatabaseSession,
    *,
    actor_user_id: uuid.UUID | None,
    subject_user_id: uuid.UUID | None,
    resource_type: str,
    action: str,
    request: Request,
    resource_id: str | None = None,
    context: dict[str, Any] | None = None,
    commit: bool = True,
) -> DataAccessLogDTO:
    created_at = datetime.now(UTC)
    from app.services.audit_service import get_secure_audit_service

    log_entry = await get_secure_audit_service().create_log(
        db,
        actor_user_id=actor_user_id,
        subject_user_id=subject_user_id,
        resource_type=resource_type,
        resource_id=resource_id,
        action=action,
        context=context or {},
        ip_address=_audit_client_ip(request),
        user_agent=request.headers.get("user-agent"),
        created_at=created_at,
    )
    if commit:
        await db.commit()
    return log_entry


async def batch_log_data_access(
    db: AsyncDatabaseSession,
    *,
    entries: list[dict[str, Any]],
    request: Request,
    commit: bool = True,
) -> None:
    if not entries:
        return

    created_at = datetime.now(UTC)
    from app.services.audit_service import get_secure_audit_service

    log_entries = []
    ip_address = _audit_client_ip(request)
    user_agent = request.headers.get("user-agent")

    for entry in entries:
        actor_user_id = entry.get("actor_user_id")
        subject_user_id = entry.get("subject_user_id")
        resource_type = entry.get("resource_type")
        resource_id = entry.get("resource_id")
        action = entry.get("action")
        context = entry.get("context", {})

        log_entries.append(
            {
                "actor_user_id": actor_user_id,
                "subject_user_id": subject_user_id,
                "resource_type": resource_type,
                "resource_id": resource_id,
                "action": action,
                "context": context,
                "ip_address": ip_address,
                "user_agent": user_agent,
                "created_at": created_at,
            }
        )

    await get_secure_audit_service().create_logs(db, entries=log_entries)
    if commit:
        await db.commit()


async def cleanup_access_logs(
    *, db: AsyncDatabaseSession | None = None, retention_days: int = 180
) -> int:
    owns_session = db is None
    retention = max(0, int(retention_days))
    if retention <= 0:
        return 0
    if owns_session:
        async with async_session() as session:
            count = await cleanup_access_logs(db=session, retention_days=retention)
            await session.commit()
            return count
    cutoff = datetime.now(UTC) - timedelta(days=retention_days)
    assert db is not None  # noqa: S101
    repo = AuditRepository(db)
    count = await repo.prune_logs(cutoff)
    return count
