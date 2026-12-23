"""The state of a lesson as its domain events record it."""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import date, time
from typing import TYPE_CHECKING, Any

from app.services.audit_service import get_secure_audit_service

if TYPE_CHECKING:
    from app.core.protocols import AsyncDatabaseSession


def _json_value(value: Any) -> Any:
    """Serialize temporal values: outbox payloads are hashed with plain JSON."""
    if isinstance(value, date | time):
        return value.isoformat()
    return value


def schedule_state(schedule: Any) -> dict[str, Any]:
    """JSON-safe snapshot of the schedule fields recorded in domain events."""
    return {
        "group_id": str(schedule.group_id),
        "subject": schedule.subject,
        "teacher": schedule.teacher,
        "teacher_id": str(schedule.teacher_id) if schedule.teacher_id else None,
        "room": schedule.room,
        "weekday": _json_value(schedule.weekday),
        "start_time": _json_value(schedule.start_time),
        "end_time": _json_value(schedule.end_time),
        "parity": schedule.parity,
        "lesson_type": schedule.lesson_type,
    }


async def record_link_changes(
    session: AsyncDatabaseSession,
    lessons: Iterable[Any],
    *,
    previous_teacher_id: uuid.UUID | None,
    actor_id: uuid.UUID | None,
) -> None:
    """Record, for lessons a set-based update has just relinked, what an edit records.

    ``lessons`` are the rows as they are now; only their account has changed.
    """
    previous = str(previous_teacher_id) if previous_teacher_id else None
    changes = []
    for lesson in lessons:
        state = schedule_state(lesson)
        changes.append(
            (
                lesson.id,
                {
                    "schedule_id": str(lesson.id),
                    "previous_state": {**state, "teacher_id": previous},
                    "current_state": state,
                },
            )
        )
    await get_secure_audit_service().record_domain_events(
        session,
        event_type="SCHEDULE_UPDATED",
        aggregate_type="schedule",
        events=changes,
        actor_id=actor_id,
    )
