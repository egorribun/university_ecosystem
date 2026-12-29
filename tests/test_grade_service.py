"""Behaviour of ``app.services.grade_service``."""

from __future__ import annotations

import uuid
from typing import Protocol
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.events import NotificationsRequested
from app.models.domain_events import StoredEvent
from app.models.grade import Grade
from app.models.notifications import Notification, NotificationDelivery
from app.models.users import User
from app.services import grade_service
from app.services.grade_service import (
    GradeNotFoundError,
    GradeService,
    GradeStudentNotFoundError,
)


class _UserFactory(Protocol):
    async def __call__(
        self,
        *,
        role: str = "student",
        is_active: bool = True,
    ) -> User: ...


@pytest.mark.asyncio
async def test_assign_grade_defaults_audit_and_outbox_notification(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A push request is queued only when Web Push keys exist.
    monkeypatch.setattr(
        "app.services.notifications.delivery._is_push_configured", lambda: True
    )
    student = await user_factory(is_active=True)
    service = GradeService(db_session)

    grade = await service.assign_grade(
        student_id=student.id,
        subject="Physics ",
        score=4.5,
    )
    await db_session.commit()

    stored_grade = await db_session.get(Grade, grade.id)
    assert stored_grade is not None
    assert stored_grade.student_id == student.id
    assert stored_grade.subject == "Physics "
    assert stored_grade.score == 4.5
    assert stored_grade.assessment_type == "exam"
    assert stored_grade.assigned_by is None

    audit_event = (
        await db_session.execute(
            select(StoredEvent).where(
                StoredEvent.aggregate_type == "grade",
                StoredEvent.aggregate_id == str(grade.id),
                StoredEvent.event_type == "GRADE_ASSIGNED",
            )
        )
    ).scalar_one()
    assert audit_event.payload["student_id"] == str(student.id)
    assert audit_event.payload["assessment_type"] == "exam"
    assert "assigned_by" in audit_event.payload
    assert audit_event.payload["assigned_by"] is None

    notification = (
        await db_session.execute(
            select(Notification).where(
                Notification.user_id == student.id,
                Notification.type == "grade",
            )
        )
    ).scalar_one()
    assert notification.title == "Новая оценка: Physics"
    assert notification.title_en == "New grade: Physics"
    assert notification.body == "4.5"
    assert notification.body_en == "4.5"

    outbox_events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.aggregate_type == "NotificationBatch",
                    StoredEvent.event_type == NotificationsRequested.EVENT_TYPE,
                )
            )
        )
        .scalars()
        .all()
    )
    matching_outbox = [
        event
        for event in outbox_events
        if str(notification.id) in event.payload.get("notification_ids", [])
    ]
    assert len(matching_outbox) == 1
    assert "payload_data" in matching_outbox[0].payload
    assert matching_outbox[0].payload["payload_data"] is None

    deliveries = (
        (
            await db_session.execute(
                select(NotificationDelivery).where(
                    NotificationDelivery.notification_id == notification.id
                )
            )
        )
        .scalars()
        .all()
    )
    assert deliveries == []


@pytest.mark.asyncio
async def test_assign_grade_persists_and_audits_non_default_assessment_type(
    db_session: AsyncSession,
    user_factory: _UserFactory,
) -> None:
    student = await user_factory(is_active=True)
    teacher = await user_factory(role="teacher", is_active=True)
    service = GradeService(db_session)

    grade = await service.assign_grade(
        student_id=student.id,
        subject="History",
        score=88.0,
        assessment_type="quiz",
        assigned_by=teacher.id,
    )
    await db_session.commit()

    stored_grade = await db_session.get(Grade, grade.id)
    assert stored_grade is not None
    assert stored_grade.assessment_type == "quiz"
    assert stored_grade.assigned_by == teacher.id

    audit_event = (
        await db_session.execute(
            select(StoredEvent).where(
                StoredEvent.aggregate_type == "grade",
                StoredEvent.aggregate_id == str(grade.id),
                StoredEvent.event_type == "GRADE_ASSIGNED",
            )
        )
    ).scalar_one()
    assert audit_event.payload["student_id"] == str(student.id)
    assert audit_event.payload["assessment_type"] == "quiz"
    assert audit_event.payload["assigned_by"] == str(teacher.id)


@pytest.mark.asyncio
async def test_assign_grade_missing_and_inactive_student_error_messages(
    db_session: AsyncSession,
    user_factory: _UserFactory,
) -> None:
    service = GradeService(db_session)
    missing_id = uuid.uuid4()
    with pytest.raises(GradeStudentNotFoundError) as missing_exc:
        await service.assign_grade(
            student_id=missing_id,
            subject="Math",
            score=4.0,
        )
    assert str(missing_exc.value) == str(missing_id)

    inactive_student = await user_factory(is_active=False)
    with pytest.raises(GradeStudentNotFoundError) as inactive_exc:
        await service.assign_grade(
            student_id=inactive_student.id,
            subject="Math",
            score=4.0,
        )
    assert str(inactive_exc.value) == str(inactive_student.id)


@pytest.mark.asyncio
async def test_modify_grade_missing_error_message(db_session: AsyncSession) -> None:
    service = GradeService(db_session)
    missing_id = uuid.uuid4()
    with pytest.raises(GradeNotFoundError) as exc_info:
        await service.modify_grade(grade_id=missing_id, new_score=4.0)
    assert str(exc_info.value) == str(missing_id)


@pytest.mark.asyncio
async def test_modify_grade_without_actor_audits_full_current_state(
    db_session: AsyncSession,
    user_factory: _UserFactory,
) -> None:
    student = await user_factory(is_active=True)
    grade = Grade(
        student_id=student.id,
        subject="Chemistry",
        score=3.0,
        assessment_type="lab",
    )
    db_session.add(grade)
    await db_session.commit()

    await GradeService(db_session).modify_grade(
        grade_id=grade.id,
        new_score=5.0,
        reason="Recheck",
    )
    await db_session.commit()

    audit_event = (
        await db_session.execute(
            select(StoredEvent).where(
                StoredEvent.aggregate_type == "grade",
                StoredEvent.aggregate_id == str(grade.id),
                StoredEvent.event_type == "GRADE_MODIFIED",
            )
        )
    ).scalar_one()
    assert audit_event.payload["old_score"] == 3.0
    assert audit_event.payload["new_score"] == 5.0
    assert audit_event.payload["reason"] == "Recheck"
    assert "modified_by" in audit_event.payload
    assert audit_event.payload["modified_by"] is None
    assert audit_event.payload["current_state"] == {
        "student_id": str(student.id),
        "subject": "Chemistry",
        "score": 5.0,
        "assessment_type": "lab",
    }


@pytest.mark.asyncio
async def test_invalidate_stats_drops_only_the_grade_figures_of_one_student(
    monkeypatch,
) -> None:
    invalidate = AsyncMock()
    monkeypatch.setattr(
        grade_service.stats_cache, "invalidate_user_stats_cache", invalidate
    )
    student_id = uuid.uuid4()

    await GradeService.invalidate_stats(student_id)

    invalidate.assert_awaited_once_with(user_ids=[student_id], kinds=("grades",))
