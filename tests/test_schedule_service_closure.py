"""Closure tests for schedule service success paths."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.core.exceptions.domain import BusinessRuleViolation
from app.schemas.schedule import ScheduleUpdate
from app.services.schedule_optimizer import (
    ScheduleItemInternal,
    ScheduleOptimizerService,
)
from app.services.schedule_service import ScheduleService


def _uow() -> MagicMock:
    uow = MagicMock()
    uow.schedules = AsyncMock()
    uow.schedules.lock_schedule_mutations = AsyncMock()
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[])
    uow.groups = AsyncMock()
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()
    return uow


def _schedule(group_id: uuid.UUID) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        group_id=group_id,
        subject="Mathematics",
        teacher="Dr. Test",
        teacher_id=None,
        room="101",
        weekday="Monday",
        start_time=datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        parity="both",
        lesson_type="lecture",
    )


@pytest.mark.asyncio
async def test_create_schedule_uses_teacher_and_default_parity():
    group_id = uuid.uuid4()
    created = _schedule(group_id)
    uow = _uow()
    uow.schedules.create = AsyncMock(return_value=created)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = SimpleNamespace(
        group_id=group_id,
        teacher="Dr. Test",
        teacher_id=None,
        weekday="Monday",
        start_time=created.start_time,
        end_time=created.end_time,
        parity=None,
    )

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = AsyncMock()
        result = await service.create_schedule(
            data, locale="ru", creator_id=uuid.uuid4()
        )

    assert result is created
    uow.schedules.lock_schedule_mutations.assert_awaited_once_with()
    uow.schedules.get_conflict_candidates.assert_awaited_once_with(group_id, "Dr. Test")
    assert optimizer.detect_conflicts.await_args.args[0].parity == "both"
    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_update_schedule_success_records_audit_and_commits():
    schedule_id = uuid.uuid4()
    group_id = uuid.uuid4()
    current = _schedule(group_id)
    updated = _schedule(group_id)
    uow = _uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[current])
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = ScheduleUpdate(subject="Updated")
    audit = AsyncMock()

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit
        result = await service.update_schedule(schedule_id, data)

    assert result is updated
    uow.schedules.lock_schedule_mutations.assert_awaited_once_with()
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(schedule_id)
    uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        group_id, current.teacher
    )
    uow.schedules.update.assert_awaited_once_with(schedule_id, data)
    audit.assert_awaited_once()
    assert audit.await_args.kwargs["event_type"] == "SCHEDULE_UPDATED"
    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_update_schedule_checks_effective_values_and_excludes_current_item():
    schedule_id = uuid.uuid4()
    group_id = uuid.uuid4()
    current = _schedule(group_id)
    current.id = schedule_id
    updated = _schedule(group_id)
    updated.id = schedule_id
    uow = _uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[current])
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = ScheduleUpdate(subject="Updated subject")
    audit = AsyncMock()

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit
        result = await service.update_schedule(schedule_id, data)

    assert result is updated
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(schedule_id)
    target, existing = optimizer.detect_conflicts.await_args.args
    assert target == ScheduleItemInternal(
        id=schedule_id,
        weekday=current.weekday,
        start_time=current.start_time,
        end_time=current.end_time,
        parity=current.parity,
        room=current.room,
        teacher=current.teacher,
    )
    assert existing == []
    uow.schedules.lock_schedule_mutations.assert_awaited_once_with()
    uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        group_id, current.teacher
    )
    uow.schedules.update.assert_awaited_once_with(schedule_id, data)
    audit.assert_awaited_once()
    assert audit.await_args.kwargs["event_type"] == "SCHEDULE_UPDATED"
    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_noop_update_with_real_optimizer_excludes_current_schedule():
    schedule_id = uuid.uuid4()
    current = _schedule(uuid.uuid4())
    current.id = schedule_id
    uow = _uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[current])
    uow.schedules.update = AsyncMock(return_value=current)
    service = ScheduleService(uow, ScheduleOptimizerService())
    audit = AsyncMock()

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit
        result = await service.update_schedule(schedule_id, ScheduleUpdate())

    assert result is current
    uow.schedules.lock_schedule_mutations.assert_awaited_once_with()
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(schedule_id)
    uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        current.group_id, current.teacher
    )
    uow.schedules.update.assert_awaited_once()
    audit.assert_awaited_once()
    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_update_schedule_uses_changed_group_and_skips_empty_teacher_lookup():
    current = _schedule(uuid.uuid4())
    target_group_id = uuid.uuid4()
    updated = _schedule(target_group_id)
    uow = _uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[])
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = ScheduleUpdate(group_id=target_group_id, teacher=None, weekday="tuesday")

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = AsyncMock()
        result = await service.update_schedule(current.id, data)

    assert result is updated
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(current.id)
    uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        target_group_id, None
    )
    target, existing = optimizer.detect_conflicts.await_args.args
    assert target.weekday == "tuesday"
    assert target.teacher is None
    assert existing == []


@pytest.mark.asyncio
async def test_update_schedule_ignores_null_storage_fields_and_keeps_adjacent_updates():
    schedule_id = uuid.uuid4()
    current = _schedule(uuid.uuid4())
    current.id = schedule_id
    updated = _schedule(current.group_id)
    updated.id = schedule_id
    updated.room = "202"
    updated.teacher = None
    uow = _uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[current])
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = ScheduleUpdate.model_validate(
        {
            "group_id": None,
            "subject": None,
            "weekday": None,
            "start_time": None,
            "end_time": None,
            "parity": None,
            "teacher": None,
            "room": "202",
        }
    )
    audit = AsyncMock()

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit
        result = await service.update_schedule(schedule_id, data)

    assert result is updated
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(schedule_id)
    uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        current.group_id, None
    )
    target, existing = optimizer.detect_conflicts.await_args.args
    assert target == ScheduleItemInternal(
        id=schedule_id,
        weekday=current.weekday,
        start_time=current.start_time,
        end_time=current.end_time,
        parity=current.parity,
        room="202",
        teacher=None,
    )
    assert existing == []
    assert data.model_dump(exclude_unset=True) == {"teacher": None, "room": "202"}
    uow.schedules.update.assert_awaited_once_with(schedule_id, data)
    audit.assert_awaited_once()
    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_update_schedule_rejects_conflict_before_update_audit_or_commit():
    schedule_id = uuid.uuid4()
    group_id = uuid.uuid4()
    current = _schedule(group_id)
    current.id = schedule_id
    conflict = _schedule(group_id)
    conflict.id = uuid.uuid4()
    conflict.start_time = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    conflict.end_time = datetime(2026, 1, 1, 11, 0, tzinfo=UTC)
    uow = _uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[current, conflict])
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[conflict])
    service = ScheduleService(uow, optimizer)
    data = ScheduleUpdate(
        start_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 11, 0, tzinfo=UTC),
    )
    audit = AsyncMock()

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit
        with pytest.raises(BusinessRuleViolation, match="conflict"):
            await service.update_schedule(schedule_id, data)

    target, existing = optimizer.detect_conflicts.await_args.args
    uow.schedules.lock_schedule_mutations.assert_awaited_once_with()
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(schedule_id)
    assert target.start_time == data.start_time
    assert target.end_time == data.end_time
    assert [item.id for item in existing] == [conflict.id]
    uow.schedules.update.assert_not_awaited()
    audit.assert_not_awaited()
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_schedule_rejects_repository_miss_after_initial_lookup():
    uow = _uow()
    current = _schedule(uuid.uuid4())
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[current])
    uow.schedules.update = AsyncMock(return_value=None)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)

    schedule_id = uuid.uuid4()
    with pytest.raises(ValueError, match="not found"):
        await service.update_schedule(schedule_id, ScheduleUpdate())

    uow.schedules.lock_schedule_mutations.assert_awaited_once_with()
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(schedule_id)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["update", "delete"])
async def test_schedule_command_handlers_record_the_acting_user(operation: str):
    """SCHEDULE_UPDATED/DELETED audit events name the actor from the command."""
    from app.cqrs.commands.schedule import (
        DeleteScheduleCommand,
        DeleteScheduleHandler,
        UpdateScheduleCommand,
        UpdateScheduleHandler,
    )
    from app.models.enums import UserRole

    actor_id = uuid.uuid4()
    group_id = uuid.uuid4()
    current = _schedule(group_id)
    current.creator_id = actor_id
    uow = _uow()
    uow.schedules.get = AsyncMock(return_value=current)
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=current)
    uow.schedules.delete = AsyncMock(return_value=True)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    audit = AsyncMock()

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit
        if operation == "update":
            await UpdateScheduleHandler(service).handle(
                UpdateScheduleCommand(
                    schedule_id=current.id,
                    data=ScheduleUpdate(subject="Updated"),
                    actor_id=actor_id,
                    actor_role=UserRole.TEACHER,
                )
            )
        else:
            assert await DeleteScheduleHandler(service).handle(
                DeleteScheduleCommand(
                    schedule_id=current.id,
                    actor_id=actor_id,
                    actor_role=UserRole.TEACHER,
                )
            )

    audit.assert_awaited_once()
    event = audit.await_args.kwargs
    assert event["event_type"] == (
        "SCHEDULE_UPDATED" if operation == "update" else "SCHEDULE_DELETED"
    )
    assert event["aggregate_id"] == current.id
    assert event["actor_id"] == actor_id
