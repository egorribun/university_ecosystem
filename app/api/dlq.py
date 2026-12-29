"""
Admin API endpoints for Dead Letter Queue monitoring.

These endpoints provide visibility into failed background jobs
and allow manual intervention for job processing.
"""

from __future__ import annotations

import functools
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

from dishka import FromComponent
from dishka.integrations.fastapi import FromDishka, inject
from fastapi import APIRouter, Depends, Query
from fastapi import status as http_status
from pydantic import BaseModel, Field
from sqlalchemy import func, select, update

# Imported at runtime rather than under TYPE_CHECKING: Dishka resolves an
# injected endpoint's annotations with typing.get_type_hints() when the route
# is registered, so every name in those annotations must exist at runtime.
import app.models as models
from app.api.deps import (
    get_current_admin_user_from_dishka,
    get_locale,
)
from app.api.validation import (
    raise_conflict,
    raise_http_error,
    raise_not_found,
    raise_validation_error,
)
from app.core.di.read_replica import READ_COMPONENT
from app.core.event_dlq import dead_letter_queue as in_memory_dlq
from app.core.events import event_bus
from app.core.nats_broker import NatsTaskBroker
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit.circuit_breaker import RedisCircuitBreaker
from app.models import DeadLetterJob, JobStatus
from app.models.domain_events import StoredEvent
from app.models.failed_outbox_events import FailedOutboxEvent
from app.workers.dead_letter_queue import DeadLetterQueue

router = APIRouter(prefix="/admin/dlq", tags=["admin"])


@functools.lru_cache(maxsize=1)
def get_dlq_circuit_breaker() -> RedisCircuitBreaker:
    """Return the dedicated DLQ replay circuit breaker."""
    return RedisCircuitBreaker(record_metrics=False)


class DLQStatsResponse(BaseModel):
    """Response model for DLQ statistics."""

    pending: int
    retrying: int
    failed: int
    completed: int
    total_active: int


class DLQStatusResponse(BaseModel):
    """Response model for detailed DLQ & Circuit Breaker status."""

    in_memory_queue_depth: int
    in_memory_max_size: int
    in_memory_is_replaying: bool
    db_pending: int
    db_retrying: int
    db_failed: int
    db_completed: int
    db_total_active: int
    outbox_unresolved: int
    circuit_breaker_state: str
    circuit_breaker_failures: int
    is_replaying: bool


class DLQReplayRequest(BaseModel):
    """Request model for manual DLQ replay trigger."""

    batch_size: int = Field(default=20, ge=1, le=500)
    force: bool = False
    target: str = "all"  # "all", "in_memory", or "db"


class DLQReplayResponse(BaseModel):
    """Response model for DLQ replay execution."""

    success: bool
    target: str
    in_memory_replayed: int
    in_memory_failed: int
    db_replayed: int
    db_failed: int
    message: str


class DLQJobResponse(BaseModel):
    """Response model for a single DLQ job."""

    id: int
    job_type: str
    job_hash: str
    error_message: str | None
    retry_count: int
    max_retries: int
    status: str
    next_retry_at: str | None
    created_at: str
    updated_at: str


class DLQJobsListResponse(BaseModel):
    """Response model for listing DLQ jobs."""

    jobs: list[DLQJobResponse]
    total: int


async def _count_unresolved_outbox_failures(db: AsyncDatabaseSession) -> int:
    result = await db.execute(
        select(func.count(FailedOutboxEvent.id)).where(
            FailedOutboxEvent.resolved_at.is_(None)
        )
    )
    return int(result.scalar() or 0)


@router.get(
    "/status",
    response_model=DLQStatusResponse,
    summary="Get Detailed DLQ Status & Circuit Breaker Metrics",
    description=(
        "Returns comprehensive metrics on in-memory event DLQ queue depth, "
        "DB-backed dead letter jobs, circuit breaker state, and replay status."
    ),
)
@inject
async def get_dlq_status(
    db: Annotated[AsyncDatabaseSession, FromComponent(READ_COMPONENT)],
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> DLQStatusResponse:
    """Get comprehensive DLQ status and circuit breaker metrics."""
    db_dlq = DeadLetterQueue(db)
    db_stats = await db_dlq.get_queue_stats()

    in_mem_status = await in_memory_dlq.get_replay_status()
    cb = get_dlq_circuit_breaker()
    cb_state = cb.state.name

    db_pending = db_stats.get(JobStatus.PENDING.value, 0)
    db_retrying = db_stats.get(JobStatus.RETRYING.value, 0)
    db_failed = db_stats.get(JobStatus.FAILED.value, 0)
    db_completed = db_stats.get(JobStatus.COMPLETED.value, 0)
    db_active = db_pending + db_retrying
    outbox_unresolved = await _count_unresolved_outbox_failures(db)

    is_replaying = bool(in_mem_status.get("is_replaying", False)) or bool(
        getattr(DeadLetterQueue, "_is_replaying", False)
    )

    return DLQStatusResponse(
        in_memory_queue_depth=in_mem_status.get("size", 0),
        in_memory_max_size=in_mem_status.get("max_size", 1000),
        in_memory_is_replaying=bool(in_mem_status.get("is_replaying", False)),
        db_pending=db_pending,
        db_retrying=db_retrying,
        db_failed=db_failed,
        db_completed=db_completed,
        db_total_active=db_active,
        outbox_unresolved=outbox_unresolved,
        circuit_breaker_state=cb_state,
        circuit_breaker_failures=getattr(cb, "_failure_count", 0),
        is_replaying=is_replaying,
    )


@router.post(
    "/replay",
    response_model=DLQReplayResponse,
    summary="Trigger Manual DLQ Replay",
    description=(
        "Manually triggers DLQ replay for in-memory events, DB dead letter jobs, "
        "or both, with options for batch size and forcing execution regardless of circuit breaker state."
    ),
)
@inject
async def trigger_dlq_replay(
    db: FromDishka[AsyncDatabaseSession],
    broker: FromDishka[NatsTaskBroker],
    request: DLQReplayRequest = DLQReplayRequest(),
    locale: str = Depends(get_locale),
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> DLQReplayResponse:
    """Manually trigger DLQ replay for in-memory domain events and/or DB jobs."""
    if request.target not in ("all", "in_memory", "db"):
        raise_validation_error(
            "errors.dlq.invalid_target",
            locale,
            targets="all, in_memory, db",
        )

    in_mem_success, in_mem_failed = 0, 0
    db_success, db_failed = 0, 0

    if request.target in ("all", "in_memory"):
        in_mem_success, in_mem_failed = await in_memory_dlq.auto_replay(
            bus=event_bus,
            batch_size=request.batch_size,
            force=request.force,
        )

    if request.target in ("all", "db"):
        db_dlq = DeadLetterQueue(db)
        cb = get_dlq_circuit_breaker()
        db_success, db_failed = await db_dlq.auto_replay_jobs(
            broker.replay_dead_letter,
            batch_size=request.batch_size,
            circuit_breaker=cb,
            force=request.force,
            commit_each_batch=True,
        )
        await db.commit()

    total_replayed = in_mem_success + db_success
    total_failed = in_mem_failed + db_failed

    return DLQReplayResponse(
        success=total_failed == 0,
        target=request.target,
        in_memory_replayed=in_mem_success,
        in_memory_failed=in_mem_failed,
        db_replayed=db_success,
        db_failed=db_failed,
        message=f"Replayed {total_replayed} items ({total_failed} failures)",
    )


@router.get(
    "/stats",
    response_model=DLQStatsResponse,
    summary="Get DLQ Statistics",
    description=(
        "Returns counts of jobs by status (pending, retrying, failed, completed) "
        "for monitoring dashboards."
    ),
)
@inject
async def get_dlq_stats(
    db: Annotated[AsyncDatabaseSession, FromComponent(READ_COMPONENT)],
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> DLQStatsResponse:
    """
    Get Dead Letter Queue statistics.

    Returns counts of jobs by status for monitoring dashboards.
    """
    dlq = DeadLetterQueue(db)
    stats = await dlq.get_queue_stats()

    return DLQStatsResponse(
        pending=stats.get(JobStatus.PENDING.value, 0),
        retrying=stats.get(JobStatus.RETRYING.value, 0),
        failed=stats.get(JobStatus.FAILED.value, 0),
        completed=stats.get(JobStatus.COMPLETED.value, 0),
        total_active=stats.get(JobStatus.PENDING.value, 0)
        + stats.get(JobStatus.RETRYING.value, 0),
    )


def _public_dlq_error(job: DeadLetterJob) -> str | None:
    """Keep historical authentication errors out of the admin response."""
    if not job.error_message:
        return None
    if job.job_type == "app.tasks.email.send_auth_email":
        return "Authentication job error details redacted"
    return job.error_message[:200]


@router.get(
    "/jobs",
    response_model=DLQJobsListResponse,
    summary="List DLQ Jobs",
    description=(
        "Returns a paginated list of jobs in the dead letter queue "
        "with optional status filtering."
    ),
)
@inject
async def list_dlq_jobs(
    db: Annotated[AsyncDatabaseSession, FromComponent(READ_COMPONENT)],
    status: str | None = None,
    limit: int = Query(default=20, ge=1, le=500),
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
    locale: str = Depends(get_locale),
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> DLQJobsListResponse:
    """
    List jobs in the Dead Letter Queue.

    Optionally filter by status (pending, retrying, failed, completed).
    """
    query = select(DeadLetterJob)

    if status:
        # Validate status
        valid_statuses = [s.value for s in JobStatus]
        if status not in valid_statuses:
            raise_validation_error(
                "errors.dlq.invalid_status",
                locale,
                statuses=", ".join(valid_statuses),
            )
        query = query.where(DeadLetterJob.status == status)

    query = (
        query.order_by(DeadLetterJob.created_at.desc(), DeadLetterJob.id.desc())
        .offset(offset)
        .limit(limit)
    )
    result = await db.execute(query)
    jobs = result.scalars().all()

    # Get total count
    count_query = select(func.count(DeadLetterJob.id))
    if status:
        count_query = count_query.where(DeadLetterJob.status == status)
    count_result = await db.execute(count_query)
    total = count_result.scalar() or 0

    return DLQJobsListResponse(
        jobs=[
            DLQJobResponse(
                id=job.id,
                job_type=job.job_type,
                job_hash=job.job_hash[:16] + "...",  # Truncate for display
                error_message=_public_dlq_error(job),
                retry_count=job.retry_count,
                max_retries=job.max_retries,
                status=job.status,
                next_retry_at=(
                    job.next_retry_at.isoformat() if job.next_retry_at else None
                ),
                created_at=job.created_at.isoformat(),
                updated_at=job.updated_at.isoformat(),
            )
            for job in jobs
        ],
        total=total,
    )


@router.post(
    "/retry/{job_id}",
    summary="Retry DLQ Job",
    description=(
        "Manually triggers a retry for a non-completed DLQ job by resetting "
        "its status to pending."
    ),
)
@inject
async def retry_dlq_job(
    job_id: int,
    db: FromDishka[AsyncDatabaseSession],
    broker: FromDishka[NatsTaskBroker],
    locale: str = Depends(get_locale),
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> dict[str, Any]:
    """
    Manually trigger a retry for a specific DLQ job.

    Resets non-completed jobs to pending; completed jobs return a conflict.
    """
    # Serialize against worker completion and refresh any preloaded row.
    result = await db.execute(
        select(DeadLetterJob)
        .where(DeadLetterJob.id == job_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    job = result.scalar_one_or_none()

    if not job:
        raise_not_found("dlq_job", locale, exact_key="errors.dlq.not_found")

    if job.status == JobStatus.COMPLETED.value:
        raise_conflict("errors.dlq.already_resolved", locale)

    # Reset for retry
    job.status = JobStatus.PENDING.value
    job.retry_count = 0  # Reset counter so the worker gets a clean retry budget
    job.next_retry_at = datetime.now(UTC)
    job.updated_at = datetime.now(UTC)

    await db.flush()
    replayed, failed = await DeadLetterQueue(db).auto_replay_jobs(
        broker.replay_dead_letter,
        batch_size=1,
        max_batches=1,
        rate_limit_delay=0,
        force=True,
        job_id=job.id,
    )
    if replayed == 0 and failed == 0:
        await db.rollback()
        raise_http_error(
            http_status.HTTP_503_SERVICE_UNAVAILABLE,
            "errors.dlq.publish_failed",
            locale,
        )
    await db.commit()
    if replayed != 1:
        raise_http_error(
            http_status.HTTP_503_SERVICE_UNAVAILABLE,
            "errors.dlq.publish_failed",
            locale,
        )

    from app.core.localization import translate

    return {
        "success": True,
        "message": translate("success.dlq.retry_queued", locale=locale, job_id=job_id),
        "job_type": job.job_type,
    }


class OutboxFailureResponse(BaseModel):
    """A transactional-outbox event that exhausted its delivery retries."""

    id: str
    original_event_id: str
    event_type: str
    aggregate_type: str
    aggregate_id: str
    error_message: str
    retry_count: int
    failed_at: str
    resolved_at: str | None
    resolution_note: str | None


class OutboxFailuresListResponse(BaseModel):
    failures: list[OutboxFailureResponse]
    total: int


# Terminal MFA e-mail events had their one-time secrets shredded when they were
# dead-lettered (see OutboxWorker._move_to_dlq); replaying them is impossible.
_NON_REPLAYABLE_OUTBOX_EVENTS = frozenset({"auth.mfa_email.requested"})


@router.get(
    "/outbox",
    response_model=OutboxFailuresListResponse,
    summary="List Failed Outbox Events",
    description=(
        "Lists transactional-outbox events that exhausted their delivery retries "
        "(newest first). Unresolved entries need operator attention."
    ),
)
@inject
async def list_outbox_failures(
    db: Annotated[AsyncDatabaseSession, FromComponent(READ_COMPONENT)],
    include_resolved: bool = False,
    limit: int = Query(default=20, ge=1, le=500),
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> OutboxFailuresListResponse:
    condition = [] if include_resolved else [FailedOutboxEvent.resolved_at.is_(None)]
    rows = (
        (
            await db.execute(
                select(FailedOutboxEvent)
                .where(*condition)
                .order_by(
                    FailedOutboxEvent.failed_at.desc(), FailedOutboxEvent.id.desc()
                )
                .offset(offset)
                .limit(limit)
            )
        )
        .scalars()
        .all()
    )
    total = (
        await db.execute(select(func.count(FailedOutboxEvent.id)).where(*condition))
    ).scalar() or 0
    return OutboxFailuresListResponse(
        failures=[
            OutboxFailureResponse(
                id=str(row.id),
                original_event_id=str(row.original_event_id),
                event_type=row.event_type,
                aggregate_type=row.aggregate_type,
                aggregate_id=row.aggregate_id,
                error_message=row.error_message[:200],
                retry_count=row.retry_count,
                failed_at=row.failed_at.isoformat(),
                resolved_at=row.resolved_at.isoformat() if row.resolved_at else None,
                resolution_note=row.resolution_note,
            )
            for row in rows
        ],
        total=total,
    )


@router.post(
    "/outbox/{failure_id}/requeue",
    summary="Requeue Failed Outbox Event",
    description=(
        "Puts the original outbox event back into the pending state with a fresh "
        "retry budget and marks the failure as resolved."
    ),
)
@inject
async def requeue_outbox_failure(
    failure_id: uuid.UUID,
    db: FromDishka[AsyncDatabaseSession],
    locale: str = Depends(get_locale),
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> dict[str, Any]:
    failure = (
        await db.execute(
            select(FailedOutboxEvent)
            .where(FailedOutboxEvent.id == failure_id)
            .with_for_update()
        )
    ).scalar_one_or_none()
    if failure is None:
        raise_not_found(
            "dlq_job",
            locale,
            exact_key="errors.dlq.not_found",
        )
    if failure.resolved_at is not None:
        raise_conflict("errors.dlq.already_resolved", locale)
    if failure.event_type in _NON_REPLAYABLE_OUTBOX_EVENTS:
        raise_conflict("errors.dlq.not_replayable", locale)

    restored = await db.execute(
        update(StoredEvent)
        .where(StoredEvent.id == failure.original_event_id)
        .values(processed_at=None, error_count=0, last_error=None, status="pending")
    )
    if not getattr(restored, "rowcount", 0):
        raise_not_found(
            "dlq_job",
            locale,
            exact_key="errors.dlq.not_found",
        )
    failure.resolved_at = datetime.now(UTC)
    failure.resolution_note = "requeued by administrator"
    await db.commit()
    return {"success": True, "event_type": failure.event_type}


@router.delete(
    "/cleanup",
    summary="Cleanup DLQ",
    description=(
        "Removes completed jobs older than the specified number of days "
        "(default: 7) to free up storage."
    ),
)
@inject
async def cleanup_dlq(
    db: FromDishka[AsyncDatabaseSession],
    older_than_days: int = Query(default=7, ge=0, le=36500),
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> dict[str, Any]:
    """
    Clean up completed jobs from the Dead Letter Queue.

    Removes completed jobs older than the specified number of days.
    """
    dlq = DeadLetterQueue(db)
    deleted = await dlq.cleanup_completed_jobs(older_than_days=older_than_days)
    if deleted:
        await db.commit()

    return {
        "success": True,
        "deleted_count": deleted,
        "older_than_days": older_than_days,
    }
