import uuid
from dataclasses import dataclass

from app.cqrs.base import Command, CommandHandler
from app.models.enums import UserRole
from app.schemas import schemas
from app.schemas.dtos import ScheduleDTO
from app.services.schedule_service import ScheduleService


@dataclass
class CreateScheduleCommand(Command):
    data: schemas.ScheduleCreate
    locale: str
    # actor_id records ownership so update/delete can enforce it
    actor_id: uuid.UUID | None = None
    actor_role: UserRole = UserRole.STUDENT
    actor_tenant_id: uuid.UUID | None = None


def _require_linkable(
    teacher_id: uuid.UUID | None,
    current: uuid.UUID | None,
    *,
    actor_id: uuid.UUID | None,
    actor_role: UserRole,
) -> None:
    """A non-admin may link only themselves; keeping or removing a link is free."""
    if actor_role == UserRole.ADMIN or teacher_id in (None, current):
        return
    if teacher_id != actor_id:
        raise PermissionError("Only an administrator links another account")


class CreateScheduleHandler(CommandHandler[CreateScheduleCommand, ScheduleDTO]):
    def __init__(self, service: ScheduleService):
        self.service = service

    async def handle(self, command: CreateScheduleCommand) -> ScheduleDTO:
        _require_linkable(
            command.data.teacher_id,
            None,
            actor_id=command.actor_id,
            actor_role=command.actor_role,
        )
        return await self.service.create_schedule(
            command.data,
            locale=command.locale,
            creator_id=command.actor_id,
            tenant_id=command.actor_tenant_id,
        )


@dataclass
class UpdateScheduleCommand(Command):
    schedule_id: uuid.UUID
    data: schemas.ScheduleUpdate
    # Actor fields for ownership enforcement.
    # actor_id=None only accepted when actor_role == "admin".
    actor_id: uuid.UUID | None = None
    actor_role: UserRole = UserRole.STUDENT
    actor_tenant_id: uuid.UUID | None = None


class UpdateScheduleHandler(CommandHandler[UpdateScheduleCommand, ScheduleDTO]):
    def __init__(self, service: ScheduleService):
        self.service = service

    async def handle(self, command: UpdateScheduleCommand) -> ScheduleDTO:
        sched = await self.service.get_by_id(command.schedule_id)
        if not sched:
            raise ValueError("Schedule not found")

        # Non-admins may only update schedules they created.
        # Schedules with creator_id=None (legacy rows) are admin-only.
        if command.actor_role != UserRole.ADMIN:
            if sched.creator_id is None or sched.creator_id != command.actor_id:
                raise PermissionError("Not the owner of this schedule")

        if "teacher_id" in command.data.model_fields_set:
            _require_linkable(
                command.data.teacher_id,
                sched.teacher_id,
                actor_id=command.actor_id,
                actor_role=command.actor_role,
            )

        return await self.service.update_schedule(
            command.schedule_id,
            command.data,
            actor_id=command.actor_id,
            actor_role=command.actor_role,
            tenant_id=command.actor_tenant_id,
        )


@dataclass
class DeleteScheduleCommand(Command):
    schedule_id: uuid.UUID
    # Add actor fields for authorization (was missing entirely)
    actor_id: uuid.UUID | None = None
    actor_role: UserRole = UserRole.STUDENT


class DeleteScheduleHandler(CommandHandler[DeleteScheduleCommand, bool]):
    def __init__(self, service: ScheduleService):
        self.service = service

    async def handle(self, command: DeleteScheduleCommand) -> bool:
        sched = await self.service.get_by_id(command.schedule_id)
        if not sched:
            return False

        # Enforce ownership — non-admins can only delete their own schedules
        if command.actor_role != UserRole.ADMIN:
            if sched.creator_id is None or sched.creator_id != command.actor_id:
                raise PermissionError("Not authorized to delete this schedule")

        return await self.service.delete_schedule(
            command.schedule_id, actor_id=command.actor_id
        )
