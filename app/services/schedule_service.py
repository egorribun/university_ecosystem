import uuid
from collections.abc import Sequence
from datetime import UTC, date, datetime, time
from typing import Any

from app.core.exceptions.domain import EntityNotFound
from app.core.localization import translate
from app.repositories.unit_of_work import UnitOfWork
from app.schemas import schemas
from app.schemas.dtos import GroupDTO, ScheduleDTO
from app.services.schedule_optimizer import (
    ScheduleItemInternal,
    ScheduleOptimizerService,
)
from app.services.schedule_teacher_links import require_teacher_account


class InvalidScheduleTimeRangeError(Exception):
    """Raised when a schedule update produces end_time <= start_time."""


def _ensure_utc(value: datetime) -> datetime:
    """Normalize naive datetimes to UTC and convert aware datetimes to UTC."""
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _json_value(value: Any) -> Any:
    """Serialize temporal values: outbox payloads are hashed with plain JSON."""
    if isinstance(value, date | time):
        return value.isoformat()
    return value


def schedule_state(schedule: ScheduleDTO) -> dict[str, Any]:
    """JSON-safe snapshot of the schedule fields recorded in domain events."""
    return {
        "group_id": str(schedule.group_id),
        "subject": schedule.subject,
        "teacher": schedule.teacher,
        "teacher_id": str(schedule.teacher_id) if schedule.teacher_id else None,
        "room": schedule.room,
        "weekday": _json_value(schedule.weekday),
        "start_time": _json_value(schedule.start_time),
        "end_time": _json_value(schedule.end_time),
        "parity": schedule.parity,
        "lesson_type": schedule.lesson_type,
    }


class ScheduleService:
    def __init__(
        self,
        uow: UnitOfWork,
        optimizer: ScheduleOptimizerService,
    ):
        self.uow = uow
        self.repo = uow.schedules
        self.group_repo = uow.groups
        self.optimizer = optimizer

    async def create_schedule(
        self,
        data: schemas.ScheduleCreate,
        locale: str = "en",
        creator_id: uuid.UUID | None = None,
        tenant_id: uuid.UUID | None = None,
    ) -> ScheduleDTO:
        # Serialize the conflict read and write in one transaction. The
        # conflict query bypasses the 500-row display limit.
        await self.repo.lock_schedule_mutations()
        # Resolve the parent in this transaction before writing.
        # RLS hides foreign and unowned groups from the ordinary application role.
        if not await self.group_repo.get(data.group_id, with_for_update=True):
            raise EntityNotFound("Group", str(data.group_id))
        if data.teacher_id is not None:
            await require_teacher_account(
                self.uow.session, data.teacher_id, tenant_id=tenant_id
            )
        all_existing = await self.repo.get_conflict_candidates(
            data.group_id, data.teacher
        )

        target = ScheduleItemInternal(
            weekday=data.weekday,
            start_time=data.start_time,
            end_time=data.end_time,
            parity=data.parity or "both",
        )
        existing_items = [
            ScheduleItemInternal(
                id=s.id,
                weekday=s.weekday,
                start_time=s.start_time,
                end_time=s.end_time,
                parity=s.parity,
            )
            for s in all_existing
        ]

        conflicts = await self.optimizer.detect_conflicts(target, existing_items)
        if conflicts:
            from app.core.exceptions.domain import BusinessRuleViolation

            raise BusinessRuleViolation(
                translate("errors.schedule.conflict", locale=locale)
            )

        schedule = await self.repo.create(data, creator_id=creator_id)
        payload = schedule_state(schedule)
        from app.services.audit_service import get_secure_audit_service

        await get_secure_audit_service().record_domain_event(
            self.uow.session,
            event_type="SCHEDULE_CREATED",
            aggregate_type="schedule",
            aggregate_id=schedule.id,
            payload=payload,
            actor_id=creator_id,
        )
        async with self.uow:
            await self.uow.commit()

        return schedule

    async def get_schedule(self, group_id: uuid.UUID | str) -> Sequence[ScheduleDTO]:
        return await self.repo.get_by_group(group_id)  # type: ignore[arg-type]

    async def get_by_id(self, schedule_id: uuid.UUID | str) -> ScheduleDTO | None:
        return await self.repo.get(schedule_id)

    async def update_schedule(
        self,
        schedule_id: uuid.UUID | str,
        data: schemas.ScheduleUpdate,
        actor_id: uuid.UUID | None = None,
        tenant_id: uuid.UUID | None = None,
    ) -> ScheduleDTO:
        # Acquire before loading the current row so this update uses state that
        # reflects any competing schedule mutation that committed while waiting.
        await self.repo.lock_schedule_mutations()
        sched = await self.repo.get_for_update_fresh(schedule_id)
        if not sched:
            raise ValueError(translate("errors.schedule.not_found"))

        update_values = data.model_dump(exclude_unset=True)
        normalized_times: dict[str, datetime] = {}
        for time_field in ("start_time", "end_time"):
            raw_time = update_values.get(time_field)
            if isinstance(raw_time, datetime):
                utc_time = _ensure_utc(raw_time)
                update_values[time_field] = utc_time
                if raw_time.tzinfo is None or raw_time != utc_time:
                    normalized_times[time_field] = utc_time

        raw_start = update_values.get("start_time")
        raw_end = update_values.get("end_time")
        effective_start = (
            raw_start
            if raw_start is not None
            else (
                _ensure_utc(sched.start_time)
                if isinstance(sched.start_time, datetime)
                else sched.start_time
            )
        )
        effective_end = (
            raw_end
            if raw_end is not None
            else (
                _ensure_utc(sched.end_time)
                if isinstance(sched.end_time, datetime)
                else sched.end_time
            )
        )
        if (
            isinstance(effective_start, datetime)
            and isinstance(effective_end, datetime)
            and effective_end <= effective_start
        ):
            raise InvalidScheduleTimeRangeError(
                translate("errors.schedule.invalid_time_range")
            )

        group_id = update_values.get("group_id", sched.group_id)
        if not await self.group_repo.get(group_id, with_for_update=True):
            raise EntityNotFound("Group", str(group_id))
        # Only a new link is checked: a lesson keeps an account that has since
        # changed its role, and reads ignore it.
        teacher_id = update_values.get("teacher_id")
        if teacher_id is not None and teacher_id != sched.teacher_id:
            await require_teacher_account(
                self.uow.session, teacher_id, tenant_id=tenant_id
            )
        teacher = update_values.get("teacher", sched.teacher)
        all_existing = [
            item
            for item in await self.repo.get_conflict_candidates(group_id, teacher)
            if item.id != sched.id
        ]
        target = ScheduleItemInternal(
            id=sched.id,
            weekday=update_values.get("weekday", sched.weekday),
            start_time=effective_start,
            end_time=effective_end,
            parity=update_values.get("parity", sched.parity) or "both",
            room=update_values.get("room", sched.room),
            teacher=teacher,
        )
        existing_items = [
            ScheduleItemInternal(
                id=item.id,
                weekday=item.weekday,
                start_time=item.start_time,
                end_time=item.end_time,
                parity=item.parity,
                room=item.room,
                teacher=item.teacher,
            )
            for item in all_existing
        ]
        conflicts = await self.optimizer.detect_conflicts(target, existing_items)
        if conflicts:
            from app.core.exceptions.domain import BusinessRuleViolation

            raise BusinessRuleViolation(translate("errors.schedule.conflict"))

        # Snapshot before the update: the repository may mutate this object.
        previous_state = schedule_state(sched)

        update_payload = (
            data.model_copy(update=normalized_times) if normalized_times else data
        )
        updated = await self.repo.update(schedule_id, update_payload)
        if updated is None:
            raise ValueError(translate("errors.schedule.not_found"))

        payload = {
            "schedule_id": str(updated.id),
            "previous_state": previous_state,
            "current_state": schedule_state(updated),
        }
        from app.services.audit_service import get_secure_audit_service

        await get_secure_audit_service().record_domain_event(
            self.uow.session,
            event_type="SCHEDULE_UPDATED",
            aggregate_type="schedule",
            aggregate_id=updated.id,
            payload=payload,
            actor_id=actor_id,
        )
        async with self.uow:
            await self.uow.commit()
        return updated

    async def delete_schedule(
        self,
        schedule_id: uuid.UUID | str,
        actor_id: uuid.UUID | None = None,
    ) -> bool:
        await self.repo.lock_schedule_mutations()
        sched = await self.repo.get_for_update_fresh(schedule_id)
        if not sched:
            return False

        deleted = await self.repo.delete(schedule_id)
        if not deleted:
            return False

        payload = {
            "schedule_id": str(schedule_id),
            "deleted": True,
            "subject": sched.subject,
            "group_id": str(sched.group_id),
            "previous_state": schedule_state(sched),
        }
        from app.services.audit_service import get_secure_audit_service

        await get_secure_audit_service().record_domain_event(
            self.uow.session,
            event_type="SCHEDULE_DELETED",
            aggregate_type="schedule",
            aggregate_id=schedule_id,
            payload=payload,
            actor_id=actor_id,
        )

        async with self.uow:
            await self.uow.commit()
        return True

    # Group methods
    async def list_groups(self) -> Sequence[GroupDTO]:
        return await self.group_repo.list_groups()

    async def create_group(self, data: schemas.GroupCreate) -> GroupDTO:
        group = await self.group_repo.create(data)
        async with self.uow:
            await self.uow.commit()
        return group
