"""Utilities for removing expired stories from the database."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from sqlalchemy import delete

from app.core.database import async_session
from app.core.logging import get_logger
from app.core.tenant import maintenance_tenant_scope
from app.models import Story

if TYPE_CHECKING:
    from app.core.protocols import AsyncDatabaseSession as AsyncSession

logger = get_logger(__name__)

ENDED_STORY_RETENTION_DAYS = 90


def _now() -> datetime:
    return datetime.now(UTC)


async def cleanup_expired_stories(
    *, db: AsyncSession | None = None, now: datetime | None = None
) -> int:
    """Remove stories 90 days after their expiration timestamp."""

    owns_session = db is None
    if now is None:
        now = _now()
    elif now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    else:
        now = now.astimezone(UTC)
    if owns_session:
        # BE-API-016: public.stories uses FORCE ROW LEVEL SECURITY. Bind the
        # tenant (or RLS bypass) before opening the session so expired stories
        # are visible and deleted instead of silently 0-row no-ops.
        with maintenance_tenant_scope():
            async with async_session() as session:
                return await cleanup_expired_stories(db=session, now=now)

    assert db is not None  # noqa: S101
    cutoff = now - timedelta(days=ENDED_STORY_RETENTION_DAYS)
    stmt = delete(Story).where(Story.expires_at <= cutoff)
    result = await db.execute(stmt.execution_options(synchronize_session=False))
    await db.commit()
    deleted = int(getattr(result, "rowcount", None) or 0)
    if deleted:
        logger.info("Removed %s expired stories", deleted)
    return deleted


if __name__ == "__main__":
    asyncio.run(cleanup_expired_stories())
