"""Behaviour of teacher-account linking and ownership in UpdateScheduleHandler."""

from __future__ import annotations

import uuid
from datetime import time
from unittest.mock import AsyncMock

import pytest

from app.cqrs.commands.schedule import (
    UpdateScheduleCommand,
    UpdateScheduleHandler,
)
from app.models.enums import UserRole
from app.schemas import schemas
from app.schemas.dtos import ScheduleDTO

pytestmark = pytest.mark.asyncio


def _make_schedule(
    *,
    schedule_id: uuid.UUID,
    creator_id: uuid.UUID | None,
    teacher_id: uuid.UUID | None = None,
    room: str | None = "101",
) -> ScheduleDTO:
    return ScheduleDTO(
        id=schedule_id,
        group_id=uuid.uuid4(),
        weekday="monday",
        start_time=time(9, 0),
        end_time=time(10, 0),
        subject="Algebra",
        teacher="A. Lovelace",
        teacher_id=teacher_id,
        room=room,
        creator_id=creator_id,
    )


async def test_update_missing_schedule_raises_value_error() -> None:
    schedule_id = uuid.uuid4()
    service = AsyncMock()
    service.get_by_id.return_value = None
    handler = UpdateScheduleHandler(service)

    with pytest.raises(ValueError) as exc_info:
        await handler.handle(
            UpdateScheduleCommand(
                schedule_id=schedule_id,
                data=schemas.ScheduleUpdate(room="102"),
                actor_id=uuid.uuid4(),
                actor_role=UserRole.ADMIN,
            )
        )

    assert str(exc_info.value) == "Schedule not found"
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_not_awaited()


@pytest.mark.parametrize("role", [UserRole.TEACHER, UserRole.STUDENT])
@pytest.mark.parametrize("current_is_other", [False, True])
async def test_non_admin_creator_links_self_on_update(
    role: UserRole, current_is_other: bool
) -> None:
    schedule_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    tenant_id = uuid.uuid4()
    current_teacher_id = uuid.uuid4() if current_is_other else None
    existing = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=current_teacher_id,
    )
    updated = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=actor_id,
    )
    service = AsyncMock()
    service.get_by_id.return_value = existing
    service.update_schedule.return_value = updated
    data = schemas.ScheduleUpdate(teacher_id=actor_id)

    result = await UpdateScheduleHandler(service).handle(
        UpdateScheduleCommand(
            schedule_id=schedule_id,
            data=data,
            actor_id=actor_id,
            actor_role=role,
            actor_tenant_id=tenant_id,
        )
    )

    assert result is updated
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_awaited_once_with(
        schedule_id,
        data,
        actor_id=actor_id,
        actor_role=role,
        tenant_id=tenant_id,
    )


@pytest.mark.parametrize("role", [UserRole.TEACHER, UserRole.STUDENT])
@pytest.mark.parametrize("current_kind", ["none", "self", "third_user"])
async def test_non_admin_creator_cannot_link_another_user_on_update(
    role: UserRole, current_kind: str
) -> None:
    schedule_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    target_teacher_id = uuid.uuid4()
    current_teacher_id: uuid.UUID | None
    if current_kind == "none":
        current_teacher_id = None
    elif current_kind == "self":
        current_teacher_id = actor_id
    else:
        current_teacher_id = uuid.uuid4()
    service = AsyncMock()
    service.get_by_id.return_value = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=current_teacher_id,
    )
    data = schemas.ScheduleUpdate(teacher_id=target_teacher_id)

    with pytest.raises(PermissionError) as exc_info:
        await UpdateScheduleHandler(service).handle(
            UpdateScheduleCommand(
                schedule_id=schedule_id,
                data=data,
                actor_id=actor_id,
                actor_role=role,
            )
        )

    assert str(exc_info.value) == "Only an administrator links another account"
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_not_awaited()


async def test_non_admin_creator_keeps_current_teacher_link_on_update() -> None:
    schedule_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    tenant_id = uuid.uuid4()
    linked_teacher_id = uuid.uuid4()
    existing = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=linked_teacher_id,
    )
    updated = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=linked_teacher_id,
        room="104",
    )
    service = AsyncMock()
    service.get_by_id.return_value = existing
    service.update_schedule.return_value = updated
    data = schemas.ScheduleUpdate(teacher_id=linked_teacher_id, room="104")

    result = await UpdateScheduleHandler(service).handle(
        UpdateScheduleCommand(
            schedule_id=schedule_id,
            data=data,
            actor_id=actor_id,
            actor_role=UserRole.TEACHER,
            actor_tenant_id=tenant_id,
        )
    )

    assert result is updated
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_awaited_once_with(
        schedule_id,
        data,
        actor_id=actor_id,
        actor_role=UserRole.TEACHER,
        tenant_id=tenant_id,
    )


async def test_non_admin_creator_clears_teacher_link_to_none_on_update() -> None:
    schedule_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    tenant_id = uuid.uuid4()
    existing = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=uuid.uuid4(),
    )
    updated = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=None,
    )
    service = AsyncMock()
    service.get_by_id.return_value = existing
    service.update_schedule.return_value = updated
    data = schemas.ScheduleUpdate(teacher_id=None)

    assert "teacher_id" in data.model_fields_set
    result = await UpdateScheduleHandler(service).handle(
        UpdateScheduleCommand(
            schedule_id=schedule_id,
            data=data,
            actor_id=actor_id,
            actor_role=UserRole.TEACHER,
            actor_tenant_id=tenant_id,
        )
    )

    assert result is updated
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_awaited_once_with(
        schedule_id,
        data,
        actor_id=actor_id,
        actor_role=UserRole.TEACHER,
        tenant_id=tenant_id,
    )


async def test_non_admin_creator_omits_teacher_link_on_update() -> None:
    schedule_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    tenant_id = uuid.uuid4()
    linked_teacher_id = uuid.uuid4()
    existing = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=linked_teacher_id,
    )
    updated = _make_schedule(
        schedule_id=schedule_id,
        creator_id=actor_id,
        teacher_id=linked_teacher_id,
        room="202",
    )
    service = AsyncMock()
    service.get_by_id.return_value = existing
    service.update_schedule.return_value = updated
    data = schemas.ScheduleUpdate(room="202")

    assert "teacher_id" not in data.model_fields_set
    result = await UpdateScheduleHandler(service).handle(
        UpdateScheduleCommand(
            schedule_id=schedule_id,
            data=data,
            actor_id=actor_id,
            actor_role=UserRole.TEACHER,
            actor_tenant_id=tenant_id,
        )
    )

    assert result is updated
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_awaited_once_with(
        schedule_id,
        data,
        actor_id=actor_id,
        actor_role=UserRole.TEACHER,
        tenant_id=tenant_id,
    )


@pytest.mark.parametrize("creator_kind", ["other_user", "legacy_none"])
@pytest.mark.parametrize("has_actor_id", [True, False])
async def test_admin_links_another_user_on_update(
    creator_kind: str, has_actor_id: bool
) -> None:
    schedule_id = uuid.uuid4()
    actor_id = uuid.uuid4() if has_actor_id else None
    tenant_id = uuid.uuid4()
    creator_id = uuid.uuid4() if creator_kind == "other_user" else None
    target_teacher_id = uuid.uuid4()
    existing = _make_schedule(
        schedule_id=schedule_id,
        creator_id=creator_id,
        teacher_id=None,
    )
    updated = _make_schedule(
        schedule_id=schedule_id,
        creator_id=creator_id,
        teacher_id=target_teacher_id,
    )
    service = AsyncMock()
    service.get_by_id.return_value = existing
    service.update_schedule.return_value = updated
    data = schemas.ScheduleUpdate(teacher_id=target_teacher_id)

    result = await UpdateScheduleHandler(service).handle(
        UpdateScheduleCommand(
            schedule_id=schedule_id,
            data=data,
            actor_id=actor_id,
            actor_role=UserRole.ADMIN,
            actor_tenant_id=tenant_id,
        )
    )

    assert result is updated
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_awaited_once_with(
        schedule_id,
        data,
        actor_id=actor_id,
        actor_role=UserRole.ADMIN,
        tenant_id=tenant_id,
    )


@pytest.mark.parametrize("role", [UserRole.TEACHER, UserRole.STUDENT])
@pytest.mark.parametrize("link_mode", ["self", "other", "none", "omitted"])
async def test_non_admin_non_creator_is_rejected_on_update(
    role: UserRole, link_mode: str
) -> None:
    schedule_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    service = AsyncMock()
    service.get_by_id.return_value = _make_schedule(
        schedule_id=schedule_id,
        creator_id=uuid.uuid4(),
        teacher_id=uuid.uuid4(),
    )
    if link_mode == "self":
        data = schemas.ScheduleUpdate(teacher_id=actor_id)
    elif link_mode == "other":
        data = schemas.ScheduleUpdate(teacher_id=uuid.uuid4())
    elif link_mode == "none":
        data = schemas.ScheduleUpdate(teacher_id=None)
    else:
        data = schemas.ScheduleUpdate(room="303")

    with pytest.raises(PermissionError) as exc_info:
        await UpdateScheduleHandler(service).handle(
            UpdateScheduleCommand(
                schedule_id=schedule_id,
                data=data,
                actor_id=actor_id,
                actor_role=role,
            )
        )

    assert str(exc_info.value) == "Not the owner of this schedule"
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_not_awaited()


@pytest.mark.parametrize("role", [UserRole.TEACHER, UserRole.STUDENT])
@pytest.mark.parametrize("has_actor_id", [True, False])
async def test_non_admin_is_rejected_for_legacy_schedule_without_creator(
    role: UserRole, has_actor_id: bool
) -> None:
    schedule_id = uuid.uuid4()
    actor_id = uuid.uuid4() if has_actor_id else None
    service = AsyncMock()
    service.get_by_id.return_value = _make_schedule(
        schedule_id=schedule_id,
        creator_id=None,
        teacher_id=None,
    )
    data = schemas.ScheduleUpdate(teacher_id=actor_id)

    with pytest.raises(PermissionError) as exc_info:
        await UpdateScheduleHandler(service).handle(
            UpdateScheduleCommand(
                schedule_id=schedule_id,
                data=data,
                actor_id=actor_id,
                actor_role=role,
            )
        )

    assert str(exc_info.value) == "Not the owner of this schedule"
    service.get_by_id.assert_awaited_once_with(schedule_id)
    service.update_schedule.assert_not_awaited()
