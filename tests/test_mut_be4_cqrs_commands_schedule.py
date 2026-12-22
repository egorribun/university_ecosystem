"""Mutation tests for app.cqrs.commands.schedule."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.cqrs.commands.schedule import (
    DeleteScheduleCommand,
    DeleteScheduleHandler,
    UpdateScheduleCommand,
    UpdateScheduleHandler,
)
from app.models.enums import UserRole
from app.schemas.schedule import ScheduleUpdate


@pytest.mark.asyncio
async def test_update_schedule_handler_exact_error_messages() -> None:
    service = AsyncMock()
    service.get_by_id.return_value = None
    handler = UpdateScheduleHandler(service)

    with pytest.raises(ValueError) as missing_exc:
        await handler.handle(
            UpdateScheduleCommand(schedule_id=uuid.uuid4(), data=ScheduleUpdate())
        )
    assert str(missing_exc.value) == "Schedule not found"

    service.get_by_id.return_value = SimpleNamespace(creator_id=uuid.uuid4())
    with pytest.raises(PermissionError) as forbidden_exc:
        await handler.handle(
            UpdateScheduleCommand(
                schedule_id=uuid.uuid4(),
                data=ScheduleUpdate(),
                actor_id=uuid.uuid4(),
                actor_role=UserRole.STUDENT,
            )
        )
    assert str(forbidden_exc.value) == "Not the owner of this schedule"


@pytest.mark.asyncio
async def test_delete_schedule_handler_exact_error_message() -> None:
    service = AsyncMock()
    service.get_by_id.return_value = SimpleNamespace(creator_id=uuid.uuid4())
    handler = DeleteScheduleHandler(service)

    with pytest.raises(PermissionError) as forbidden_exc:
        await handler.handle(
            DeleteScheduleCommand(
                schedule_id=uuid.uuid4(),
                actor_id=uuid.uuid4(),
                actor_role=UserRole.STUDENT,
            )
        )
    assert str(forbidden_exc.value) == "Not authorized to delete this schedule"
