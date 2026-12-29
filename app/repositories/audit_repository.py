from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import delete

from app.models.logs import DataAccessLog
from app.repositories.base import BaseRepository
from app.schemas.dtos.audit import DataAccessLogDTO


class AuditRepository(
    BaseRepository[DataAccessLog, DataAccessLogDTO, dict[str, Any], dict[str, Any]]
):
    """Repository for Audit and Data Access logs."""

    @property
    def model(self) -> type[DataAccessLog]:
        return DataAccessLog

    @property
    def dto_class(self) -> type[DataAccessLogDTO]:
        return DataAccessLogDTO

    async def prune_logs(self, cutoff: datetime) -> int:
        """Delete logs older than cutoff."""
        stmt = delete(DataAccessLog).where(DataAccessLog.created_at < cutoff)
        result = await self.db.execute(stmt)
        return int(getattr(result, "rowcount", None) or 0)
