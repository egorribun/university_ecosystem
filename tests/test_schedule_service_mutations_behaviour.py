"""Behaviour tests for teacher-link authorization in schedule updates."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.models.enums import UserRole
from app.schemas import schemas
from app.schemas.dtos import ScheduleDTO
from app.services.schedule_service import ScheduleService

_MODULE = "app.services.schedule_service"
_ADMIN_ONLY_LINK_MESSAGE = "Only an administrator links another account"


def _make_uow(group_id: uuid.UUID) -> MagicMock:
    uow = MagicMock()
    uow.schedules = AsyncMock()
    uow.schedules.lock_schedule_mutations = AsyncMock()
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[])
    uow.groups = AsyncMock()
    uow.groups.get = AsyncMock(return_value=SimpleNamespace(id=group_id))
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()
    return uow


def _make_schedule(
    schedule_id: uuid.UUID,
    group_id: uuid.UUID,
    *,
    teacher_id: uuid.UUID | None,
    creator_id: uuid.UUID | None,
) -> ScheduleDTO:
    return ScheduleDTO(
        id=schedule_id,
        group_id=group_id,
        weekday="monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
        subject="Physics",
        teacher="Lecturer",
        teacher_id=teacher_id,
        room="101",
        parity="both",
        lesson_type="lecture",
        creator_id=creator_id,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "actor_role",
    [
        UserRole.TEACHER,
        UserRole.STUDENT,
        UserRole.SUPERUSER,
        UserRole.ANONYMOUS,
    ],
)
async def test_update_schedule_rejects_non_admin_roles_linking_another_account(
    actor_role: UserRole,
) -> None:
    schedule_id = uuid.uuid4()
    group_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    other_teacher = uuid.uuid4()
    current = _make_schedule(
        schedule_id,
        group_id,
        teacher_id=None,
        creator_id=other_teacher,
    )
    uow = _make_uow(group_id)
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    require_teacher = AsyncMock()
    record_event = AsyncMock()

    with (
        patch(f"{_MODULE}.require_teacher_account", require_teacher),
        patch("app.services.audit_service.get_secure_audit_service") as audit_factory,
    ):
        audit_factory.return_value.record_domain_event = record_event
        with pytest.raises(PermissionError) as exc_info:
            await service.update_schedule(
                schedule_id,
                schemas.ScheduleUpdate(teacher_id=other_teacher),
                actor_id=actor_id,
                actor_role=actor_role,
            )

    assert str(exc_info.value) == _ADMIN_ONLY_LINK_MESSAGE
    uow.schedules.lock_schedule_mutations.assert_awaited_once_with()
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(schedule_id)
    uow.groups.get.assert_not_awaited()
    require_teacher.assert_not_awaited()
    uow.schedules.get_conflict_candidates.assert_not_awaited()
    optimizer.detect_conflicts.assert_not_awaited()
    uow.schedules.update.assert_not_awaited()
    audit_factory.assert_not_called()
    record_event.assert_not_awaited()
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_schedule_rejects_teacher_link_when_actor_id_is_missing() -> None:
    schedule_id = uuid.uuid4()
    group_id = uuid.uuid4()
    other_teacher = uuid.uuid4()
    current = _make_schedule(
        schedule_id,
        group_id,
        teacher_id=None,
        creator_id=None,
    )
    uow = _make_uow(group_id)
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    require_teacher = AsyncMock()
    record_event = AsyncMock()

    with (
        patch(f"{_MODULE}.require_teacher_account", require_teacher),
        patch("app.services.audit_service.get_secure_audit_service") as audit_factory,
    ):
        audit_factory.return_value.record_domain_event = record_event
        with pytest.raises(PermissionError) as exc_info:
            await service.update_schedule(
                schedule_id,
                schemas.ScheduleUpdate(teacher_id=other_teacher),
                actor_id=None,
                actor_role=UserRole.TEACHER,
            )

    assert str(exc_info.value) == _ADMIN_ONLY_LINK_MESSAGE
    uow.groups.get.assert_not_awaited()
    require_teacher.assert_not_awaited()
    uow.schedules.get_conflict_candidates.assert_not_awaited()
    optimizer.detect_conflicts.assert_not_awaited()
    uow.schedules.update.assert_not_awaited()
    audit_factory.assert_not_called()
    record_event.assert_not_awaited()
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_schedule_allows_admin_without_actor_id_to_link_teacher() -> None:
    schedule_id = uuid.uuid4()
    group_id = uuid.uuid4()
    other_teacher = uuid.uuid4()
    tenant_id = uuid.uuid4()
    current = _make_schedule(
        schedule_id,
        group_id,
        teacher_id=None,
        creator_id=None,
    )
    updated = _make_schedule(
        schedule_id,
        group_id,
        teacher_id=other_teacher,
        creator_id=None,
    )
    uow = _make_uow(group_id)
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = schemas.ScheduleUpdate(teacher_id=other_teacher)
    require_teacher = AsyncMock()
    record_event = AsyncMock()

    with (
        patch(f"{_MODULE}.require_teacher_account", require_teacher),
        patch("app.services.audit_service.get_secure_audit_service") as audit_factory,
    ):
        audit_factory.return_value.record_domain_event = record_event
        result = await service.update_schedule(
            schedule_id,
            data,
            actor_id=None,
            actor_role=UserRole.ADMIN,
            tenant_id=tenant_id,
        )

    assert result == updated
    require_teacher.assert_awaited_once_with(
        uow.session, other_teacher, tenant_id=tenant_id
    )
    uow.schedules.update.assert_awaited_once_with(schedule_id, data)
    record_event.assert_awaited_once()
    assert record_event.await_args.kwargs["actor_id"] is None
    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_update_schedule_allows_non_admin_to_relink_from_other_to_self() -> None:
    schedule_id = uuid.uuid4()
    group_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    other_teacher = uuid.uuid4()
    tenant_id = uuid.uuid4()
    current = _make_schedule(
        schedule_id,
        group_id,
        teacher_id=other_teacher,
        creator_id=actor_id,
    )
    updated = _make_schedule(
        schedule_id,
        group_id,
        teacher_id=actor_id,
        creator_id=actor_id,
    )
    uow = _make_uow(group_id)
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = schemas.ScheduleUpdate(teacher_id=actor_id)
    require_teacher = AsyncMock()
    record_event = AsyncMock()

    with (
        patch(f"{_MODULE}.require_teacher_account", require_teacher),
        patch("app.services.audit_service.get_secure_audit_service") as audit_factory,
    ):
        audit_factory.return_value.record_domain_event = record_event
        result = await service.update_schedule(
            schedule_id,
            data,
            actor_id=actor_id,
            actor_role=UserRole.TEACHER,
            tenant_id=tenant_id,
        )

    assert result == updated
    require_teacher.assert_awaited_once_with(uow.session, actor_id, tenant_id=tenant_id)
    uow.schedules.update.assert_awaited_once_with(schedule_id, data)
    record_event.assert_awaited_once()
    assert record_event.await_args.kwargs["actor_id"] == actor_id
    uow.commit.assert_awaited_once_with()
