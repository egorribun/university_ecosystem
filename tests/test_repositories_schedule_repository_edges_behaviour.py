"""Behavioural coverage for ScheduleRepository.get_by_group against a real session."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, time, timedelta

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
from app.repositories.schedule_repository import ScheduleRepository
from app.schemas.dtos import ScheduleDTO


def _as_utc(value: datetime | time) -> datetime:
    assert isinstance(value, datetime)
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


@pytest.mark.asyncio
async def test_get_by_group_orders_by_weekday_then_start_time_and_isolates_group(
    db_session: AsyncSession,
) -> None:
    target_group = models.Group(name="Physics Cohort")
    other_group = models.Group(name="Literature Cohort")
    db_session.add_all([target_group, other_group])
    await db_session.flush()
    target_group_id = target_group.id
    other_group_id = other_group.id

    # Insert one row per flush so insertion order and primary-key order both
    # disagree with ascending (weekday, start_time).
    ordered_inserts = [
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000001"),
            group_id=other_group_id,
            weekday="monday",
            start_time=datetime(2026, 5, 4, 7, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 4, 8, 0, tzinfo=UTC),
            subject="Other Group Early",
            teacher="Prof. Adams",
            room="D-101",
            parity="both",
            lesson_type="lecture",
        ),
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000002"),
            group_id=target_group_id,
            weekday="tuesday",
            start_time=datetime(2026, 5, 5, 16, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 5, 17, 30, tzinfo=UTC),
            subject="Chemistry Lab",
            teacher="Dr. Patel",
            room="C-202",
            parity="even",
            lesson_type="lab",
        ),
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000003"),
            group_id=target_group_id,
            weekday="tuesday",
            start_time=datetime(2026, 5, 5, 8, 30, tzinfo=UTC),
            end_time=datetime(2026, 5, 5, 10, 0, tzinfo=UTC),
            subject="Linear Algebra",
            teacher=None,
            room=None,
            parity="odd",
            lesson_type=None,
        ),
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000004"),
            group_id=target_group_id,
            weekday="monday",
            start_time=datetime(2026, 5, 4, 14, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 4, 15, 0, tzinfo=UTC),
            subject="History",
            teacher="Prof. Novak",
            room="B-105",
            parity="both",
            lesson_type="lecture",
        ),
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000005"),
            group_id=target_group_id,
            weekday="monday",
            start_time=datetime(2026, 5, 4, 11, 30, tzinfo=UTC),
            end_time=datetime(2026, 5, 4, 12, 30, tzinfo=UTC),
            subject="Physics",
            teacher="Dr. Kim",
            room="A-201",
            parity="odd",
            lesson_type="seminar",
        ),
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000006"),
            group_id=target_group_id,
            weekday="monday",
            start_time=datetime(2026, 5, 4, 9, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 4, 13, 0, tzinfo=UTC),
            subject="Calculus",
            teacher="Prof. Reed",
            room="A-101",
            parity="both",
            lesson_type="lecture",
        ),
    ]
    for item in ordered_inserts:
        db_session.add(item)
        await db_session.flush()
    # Refresh planner statistics so index selection cannot hide missing
    # secondary ordering.
    await db_session.execute(text("ANALYZE schedule"))
    db_session.expire_all()

    rows = await ScheduleRepository(db_session).get_by_group(target_group_id)

    assert [type(row) for row in rows] == [
        ScheduleDTO,
        ScheduleDTO,
        ScheduleDTO,
        ScheduleDTO,
        ScheduleDTO,
    ]
    assert [
        (
            row.id,
            row.group_id,
            row.weekday,
            row.subject,
            row.teacher,
            row.room,
            row.parity,
            row.lesson_type,
        )
        for row in rows
    ] == [
        (
            uuid.UUID("01960000-0000-7000-8000-000000000006"),
            target_group_id,
            "monday",
            "Calculus",
            "Prof. Reed",
            "A-101",
            "both",
            "lecture",
        ),
        (
            uuid.UUID("01960000-0000-7000-8000-000000000005"),
            target_group_id,
            "monday",
            "Physics",
            "Dr. Kim",
            "A-201",
            "odd",
            "seminar",
        ),
        (
            uuid.UUID("01960000-0000-7000-8000-000000000004"),
            target_group_id,
            "monday",
            "History",
            "Prof. Novak",
            "B-105",
            "both",
            "lecture",
        ),
        (
            uuid.UUID("01960000-0000-7000-8000-000000000003"),
            target_group_id,
            "tuesday",
            "Linear Algebra",
            None,
            None,
            "odd",
            None,
        ),
        (
            uuid.UUID("01960000-0000-7000-8000-000000000002"),
            target_group_id,
            "tuesday",
            "Chemistry Lab",
            "Dr. Patel",
            "C-202",
            "even",
            "lab",
        ),
    ]
    assert [(_as_utc(row.start_time), _as_utc(row.end_time)) for row in rows] == [
        (
            datetime(2026, 5, 4, 9, 0, tzinfo=UTC),
            datetime(2026, 5, 4, 13, 0, tzinfo=UTC),
        ),
        (
            datetime(2026, 5, 4, 11, 30, tzinfo=UTC),
            datetime(2026, 5, 4, 12, 30, tzinfo=UTC),
        ),
        (
            datetime(2026, 5, 4, 14, 0, tzinfo=UTC),
            datetime(2026, 5, 4, 15, 0, tzinfo=UTC),
        ),
        (
            datetime(2026, 5, 5, 8, 30, tzinfo=UTC),
            datetime(2026, 5, 5, 10, 0, tzinfo=UTC),
        ),
        (
            datetime(2026, 5, 5, 16, 0, tzinfo=UTC),
            datetime(2026, 5, 5, 17, 30, tzinfo=UTC),
        ),
    ]
    assert [(row.teacher_id, row.creator_id, row.created_at) for row in rows] == [
        (None, None, None)
    ] * 5


@pytest.mark.asyncio
async def test_get_by_group_orders_by_start_time_when_pk_matches_start_time(
    db_session: AsyncSession,
) -> None:
    group = models.Group(name="Math Cohort")
    db_session.add(group)
    await db_session.flush()
    group_id = group.id

    # Later start_time rows carry larger primary keys yet are inserted first.
    ordered_inserts = [
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000020"),
            group_id=group_id,
            weekday="wednesday",
            start_time=datetime(2026, 5, 6, 15, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 6, 16, 30, tzinfo=UTC),
            subject="Evening Seminar",
            teacher="Prof. Hale",
            room="M-302",
        ),
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000010"),
            group_id=group_id,
            weekday="wednesday",
            start_time=datetime(2026, 5, 6, 8, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 6, 9, 30, tzinfo=UTC),
            subject="Morning Lecture",
            teacher="Prof. Hale",
            room="M-101",
        ),
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000022"),
            group_id=group_id,
            weekday="monday",
            start_time=datetime(2026, 5, 4, 13, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 4, 14, 0, tzinfo=UTC),
            subject="Afternoon Workshop",
            teacher="Dr. Lin",
            room="M-205",
        ),
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000012"),
            group_id=group_id,
            weekday="monday",
            start_time=datetime(2026, 5, 4, 10, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 4, 11, 0, tzinfo=UTC),
            subject="Midmorning Lab",
            teacher="Dr. Lin",
            room="M-104",
        ),
    ]
    for item in ordered_inserts:
        db_session.add(item)
        await db_session.flush()
    db_session.expire_all()

    rows = await ScheduleRepository(db_session).get_by_group(group_id)

    assert [(row.id, row.weekday, row.subject) for row in rows] == [
        (
            uuid.UUID("01960000-0000-7000-8000-000000000012"),
            "monday",
            "Midmorning Lab",
        ),
        (
            uuid.UUID("01960000-0000-7000-8000-000000000022"),
            "monday",
            "Afternoon Workshop",
        ),
        (
            uuid.UUID("01960000-0000-7000-8000-000000000010"),
            "wednesday",
            "Morning Lecture",
        ),
        (
            uuid.UUID("01960000-0000-7000-8000-000000000020"),
            "wednesday",
            "Evening Seminar",
        ),
    ]
    assert [_as_utc(row.start_time) for row in rows] == [
        datetime(2026, 5, 4, 10, 0, tzinfo=UTC),
        datetime(2026, 5, 4, 13, 0, tzinfo=UTC),
        datetime(2026, 5, 6, 8, 0, tzinfo=UTC),
        datetime(2026, 5, 6, 15, 0, tzinfo=UTC),
    ]


@pytest.mark.asyncio
async def test_get_by_group_returns_empty_for_empty_and_unknown_groups(
    db_session: AsyncSession,
) -> None:
    empty_group = models.Group(name="Empty Cohort")
    populated_group = models.Group(name="Populated Cohort")
    db_session.add_all([empty_group, populated_group])
    await db_session.flush()
    empty_group_id = empty_group.id
    populated_group_id = populated_group.id

    db_session.add(
        models.Schedule(
            id=uuid.UUID("01960000-0000-7000-8000-000000000030"),
            group_id=populated_group_id,
            weekday="friday",
            start_time=datetime(2026, 5, 8, 9, 0, tzinfo=UTC),
            end_time=datetime(2026, 5, 8, 10, 30, tzinfo=UTC),
            subject="Biology",
            teacher="Dr. Gomez",
            room="B-101",
        )
    )
    await db_session.flush()
    db_session.expire_all()

    repo = ScheduleRepository(db_session)
    assert list(await repo.get_by_group(empty_group_id)) == []
    assert (
        list(await repo.get_by_group(uuid.UUID("01960000-0000-7000-8000-000000009999")))
        == []
    )


@pytest.mark.asyncio
async def test_get_by_group_caps_results_at_five_hundred_items(
    db_session: AsyncSession,
) -> None:
    group = models.Group(name="Large Cohort")
    db_session.add(group)
    await db_session.flush()
    group_id = group.id

    base_time = datetime(2026, 5, 4, 0, 0, tzinfo=UTC)
    items: list[models.Schedule] = []
    for position in range(501):
        slot_index = 500 - position
        start = base_time + timedelta(minutes=slot_index)
        items.append(
            models.Schedule(
                id=uuid.UUID(f"01960000-0000-7000-8000-00000001{position + 1:04d}"),
                group_id=group_id,
                weekday="monday",
                start_time=start,
                end_time=start + timedelta(minutes=30),
                subject=f"Slot {slot_index:03d}",
                teacher="Dr. Park",
                room="R-100",
            )
        )
    db_session.add_all(items)
    await db_session.flush()
    db_session.expire_all()

    rows = await ScheduleRepository(db_session).get_by_group(group_id)

    assert len(rows) == 500
    assert rows[0].subject == "Slot 000"
    assert rows[1].subject == "Slot 001"
    assert rows[-1].subject == "Slot 499"
    assert "Slot 500" not in {row.subject for row in rows}
    assert _as_utc(rows[0].start_time) == datetime(2026, 5, 4, 0, 0, tzinfo=UTC)
    assert _as_utc(rows[-1].start_time) == datetime(2026, 5, 4, 8, 19, tzinfo=UTC)
