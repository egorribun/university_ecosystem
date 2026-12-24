from __future__ import annotations

import csv
import io
import json
import uuid
from collections.abc import AsyncIterable
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import Request
from sqlalchemy import and_, or_, select

from app.core.database import async_session
from app.core.protocols import AsyncDatabaseSession
from app.models import DataAccessLog
from app.repositories.audit_repository import AuditRepository
from app.schemas.dtos.audit import DataAccessLogDTO


def _normalize_time(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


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


async def export_access_logs_stream(
    db: AsyncDatabaseSession,
    *,
    start_at: datetime | None = None,
    end_at: datetime | None = None,
    actor_user_id: uuid.UUID | None = None,
    subject_user_id: uuid.UUID | None = None,
    batch_size: int = 1000,
    max_rows: int = 100_000,
) -> AsyncIterable[str]:
    start = _normalize_time(start_at)
    end = _normalize_time(end_at)
    base_stmt = select(DataAccessLog)
    if start is not None:
        base_stmt = base_stmt.where(DataAccessLog.created_at >= start)
    if end is not None:
        base_stmt = base_stmt.where(DataAccessLog.created_at <= end)
    if actor_user_id is not None:
        base_stmt = base_stmt.where(DataAccessLog.actor_user_id == actor_user_id)
    if subject_user_id is not None:
        base_stmt = base_stmt.where(DataAccessLog.subject_user_id == subject_user_id)

    # Write header
    yield "created_at,actor_user_id,subject_user_id,resource_type,resource_id,action,ip_address,user_agent,context\n"

    repo = AuditRepository(db)

    def _sanitize_csv(val: Any) -> Any:
        # OWASP CSV injection: an apostrophe makes a spreadsheet read the cell
        # as text. The writer quotes cells that hold separators or line breaks.
        risky: tuple[str, ...] = ("=", "+", "-", "@", "\t", "\r", "\n")
        # The full-width forms of = + - @.
        risky += ("\uff1d", "\uff0b", "\uff0d", "\uff20")
        if isinstance(val, str) and val.startswith(risky):
            return f"'{val}"
        return val

    # Keyset-paginated batches avoid PgBouncer-incompatible
    # server-side cursors (db.stream) and cannot leak cursors on disconnect.
    emitted = 0
    cursor_created_at: datetime | None = None
    cursor_id: uuid.UUID | None = None

    while emitted < max_rows:
        page_limit = min(batch_size, max_rows - emitted)
        page_stmt = base_stmt.order_by(
            DataAccessLog.created_at.desc(), DataAccessLog.id.desc()
        ).limit(page_limit)
        if cursor_created_at is not None and cursor_id is not None:
            page_stmt = page_stmt.where(
                or_(
                    DataAccessLog.created_at < cursor_created_at,
                    and_(
                        DataAccessLog.created_at == cursor_created_at,
                        DataAccessLog.id < cursor_id,
                    ),
                )
            )

        rows = (await db.execute(page_stmt)).scalars().all()
        if not rows:
            break

        for row in rows:
            dto = repo._to_dto(row)

            buffer = io.StringIO()
            writer = csv.writer(buffer)
            writer.writerow(
                [
                    dto.created_at.isoformat() if dto.created_at else None,
                    dto.actor_user_id,
                    dto.subject_user_id,
                    _sanitize_csv(dto.resource_type),
                    _sanitize_csv(dto.resource_id),
                    _sanitize_csv(dto.action),
                    _sanitize_csv(dto.ip_address),
                    _sanitize_csv(dto.user_agent),
                    _sanitize_csv(json.dumps(dto.context) if dto.context else ""),
                ]
            )
            yield buffer.getvalue()
            emitted += 1

        if len(rows) < page_limit:
            break
        last_row = rows[-1]
        cursor_created_at = last_row.created_at
        cursor_id = last_row.id
