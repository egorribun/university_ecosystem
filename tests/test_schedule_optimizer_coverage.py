import uuid
from datetime import UTC, datetime, time
from unittest.mock import patch

import pytest

from app.services.schedule_optimizer import (
    ScheduleItemInternal,
    ScheduleOptimizerService,
)


@pytest.fixture
def optimizer_service():
    return ScheduleOptimizerService()


@pytest.fixture
def sample_item():
    return ScheduleItemInternal(
        id=1,
        weekday="Monday",
        start_time=datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 10, 30, tzinfo=UTC),
        parity="both",
        room="101A",
        teacher="Dr. Smith",
    )


@pytest.mark.timeout(5)
def test_unique_id_allocator_keeps_surrogate_mapping(optimizer_service) -> None:
    item = ScheduleItemInternal(
        id=uuid.UUID("018f0000-0000-7000-8000-000000000001"),
        weekday="Monday",
        start_time=datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        parity="both",
    )

    rust_items, rust_id_map = optimizer_service._to_rust_items_with_unique_ids([item])

    assert [rust_item.id for rust_item in rust_items] == [2_147_483_647]
    assert rust_id_map == {2_147_483_647: item}


@pytest.mark.asyncio
@pytest.mark.integration
async def test_detect_conflicts_success(optimizer_service, sample_item):
    # Same weekday, overlapping time, same parity = conflict
    target = ScheduleItemInternal(
        id=2,
        weekday="Monday",
        start_time=datetime(2026, 1, 1, 9, 30, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 11, 00, tzinfo=UTC),
        parity="both",
    )
    conflicts = await optimizer_service.detect_conflicts(target, [sample_item])

    assert len(conflicts) == 1
    assert conflicts[0].weekday == sample_item.weekday
    assert conflicts[0].id == 1
    assert conflicts[0].room == "101A"


@pytest.mark.asyncio
@pytest.mark.integration
async def test_detect_conflicts_no_match(optimizer_service, sample_item):
    # Different weekday = no conflict
    target = ScheduleItemInternal(
        id=3,
        weekday="Tuesday",
        start_time=datetime(2026, 1, 1, 9, 30, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 11, 00, tzinfo=UTC),
        parity="both",
    )
    conflicts = await optimizer_service.detect_conflicts(target, [sample_item])
    assert len(conflicts) == 0


@pytest.mark.asyncio
@pytest.mark.timeout(5)
@pytest.mark.integration
async def test_uuidv7_prefix_collisions_preserve_both_items(
    optimizer_service,
) -> None:
    """UUIDv7 values sharing a timestamp prefix must not overwrite metadata."""
    first = ScheduleItemInternal(
        id=uuid.UUID("018f0000-0000-7000-8000-000000000001"),
        weekday="Monday",
        start_time=datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        parity="both",
        room="101A",
    )
    second = first.model_copy(
        update={
            "id": uuid.UUID("018f0000-0000-7000-8000-000000000002"),
            "room": "102B",
        }
    )

    conflicts = await optimizer_service.detect_conflicts(first, [second])

    assert [(item.id, item.room) for item in conflicts] == [(second.id, "102B")]

    rust_items, _ = optimizer_service._to_rust_items_with_unique_ids([first, second])
    assert [item.id for item in rust_items] == [2_147_483_647, 2_147_483_646]

    integer_item = first.model_copy(update={"id": 42})
    _, rust_id_map = optimizer_service._to_rust_items_with_unique_ids([integer_item])
    assert rust_id_map[42] is integer_item

    max_id = 2_147_483_647
    occupied_a = first.model_copy(update={"id": max_id})
    occupied_b = second.model_copy(update={"id": max_id - 1})
    occupied_c = first.model_copy(update={"id": max_id - 2})
    uuid_a = first.model_copy(
        update={"id": uuid.UUID("018f0000-0000-7000-8000-000000000003")}
    )
    uuid_b = second.model_copy(
        update={"id": uuid.UUID("018f0000-0000-7000-8000-000000000004")}
    )
    rust_items, _ = optimizer_service._to_rust_items_with_unique_ids(
        [occupied_a, occupied_b, occupied_c, uuid_a, uuid_b]
    )
    assert [item.id for item in rust_items] == [
        max_id,
        max_id - 1,
        max_id - 2,
        max_id - 3,
        max_id - 4,
    ]


@pytest.mark.asyncio
@pytest.mark.integration
async def test_detect_conflicts_restores_teacher_metadata(optimizer_service) -> None:
    target = ScheduleItemInternal(
        id=1,
        weekday="Monday",
        start_time=datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        parity="both",
    )
    existing = target.model_copy(
        update={"id": 2, "room": "101A", "teacher": "Dr. Smith"}
    )

    conflicts = await optimizer_service.detect_conflicts(target, [existing])

    assert len(conflicts) == 1
    assert conflicts[0].id == existing.id
    assert conflicts[0].room == existing.room
    assert conflicts[0].teacher == existing.teacher


@pytest.mark.asyncio
async def test_time_objects_conversion(optimizer_service) -> None:
    # Verify st/et of type time mapping branch
    item = ScheduleItemInternal(
        id=1,
        weekday="Monday",
        start_time=time(9, 30),
        end_time=time(11, 0),
        parity="both",
    )
    rust_item = optimizer_service._to_rust_item(item)
    expected_st = int(
        datetime.combine(
            datetime(1970, 1, 1).date(), time(9, 30), tzinfo=UTC
        ).timestamp()
    )
    expected_et = int(
        datetime.combine(
            datetime(1970, 1, 1).date(), time(11, 0), tzinfo=UTC
        ).timestamp()
    )
    assert rust_item.start_time == expected_st
    assert rust_item.end_time == expected_et


@pytest.mark.asyncio
async def test_detect_conflicts_exception_handling(
    optimizer_service, sample_item
) -> None:
    with patch("rust_ext.detect_conflicts", side_effect=RuntimeError("FFI failed")):
        with pytest.raises(
            RuntimeError, match="Schedule conflict detection unavailable"
        ):
            await optimizer_service.detect_conflicts(sample_item, [sample_item])


@pytest.mark.asyncio
async def test_to_rust_item_other_id_type(optimizer_service) -> None:
    item = ScheduleItemInternal(
        id=None,
        weekday="Monday",
        start_time=datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        parity="both",
    )
    rust_item = optimizer_service._to_rust_item(item)
    assert rust_item.id is None


def test_optimizer_matches_repository_utc_normalization(optimizer_service):
    from datetime import timedelta, timezone

    item = ScheduleItemInternal(
        weekday="Monday",
        start_time=datetime(2026, 9, 28, 9, tzinfo=timezone(timedelta(hours=3))),
        end_time=datetime(2026, 9, 28, 10, tzinfo=timezone(timedelta(hours=3))),
        parity="both",
    )
    native = optimizer_service._to_rust_item(item)
    assert native.start_time % 86400 == 6 * 3600
    assert native.end_time % 86400 == 7 * 3600


@pytest.mark.asyncio
async def test_offset_schedule_persistence_cannot_hide_duplicate_conflicts(
    db_session, optimizer_service
):
    from datetime import timedelta, timezone

    from app import models
    from app.repositories.schedule_repository import ScheduleRepository
    from app.schemas.schedule import ScheduleCreate

    group = models.Group(name="Offset normalization regression")
    db_session.add(group)
    await db_session.flush()
    # The schema refuses an offset; storage and the optimizer must still agree on one.
    submitted = ScheduleCreate.model_construct(
        group_id=group.id,
        subject="Time boundaries",
        weekday="monday",
        start_time=datetime(2026, 9, 28, 9, tzinfo=timezone(timedelta(hours=3))),
        end_time=datetime(2026, 9, 28, 10, tzinfo=timezone(timedelta(hours=3))),
    )
    repository = ScheduleRepository(db_session)
    created = await repository.create(submitted)
    await db_session.commit()
    stored = await repository.get(created.id)
    assert stored is not None
    target = ScheduleItemInternal.model_validate(submitted.model_dump())
    existing = ScheduleItemInternal.model_validate(stored.model_dump())
    conflicts = await optimizer_service.detect_conflicts(target, [existing])
    assert len(conflicts) == 1
    assert conflicts[0].id == created.id
