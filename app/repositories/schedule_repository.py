from __future__ import annotations

import sys
import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import func, or_, select, text

import app.models as models
from app.repositories.base import BaseRepository
from app.schemas import schemas
from app.schemas.dtos import GroupDTO, ScheduleDTO


class GroupRepository(
    BaseRepository[models.Group, GroupDTO, dict[str, Any], dict[str, Any]]
):
    @property
    def model(self) -> type[models.Group]:
        return models.Group

    @property
    def dto_class(self) -> type[GroupDTO]:
        return GroupDTO

    # Safety cap: no university has more than this many groups.
    # Prevents runaway queries if data grows unexpectedly.
    _MAX_GROUPS: int = 1000

    async def list_groups(self) -> Sequence[GroupDTO]:
        """Read groups through the current database session's tenant boundary."""
        # A process-wide result cache bypasses database RLS on a hit, including
        # when a different tenant or an unscoped request reuses the same worker.
        stmt = select(self.model).order_by(self.model.name).limit(self._MAX_GROUPS)
        result = await self.db.execute(stmt)
        return [self._to_dto(group) for group in result.scalars().all()]


class ScheduleRepository(
    BaseRepository[
        models.Schedule, ScheduleDTO, schemas.ScheduleCreate, schemas.ScheduleUpdate
    ]
):
    @property
    def model(self) -> type[models.Schedule]:
        return models.Schedule

    @property
    def dto_class(self) -> type[ScheduleDTO]:
        return ScheduleDTO

    # Safety cap: a group cannot realistically have more schedule items than this.
    _MAX_ITEMS_PER_GROUP: int = 500
    _TEACHER_WHITESPACE: str = "".join(
        chr(cp) for cp in range(sys.maxunicode + 1) if chr(cp).isspace()
    )

    async def lock_schedule_mutations(self) -> None:
        """Serialize schedule conflict checks and writes for the active transaction.

        A PostgreSQL transaction-scoped advisory lock closes the check-then-write
        race without changing the SQLite test contract. The two-part key has a
        schedule-specific namespace and is released automatically by the UOW's
        commit or rollback; it is compatible with PgBouncer transaction pooling.
        """
        if self.db.get_bind().dialect.name != "postgresql":
            return

        await self.db.execute(
            text(
                "SELECT pg_advisory_xact_lock("
                "hashtext(:namespace), hashtext(:operation))"
            ),
            {
                "namespace": "university_ecosystem.schedule",
                "operation": "mutation",
            },
        )

    async def get_conflict_candidates(
        self,
        group_id: uuid.UUID,
        teacher: str | Sequence[str] | None,
        *,
        teacher_id: uuid.UUID | None = None,
    ) -> Sequence[ScheduleDTO]:
        """Read every row relevant to a conflict check, bypassing the display limit.

        The normal display query is capped at 500 rows. That limit is not safe
        for a write invariant, especially after waiting on the transaction lock,
        so conflict checks use a fresh unbounded database query.
        """
        criteria = [self.model.group_id == group_id]
        raw_teachers = (teacher,) if isinstance(teacher, str) else (teacher or ())
        normalized_teachers = tuple(
            cleaned for name in raw_teachers if (cleaned := name.strip().lower())
        )
        is_sqlite = self.db.get_bind().dialect.name == "sqlite"
        if normalized_teachers:
            if is_sqlite:
                # SQLite's built-in lower() is ASCII-only; fetch named rows and
                # apply Unicode case folding below so Cyrillic matches cleanly.
                criteria.append(self.model.teacher.is_not(None))
            else:
                criteria.append(
                    func.lower(
                        func.btrim(self.model.teacher, self._TEACHER_WHITESPACE)
                    ).in_(normalized_teachers)
                )
        if teacher_id is not None:
            criteria.append(self.model.teacher_id == teacher_id)

        stmt = (
            select(self.model)
            .where(or_(*criteria))
            .order_by(self.model.weekday, self.model.start_time)
            .execution_options(populate_existing=True)
        )
        result = await self.db.execute(stmt)
        rows = result.scalars().all()
        if is_sqlite and normalized_teachers:
            target_names = set(normalized_teachers)
            rows = [
                item
                for item in rows
                if item.group_id == group_id
                or (teacher_id is not None and item.teacher_id == teacher_id)
                or (
                    isinstance(item.teacher, str)
                    and item.teacher.strip().lower() in target_names
                )
            ]
        return [self._to_dto(item) for item in rows]

    async def get_for_update_fresh(
        self, schedule_id: uuid.UUID | str
    ) -> ScheduleDTO | None:
        """Lock and refresh the row after a writer waited for the schedule lock."""
        item = await self.db.get(
            self.model,
            self._cast_id(schedule_id),
            with_for_update=True,
            populate_existing=True,
        )
        return self._to_dto(item) if item is not None else None

    async def get_by_group(self, group_id: uuid.UUID) -> Sequence[ScheduleDTO]:
        """Read the group's current schedule rows from the database."""
        stmt = (
            select(self.model)
            .where(self.model.group_id == group_id)
            .order_by(self.model.weekday, self.model.start_time)
            .limit(self._MAX_ITEMS_PER_GROUP)
        )
        result = await self.db.execute(stmt)
        schedule_items = list(result.scalars().all())
        return [self._to_dto(item) for item in schedule_items]

    async def create(
        self,
        obj_in: schemas.ScheduleCreate | dict[str, Any],
        creator_id: Any = None,
    ) -> ScheduleDTO:
        # Override to handle UTC conversion if needed
        data = obj_in.model_dump() if hasattr(obj_in, "model_dump") else obj_in.copy()
        data["start_time"] = self._ensure_utc(data["start_time"])
        data["end_time"] = self._ensure_utc(data["end_time"])
        # Record creator for IDOR ownership enforcement
        if creator_id is not None:
            data["creator_id"] = creator_id

        return await super().create(data)
