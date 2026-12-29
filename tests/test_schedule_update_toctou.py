"""Checks that schedule updates authorize teacher links against the locked row."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.cqrs.commands.schedule import UpdateScheduleCommand, UpdateScheduleHandler
from app.models.enums import UserRole
from app.schemas import schemas
from app.schemas.dtos import ScheduleDTO
from app.services.schedule_service import ScheduleService


def _make_schedule(
    schedule_id: uuid.UUID,
    group_id: uuid.UUID,
    *,
    creator_id: uuid.UUID | None,
    teacher_id: uuid.UUID | None,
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


def _make_handler(
    *,
    stale: ScheduleDTO,
    fresh: ScheduleDTO,
    updated: ScheduleDTO,
) -> tuple[UpdateScheduleHandler, AsyncMock, AsyncMock]:
    repo = AsyncMock()
    repo.get.return_value = stale
    repo.get_for_update_fresh.return_value = fresh
    repo.get_conflict_candidates.return_value = []
    repo.update.return_value = updated

    group_repo = AsyncMock()
    group_repo.get.return_value = SimpleNamespace(id=stale.group_id)

    uow = AsyncMock()
    uow.schedules = repo
    uow.groups = group_repo
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    uow.commit = AsyncMock()

    optimizer = AsyncMock()
    optimizer.detect_conflicts.return_value = []

    service = ScheduleService(uow=uow, optimizer=optimizer)
    return UpdateScheduleHandler(service=service), repo, uow


@pytest.mark.asyncio
async def test_update_schedule_rejects_teacher_unlinked_concurrently(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    teacher_a = uuid.uuid4()
    teacher_b = uuid.uuid4()
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()

    stale = _make_schedule(
        schedule_id, group_id, creator_id=teacher_a, teacher_id=teacher_b
    )
    fresh = _make_schedule(schedule_id, group_id, creator_id=teacher_a, teacher_id=None)
    updated = _make_schedule(
        schedule_id, group_id, creator_id=teacher_a, teacher_id=teacher_b
    )

    monkeypatch.setattr(
        "app.services.schedule_service.require_teacher_account", AsyncMock()
    )
    audit = MagicMock(record_domain_event=AsyncMock())
    monkeypatch.setattr(
        "app.services.audit_service.get_secure_audit_service", lambda: audit
    )

    handler, repo, uow = _make_handler(stale=stale, fresh=fresh, updated=updated)
    command = UpdateScheduleCommand(
        schedule_id=schedule_id,
        data=schemas.ScheduleUpdate(teacher_id=teacher_b),
        actor_id=teacher_a,
        actor_role=UserRole.TEACHER,
    )

    with pytest.raises(PermissionError):
        await handler.handle(command)

    repo.update.assert_not_awaited()
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_schedule_rejects_teacher_relinked_concurrently(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    teacher_a = uuid.uuid4()
    teacher_b = uuid.uuid4()
    teacher_c = uuid.uuid4()
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()

    stale = _make_schedule(
        schedule_id, group_id, creator_id=teacher_a, teacher_id=teacher_b
    )
    fresh = _make_schedule(
        schedule_id, group_id, creator_id=teacher_a, teacher_id=teacher_c
    )
    updated = _make_schedule(
        schedule_id, group_id, creator_id=teacher_a, teacher_id=teacher_b
    )

    monkeypatch.setattr(
        "app.services.schedule_service.require_teacher_account", AsyncMock()
    )
    audit = MagicMock(record_domain_event=AsyncMock())
    monkeypatch.setattr(
        "app.services.audit_service.get_secure_audit_service", lambda: audit
    )

    handler, repo, uow = _make_handler(stale=stale, fresh=fresh, updated=updated)
    command = UpdateScheduleCommand(
        schedule_id=schedule_id,
        data=schemas.ScheduleUpdate(teacher_id=teacher_b),
        actor_id=teacher_a,
        actor_role=UserRole.TEACHER,
    )

    with pytest.raises(PermissionError):
        await handler.handle(command)

    repo.update.assert_not_awaited()
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("actor_role", "stale_link", "fresh_link", "payload_mode"),
    [
        (UserRole.ADMIN, "none", "none", "other"),
        (UserRole.TEACHER, "other", "third", "unlink"),
        (UserRole.TEACHER, "none", "none", "self"),
        (UserRole.TEACHER, "other", "other", "other"),
        (UserRole.TEACHER, "other", "third", "omit"),
    ],
    ids=[
        "admin_links_other_when_fresh_unlinked",
        "non_admin_unlinks_teacher",
        "non_admin_links_self",
        "non_admin_keeps_fresh_teacher",
        "non_admin_omits_teacher_id",
    ],
)
async def test_update_schedule_allows_permitted_teacher_link_changes(
    monkeypatch: pytest.MonkeyPatch,
    actor_role: UserRole,
    stale_link: str,
    fresh_link: str,
    payload_mode: str,
) -> None:
    actor_id = uuid.uuid4()
    teacher_b = uuid.uuid4()
    teacher_c = uuid.uuid4()
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()
    links: dict[str, uuid.UUID | None] = {
        "none": None,
        "self": actor_id,
        "other": teacher_b,
        "third": teacher_c,
    }

    stale = _make_schedule(
        schedule_id,
        group_id,
        creator_id=actor_id,
        teacher_id=links[stale_link],
    )
    fresh = _make_schedule(
        schedule_id,
        group_id,
        creator_id=actor_id,
        teacher_id=links[fresh_link],
    )
    if payload_mode == "omit":
        data = schemas.ScheduleUpdate(room="202")
        expected_teacher_id = fresh.teacher_id
    elif payload_mode == "unlink":
        data = schemas.ScheduleUpdate(teacher_id=None)
        expected_teacher_id = None
    elif payload_mode == "self":
        data = schemas.ScheduleUpdate(teacher_id=actor_id)
        expected_teacher_id = actor_id
    else:
        data = schemas.ScheduleUpdate(teacher_id=teacher_b)
        expected_teacher_id = teacher_b

    updated = _make_schedule(
        schedule_id,
        group_id,
        creator_id=actor_id,
        teacher_id=expected_teacher_id,
    )

    monkeypatch.setattr(
        "app.services.schedule_service.require_teacher_account", AsyncMock()
    )
    audit = MagicMock(record_domain_event=AsyncMock())
    monkeypatch.setattr(
        "app.services.audit_service.get_secure_audit_service", lambda: audit
    )

    handler, repo, uow = _make_handler(stale=stale, fresh=fresh, updated=updated)
    command = UpdateScheduleCommand(
        schedule_id=schedule_id,
        data=data,
        actor_id=actor_id,
        actor_role=actor_role,
    )

    result = await handler.handle(command)

    assert result == updated
    repo.update.assert_awaited_once()
    uow.commit.assert_awaited_once()
