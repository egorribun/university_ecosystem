from __future__ import annotations

import asyncio
import contextlib
import os
import tempfile
import time
import traceback
import uuid
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import urlparse, urlunparse

from app.core.database_error_privacy import (
    database_error_fields,
    database_error_texts,
    hide_database_values,
    safe_error_text,
)
from app.core.logging import configure_logging, get_logger

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from sqlalchemy.ext.asyncio import AsyncSession

import asyncpg
from opentelemetry import trace
from prometheus_client import REGISTRY, Counter, Gauge, Histogram
from sqlalchemy import and_, case, func, or_, select, update
from sqlalchemy.orm import aliased

from app.core import observability
from app.core.config import settings
from app.core.database import async_session
from app.core.events import (
    ChatParticipantRemoved,
    DurableEventDeferred,
    EventMetadata,
    NotificationsRequested,
    event_bus,
)
from app.core.tenant import bypass_rls_ctx, canonical_tenant_id, tenant_id_ctx
from app.models.domain_events import StoredEvent
from app.utils.uuid_v7 import generate_uuid7

logger = get_logger(__name__)
_deferred_logger = get_logger("app.workers.outbox")
tracer = trace.get_tracer(__name__)

# Per-task signal for run_forever; keeps overlapping process_batch calls isolated.
_OUTBOX_BATCH_RETRY_PENDING: ContextVar[bool] = ContextVar(
    "outbox_batch_retry_pending", default=False
)

# Process-local in-flight event IDs excluded from overlapping poll
# snapshots after the batch read transaction ends. Cross-process arbitration is
# the per-event ``FOR UPDATE SKIP LOCKED`` claim in ``_process_claimed_event``.
_IN_FLIGHT_EVENT_IDS: set[uuid.UUID] = set()

# Below the ten seconds Compose waits before it kills a stopping container.
_SHUTDOWN_DRAIN_SECONDS = 8.0

_CRITICAL_CHAT_EVENTS = (ChatParticipantRemoved.EVENT_TYPE,)

# A push batch waits for its slowest provider, so push events are drained by a
# loop of their own: they never hold back the others, sign-in code mail first.
_PUSH_EVENTS = (NotificationsRequested.EVENT_TYPE,)


@dataclass(frozen=True, slots=True)
class _ClaimedEvent:
    """Detached snapshot of a StoredEvent row for dispatch outside a DB session."""

    id: uuid.UUID
    event_type: str
    aggregate_type: str
    aggregate_id: str
    aggregate_id_uuid: uuid.UUID | None
    sequence_number: int | None
    payload: dict[str, Any]
    metadata_: dict[str, Any] | None
    error_count: int
    created_at: datetime

    @classmethod
    def from_stored_event(cls, se: StoredEvent) -> _ClaimedEvent:
        return cls(
            id=se.id,
            event_type=se.event_type,
            aggregate_type=se.aggregate_type,
            aggregate_id=se.aggregate_id,
            aggregate_id_uuid=se.aggregate_id_uuid,
            sequence_number=se.sequence_number,
            payload=se.payload,
            metadata_=se.metadata_,
            error_count=se.error_count,
            created_at=se.created_at,
        )


# ── Prometheus metrics for outbox observability ─────
# Module-level singletons; Prometheus scrapes /metrics on each poll cycle.


def _get_or_create_metric(
    cls: Any, name: str, documentation: str, **kwargs: Any
) -> Any:
    if cls is None:
        return None
    if (
        REGISTRY
        and hasattr(REGISTRY, "_names_to_collectors")
        and name in REGISTRY._names_to_collectors
    ):
        return REGISTRY._names_to_collectors[name]
    try:
        return cls(name, documentation, **kwargs)
    except ValueError:
        if (
            REGISTRY
            and hasattr(REGISTRY, "_names_to_collectors")
            and name in REGISTRY._names_to_collectors
        ):
            return REGISTRY._names_to_collectors[name]
        raise


OUTBOX_EVENTS_PROCESSED = _get_or_create_metric(
    Counter,
    "outbox_events_processed_total",
    "Total outbox events processed",
    labelnames=["event_type", "status"],  # status: success | failed | dead_lettered
)
OUTBOX_PROCESSING_DURATION = _get_or_create_metric(
    Histogram,
    "outbox_event_processing_duration_seconds",
    "Wall-clock time to dispatch a single outbox event",
    labelnames=["event_type"],
    buckets=(0.005, 0.01, 0.05, 0.1, 0.5, 1.0, 5.0, 10.0),
)
OUTBOX_PENDING_EVENTS = _get_or_create_metric(
    Gauge,
    "outbox_pending_events_total",
    "Current number of pending (unprocessed) outbox events — updated each poll cycle",
)
OUTBOX_DLQ_TOTAL = _get_or_create_metric(
    Counter,
    "outbox_dlq_events_total",
    "Total events permanently moved to the Dead Letter Queue",
    labelnames=["event_type"],
)


class PermanentOutboxError(RuntimeError):
    """An invalid stored event that cannot become valid after a retry."""


class InvalidMfaDeliveryIdError(RuntimeError):
    """Raised when a terminal MFA email event carries an invalid delivery id."""


class OutboxWorker:
    """
    Worker that picks up unprocessed StoredEvents and publishes them
    to the local event bus.

    Uses LISTEN/NOTIFY to minimize latency and DB load. (Audit 3.2)
    """

    CHANNEL = "outbox_events"

    def __init__(
        self,
        poll_interval: float = 5.0,
        batch_size: int = 20,
        max_retries: int = 5,
        heartbeat_path: Path | None = None,
        heartbeat_interval: float = 5.0,
        backlog_count_interval: float = 30.0,
        push_only: bool = False,
    ):
        self.push_only = push_only
        # The worker of the push loop, while run_forever runs one.
        self._push_worker: OutboxWorker | None = None
        self.poll_interval = poll_interval
        self.batch_size = batch_size
        self.max_retries = max_retries
        self.heartbeat_path = heartbeat_path
        self.heartbeat_interval = heartbeat_interval
        self.backlog_count_interval = backlog_count_interval
        self._is_running = False
        self._stop_requested = False
        self._wakeup_event = asyncio.Event()
        self._prefer_membership_retry_next = False
        self._ordinary_cursor: tuple[datetime, uuid.UUID] | None = None
        self._ordinary_sweep_remaining: int | None = None
        self._last_backlog_count_at: float | None = None
        self._last_pending_count: int = 0

    async def run_forever(self) -> None:
        self._is_running = True
        self._stop_requested = False
        logger.info("OutboxWorker started (Reactive Mode)")

        push_worker = OutboxWorker(
            poll_interval=self.poll_interval,
            batch_size=self.batch_size,
            max_retries=self.max_retries,
            push_only=True,
        )
        self._push_worker = push_worker
        auxiliary_tasks = [asyncio.create_task(self._listen_loop())]
        if self.heartbeat_path is not None:
            auxiliary_tasks.append(asyncio.create_task(self._heartbeat_loop()))
        push_task = asyncio.create_task(self._push_loop(push_worker))
        auxiliary_tasks.append(push_task)

        try:
            await self._drain()
            if self._stop_requested:
                await push_task
        finally:
            # Always cancel auxiliary tasks so the raw asyncpg LISTEN connection
            # is closed and the standalone heartbeat stops during shutdown.
            # Snapshot the collection before cancellation so the exact task set
            # is also the set awaited below, even if a future shutdown hook
            # mutates the working list.
            tasks_to_shutdown = tuple(auxiliary_tasks)
            for task in tasks_to_shutdown:
                task.cancel()
            await asyncio.gather(*tasks_to_shutdown, return_exceptions=True)
            self._push_worker = None

    async def _push_loop(self, worker: OutboxWorker) -> None:
        """Drain the push events beside the loop that drains everything else."""
        if worker._stop_requested:
            return
        worker._is_running = True
        await worker._drain()

    async def _drain(self) -> None:
        """Process batches until stopped, waiting while there is nothing to do."""
        while self._is_running:
            try:
                outcome_token = _OUTBOX_BATCH_RETRY_PENDING.set(False)
                try:
                    processed = await self.process_batch()
                    retry_pending = _OUTBOX_BATCH_RETRY_PENDING.get()
                finally:
                    _OUTBOX_BATCH_RETRY_PENDING.reset(outcome_token)

                # A resolved short batch may have successors newly eligible
                # after its commit, so drain again immediately. Wait after an
                # empty/locked poll or any retryable/deferred row to bound retries.
                if processed == 0 or retry_pending:
                    try:
                        await asyncio.wait_for(
                            self._wakeup_event.wait(), timeout=self.poll_interval
                        )
                    except TimeoutError:
                        pass
                    finally:
                        self._wakeup_event.clear()
            except Exception:  # RZ-22-01-JUSTIFIED: handler-nak — top-level worker loop must not crash on any error
                logger.exception("Error in OutboxWorker loop")
                await asyncio.sleep(self.poll_interval)

    async def _heartbeat_loop(self) -> None:
        """Record event-loop progress for the standalone container healthcheck."""
        heartbeat_path = self.heartbeat_path
        if heartbeat_path is None:
            return
        while self._is_running:
            await asyncio.to_thread(
                heartbeat_path.write_text, str(time.time_ns()), encoding="ascii"
            )
            await asyncio.sleep(self.heartbeat_interval)

    async def _listen_loop(self) -> None:
        """Listen for PostgreSQL NOTIFY events to wake up the worker."""
        # Use urlparse instead of str.replace to
        # safely convert the DSN scheme. str.replace() silently produced a
        # broken DSN if the asyncpg dialect marker appeared multiple times or
        # was absent (e.g. plain postgresql:// DSNs used in some envs).
        parsed = urlparse(str(settings.database_url))
        # asyncpg accepts 'postgres://' or 'postgresql://' — normalise to the
        # canonical form it uses internally.
        normalised_scheme = parsed.scheme.replace("+asyncpg", "")
        dsn = urlunparse(parsed._replace(scheme=normalised_scheme))

        while self._is_running:
            try:
                conn = await asyncpg.connect(dsn)
                try:
                    await conn.add_listener(self.CHANNEL, self._on_notification)
                    logger.info(
                        "Listening for notifications on channel: %s", self.CHANNEL
                    )
                    while self._is_running:
                        # Keep connection alive
                        await asyncio.sleep(30)
                        await conn.execute("SELECT 1")
                except asyncpg.InterfaceError as exc:
                    # Classify before close() itself changes the connection state.
                    if not conn.is_closed():
                        raise
                    raise ConnectionError("Outbox listener connection closed") from exc
                finally:
                    await conn.close()
            except asyncio.CancelledError:
                break
            except (
                OSError,
                ConnectionError,
                TimeoutError,
                # A server that refuses for now: lost connection, no free slot,
                # starting up, shutting down or recovering from a crash.
                asyncpg.PostgresConnectionError,
                asyncpg.InsufficientResourcesError,
                asyncpg.CannotConnectNowError,
                asyncpg.AdminShutdownError,
                asyncpg.CrashShutdownError,
            ) as e:  # RZ-22-01: narrowed — DB/network reconnect
                logger.warning(
                    "OutboxWorker listen connection lost (%s), retrying: %s",
                    type(e).__name__,
                    e,
                )
                await asyncio.sleep(5)

    def _on_notification(self, *args: Any) -> None:
        self._wakeup_event.set()
        if self._push_worker is not None:
            self._push_worker._wakeup_event.set()

    async def stop(self) -> None:
        self._is_running = False
        self._stop_requested = True
        self._wakeup_event.set()
        if self._push_worker is not None:
            await self._push_worker.stop()

    async def _fetch_batch(self) -> tuple[list[_ClaimedEvent], int]:
        """Fetch eligible outbox heads in a short read transaction and release DB.

        The returned snapshots are candidates, not claims: each event is
        re-locked by ``_process_claimed_event`` before dispatch.
        """
        async with async_session() as db:
            in_flight_snapshot = tuple(_IN_FLIGHT_EVENT_IDS)

            def _membership_retry(target: Any) -> Any:
                return and_(
                    target.processed_at.is_(None),
                    target.event_type.in_(_CRITICAL_CHAT_EVENTS),
                    target.error_count > 0,
                )

            def _has_pending_predecessor(target: Any) -> Any:
                # Aggregate identity is the non-null (type, textual ID) pair;
                # StoredEvent has no separate tenant key. Compare the complete
                # persisted order key without requiring contiguous sequence IDs.
                prior = aliased(StoredEvent)
                same_sequence = or_(
                    prior.sequence_number == target.sequence_number,
                    and_(
                        prior.sequence_number.is_(None),
                        target.sequence_number.is_(None),
                    ),
                )
                prior_order_key_is_less = or_(
                    and_(
                        prior.sequence_number.is_not(None),
                        target.sequence_number.is_(None),
                    ),
                    and_(
                        prior.sequence_number.is_not(None),
                        target.sequence_number.is_not(None),
                        prior.sequence_number < target.sequence_number,
                    ),
                    and_(
                        same_sequence,
                        or_(
                            prior.created_at < target.created_at,
                            and_(
                                prior.created_at == target.created_at,
                                prior.id < target.id,
                            ),
                        ),
                    ),
                )
                return (
                    select(prior.id)
                    .where(
                        prior.aggregate_type == target.aggregate_type,
                        prior.aggregate_id == target.aggregate_id,
                        prior.processed_at.is_(None),
                        prior_order_key_is_less,
                    )
                    .correlate(target)
                    .exists()
                )

            # Only the earliest pending row visible in this poll snapshot is
            # eligible for its aggregate. An in-flight or locked predecessor
            # keeps processed_at IS NULL, so the predecessor check still blocks
            # its committed successors from being claimed out of order. SKIP
            # LOCKED leaves rows another worker is dispatching to that worker.
            membership_retry = _membership_retry(StoredEvent)
            has_pending_predecessor = _has_pending_predecessor(StoredEvent)
            normal_pending = and_(
                StoredEvent.processed_at.is_(None),
                StoredEvent.error_count < self.max_retries,
                or_(
                    StoredEvent.event_type.not_in(_CRITICAL_CHAT_EVENTS),
                    StoredEvent.error_count == 0,
                ),
            )

            if self.batch_size <= 1:
                retry_first = (
                    self.batch_size == 1 and self._prefer_membership_retry_next
                )
                # A preferred retry ties with ordinary rows here and goes first
                # through retry_age_order; otherwise ordinary rows rank ahead.
                sort_priority = case(
                    (membership_retry, 1),
                    else_=1 if retry_first else 0,
                )
            else:
                # Select one retry candidate ahead of ordinary work, then
                # let the remaining batch slots retain the normal causal
                # ordering.
                retry_event = aliased(StoredEvent)
                retry_candidate_stmt = select(retry_event.id).where(
                    _membership_retry(retry_event),
                    ~_has_pending_predecessor(retry_event),
                )
                if in_flight_snapshot:
                    retry_candidate_stmt = retry_candidate_stmt.where(
                        retry_event.id.not_in(in_flight_snapshot)
                    )
                retry_candidate_id = (
                    retry_candidate_stmt.order_by(
                        retry_event.error_count,
                        retry_event.created_at,
                        retry_event.id,
                    )
                    .limit(1)
                    .with_for_update(skip_locked=True)
                    .scalar_subquery()
                )
                sort_priority = case(
                    (
                        and_(
                            membership_retry,
                            StoredEvent.id == retry_candidate_id,
                        ),
                        0,
                    ),
                    (normal_pending, 1),
                    else_=2,
                )

            pending_retry = aliased(StoredEvent)
            membership_retry_pending = (
                select(pending_retry.id)
                .where(
                    _membership_retry(pending_retry),
                    ~_has_pending_predecessor(pending_retry),
                )
                .limit(1)
                .exists()
            )
            stmt = (
                select(
                    StoredEvent,
                    membership_retry_pending.label("membership_retry_pending"),
                )
                if self.batch_size == 1
                else select(StoredEvent)
            )
            retry_age_order = []
            if self.batch_size == 1:
                # A singleton retry slot must serve the oldest durable retry;
                # aggregate-ID ordering alone can starve an older retry when
                # new membership failures keep arriving on other aggregates.
                retry_age_order = [
                    case((membership_retry, StoredEvent.created_at), else_=None)
                    .asc()
                    .nulls_last(),
                    case((membership_retry, StoredEvent.id), else_=None)
                    .asc()
                    .nulls_last(),
                ]
            # Rotate eligible heads by immutable recording age across polls.
            # Cross-aggregate type/ID order is not a causality requirement.
            rotation_order = []
            if self._ordinary_cursor is not None:
                cursor_created_at, cursor_id = self._ordinary_cursor
                after_cursor = or_(
                    StoredEvent.created_at > cursor_created_at,
                    and_(
                        StoredEvent.created_at == cursor_created_at,
                        StoredEvent.id > cursor_id,
                    ),
                )
                rotation_order = [case((after_cursor, 0), else_=1)]
            stmt = stmt.where(or_(membership_retry, normal_pending)).where(
                ~has_pending_predecessor
            )
            # Each loop takes its own events. A worker without a push loop, as
            # when one batch is processed by hand, takes them all.
            if self.push_only:
                stmt = stmt.where(StoredEvent.event_type.in_(_PUSH_EVENTS))
            elif self._push_worker is not None:
                stmt = stmt.where(StoredEvent.event_type.not_in(_PUSH_EVENTS))
            if in_flight_snapshot:
                stmt = stmt.where(StoredEvent.id.not_in(in_flight_snapshot))
            stmt = (
                stmt.order_by(
                    sort_priority,
                    *retry_age_order,
                    *rotation_order,
                    StoredEvent.created_at,
                    StoredEvent.id,
                )
                .limit(self.batch_size)
                .with_for_update(skip_locked=True)
            )
            result = await db.execute(stmt)
            retry_was_pending = False
            if self.batch_size == 1:
                selected_rows = result.all()
                events = [row[0] for row in selected_rows]
                retry_was_pending = bool(selected_rows and selected_rows[0][1])
            else:
                events = result.scalars().all()

            if self.batch_size == 1 and events:
                selected_membership = events[0].event_type in _CRITICAL_CHAT_EVENTS
                selected_retry = selected_membership and events[0].error_count > 0
                if selected_retry:
                    self._prefer_membership_retry_next = False
                elif selected_membership:
                    self._prefer_membership_retry_next = retry_was_pending
                else:
                    self._prefer_membership_retry_next = True

            # Only run COUNT(*) when starting a new sweep or when the
            # backlog gauge refresh interval has elapsed.
            now_mono = time.monotonic()
            needs_sweep_bound = bool(events) and self._ordinary_sweep_remaining is None
            gauge_stale = (
                self._last_backlog_count_at is None
                or (now_mono - self._last_backlog_count_at)
                >= self.backlog_count_interval
            )
            if needs_sweep_bound or gauge_stale:
                pending_count_result = await db.execute(
                    select(func.count())
                    .select_from(StoredEvent)
                    .where(StoredEvent.processed_at.is_(None))
                )
                pending_count = pending_count_result.scalar_one() or 0
                OUTBOX_PENDING_EVENTS.set(pending_count)
                self._last_pending_count = pending_count
                self._last_backlog_count_at = now_mono
            else:
                pending_count = self._last_pending_count

            if not events:
                await db.commit()
                self._ordinary_cursor = None
                self._ordinary_sweep_remaining = None
                return [], pending_count

            claimed = [_ClaimedEvent.from_stored_event(se) for se in events]
            return claimed, pending_count

    async def _process_claimed_event(self, claimed: _ClaimedEvent) -> int:
        """Claim one fetched event under its row lock, dispatch it, persist outcome.

        The fetch snapshot is shared by every worker process that polled at the
        same time. ``FOR UPDATE SKIP LOCKED`` admits one claimer per row, and the
        lock is held until the outcome commits, so a concurrent claimer cannot
        dispatch the event again or overwrite its result.

        Returns 1 if the event counts as deferred/unresolved for batch return
        accounting, or 0 otherwise.
        """
        async with async_session() as db:
            row = (
                await db.execute(
                    select(StoredEvent)
                    .where(StoredEvent.id == claimed.id)
                    .with_for_update(skip_locked=True)
                )
            ).scalar_one_or_none()
            # Locked: another worker is dispatching it. Resolved or re-counted:
            # another worker finished an attempt after this poll's snapshot.
            if (
                row is None
                or row.processed_at is not None
                or row.error_count != claimed.error_count
            ):
                return 0

            _t0 = time.perf_counter()
            outcome_kind: Literal["success", "failed"] = "success"
            dispatch_exc: Exception | None = None
            last_error: str | None = None
            try:
                await self._dispatch_event(claimed)
            except DurableEventDeferred:
                # A live external delivery lease, or a broker that is still
                # reconnecting, is not a failed send. Keep the row pending
                # without burning the DLQ budget.
                _OUTBOX_BATCH_RETRY_PENDING.set(True)
                _deferred_logger.info(
                    "outbox_event_deferred", stored_event_id=str(claimed.id)
                )
                return 1
            except Exception as exc:  # RZ-22-01-JUSTIFIED: handler-nak — catch-all for dispatch errors, increments retry counter
                outcome_kind = "failed"
                dispatch_exc = exc
                # A database message may quote values, so only its frames are kept.
                trace = (
                    "".join(traceback.format_tb(exc.__traceback__))
                    if database_error_texts(exc)
                    else traceback.format_exc()
                )
                last_error = (
                    f"{type(exc).__name__}: {safe_error_text(exc)}\n"
                    f"{hide_database_values(trace)}"
                )
            return await self._persist_event_outcome(
                db,
                row,
                outcome_kind=outcome_kind,
                elapsed=time.perf_counter() - _t0,
                dispatch_exc=dispatch_exc,
                last_error=last_error,
            )

    async def _persist_event_outcome(
        self,
        db: AsyncSession,
        row: StoredEvent,
        *,
        outcome_kind: Literal["success", "failed"],
        elapsed: float,
        dispatch_exc: Exception | None,
        last_error: str | None,
    ) -> int:
        """Persist a claimed event's dispatch outcome and release its row lock.

        Returns 1 if the event counts as deferred/unresolved for batch return
        accounting, or 0 otherwise.
        """
        deferred_delta = 0
        if outcome_kind == "success":
            row.processed_at = datetime.now(UTC)
            row.status = "processed"
            await db.commit()
            OUTBOX_PROCESSING_DURATION.labels(event_type=row.event_type).observe(
                elapsed
            )
            OUTBOX_EVENTS_PROCESSED.labels(
                event_type=row.event_type, status="success"
            ).inc()
            return 0

        row.error_count += 1
        error_text = last_error or ""
        # Store first 500 chars of error for audit trail
        row.last_error = error_text[:500]
        retry_until_published = row.event_type in _CRITICAL_CHAT_EVENTS
        # Move to DLQ after max_retries instead of silently
        # abandoning the event. Membership revocation is security-critical:
        # keep it pending until its durable JetStream publish is confirmed.
        if not retry_until_published and (
            isinstance(dispatch_exc, PermanentOutboxError)
            or row.error_count >= self.max_retries
        ):
            try:
                await self._move_to_dlq(db, row, error_text)
            except InvalidMfaDeliveryIdError:
                # Poison-pill terminal row (invalid MFA delivery_id) cannot be
                # moved to the DLQ; mark it failed so successors and backlog
                # counts are not blocked forever.
                row.error_count = max(row.error_count, self.max_retries)
                row.status = "failed"
                row.processed_at = datetime.now(UTC)
                metric_status = "failed"
            else:
                metric_status = "dead_lettered"
            await db.commit()
            if metric_status == "dead_lettered":
                OUTBOX_DLQ_TOTAL.labels(event_type=row.event_type).inc()
            OUTBOX_EVENTS_PROCESSED.labels(
                event_type=row.event_type, status=metric_status
            ).inc()
        else:
            _OUTBOX_BATCH_RETRY_PENDING.set(True)
            logger.error(
                "Failed to process outbox event",
                extra={
                    "error_type": type(dispatch_exc).__name__,
                    **database_error_fields(dispatch_exc),
                    "event_type": row.event_type,
                    "error_count": row.error_count,
                },
            )
            if retry_until_published:
                deferred_delta = 1
            await db.commit()
            OUTBOX_EVENTS_PROCESSED.labels(
                event_type=row.event_type, status="failed"
            ).inc()
        return deferred_delta

    async def process_batch(self) -> int:
        # Keep the public integer result unchanged. The task-local marker carries
        # retry state to run_forever without sharing outcome state between callers.
        _OUTBOX_BATCH_RETRY_PENDING.set(False)
        with tracer.start_as_current_span("outbox.process_batch") as span:
            claimed_events, pending_count = await self._fetch_batch()
            if not claimed_events:
                span.set_attribute("outbox.events_count", 0)
                return 0

            span.set_attribute("outbox.events_count", len(claimed_events))
            # Capture slot admission before dispatch can increment counters.
            # Fresh membership failures consumed ordinary capacity; only
            # already-retrying membership rows used reserved retry slots.
            ordinary = [
                event
                for event in claimed_events
                if not (
                    event.event_type in _CRITICAL_CHAT_EVENTS and event.error_count > 0
                )
            ]
            deferred_count = 0
            remaining_in_flight = {ev.id for ev in claimed_events}
            _IN_FLIGHT_EVENT_IDS.update(remaining_in_flight)
            try:
                for claimed in claimed_events:
                    if self._stop_requested:
                        break
                    deferred_count += await self._process_claimed_event(claimed)
                    remaining_in_flight.discard(claimed.id)
                    _IN_FLIGHT_EVENT_IDS.discard(claimed.id)
            finally:
                _IN_FLIGHT_EVENT_IDS.difference_update(remaining_in_flight)

            # Bound each sweep by its initial backlog, not future arrivals.
            # Otherwise a never-ending stream newer than the cursor can
            # prevent older deferred or late-committed rows from retrying.
            sweep_remaining = (
                pending_count
                if self._ordinary_sweep_remaining is None
                else self._ordinary_sweep_remaining
            ) - len(ordinary)
            next_cursor = (
                (ordinary[-1].created_at, ordinary[-1].id)
                if ordinary
                else self._ordinary_cursor
            )
            self._ordinary_cursor = next_cursor if sweep_remaining > 0 else None
            self._ordinary_sweep_remaining = (
                sweep_remaining if sweep_remaining > 0 else None
            )
            # Returning below the batch size also makes the worker wait
            # instead of hot-spinning when a full batch is deferred.
            return len(claimed_events) - deferred_count

    async def _move_to_dlq(
        self, db: AsyncSession, se: StoredEvent, last_error: str
    ) -> None:
        """Move an event that exceeded max_retries to the Dead Letter Queue.

        Provides visibility into undeliverable events
        instead of silently abandoning them after max retries.
        """
        failed_at = datetime.now(UTC)
        mfa_delivery_id: uuid.UUID | None = None
        if se.event_type == "auth.mfa_email.requested":
            try:
                mfa_delivery_id = uuid.UUID(str((se.payload or {}).get("delivery_id")))
            except (AttributeError, TypeError, ValueError):
                logger.error(
                    "OutboxWorker: terminal MFA event has invalid delivery id",
                    extra={"event_id": str(se.id)},
                )
                raise InvalidMfaDeliveryIdError("invalid MFA delivery id") from None

        from app.models.failed_outbox_events import FailedOutboxEvent

        dlq_entry = FailedOutboxEvent(
            id=generate_uuid7(),
            original_event_id=se.id,
            event_type=se.event_type,
            aggregate_type=se.aggregate_type,
            aggregate_id=se.aggregate_id,
            payload=se.payload or {},
            error_message=last_error[:2000],  # Truncate to prevent huge rows
            retry_count=se.error_count,
            failed_at=failed_at,
        )
        db.add(dlq_entry)
        if mfa_delivery_id is not None:
            from app.models.auth import MfaEmailDelivery

            await db.execute(
                update(MfaEmailDelivery)
                .where(
                    MfaEmailDelivery.id == mfa_delivery_id,
                    MfaEmailDelivery.status.in_(("pending", "sending")),
                )
                .values(
                    status="cancelled",
                    envelope_nonce=None,
                    envelope_ciphertext=None,
                    wrap_nonce=None,
                    wrapped_dek=None,
                    lease_token=None,
                    lease_expires_at=None,
                    shredded_at=failed_at,
                )
            )
        se.processed_at = failed_at  # Mark as processed (dead-lettered)
        se.status = "failed"
        logger.error(
            "OutboxWorker: event moved to DLQ after %d retries",
            se.error_count,
            extra={
                "event_id": str(se.id),
                "event_type": se.event_type,
                "dlq_entry_id": str(dlq_entry.id),
            },
        )

    async def _dispatch_event(self, se: StoredEvent | _ClaimedEvent) -> None:
        """
        Reconstruct the DomainEvent from the StoredEvent and publish it.

        Uses the _EVENT_REGISTRY to safely
        instantiate only registered event types. Blind setattr is prohibited
        to prevent unintended attribute injection.
        """
        from app.core.events import _EVENT_REGISTRY

        event_cls = _EVENT_REGISTRY.get(se.event_type)
        if event_cls is None:
            logger.error(
                "OutboxWorker: unknown event_type %r in stored event %s — failing closed",
                se.event_type,
                se.id,
            )
            raise PermanentOutboxError("Unknown outbox event type")

        import dataclasses

        # 1. Reconstruct using known dataclass fields only
        known_fields = {
            f.name for f in dataclasses.fields(event_cls) if f.name != "metadata"
        }
        safe_payload = {k: v for k, v in se.payload.items() if k in known_fields}
        stored_metadata = se.metadata_ or {}
        tenant_id = ""
        if "tenant_id" in stored_metadata:
            try:
                tenant_id = canonical_tenant_id(stored_metadata["tenant_id"])
            except ValueError:
                raise PermanentOutboxError("Invalid outbox tenant metadata") from None

        # Legacy absence uses empty scope, never the caller's ambient tenant.
        # Bypass is an in-process privilege, not transferable event authority.
        tenant_token = tenant_id_ctx.set(tenant_id)
        bypass_token = bypass_rls_ctx.set(False)
        try:
            event = event_cls(**safe_payload)

            # 2. Restore only persisted metadata, never ordinary payload metadata.
            # Manually-created StoredEvent rows may have no event_id metadata.
            # Anchor their domain identity to the persisted row so every retry
            # reaches idempotent handlers with the same event_id.
            event.event_id = str(
                stored_metadata.get("event_id") or safe_payload.get("event_id") or se.id
            )
            event.metadata = EventMetadata(
                correlation_id=stored_metadata.get("correlation_id"),
                user_id=stored_metadata.get("user_id"),
                tenant_id=tenant_id or None,
            )

            with tracer.start_as_current_span("outbox.dispatch_event") as span:
                span.set_attribute("outbox.event_type", se.event_type)
                span.set_attribute("outbox.stored_event_id", str(se.id))
                # Aggregate attributes enable trace
                # filtering by aggregate ID (e.g. "show all events for Chat X")
                # without scanning the trace body.
                if se.aggregate_id_uuid is not None:
                    span.set_attribute("outbox.aggregate_id", str(se.aggregate_id_uuid))
                if se.sequence_number is not None:
                    span.set_attribute("outbox.sequence_number", se.sequence_number)
                span.set_attribute("outbox.aggregate_type", se.aggregate_type or "")
                await event_bus.publish(event, durable=True)

        except DurableEventDeferred:
            raise
        except Exception as e:  # RZ-22-01-JUSTIFIED: re-raise-after-cleanup — logs then re-raises for caller retry logic
            logger.error(
                "Failed to reconstruct event",
                event_type=se.event_type,
                error_type=type(e).__name__,
            )
            raise
        finally:
            bypass_rls_ctx.reset(bypass_token)
            tenant_id_ctx.reset(tenant_token)


async def _wait_for_signals(stop_event: asyncio.Event) -> None:
    import signal

    loop = asyncio.get_running_loop()
    handled_signals = [signal.SIGINT, signal.SIGTERM]

    def _handler(*_: object) -> None:
        stop_event.set()

    for sig in handled_signals:
        try:
            loop.add_signal_handler(sig, _handler)
        except NotImplementedError:
            signal.signal(sig, lambda *_: stop_event.set())

    await stop_event.wait()


async def main() -> None:
    configure_logging()
    runtime_dir = Path(
        os.environ.get("OUTBOX_WORKER_RUNTIME_DIR") or tempfile.gettempdir()
    )
    pid_path, heartbeat_path = _clear_runtime_markers(runtime_dir)

    from app.core.config import settings
    from app.core.database import init_database, wait_db
    from app.core.events import register_event_listeners
    from app.core.nats_broker import broker as nats_broker
    from app.services.event_handlers import configure_event_handlers

    init_database()
    await wait_db(max_attempts=10)

    await register_event_listeners()
    configure_event_handlers()
    await nats_broker.connect()

    pid_path.write_text(str(os.getpid()), encoding="ascii")

    worker = OutboxWorker(
        poll_interval=settings.outbox_poll_interval_seconds,
        batch_size=settings.outbox_batch_size,
        max_retries=settings.outbox_max_retries,
        heartbeat_path=heartbeat_path,
    )

    stop_event = asyncio.Event()
    monitor_stop: Callable[[], Awaitable[None]] | None = None

    try:
        if settings.outbox_worker_metrics_port:
            metrics_app = observability.create_metrics_app(
                title="outbox worker metrics"
            )
            monitor_stop = await observability.start_worker_monitoring_server(
                metrics_app,
                host=settings.outbox_worker_metrics_host,
                port=settings.outbox_worker_metrics_port,
            )

        async with asyncio.TaskGroup() as tg:
            worker_task = tg.create_task(worker.run_forever())
            tg.create_task(_wait_for_signals(stop_event))

            await stop_event.wait()
            await worker.stop()
            # Let the event in hand commit: a cancelled dispatch is replayed
            # later and repeats its side effect.
            await asyncio.wait([worker_task], timeout=_SHUTDOWN_DRAIN_SECONDS)
            worker_task.cancel()
    finally:
        async with contextlib.AsyncExitStack() as cleanup_stack:
            cleanup_stack.callback(heartbeat_path.unlink, missing_ok=True)
            cleanup_stack.callback(pid_path.unlink, missing_ok=True)
            cleanup_stack.push_async_callback(nats_broker.close)
            if monitor_stop is not None:
                cleanup_stack.push_async_callback(monitor_stop)

    logger.info("Outbox worker stopped")


def _clear_runtime_markers(runtime_dir: Path) -> tuple[Path, Path]:
    """Remove only this worker's prior-run health markers before startup."""
    runtime_dir.mkdir(parents=True, exist_ok=True)
    pid_path = runtime_dir / "worker.pid"
    heartbeat_path = runtime_dir / "worker.heartbeat"
    pid_path.unlink(missing_ok=True)
    heartbeat_path.unlink(missing_ok=True)
    return pid_path, heartbeat_path


if __name__ == "__main__":
    asyncio.run(main())
