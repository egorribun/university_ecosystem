import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select

from app.models.domain_events import StoredEvent
from app.services.audit_service import get_secure_audit_service
from app.services.grade_service import GradeService

pytestmark = pytest.mark.asyncio(loop_scope="session")


async def test_record_domain_event_hmac_chain(db_session):
    audit_service = get_secure_audit_service()
    agg_id = uuid.uuid4()

    t0 = datetime.now(UTC) - timedelta(minutes=10)
    t1 = datetime.now(UTC) - timedelta(minutes=5)
    t2 = datetime.now(UTC)

    # 1. First event (genesis)
    e1 = await audit_service.record_domain_event(
        db_session,
        event_type="SCHEDULE_CREATED",
        aggregate_type="schedule",
        aggregate_id=agg_id,
        payload={"subject": "Math 101", "room": "101"},
        created_at=t0,
    )
    assert e1.prev_hash == "0" * 64
    assert e1.hash is not None
    assert len(e1.hash) == 64

    # 2. Second event
    e2 = await audit_service.record_domain_event(
        db_session,
        event_type="SCHEDULE_UPDATED",
        aggregate_type="schedule",
        aggregate_id=agg_id,
        payload={
            "changes": {"room": {"old": "101", "new": "202"}},
            "current_state": {"subject": "Math 101", "room": "202"},
        },
        created_at=t1,
    )
    assert e2.prev_hash == e1.hash
    assert e2.hash is not None

    # 3. Third event
    e3 = await audit_service.record_domain_event(
        db_session,
        event_type="SCHEDULE_UPDATED",
        aggregate_type="schedule",
        aggregate_id=agg_id,
        payload={
            "changes": {"room": {"old": "202", "new": "303"}},
            "current_state": {"subject": "Math 101", "room": "303"},
        },
        created_at=t2,
    )
    assert e3.prev_hash == e2.hash
    assert e3.hash is not None

    # Verify chain integrity
    report = await audit_service.verify_chains(
        db_session, aggregate_type="schedule", aggregate_id=agg_id
    )
    assert report.is_valid is True
    assert report.chain_failures == ()
    assert report.head_problems == ()


async def test_verify_chain_integrity_tamper_detection(db_session):
    audit_service = get_secure_audit_service()
    agg_id = uuid.uuid4()

    _ = await audit_service.record_domain_event(
        db_session,
        event_type="GRADE_ASSIGNED",
        aggregate_type="grade",
        aggregate_id=agg_id,
        payload={"student_id": str(uuid.uuid4()), "score": 85.0},
    )

    e2 = await audit_service.record_domain_event(
        db_session,
        event_type="GRADE_MODIFIED",
        aggregate_type="grade",
        aggregate_id=agg_id,
        payload={"old_score": 85.0, "new_score": 95.0},
    )

    # Initial integrity check passes
    report = await audit_service.verify_chains(
        db_session, aggregate_type="grade", aggregate_id=agg_id
    )
    assert report.is_valid is True

    # Tamper with e2 payload directly
    e2.payload = {"old_score": 85.0, "new_score": 100.0}
    await db_session.flush()

    report = await audit_service.verify_chains(
        db_session, aggregate_type="grade", aggregate_id=agg_id
    )
    assert report.is_valid is False
    assert len(report.chain_failures) == 1
    failed_id, err_msg = report.chain_failures[0]
    assert failed_id == str(e2.id)
    assert err_msg is not None and "tampering detected" in err_msg


async def test_grade_service_domain_events(db_session, user_factory):
    student = await user_factory(role="student", email="student-grade@example.com")
    teacher = await user_factory(role="teacher", email="teacher-grade@example.com")

    grade_service = GradeService(db_session)

    # Assign grade
    grade = await grade_service.assign_grade(
        student_id=student.id,
        subject="Physics",
        score=90.0,
        assessment_type="exam",
        assigned_by=teacher.id,
    )
    await db_session.commit()

    # Verify GRADE_ASSIGNED event
    stmt1 = select(StoredEvent).where(
        StoredEvent.aggregate_type == "grade",
        StoredEvent.aggregate_id == str(grade.id),
        StoredEvent.event_type == "GRADE_ASSIGNED",
    )
    res1 = await db_session.execute(stmt1)
    ev1 = res1.scalars().first()
    assert ev1 is not None
    assert ev1.payload["score"] == 90.0
    assert ev1.payload["subject"] == "Physics"
    assert ev1.payload["assigned_by"] == str(teacher.id)
    assert ev1.metadata_["actor_id"] == str(teacher.id)

    # Modify grade
    await grade_service.modify_grade(
        grade_id=grade.id,
        new_score=95.0,
        reason="Extra credit",
        modified_by=teacher.id,
    )
    await db_session.commit()

    # Verify GRADE_MODIFIED event
    stmt2 = select(StoredEvent).where(
        StoredEvent.aggregate_type == "grade",
        StoredEvent.aggregate_id == str(grade.id),
        StoredEvent.event_type == "GRADE_MODIFIED",
    )
    res2 = await db_session.execute(stmt2)
    ev2 = res2.scalars().first()
    assert ev2 is not None
    assert ev2.payload["old_score"] == 90.0
    assert ev2.payload["new_score"] == 95.0
    assert ev2.payload["modified_by"] == str(teacher.id)
    assert ev2.metadata_["actor_id"] == str(teacher.id)


async def test_interleaved_multi_aggregate_events_integrity(db_session):
    """Test interleaved event emissions across multiple aggregates do not cause false-positive chain discontinuities."""
    audit_service = get_secure_audit_service()
    agg_id_a = uuid.uuid4()
    agg_id_b = uuid.uuid4()

    t0 = datetime.now(UTC) - timedelta(minutes=15)
    t1 = datetime.now(UTC) - timedelta(minutes=10)
    t2 = datetime.now(UTC) - timedelta(minutes=5)

    # 1. Schedule A Event 1
    e_a1 = await audit_service.record_domain_event(
        db_session,
        event_type="SCHEDULE_CREATED",
        aggregate_type="schedule",
        aggregate_id=agg_id_a,
        payload={"subject": "Math 101", "room": "101"},
        created_at=t0,
    )
    assert e_a1.prev_hash == "0" * 64

    # 2. Grade B Event 1 (Interleaved between Schedule A events)
    e_b1 = await audit_service.record_domain_event(
        db_session,
        event_type="GRADE_ASSIGNED",
        aggregate_type="grade",
        aggregate_id=agg_id_b,
        payload={"score": 85.0},
        created_at=t1,
    )
    assert e_b1.prev_hash == "0" * 64

    # 3. Schedule A Event 2
    e_a2 = await audit_service.record_domain_event(
        db_session,
        event_type="SCHEDULE_UPDATED",
        aggregate_type="schedule",
        aggregate_id=agg_id_a,
        payload={"current_state": {"subject": "Math 101", "room": "202"}},
        created_at=t2,
    )
    # Schedule A event 2 must link to Schedule A event 1, NOT Grade B event 1
    assert e_a2.prev_hash == e_a1.hash

    await db_session.commit()

    # Verify per-aggregate chain integrity for Schedule A
    report_a = await audit_service.verify_chains(
        db_session, aggregate_type="schedule", aggregate_id=agg_id_a
    )
    assert report_a.is_valid is True
    assert report_a.chain_failures == ()
    assert report_a.head_problems == ()

    # Verify per-aggregate chain integrity for Grade B
    report_b = await audit_service.verify_chains(
        db_session, aggregate_type="grade", aggregate_id=agg_id_b
    )
    assert report_b.is_valid is True
    assert report_b.chain_failures == ()
    assert report_b.head_problems == ()

    # Verify global chain integrity (unfiltered)
    report_global = await audit_service.verify_chains(db_session)
    assert report_global.is_valid is True
    assert report_global.chain_failures == ()
    assert report_global.head_problems == ()
