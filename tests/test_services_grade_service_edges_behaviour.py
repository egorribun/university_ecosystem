"""Edge behaviour and notification contract for ``app.services.grade_service``."""

from __future__ import annotations

import uuid
from collections.abc import Generator
from typing import Protocol

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.database import async_session
from app.core.events import NotificationsRequested
from app.models.domain_events import StoredEvent
from app.models.grade import Grade
from app.models.notifications import Notification, NotificationDelivery
from app.models.users import User
from app.services import grade_service
from app.services.grade_service import (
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


@pytest.fixture
def push_configured(monkeypatch: pytest.MonkeyPatch) -> Generator[None]:
    """A push request is queued only while the Web Push keys are set."""
    cached = ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY")
    for name in cached:
        settings.__dict__.pop(name, None)
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    yield
    for name in cached:
        settings.__dict__.pop(name, None)


@pytest.mark.asyncio
@pytest.mark.usefixtures("push_configured")
async def test_assign_grade_sends_localized_notification_contract_and_keeps_tx_open(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    student = await user_factory(is_active=True)
    recorded_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []
    original_notify = grade_service.create_notifications_for_users

    async def record_notification(*args: object, **kwargs: object) -> int:
        recorded_calls.append((args, dict(kwargs)))
        return await original_notify(*args, **kwargs)

    monkeypatch.setattr(
        grade_service, "create_notifications_for_users", record_notification
    )

    grade = await GradeService(db_session).assign_grade(
        student_id=student.id,
        subject="Physics",
        score=4.5,
    )

    assert grade.student_id == student.id
    assert grade.subject == "Physics"
    assert grade.score == 4.5
    assert grade.assessment_type == "exam"
    assert grade.assigned_by is None

    assert len(recorded_calls) == 1
    call_args, call_kwargs = recorded_calls[0]
    assert len(call_args) == 1
    assert call_args[0] is db_session
    assert call_kwargs == {
        "title": "Новая оценка: Physics",
        "body": "4.5",
        "title_translations": {
            "ru": "Новая оценка: Physics",
            "en": "New grade: Physics",
        },
        "body_translations": {
            "ru": "4.5",
            "en": "4.5",
        },
        "type": "grade",
        "user_ids": [student.id],
        "push_via_outbox_only": True,
    }

    async with async_session() as observer:
        assert await observer.get(Grade, grade.id) is None

    await db_session.commit()

    stored_grade = await db_session.get(Grade, grade.id)
    assert stored_grade is not None
    assert stored_grade.subject == "Physics"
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
    assert audit_event.payload == {
        "student_id": str(student.id),
        "subject": "Physics",
        "score": 4.5,
        "assessment_type": "exam",
        "assigned_by": None,
    }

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
@pytest.mark.parametrize(
    (
        "subject",
        "score",
        "assessment_type",
        "expected_body",
        "expected_raw_ru",
        "expected_raw_en",
        "expected_stored_ru",
        "expected_stored_en",
    ),
    [
        (
            "Biology ",
            0.0,
            "lab",
            "0",
            "Новая оценка: Biology ",
            "New grade: Biology ",
            "Новая оценка: Biology",
            "New grade: Biology",
        ),
        (
            "Физика",
            5.0,
            "quiz",
            "5",
            "Новая оценка: Физика",
            "New grade: Физика",
            "Новая оценка: Физика",
            "New grade: Физика",
        ),
    ],
)
async def test_assign_grade_formats_boundary_scores_and_unicode_subjects(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
    subject: str,
    score: float,
    assessment_type: str,
    expected_body: str,
    expected_raw_ru: str,
    expected_raw_en: str,
    expected_stored_ru: str,
    expected_stored_en: str,
) -> None:
    student = await user_factory(is_active=True)
    teacher = await user_factory(role="teacher", is_active=True)
    recorded_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []
    original_notify = grade_service.create_notifications_for_users

    async def record_notification(*args: object, **kwargs: object) -> int:
        recorded_calls.append((args, dict(kwargs)))
        return await original_notify(*args, **kwargs)

    monkeypatch.setattr(
        grade_service, "create_notifications_for_users", record_notification
    )

    grade = await GradeService(db_session).assign_grade(
        student_id=student.id,
        subject=subject,
        score=score,
        assessment_type=assessment_type,
        assigned_by=teacher.id,
    )
    await db_session.commit()

    assert len(recorded_calls) == 1
    call_args, call_kwargs = recorded_calls[0]
    assert len(call_args) == 1
    assert call_args[0] is db_session
    assert call_kwargs == {
        "title": expected_raw_ru,
        "body": expected_body,
        "title_translations": {
            "ru": expected_raw_ru,
            "en": expected_raw_en,
        },
        "body_translations": {
            "ru": expected_body,
            "en": expected_body,
        },
        "type": "grade",
        "user_ids": [student.id],
        "push_via_outbox_only": True,
    }

    stored_grade = await db_session.get(Grade, grade.id)
    assert stored_grade is not None
    assert stored_grade.subject == subject
    assert stored_grade.score == score
    assert stored_grade.assessment_type == assessment_type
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
    assert audit_event.payload == {
        "student_id": str(student.id),
        "subject": subject,
        "score": score,
        "assessment_type": assessment_type,
        "assigned_by": str(teacher.id),
    }

    notification = (
        await db_session.execute(
            select(Notification).where(
                Notification.user_id == student.id,
                Notification.type == "grade",
            )
        )
    ).scalar_one()
    assert notification.title == expected_stored_ru
    assert notification.title_en == expected_stored_en
    assert notification.body == expected_body
    assert notification.body_en == expected_body


@pytest.mark.asyncio
async def test_assign_grade_rejects_missing_or_inactive_student_without_side_effects(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorded_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []
    original_notify = grade_service.create_notifications_for_users

    async def record_notification(*args: object, **kwargs: object) -> int:
        recorded_calls.append((args, dict(kwargs)))
        return await original_notify(*args, **kwargs)

    monkeypatch.setattr(
        grade_service, "create_notifications_for_users", record_notification
    )

    service = GradeService(db_session)
    missing_id = uuid.uuid4()
    inactive = await user_factory(is_active=False)

    with pytest.raises(GradeStudentNotFoundError) as missing_exc:
        await service.assign_grade(
            student_id=missing_id,
            subject="Math",
            score=4.0,
        )
    assert str(missing_exc.value) == str(missing_id)

    with pytest.raises(GradeStudentNotFoundError) as inactive_exc:
        await service.assign_grade(
            student_id=inactive.id,
            subject="Math",
            score=4.0,
        )
    assert str(inactive_exc.value) == str(inactive.id)

    assert recorded_calls == []
    stored_grades = (
        (
            await db_session.execute(
                select(Grade).where(Grade.student_id.in_([missing_id, inactive.id]))
            )
        )
        .scalars()
        .all()
    )
    assert stored_grades == []


@pytest.mark.asyncio
async def test_get_grade_returns_persisted_row_and_none_when_absent(
    db_session: AsyncSession,
    user_factory: _UserFactory,
) -> None:
    service = GradeService(db_session)
    missing_id = uuid.uuid4()
    assert await service.get_grade(missing_id) is None
    assert await service.get_grade(missing_id, for_update=True) is None

    student = await user_factory(is_active=True)
    teacher = await user_factory(role="teacher", is_active=True)
    grade = Grade(
        student_id=student.id,
        subject="History",
        score=4.0,
        assessment_type="midterm",
        assigned_by=teacher.id,
    )
    db_session.add(grade)
    await db_session.commit()

    found = await service.get_grade(grade.id)
    assert found is not None
    assert found.id == grade.id
    assert found.student_id == student.id
    assert found.subject == "History"
    assert found.score == 4.0
    assert found.assessment_type == "midterm"
    assert found.assigned_by == teacher.id
