"""Observable behaviour of schedule snapshots and teacher-link audit events."""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime, time

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.models.domain_events import StoredEvent
from app.services.audit_service import get_secure_audit_service
from app.services.schedule_snapshot import record_link_changes, schedule_state

GROUP_ONE_ID = uuid.UUID("11111111-1111-4111-8111-111111111111")
GROUP_TWO_ID = uuid.UUID("22222222-2222-4222-8222-222222222222")
LESSON_ONE_ID = uuid.UUID("33333333-3333-4333-8333-333333333333")
LESSON_TWO_ID = uuid.UUID("44444444-4444-4444-8444-444444444444")
OLD_TEACHER_ID = uuid.UUID("55555555-5555-4555-8555-555555555555")
NEW_TEACHER_ID = uuid.UUID("66666666-6666-4666-8666-666666666666")
ACTOR_ID = uuid.UUID("77777777-7777-4777-8777-777777777777")


@dataclass
class _TemporalLesson:
    group_id: uuid.UUID
    subject: str
    teacher: str | None
    teacher_id: uuid.UUID | None
    room: str | None
    weekday: date | int | str
    start_time: time | str | None
    end_time: time | str | None
    parity: str
    lesson_type: str | None


def _build_schedule(
    *,
    lesson_id: uuid.UUID = LESSON_ONE_ID,
    group_id: uuid.UUID = GROUP_ONE_ID,
    subject: str = "Calculus",
    teacher: str | None = "Dr. Euler",
    teacher_id: uuid.UUID | None = NEW_TEACHER_ID,
    room: str | None = "B-204",
    weekday: str = "monday",
    start_time: datetime = datetime(2026, 9, 28, 9, 0, tzinfo=UTC),
    end_time: datetime = datetime(2026, 9, 28, 10, 30, tzinfo=UTC),
    parity: str = "odd",
    lesson_type: str | None = "lecture",
) -> models.Schedule:
    return models.Schedule(
        id=lesson_id,
        group_id=group_id,
        subject=subject,
        teacher=teacher,
        teacher_id=teacher_id,
        room=room,
        weekday=weekday,
        start_time=start_time,
        end_time=end_time,
        parity=parity,
        lesson_type=lesson_type,
    )


async def _load_events(db_session: AsyncSession) -> list[StoredEvent]:
    result = await db_session.execute(
        select(StoredEvent).order_by(
            StoredEvent.aggregate_id, StoredEvent.sequence_number
        )
    )
    return list(result.scalars().all())


def test_schedule_state_serializes_populated_schedule_to_json_safe_dict() -> None:
    lesson = _build_schedule()

    snapshot = schedule_state(lesson)

    assert snapshot == {
        "group_id": "11111111-1111-4111-8111-111111111111",
        "subject": "Calculus",
        "teacher": "Dr. Euler",
        "teacher_id": "66666666-6666-4666-8666-666666666666",
        "room": "B-204",
        "weekday": "monday",
        "start_time": "2026-09-28T09:00:00+00:00",
        "end_time": "2026-09-28T10:30:00+00:00",
        "parity": "odd",
        "lesson_type": "lecture",
    }
    assert json.loads(json.dumps(snapshot)) == snapshot


def test_schedule_state_preserves_none_optional_fields_and_naive_datetimes() -> None:
    lesson = _build_schedule(
        teacher=None,
        teacher_id=None,
        room=None,
        weekday="friday",
        start_time=datetime(2026, 10, 2, 13, 15),
        end_time=datetime(2026, 10, 2, 14, 45),
        parity="both",
        lesson_type=None,
    )

    snapshot = schedule_state(lesson)

    assert snapshot == {
        "group_id": "11111111-1111-4111-8111-111111111111",
        "subject": "Calculus",
        "teacher": None,
        "teacher_id": None,
        "room": None,
        "weekday": "friday",
        "start_time": "2026-10-02T13:15:00",
        "end_time": "2026-10-02T14:45:00",
        "parity": "both",
        "lesson_type": None,
    }


def test_schedule_state_serializes_date_time_and_passthrough_temporal_fields() -> None:
    temporal_lesson = _TemporalLesson(
        group_id=GROUP_ONE_ID,
        subject="Physics",
        teacher="Dr. Curie",
        teacher_id=OLD_TEACHER_ID,
        room="101",
        weekday=date(2026, 9, 28),
        start_time=time(9, 15, 30),
        end_time=time(10, 45, 0),
        parity="even",
        lesson_type="lab",
    )
    passthrough_lesson = _TemporalLesson(
        group_id=GROUP_TWO_ID,
        subject="History",
        teacher="Dr. Herodotus",
        teacher_id=None,
        room="202",
        weekday=1,
        start_time=None,
        end_time="10:45",
        parity="both",
        lesson_type="seminar",
    )

    assert schedule_state(temporal_lesson) == {
        "group_id": "11111111-1111-4111-8111-111111111111",
        "subject": "Physics",
        "teacher": "Dr. Curie",
        "teacher_id": "55555555-5555-4555-8555-555555555555",
        "room": "101",
        "weekday": "2026-09-28",
        "start_time": "09:15:30",
        "end_time": "10:45:00",
        "parity": "even",
        "lesson_type": "lab",
    }
    assert schedule_state(passthrough_lesson) == {
        "group_id": "22222222-2222-4222-8222-222222222222",
        "subject": "History",
        "teacher": "Dr. Herodotus",
        "teacher_id": None,
        "room": "202",
        "weekday": 1,
        "start_time": None,
        "end_time": "10:45",
        "parity": "both",
        "lesson_type": "seminar",
    }


@pytest.mark.asyncio
async def test_record_link_changes_persists_signed_update_events_for_relinked_lessons(
    db_session: AsyncSession,
) -> None:
    lesson_one = _build_schedule(
        lesson_id=LESSON_ONE_ID,
        group_id=GROUP_ONE_ID,
        subject="Calculus",
        teacher="Dr. Euler",
        teacher_id=NEW_TEACHER_ID,
        room="B-204",
        weekday="monday",
        start_time=datetime(2026, 9, 28, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 28, 10, 30, tzinfo=UTC),
        parity="odd",
        lesson_type="lecture",
    )
    lesson_two = _build_schedule(
        lesson_id=LESSON_TWO_ID,
        group_id=GROUP_TWO_ID,
        subject="Linear Algebra",
        teacher="Dr. Noether",
        teacher_id=NEW_TEACHER_ID,
        room="C-305",
        weekday="wednesday",
        start_time=datetime(2026, 9, 30, 11, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 30, 12, 30, tzinfo=UTC),
        parity="even",
        lesson_type="practice",
    )

    await record_link_changes(
        db_session,
        iter([lesson_one, lesson_two]),
        previous_teacher_id=OLD_TEACHER_ID,
        actor_id=ACTOR_ID,
    )

    rows = await _load_events(db_session)
    assert len(rows) == 2

    first, second = rows
    assert first.event_type == "SCHEDULE_UPDATED"
    assert first.aggregate_type == "schedule"
    assert first.aggregate_id == "33333333-3333-4333-8333-333333333333"
    assert first.aggregate_id_uuid == LESSON_ONE_ID
    assert first.sequence_number == 1
    assert first.metadata_ is not None
    assert first.metadata_["actor_id"] == "77777777-7777-4777-8777-777777777777"
    assert first.payload == {
        "schedule_id": "33333333-3333-4333-8333-333333333333",
        "previous_state": {
            "group_id": "11111111-1111-4111-8111-111111111111",
            "subject": "Calculus",
            "teacher": "Dr. Euler",
            "teacher_id": "55555555-5555-4555-8555-555555555555",
            "room": "B-204",
            "weekday": "monday",
            "start_time": "2026-09-28T09:00:00+00:00",
            "end_time": "2026-09-28T10:30:00+00:00",
            "parity": "odd",
            "lesson_type": "lecture",
        },
        "current_state": {
            "group_id": "11111111-1111-4111-8111-111111111111",
            "subject": "Calculus",
            "teacher": "Dr. Euler",
            "teacher_id": "66666666-6666-4666-8666-666666666666",
            "room": "B-204",
            "weekday": "monday",
            "start_time": "2026-09-28T09:00:00+00:00",
            "end_time": "2026-09-28T10:30:00+00:00",
            "parity": "odd",
            "lesson_type": "lecture",
        },
    }

    assert second.event_type == "SCHEDULE_UPDATED"
    assert second.aggregate_type == "schedule"
    assert second.aggregate_id == "44444444-4444-4444-8444-444444444444"
    assert second.aggregate_id_uuid == LESSON_TWO_ID
    assert second.sequence_number == 1
    assert second.metadata_ is not None
    assert second.metadata_["actor_id"] == "77777777-7777-4777-8777-777777777777"
    assert second.payload == {
        "schedule_id": "44444444-4444-4444-8444-444444444444",
        "previous_state": {
            "group_id": "22222222-2222-4222-8222-222222222222",
            "subject": "Linear Algebra",
            "teacher": "Dr. Noether",
            "teacher_id": "55555555-5555-4555-8555-555555555555",
            "room": "C-305",
            "weekday": "wednesday",
            "start_time": "2026-09-30T11:00:00+00:00",
            "end_time": "2026-09-30T12:30:00+00:00",
            "parity": "even",
            "lesson_type": "practice",
        },
        "current_state": {
            "group_id": "22222222-2222-4222-8222-222222222222",
            "subject": "Linear Algebra",
            "teacher": "Dr. Noether",
            "teacher_id": "66666666-6666-4666-8666-666666666666",
            "room": "C-305",
            "weekday": "wednesday",
            "start_time": "2026-09-30T11:00:00+00:00",
            "end_time": "2026-09-30T12:30:00+00:00",
            "parity": "even",
            "lesson_type": "practice",
        },
    }

    report = await get_secure_audit_service().verify_chains(
        db_session, aggregate_type="schedule"
    )
    assert report.is_valid is True
    assert report.chain_failures == ()
    assert report.head_problems == ()


@pytest.mark.asyncio
async def test_record_link_changes_records_initial_link_and_unlink_transitions(
    db_session: AsyncSession,
) -> None:
    lesson = _build_schedule(teacher_id=NEW_TEACHER_ID)

    await record_link_changes(
        db_session,
        [lesson],
        previous_teacher_id=None,
        actor_id=ACTOR_ID,
    )
    lesson.teacher_id = None
    await record_link_changes(
        db_session,
        [lesson],
        previous_teacher_id=NEW_TEACHER_ID,
        actor_id=None,
    )

    rows = await _load_events(db_session)
    assert [row.sequence_number for row in rows] == [1, 2]

    linked_event, unlinked_event = rows
    assert linked_event.aggregate_type == "schedule"
    assert linked_event.metadata_ is not None
    assert linked_event.metadata_["actor_id"] == "77777777-7777-4777-8777-777777777777"
    assert linked_event.payload["previous_state"]["teacher_id"] is None
    assert (
        linked_event.payload["current_state"]["teacher_id"]
        == "66666666-6666-4666-8666-666666666666"
    )

    assert unlinked_event.aggregate_type == "schedule"
    assert unlinked_event.prev_hash == linked_event.hash
    assert unlinked_event.metadata_ is not None
    assert unlinked_event.metadata_["actor_id"] is None
    assert (
        unlinked_event.payload["previous_state"]["teacher_id"]
        == "66666666-6666-4666-8666-666666666666"
    )
    assert unlinked_event.payload["current_state"]["teacher_id"] is None

    report = await get_secure_audit_service().verify_chains(
        db_session, aggregate_type="schedule", aggregate_id=LESSON_ONE_ID
    )
    assert report.is_valid is True
    assert report.chain_failures == ()
    assert report.head_problems == ()


@pytest.mark.asyncio
async def test_record_link_changes_writes_no_events_for_empty_iterable(
    db_session: AsyncSession,
) -> None:
    await record_link_changes(
        db_session,
        [],
        previous_teacher_id=OLD_TEACHER_ID,
        actor_id=ACTOR_ID,
    )

    assert await _load_events(db_session) == []
