"""
Session repository for session data access operations.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Any

from sqlalchemy import and_, func, select, update

from app.core.protocols import AsyncDatabaseSession
from app.models import ActiveSession
from app.repositories.base import BaseRepository
from app.schemas.dtos.session import ActiveSessionDTO

if TYPE_CHECKING:
    import uuid
    from collections.abc import Sequence

    from app.core.protocols import AsyncDatabaseSession


class SessionRepository(
    BaseRepository[ActiveSession, ActiveSessionDTO, dict[str, Any], dict[str, Any]]
):
    """Repository for ActiveSession model operations."""

    def __init__(self, db: AsyncDatabaseSession):
        super().__init__(db)

    @property
    def model(self) -> type[ActiveSession]:
        return ActiveSession

    @property
    def dto_class(self) -> type[ActiveSessionDTO]:
        return ActiveSessionDTO

    async def touch_by_jtis(self, jtis: Sequence[str], seen_at: datetime) -> None:
        """Update last_seen_at of several sessions at once."""
        await self.db.execute(
            update(ActiveSession)
            .where(ActiveSession.jti.in_(jtis))
            .values(last_seen_at=seen_at)
        )
        await self.db.flush()

    async def get_last_seen_map(
        self, user_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, datetime | None]:
        """Get the latest last_seen_at for a group of users."""
        if not user_ids:
            return {}
        stmt = (
            select(ActiveSession.user_id, func.max(ActiveSession.last_seen_at))
            .where(
                and_(
                    ActiveSession.user_id.in_(user_ids),
                    ActiveSession.revoked_at.is_(None),
                )
            )
            .group_by(ActiveSession.user_id)
        )
        result = await self.db.execute(stmt)
        return {row[0]: row[1] for row in result.all()}


__all__ = ["SessionRepository"]
