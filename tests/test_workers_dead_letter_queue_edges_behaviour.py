"""Behaviour tests for DeadLetterQueue.get_jobs_ready_for_retry."""

from datetime import UTC, datetime

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.dead_letter import DeadLetterJob
from app.workers.dead_letter_queue import DeadLetterQueue


def _make_job(
    *,
    job_type: str,
    job_hash: str,
    status: str,
    next_retry_at: datetime | None,
) -> DeadLetterJob:
    return DeadLetterJob(
        job_type=job_type,
        job_hash=job_hash,
        payload='{"job": "send-email"}',
        error_message="temporary error",
        status=status,
        next_retry_at=next_retry_at,
    )


def _job_summary(job: DeadLetterJob) -> tuple[str, str, str]:
    return (job.job_hash, job.job_type, job.status)


@pytest.mark.asyncio
async def test_get_jobs_ready_for_retry_empty_queue_returns_empty_list(
    db_session: AsyncSession,
) -> None:
    dlq = DeadLetterQueue(db_session)

    ready = await dlq.get_jobs_ready_for_retry()

    assert ready == []


@pytest.mark.asyncio
async def test_get_jobs_ready_for_retry_filters_and_orders_mixed_statuses(
    db_session: AsyncSession,
) -> None:
    # Insert out of next_retry_at order and interleave pending/retrying so
    # neither insertion order nor the (status, next_retry_at) index order
    # matches ascending next_retry_at.
    late_pending = _make_job(
        job_type="email.pending.late",
        job_hash="dlq-ready-pending-late",
        status="pending",
        next_retry_at=datetime(2020, 1, 1, 0, 50, tzinfo=UTC),
    )
    first_pending = _make_job(
        job_type="email.pending.first",
        job_hash="dlq-ready-pending-first",
        status="pending",
        next_retry_at=datetime(2020, 1, 1, 0, 10, tzinfo=UTC),
    )
    second_retrying = _make_job(
        job_type="email.retrying.second",
        job_hash="dlq-ready-retrying-second",
        status="retrying",
        next_retry_at=datetime(2020, 1, 1, 0, 20, tzinfo=UTC),
    )
    third_pending = _make_job(
        job_type="email.pending.third",
        job_hash="dlq-ready-pending-third",
        status="pending",
        next_retry_at=datetime(2020, 1, 1, 0, 30, tzinfo=UTC),
    )
    failed_past = _make_job(
        job_type="email.failed.past",
        job_hash="dlq-skip-failed-past",
        status="failed",
        next_retry_at=datetime(2020, 1, 1, 0, 5, tzinfo=UTC),
    )
    completed_past = _make_job(
        job_type="email.completed.past",
        job_hash="dlq-skip-completed-past",
        status="completed",
        next_retry_at=datetime(2020, 1, 1, 0, 5, tzinfo=UTC),
    )
    future_pending = _make_job(
        job_type="email.pending.future",
        job_hash="dlq-skip-pending-future",
        status="pending",
        next_retry_at=datetime(2099, 1, 1, 0, 10, tzinfo=UTC),
    )
    unscheduled_pending = _make_job(
        job_type="email.pending.unscheduled",
        job_hash="dlq-skip-pending-unscheduled",
        status="pending",
        next_retry_at=None,
    )
    db_session.add_all(
        [
            late_pending,
            first_pending,
            second_retrying,
            third_pending,
            failed_past,
            completed_past,
            future_pending,
            unscheduled_pending,
        ]
    )
    await db_session.flush()

    dlq = DeadLetterQueue(db_session)
    ready = await dlq.get_jobs_ready_for_retry(limit=10)

    assert [_job_summary(job) for job in ready] == [
        ("dlq-ready-pending-first", "email.pending.first", "pending"),
        ("dlq-ready-retrying-second", "email.retrying.second", "retrying"),
        ("dlq-ready-pending-third", "email.pending.third", "pending"),
        ("dlq-ready-pending-late", "email.pending.late", "pending"),
    ]
    assert [job.id for job in ready] == [
        first_pending.id,
        second_retrying.id,
        third_pending.id,
        late_pending.id,
    ]


@pytest.mark.asyncio
async def test_get_jobs_ready_for_retry_respects_limit_after_ordering(
    db_session: AsyncSession,
) -> None:
    late_pending = _make_job(
        job_type="email.pending.late",
        job_hash="dlq-limit-pending-late",
        status="pending",
        next_retry_at=datetime(2020, 1, 1, 0, 50, tzinfo=UTC),
    )
    first_pending = _make_job(
        job_type="email.pending.first",
        job_hash="dlq-limit-pending-first",
        status="pending",
        next_retry_at=datetime(2020, 1, 1, 0, 10, tzinfo=UTC),
    )
    second_retrying = _make_job(
        job_type="email.retrying.second",
        job_hash="dlq-limit-retrying-second",
        status="retrying",
        next_retry_at=datetime(2020, 1, 1, 0, 20, tzinfo=UTC),
    )
    third_pending = _make_job(
        job_type="email.pending.third",
        job_hash="dlq-limit-pending-third",
        status="pending",
        next_retry_at=datetime(2020, 1, 1, 0, 30, tzinfo=UTC),
    )
    db_session.add_all([late_pending, first_pending, second_retrying, third_pending])
    await db_session.flush()

    dlq = DeadLetterQueue(db_session)
    ready_three = await dlq.get_jobs_ready_for_retry(limit=3)
    ready_none = await dlq.get_jobs_ready_for_retry(limit=0)

    assert [_job_summary(job) for job in ready_three] == [
        ("dlq-limit-pending-first", "email.pending.first", "pending"),
        ("dlq-limit-retrying-second", "email.retrying.second", "retrying"),
        ("dlq-limit-pending-third", "email.pending.third", "pending"),
    ]
    assert ready_none == []


@pytest.mark.asyncio
async def test_get_jobs_ready_for_retry_default_limit_returns_earliest_ten(
    db_session: AsyncSession,
) -> None:
    jobs = [
        _make_job(
            job_type="email.batch.12",
            job_hash="dlq-default-12",
            status="retrying",
            next_retry_at=datetime(2020, 1, 1, 0, 12, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.11",
            job_hash="dlq-default-11",
            status="pending",
            next_retry_at=datetime(2020, 1, 1, 0, 11, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.10",
            job_hash="dlq-default-10",
            status="retrying",
            next_retry_at=datetime(2020, 1, 1, 0, 10, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.09",
            job_hash="dlq-default-09",
            status="pending",
            next_retry_at=datetime(2020, 1, 1, 0, 9, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.08",
            job_hash="dlq-default-08",
            status="retrying",
            next_retry_at=datetime(2020, 1, 1, 0, 8, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.07",
            job_hash="dlq-default-07",
            status="pending",
            next_retry_at=datetime(2020, 1, 1, 0, 7, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.06",
            job_hash="dlq-default-06",
            status="retrying",
            next_retry_at=datetime(2020, 1, 1, 0, 6, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.05",
            job_hash="dlq-default-05",
            status="pending",
            next_retry_at=datetime(2020, 1, 1, 0, 5, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.04",
            job_hash="dlq-default-04",
            status="retrying",
            next_retry_at=datetime(2020, 1, 1, 0, 4, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.03",
            job_hash="dlq-default-03",
            status="pending",
            next_retry_at=datetime(2020, 1, 1, 0, 3, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.02",
            job_hash="dlq-default-02",
            status="retrying",
            next_retry_at=datetime(2020, 1, 1, 0, 2, tzinfo=UTC),
        ),
        _make_job(
            job_type="email.batch.01",
            job_hash="dlq-default-01",
            status="pending",
            next_retry_at=datetime(2020, 1, 1, 0, 1, tzinfo=UTC),
        ),
    ]
    db_session.add_all(jobs)
    await db_session.flush()

    dlq = DeadLetterQueue(db_session)
    ready = await dlq.get_jobs_ready_for_retry()

    assert [_job_summary(job) for job in ready] == [
        ("dlq-default-01", "email.batch.01", "pending"),
        ("dlq-default-02", "email.batch.02", "retrying"),
        ("dlq-default-03", "email.batch.03", "pending"),
        ("dlq-default-04", "email.batch.04", "retrying"),
        ("dlq-default-05", "email.batch.05", "pending"),
        ("dlq-default-06", "email.batch.06", "retrying"),
        ("dlq-default-07", "email.batch.07", "pending"),
        ("dlq-default-08", "email.batch.08", "retrying"),
        ("dlq-default-09", "email.batch.09", "pending"),
        ("dlq-default-10", "email.batch.10", "retrying"),
    ]


@pytest.mark.asyncio
async def test_get_jobs_ready_for_retry_filters_by_job_id_and_eligibility(
    db_session: AsyncSession,
) -> None:
    ready_pending = _make_job(
        job_type="email.id.pending",
        job_hash="dlq-id-pending",
        status="pending",
        next_retry_at=datetime(2020, 1, 1, 0, 10, tzinfo=UTC),
    )
    ready_retrying = _make_job(
        job_type="email.id.retrying",
        job_hash="dlq-id-retrying",
        status="retrying",
        next_retry_at=datetime(2020, 1, 1, 0, 20, tzinfo=UTC),
    )
    failed_past = _make_job(
        job_type="email.id.failed",
        job_hash="dlq-id-failed",
        status="failed",
        next_retry_at=datetime(2020, 1, 1, 0, 5, tzinfo=UTC),
    )
    completed_past = _make_job(
        job_type="email.id.completed",
        job_hash="dlq-id-completed",
        status="completed",
        next_retry_at=datetime(2020, 1, 1, 0, 5, tzinfo=UTC),
    )
    future_pending = _make_job(
        job_type="email.id.future",
        job_hash="dlq-id-future",
        status="pending",
        next_retry_at=datetime(2099, 1, 1, 0, 10, tzinfo=UTC),
    )
    unscheduled_pending = _make_job(
        job_type="email.id.unscheduled",
        job_hash="dlq-id-unscheduled",
        status="pending",
        next_retry_at=None,
    )
    all_jobs = [
        ready_pending,
        ready_retrying,
        failed_past,
        completed_past,
        future_pending,
        unscheduled_pending,
    ]
    db_session.add_all(all_jobs)
    await db_session.flush()
    missing_id = max(job.id for job in all_jobs) + 1000

    dlq = DeadLetterQueue(db_session)

    found_pending = await dlq.get_jobs_ready_for_retry(job_id=ready_pending.id)
    found_retrying = await dlq.get_jobs_ready_for_retry(job_id=ready_retrying.id)
    found_failed = await dlq.get_jobs_ready_for_retry(job_id=failed_past.id)
    found_completed = await dlq.get_jobs_ready_for_retry(job_id=completed_past.id)
    found_future = await dlq.get_jobs_ready_for_retry(job_id=future_pending.id)
    found_unscheduled = await dlq.get_jobs_ready_for_retry(
        job_id=unscheduled_pending.id
    )
    found_missing = await dlq.get_jobs_ready_for_retry(job_id=missing_id)

    assert [
        (job.id, job.job_hash, job.job_type, job.status) for job in found_pending
    ] == [(ready_pending.id, "dlq-id-pending", "email.id.pending", "pending")]
    assert [
        (job.id, job.job_hash, job.job_type, job.status) for job in found_retrying
    ] == [(ready_retrying.id, "dlq-id-retrying", "email.id.retrying", "retrying")]
    assert found_failed == []
    assert found_completed == []
    assert found_future == []
    assert found_unscheduled == []
    assert found_missing == []
