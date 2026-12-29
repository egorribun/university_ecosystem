"""Behaviour of app.services.schedule_service."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, time, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.core.exceptions.domain import BusinessRuleViolation, EntityNotFound
from app.models.domain_events import StoredEvent
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services.notifications.schedule_changes import is_significant_change
from app.services.schedule_optimizer import (
    ScheduleItemInternal,
    ScheduleOptimizerService,
)
from app.services.schedule_service import (
    InvalidScheduleTimeRangeError,
    ScheduleService,
    _ensure_utc,
    schedule_state,
)

_MODULE = "app.services.schedule_service"
_PLUS_THREE = timezone(timedelta(hours=3))


def _offset_update(**times: datetime) -> schemas.ScheduleUpdate:
    """Offset times the schema refuses; the service still stores them as UTC."""
    return schemas.ScheduleUpdate.model_construct(**times)


def _make_uow() -> MagicMock:
    uow = MagicMock()
    uow.schedules = AsyncMock()
    uow.schedules.lock_schedule_mutations = AsyncMock()
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[])
    uow.groups = AsyncMock()
    uow.groups.get = AsyncMock(return_value=SimpleNamespace(id=uuid.uuid4()))
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()
    return uow


def _make_schedule(
    group_id: uuid.UUID,
    *,
    schedule_id: uuid.UUID | None = None,
    start_time: datetime | time | None = None,
    end_time: datetime | time | None = None,
    parity: str | None = "both",
    room: str | None = "101",
    teacher: str | None = "Dr. Ada",
    weekday: str = "monday",
) -> SimpleNamespace:
    return SimpleNamespace(
        id=schedule_id or uuid.uuid4(),
        group_id=group_id,
        subject="Physics",
        teacher=teacher,
        teacher_id=None,
        room=room,
        weekday=weekday,
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC)
        if start_time is None
        else start_time,
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC)
        if end_time is None
        else end_time,
        parity=parity,
        lesson_type="lecture",
    )


def test_ensure_utc_converts_aware_datetime_to_utc_tzinfo() -> None:
    aware = datetime(2026, 9, 1, 12, 0, tzinfo=_PLUS_THREE)

    result = _ensure_utc(aware)

    assert result == datetime(2026, 9, 1, 9, 0, tzinfo=UTC)
    assert result.tzinfo is UTC


@pytest.mark.asyncio
async def test_create_schedule_missing_group_raises_exact_entity_not_found() -> None:
    group_id = uuid.uuid4()
    uow = _make_uow()
    uow.groups.get = AsyncMock(return_value=None)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = schemas.ScheduleCreate(
        group_id=group_id,
        subject="Physics",
        weekday="monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
    )

    with pytest.raises(EntityNotFound) as exc_info:
        await service.create_schedule(data)

    assert exc_info.value.message == f"Group with identifier {group_id} not found."
    assert exc_info.value.details == {"entity": "Group", "identifier": str(group_id)}


@pytest.mark.asyncio
async def test_create_schedule_conflict_uses_default_en_and_explicit_ru_locale() -> (
    None
):
    group_id = uuid.uuid4()
    uow = _make_uow()
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[object()])
    service = ScheduleService(uow, optimizer)
    data = schemas.ScheduleCreate(
        group_id=group_id,
        subject="Physics",
        weekday="monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
    )

    with pytest.raises(BusinessRuleViolation) as en_exc:
        await service.create_schedule(data)
    with pytest.raises(BusinessRuleViolation) as ru_exc:
        await service.create_schedule(data, locale="ru")

    assert en_exc.value.message == "Schedule entry conflicts with an existing lesson"
    assert (
        ru_exc.value.message == "Запись расписания конфликтует с существующим занятием"
    )


@pytest.mark.asyncio
async def test_create_schedule_forwards_candidate_fields_and_creator_id() -> None:
    group_id = uuid.uuid4()
    creator_id = uuid.uuid4()
    existing = _make_schedule(
        group_id,
        weekday="tuesday",
        start_time=datetime(2026, 9, 2, 11, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 2, 12, 30, tzinfo=UTC),
        parity="odd",
    )
    created = _make_schedule(group_id)
    uow = _make_uow()
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[existing])
    uow.schedules.create = AsyncMock(return_value=created)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)
    data = schemas.ScheduleCreate(
        group_id=group_id,
        subject="Chemistry",
        teacher="Dr. Curie",
        weekday="tuesday",
        start_time=datetime(2026, 9, 2, 13, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 2, 14, 30, tzinfo=UTC),
        parity="even",
    )
    record_event = AsyncMock()

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = record_event
        result = await service.create_schedule(data, creator_id=creator_id)

    assert result is created
    target, existing_items = optimizer.detect_conflicts.await_args.args
    assert target.weekday == "tuesday"
    assert existing_items == [
        ScheduleItemInternal(
            id=existing.id,
            weekday="tuesday",
            start_time=existing.start_time,
            end_time=existing.end_time,
            parity="odd",
        )
    ]
    uow.schedules.create.assert_awaited_once_with(data, creator_id=creator_id)
    record_event.assert_awaited_once()
    assert record_event.await_args.kwargs["actor_id"] == creator_id
    uow.groups.get.assert_awaited_once_with(group_id, with_for_update=True)
    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_get_by_id_forwards_schedule_id() -> None:
    schedule_id = uuid.uuid4()
    found = _make_schedule(uuid.uuid4(), schedule_id=schedule_id)
    uow = _make_uow()
    uow.schedules.get = AsyncMock(return_value=found)
    service = ScheduleService(uow, MagicMock())

    result = await service.get_by_id(schedule_id)

    assert result is found
    uow.schedules.get.assert_awaited_once_with(schedule_id)


@pytest.mark.asyncio
async def test_update_schedule_not_found_raises_translated_message() -> None:
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=None)
    service = ScheduleService(uow, MagicMock())

    with pytest.raises(ValueError) as exc_info:
        await service.update_schedule(uuid.uuid4(), schemas.ScheduleUpdate())

    assert str(exc_info.value) == "Schedule entry not found"


@pytest.mark.asyncio
async def test_update_schedule_normalizes_naive_and_offset_times_to_utc() -> None:
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()
    current = _make_schedule(group_id, schedule_id=schedule_id)
    updated = _make_schedule(group_id, schedule_id=schedule_id)
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)

    naive_start = datetime(2026, 9, 1, 8, 30)
    aware_start = datetime(2026, 9, 1, 11, 30, tzinfo=_PLUS_THREE)
    utc_start = datetime(2026, 9, 1, 8, 30, tzinfo=UTC)
    utc_data = schemas.ScheduleUpdate(start_time=utc_start)

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = AsyncMock()
        await service.update_schedule(
            schedule_id, schemas.ScheduleUpdate(start_time=naive_start)
        )
        naive_payload = uow.schedules.update.await_args.args[1]

        await service.update_schedule(
            schedule_id, _offset_update(start_time=aware_start)
        )
        aware_payload = uow.schedules.update.await_args.args[1]

        await service.update_schedule(schedule_id, utc_data)
        utc_payload = uow.schedules.update.await_args.args[1]

    assert naive_payload.start_time == datetime(2026, 9, 1, 8, 30, tzinfo=UTC)
    assert naive_payload.start_time.tzinfo is UTC
    assert aware_payload.start_time == datetime(2026, 9, 1, 8, 30, tzinfo=UTC)
    assert aware_payload.start_time.tzinfo is UTC
    assert aware_payload.start_time.utcoffset() == timedelta(0)
    assert utc_payload.start_time == utc_start
    assert utc_payload.start_time.tzinfo is UTC
    assert utc_payload is utc_data
    assert uow.groups.get.await_args_list == [call(group_id, with_for_update=True)] * 3
    assert uow.commit.await_args_list == [call()] * 3


@pytest.mark.asyncio
async def test_update_schedule_with_offset_stores_utc_and_emits_utc_event(
    db_session: AsyncSession,
) -> None:
    group = models.Group(name="UTC-OFFSET-GROUP")
    db_session.add(group)
    await db_session.commit()

    service = ScheduleService(uow_from_session(db_session), ScheduleOptimizerService())
    schedule = await service.create_schedule(
        schemas.ScheduleCreate(
            group_id=group.id,
            subject="Algebra",
            weekday="monday",
            start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
            end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
        ),
        locale="en",
    )

    updated = await service.update_schedule(
        schedule.id,
        _offset_update(
            start_time=datetime(1970, 1, 5, 12, 0, tzinfo=_PLUS_THREE),
            end_time=datetime(1970, 1, 5, 13, 30, tzinfo=_PLUS_THREE),
        ),
    )

    assert isinstance(updated.start_time, datetime)
    assert isinstance(updated.end_time, datetime)
    assert updated.start_time == datetime(1970, 1, 5, 9, 0, tzinfo=UTC)
    assert updated.start_time.utcoffset() == timedelta(0)
    assert updated.end_time == datetime(1970, 1, 5, 10, 30, tzinfo=UTC)
    assert updated.end_time.utcoffset() == timedelta(0)

    event = (
        await db_session.execute(
            select(StoredEvent)
            .where(
                StoredEvent.event_type == "SCHEDULE_UPDATED",
                StoredEvent.aggregate_id == str(schedule.id),
            )
            .order_by(StoredEvent.sequence_number.desc())
            .limit(1)
        )
    ).scalar_one()
    assert event.payload["current_state"]["start_time"] == "1970-01-05T09:00:00+00:00"
    assert event.payload["current_state"]["end_time"] == "1970-01-05T10:30:00+00:00"
    # SQLite omits timezone offsets on read-back while PostgreSQL returns
    # UTC-aware values.
    aware_previous = {
        **event.payload["previous_state"],
        "start_time": "1970-01-05T09:00:00+00:00",
        "end_time": "1970-01-05T10:30:00+00:00",
    }
    assert (
        is_significant_change(aware_previous, event.payload["current_state"]) is False
    )

    updated2 = await service.update_schedule(
        schedule.id,
        _offset_update(
            start_time=datetime(1970, 1, 5, 13, 0, tzinfo=_PLUS_THREE),
            end_time=datetime(1970, 1, 5, 14, 30, tzinfo=_PLUS_THREE),
        ),
    )

    assert isinstance(updated2.start_time, datetime)
    assert isinstance(updated2.end_time, datetime)
    assert updated2.start_time == datetime(1970, 1, 5, 10, 0, tzinfo=UTC)
    assert updated2.start_time.utcoffset() == timedelta(0)
    assert updated2.end_time == datetime(1970, 1, 5, 11, 30, tzinfo=UTC)
    assert updated2.end_time.utcoffset() == timedelta(0)


@pytest.mark.asyncio
async def test_update_schedule_accepts_existing_time_objects_without_coercing_to_datetime() -> (
    None
):
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()
    current = _make_schedule(
        group_id,
        schedule_id=schedule_id,
        start_time=time(9, 0),
        end_time=time(10, 30),
    )
    updated = _make_schedule(group_id, schedule_id=schedule_id)
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = AsyncMock()
        await service.update_schedule(schedule_id, schemas.ScheduleUpdate(room="204"))

    target, _ = optimizer.detect_conflicts.await_args.args
    assert target.start_time == time(9, 0)
    assert target.end_time == time(10, 30)


@pytest.mark.asyncio
async def test_update_schedule_equal_start_and_end_raises_translated_time_range_error() -> (
    None
):
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()
    current = _make_schedule(group_id, schedule_id=schedule_id)
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    service = ScheduleService(uow, MagicMock())

    with pytest.raises(InvalidScheduleTimeRangeError) as exc_info:
        await service.update_schedule(
            schedule_id, schemas.ScheduleUpdate(end_time=current.start_time)
        )

    assert str(exc_info.value) == "End time must be after start time"


@pytest.mark.asyncio
async def test_update_schedule_missing_group_raises_exact_entity_not_found() -> None:
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()
    current = _make_schedule(group_id, schedule_id=schedule_id)
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.groups.get = AsyncMock(return_value=None)
    service = ScheduleService(uow, MagicMock())

    with pytest.raises(EntityNotFound) as exc_info:
        await service.update_schedule(schedule_id, schemas.ScheduleUpdate(room="202"))

    assert exc_info.value.message == f"Group with identifier {group_id} not found."
    assert exc_info.value.details == {"entity": "Group", "identifier": str(group_id)}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("existing_parity", "update_data", "expected_parity"),
    [
        ("even", schemas.ScheduleUpdate(parity="odd"), "odd"),
        ("even", schemas.ScheduleUpdate(subject="Algebra"), "even"),
        (None, schemas.ScheduleUpdate(subject="Algebra"), "both"),
    ],
)
async def test_update_schedule_resolves_effective_parity(
    existing_parity: str | None,
    update_data: schemas.ScheduleUpdate,
    expected_parity: str,
) -> None:
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()
    current = _make_schedule(group_id, schedule_id=schedule_id, parity=existing_parity)
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=current)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    service = ScheduleService(uow, optimizer)

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = AsyncMock()
        await service.update_schedule(schedule_id, update_data)

    target, _ = optimizer.detect_conflicts.await_args.args
    assert target.parity == expected_parity


@pytest.mark.asyncio
async def test_update_schedule_forwards_candidate_room_teacher_and_exact_conflict_error() -> (
    None
):
    group_id = uuid.uuid4()
    schedule_id = uuid.uuid4()
    current = _make_schedule(group_id, schedule_id=schedule_id)
    other = _make_schedule(
        group_id,
        room="303",
        teacher="Dr. Hopper",
        weekday="monday",
        parity="odd",
    )
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[current, other])
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[other])
    service = ScheduleService(uow, optimizer)

    with pytest.raises(BusinessRuleViolation) as exc_info:
        await service.update_schedule(schedule_id, schemas.ScheduleUpdate(room="102"))

    _, existing_items = optimizer.detect_conflicts.await_args.args
    assert existing_items == [
        ScheduleItemInternal(
            id=other.id,
            weekday="monday",
            start_time=other.start_time,
            end_time=other.end_time,
            parity="odd",
            room="303",
            teacher="Dr. Hopper",
        )
    ]
    assert exc_info.value.message == "Schedule entry conflicts with an existing lesson"


@pytest.mark.asyncio
async def test_delete_schedule_commits_the_deletion() -> None:
    schedule_id = uuid.uuid4()
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(
        return_value=_make_schedule(uuid.uuid4(), schedule_id=schedule_id)
    )
    uow.schedules.delete = AsyncMock(return_value=True)
    service = ScheduleService(uow, MagicMock())

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = AsyncMock()
        assert await service.delete_schedule(schedule_id) is True

    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_created_lesson_is_checked_and_recorded_for_the_audit_trail() -> None:
    group_id, teacher_id, tenant_id, creator_id = (uuid.uuid4() for _ in range(4))
    created = _make_schedule(group_id)
    uow = _make_uow()
    uow.schedules.create = AsyncMock(return_value=created)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    data = schemas.ScheduleCreate(
        group_id=group_id,
        subject="Physics",
        teacher="Dr. Ada",
        teacher_id=teacher_id,
        weekday="monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
    )

    with (
        patch(f"{_MODULE}.require_teacher_account", AsyncMock()) as require,
        patch("app.services.audit_service.get_secure_audit_service") as factory,
    ):
        factory.return_value.record_domain_event = AsyncMock()
        await ScheduleService(uow, optimizer).create_schedule(
            data, creator_id=creator_id, tenant_id=tenant_id
        )

    require.assert_awaited_once_with(uow.session, teacher_id, tenant_id=tenant_id)
    uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        group_id, "Dr. Ada", teacher_id=teacher_id
    )
    factory.return_value.record_domain_event.assert_awaited_once_with(
        uow.session,
        event_type="SCHEDULE_CREATED",
        aggregate_type="schedule",
        aggregate_id=created.id,
        payload=schedule_state(created),
        actor_id=creator_id,
    )


@pytest.mark.asyncio
async def test_moved_lesson_is_checked_and_recorded_with_both_states() -> None:
    group_id, teacher_id, tenant_id, actor_id = (uuid.uuid4() for _ in range(4))
    current = _make_schedule(group_id)
    updated = _make_schedule(group_id, schedule_id=current.id, weekday="friday")
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    data = schemas.ScheduleUpdate(weekday="friday", teacher_id=teacher_id)

    with (
        patch(f"{_MODULE}.require_teacher_account", AsyncMock()) as require,
        patch("app.services.audit_service.get_secure_audit_service") as factory,
    ):
        factory.return_value.record_domain_event = AsyncMock()
        await ScheduleService(uow, optimizer).update_schedule(
            current.id, data, actor_id=actor_id, tenant_id=tenant_id
        )

    require.assert_awaited_once_with(uow.session, teacher_id, tenant_id=tenant_id)
    target, _ = optimizer.detect_conflicts.await_args.args
    assert (target.weekday, target.teacher) == ("friday", "Dr. Ada")
    factory.return_value.record_domain_event.assert_awaited_once_with(
        uow.session,
        event_type="SCHEDULE_UPDATED",
        aggregate_type="schedule",
        aggregate_id=current.id,
        payload={
            "schedule_id": str(current.id),
            "previous_state": schedule_state(current),
            "current_state": schedule_state(updated),
        },
        actor_id=actor_id,
    )


@pytest.mark.asyncio
async def test_create_schedule_forwards_teacher_id_to_conflict_lookup() -> None:
    group_id, teacher_id, tenant_id, creator_id = (uuid.uuid4() for _ in range(4))
    created = _make_schedule(group_id)
    uow = _make_uow()
    uow.schedules.create = AsyncMock(return_value=created)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    data = schemas.ScheduleCreate(
        group_id=group_id,
        subject="Physics",
        teacher="Dr. Ada",
        teacher_id=teacher_id,
        weekday="monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
    )

    with (
        patch(f"{_MODULE}.require_teacher_account", AsyncMock()),
        patch("app.services.audit_service.get_secure_audit_service") as factory,
    ):
        factory.return_value.record_domain_event = AsyncMock()
        await ScheduleService(uow, optimizer).create_schedule(
            data, creator_id=creator_id, tenant_id=tenant_id
        )

    uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        group_id, "Dr. Ada", teacher_id=teacher_id
    )


@pytest.mark.asyncio
async def test_update_schedule_omitted_teacher_id_forwards_existing_link() -> None:
    group_id, existing_teacher_id = uuid.uuid4(), uuid.uuid4()
    current = _make_schedule(group_id)
    current.teacher_id = existing_teacher_id
    updated = _make_schedule(group_id, schedule_id=current.id, room="202")
    updated.teacher_id = existing_teacher_id
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    data = schemas.ScheduleUpdate(room="202")

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = AsyncMock()
        await ScheduleService(uow, optimizer).update_schedule(current.id, data)

    uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        group_id, "Dr. Ada", teacher_id=existing_teacher_id
    )


@pytest.mark.asyncio
async def test_update_schedule_explicit_null_teacher_id_clears_link_in_conflict_lookup() -> (
    None
):
    group_id, existing_teacher_id = uuid.uuid4(), uuid.uuid4()
    current = _make_schedule(group_id)
    current.teacher_id = existing_teacher_id
    updated = _make_schedule(group_id, schedule_id=current.id)
    uow = _make_uow()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=current)
    uow.schedules.update = AsyncMock(return_value=updated)
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])
    data = schemas.ScheduleUpdate(teacher_id=None)

    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = AsyncMock()
        await ScheduleService(uow, optimizer).update_schedule(current.id, data)

    uow.schedules.get_conflict_candidates.assert_awaited_once_with(group_id, "Dr. Ada")
