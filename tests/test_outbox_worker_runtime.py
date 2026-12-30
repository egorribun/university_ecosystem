"""Lifecycle and runtime tests for app/workers/outbox.py.

Targets OutboxWorker: stop(), run_forever(), process_batch(), _dispatch_event(),
_move_to_dlq() and _on_notification().
"""

from __future__ import annotations

import asyncio
import dataclasses
import uuid
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.workers.outbox import _OUTBOX_BATCH_RETRY_PENDING, OutboxWorker

# ---------------------------------------------------------------------------
# Helpers / fixtures
# ---------------------------------------------------------------------------


def make_stored_event(
    event_type: str = "TestEvent",
    payload: dict[str, Any] | None = None,
    error_count: int = 0,
    metadata_: dict[str, Any] | None = None,
    aggregate_id_uuid: uuid.UUID | None = None,
    sequence_number: int | None = None,
):
    se = MagicMock()
    se.id = uuid.uuid4()
    se.event_type = event_type
    se.payload = payload or {}
    se.error_count = error_count
    se.last_error = ""
    se.aggregate_type = "TestAggregate"
    se.aggregate_id = "agg-1"
    se.aggregate_id_uuid = aggregate_id_uuid
    se.sequence_number = sequence_number
    se.metadata_ = metadata_
    se.processed_at = None
    return se


@pytest.fixture
def worker(monkeypatch) -> OutboxWorker:
    worker = OutboxWorker(poll_interval=0.01, batch_size=5, max_retries=3)
    # The tests below drive one loop; the push loop has tests of its own.
    monkeypatch.setattr(worker, "_push_loop", AsyncMock())
    return worker


# ---------------------------------------------------------------------------
# Basic construction
# ---------------------------------------------------------------------------


def test_worker_defaults():
    w = OutboxWorker()
    assert w.poll_interval == 5.0
    assert w.batch_size == 20
    assert w.max_retries == 5
    assert not w._is_running


def test_on_notification_sets_wakeup_event(worker: OutboxWorker):
    assert not worker._wakeup_event.is_set()
    worker._on_notification()
    assert worker._wakeup_event.is_set()


# ---------------------------------------------------------------------------
# stop()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_stop_sets_is_running_false_and_wakes_event(worker: OutboxWorker):
    worker._is_running = True
    await worker.stop()
    assert not worker._is_running
    assert worker._wakeup_event.is_set()


# ---------------------------------------------------------------------------
# _dispatch_event tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_dispatch_event_unknown_type(worker: OutboxWorker):
    """Unknown event_type fails closed for process_batch to dead-letter."""
    se = make_stored_event(event_type="NoSuchEvent")
    original_error_count = se.error_count

    with (
        patch("app.core.events._EVENT_REGISTRY", {}),
        patch("app.workers.outbox.logger.error") as logger_error,
    ):
        with pytest.raises(RuntimeError, match="Unknown outbox event type"):
            await worker._dispatch_event(se)

    assert se.error_count == original_error_count
    logger_error.assert_called_once_with(
        "OutboxWorker: unknown event_type %r in stored event %s — failing closed",
        "NoSuchEvent",
        se.id,
    )


@pytest.mark.asyncio
async def test_dispatch_event_known_type(worker: OutboxWorker):
    """Known event_type constructs and publishes the event."""

    @dataclasses.dataclass
    class FakeEvent:
        name: str
        event_id: str = "evt-1"
        metadata: Any = None

    se = make_stored_event(
        event_type="FakeEvent",
        payload={"name": "hello"},
        aggregate_id_uuid=uuid.uuid4(),
        sequence_number=1,
    )

    mock_bus = AsyncMock()
    with (
        patch("app.core.events._EVENT_REGISTRY", {"FakeEvent": FakeEvent}),
        patch("app.workers.outbox.event_bus", mock_bus),
    ):
        await worker._dispatch_event(se)

    mock_bus.publish.assert_called_once()


@pytest.mark.asyncio
async def test_dispatch_event_with_metadata(worker: OutboxWorker):
    """Metadata is restored on the event if present in the stored event."""

    @dataclasses.dataclass
    class MetaEvent:
        value: int
        event_id: str = "evt-default"
        metadata: Any = None

    se = make_stored_event(
        event_type="MetaEvent",
        payload={"value": 42},
        metadata_={
            "event_id": "restored-id",
            "correlation_id": "corr-1",
            "user_id": "usr-1",
        },
    )

    mock_bus = AsyncMock()
    with (
        patch("app.core.events._EVENT_REGISTRY", {"MetaEvent": MetaEvent}),
        patch("app.workers.outbox.event_bus", mock_bus),
    ):
        await worker._dispatch_event(se)

    mock_bus.publish.assert_called_once()
    published_event: MetaEvent = mock_bus.publish.call_args[0][0]
    assert published_event.event_id == "restored-id"


@pytest.mark.asyncio
async def test_dispatch_event_constructor_raises(worker: OutboxWorker):
    """A direct dispatch failure is re-raised for process_batch to journal."""

    @dataclasses.dataclass
    class BadEvent:
        required: str

        def __post_init__(self) -> None:
            raise ValueError("bad")

    se = make_stored_event(event_type="BadEvent", payload={"required": "x"})

    with (
        patch("app.core.events._EVENT_REGISTRY", {"BadEvent": BadEvent}),
        patch("app.workers.outbox.event_bus", AsyncMock()),
    ):
        with pytest.raises(ValueError):
            await worker._dispatch_event(se)

    assert se.error_count == 0


# ---------------------------------------------------------------------------
# _move_to_dlq tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_move_to_dlq(worker: OutboxWorker):
    """_move_to_dlq adds a FailedOutboxEvent row and marks the event processed."""
    se = make_stored_event(event_type="TestEvent", error_count=3)
    mock_db = MagicMock()
    mock_db.add = MagicMock()

    mock_failed_event_cls = MagicMock()
    mock_instance = MagicMock()
    mock_instance.id = uuid.uuid4()
    mock_failed_event_cls.return_value = mock_instance

    with patch(
        "app.models.failed_outbox_events.FailedOutboxEvent",
        mock_failed_event_cls,
    ):
        await worker._move_to_dlq(mock_db, se, "some error")

    mock_db.add.assert_called_once()
    assert se.processed_at is not None  # marked as processed


# ---------------------------------------------------------------------------
# process_batch tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_process_batch_empty_returns_zero(worker: OutboxWorker):
    """process_batch returns 0 when there are no pending events."""
    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = []

    mock_pending_result = MagicMock()
    mock_pending_result.scalar_one.return_value = 0

    mock_db.execute = AsyncMock(side_effect=[mock_result, mock_pending_result])
    mock_db.commit = AsyncMock()

    with patch("app.workers.outbox.async_session") as mock_cm:
        mock_cm.return_value.__aenter__ = AsyncMock(return_value=mock_db)
        mock_cm.return_value.__aexit__ = AsyncMock(return_value=False)

        result = await worker.process_batch()

    assert result == 0


@pytest.mark.asyncio
async def test_process_batch_successful_dispatch(worker: OutboxWorker):
    """process_batch dispatches events outside Tx 1 and commits per event in Tx 2."""
    se1 = make_stored_event("Evt")
    se2 = make_stored_event("Evt")

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = [se1, se2]

    mock_pending_result = MagicMock()
    mock_pending_result.scalar_one.return_value = 2

    mock_reload_1 = MagicMock()
    mock_reload_1.scalar_one_or_none.return_value = se1
    mock_reload_2 = MagicMock()
    mock_reload_2.scalar_one_or_none.return_value = se2

    mock_db.execute = AsyncMock(
        side_effect=[mock_result, mock_pending_result, mock_reload_1, mock_reload_2]
    )
    mock_db.commit = AsyncMock()

    with (
        patch("app.workers.outbox.async_session") as mock_cm,
        patch.object(worker, "_dispatch_event", new_callable=AsyncMock),
    ):
        mock_cm.return_value.__aenter__ = AsyncMock(return_value=mock_db)
        mock_cm.return_value.__aexit__ = AsyncMock(return_value=False)

        result = await worker.process_batch()

    assert result == 2
    assert mock_db.commit.await_count == 2


@pytest.mark.asyncio
async def test_process_batch_skips_persist_when_row_already_finalized(
    worker: OutboxWorker,
):
    """Concurrent finalization by another pod is a safe no-op in Tx 2."""
    se = make_stored_event("Evt")

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = [se]

    mock_pending_result = MagicMock()
    mock_pending_result.scalar_one.return_value = 1

    mock_missing = MagicMock()
    mock_missing.scalar_one_or_none.return_value = None

    mock_db.execute = AsyncMock(
        side_effect=[mock_result, mock_pending_result, mock_missing]
    )
    mock_db.commit = AsyncMock()

    with (
        patch("app.workers.outbox.async_session") as mock_cm,
        patch.object(worker, "_dispatch_event", new_callable=AsyncMock),
    ):
        mock_cm.return_value.__aenter__ = AsyncMock(return_value=mock_db)
        mock_cm.return_value.__aexit__ = AsyncMock(return_value=False)

        result = await worker.process_batch()

    assert result == 1
    mock_db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_process_batch_dispatch_failure_increments_error(worker: OutboxWorker):
    """When dispatch fails below max_retries, error_count is incremented."""
    worker.max_retries = 3
    se = make_stored_event("Evt", error_count=0)

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = [se]

    mock_pending_result = MagicMock()
    mock_pending_result.scalar_one.return_value = 1

    mock_reload = MagicMock()
    mock_reload.scalar_one_or_none.return_value = se

    mock_db.execute = AsyncMock(
        side_effect=[mock_result, mock_pending_result, mock_reload]
    )
    mock_db.commit = AsyncMock()

    async def dispatch_fail(event: Any) -> None:
        raise RuntimeError("boom")

    with (
        patch("app.workers.outbox.async_session") as mock_cm,
        patch.object(worker, "_dispatch_event", side_effect=dispatch_fail),
    ):
        mock_cm.return_value.__aenter__ = AsyncMock(return_value=mock_db)
        mock_cm.return_value.__aexit__ = AsyncMock(return_value=False)

        result = await worker.process_batch()

    assert result == 1
    assert se.error_count == 1
    assert _OUTBOX_BATCH_RETRY_PENDING.get() is True


@pytest.mark.asyncio
async def test_process_batch_dispatch_failure_hits_dlq_at_max_retries(
    worker: OutboxWorker,
):
    """When dispatch fails and error_count >= max_retries, event goes to DLQ."""
    worker.max_retries = 2
    se = make_stored_event("Evt", error_count=1)  # One away from max

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = [se]

    mock_pending_result = MagicMock()
    mock_pending_result.scalar_one.return_value = 1

    mock_reload = MagicMock()
    mock_reload.scalar_one_or_none.return_value = se

    mock_db.execute = AsyncMock(
        side_effect=[mock_result, mock_pending_result, mock_reload]
    )
    mock_db.add = MagicMock()
    mock_db.commit = AsyncMock()

    async def dispatch_fail(event: Any) -> None:
        raise RuntimeError("boom")

    mock_failed_event = MagicMock()
    mock_failed_event.id = uuid.uuid4()

    with (
        patch("app.workers.outbox.async_session") as mock_cm,
        patch.object(worker, "_dispatch_event", side_effect=dispatch_fail),
        patch(
            "app.models.failed_outbox_events.FailedOutboxEvent",
            return_value=mock_failed_event,
        ),
    ):
        mock_cm.return_value.__aenter__ = AsyncMock(return_value=mock_db)
        mock_cm.return_value.__aexit__ = AsyncMock(return_value=False)

        result = await worker.process_batch()

    assert result == 1
    mock_db.add.assert_called_once()  # DLQ row added


# ---------------------------------------------------------------------------
# run_forever tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_forever_cancels_cleanly(worker: OutboxWorker):
    """run_forever should catch CancelledError and shut down listen_task."""
    call_count = 0

    async def mock_process_batch() -> int:
        nonlocal call_count
        call_count += 1
        raise asyncio.CancelledError

    worker.process_batch = mock_process_batch  # type: ignore[method-assign]

    # _listen_loop will try to connect to a real DB — mock it out
    async def mock_listen_loop() -> None:
        try:
            await asyncio.sleep(9999)
        except asyncio.CancelledError:
            raise

    with patch.object(worker, "_listen_loop", side_effect=mock_listen_loop):
        with pytest.raises(asyncio.CancelledError):
            await worker.run_forever()


@pytest.mark.asyncio
async def test_run_forever_handles_exception_in_loop(worker: OutboxWorker):
    """Non-CancelledError exception in process_batch should be caught and loop continues."""
    call_count = 0

    async def mock_process_batch() -> int:
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            raise ValueError("transient error")
        # On second call, cancel the loop
        raise asyncio.CancelledError

    async def mock_listen_loop() -> None:
        try:
            await asyncio.sleep(9999)
        except asyncio.CancelledError:
            raise

    worker.process_batch = mock_process_batch  # type: ignore[method-assign]

    with (
        patch.object(worker, "_listen_loop", side_effect=mock_listen_loop),
        patch("asyncio.sleep", new_callable=AsyncMock),
    ):
        with pytest.raises(asyncio.CancelledError):
            await worker.run_forever()

    assert call_count >= 2  # both iterations happened


@pytest.mark.asyncio
async def test_run_forever_processed_equals_or_exceeds_batch_size(worker: OutboxWorker):
    """When processed >= batch_size, run_forever should immediately loop without waiting on wakeup_event."""
    worker.batch_size = 2
    call_count = 0

    async def mock_process_batch() -> int:
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            return 2  # processed = batch_size, should not wait!
        # Cancel on second call to break the loop
        raise asyncio.CancelledError

    worker.process_batch = mock_process_batch  # type: ignore[method-assign]

    async def mock_listen_loop() -> None:
        try:
            await asyncio.sleep(9999)
        except asyncio.CancelledError:
            raise

    # Spy on _wakeup_event.wait
    mock_wait = AsyncMock()
    worker._wakeup_event.wait = mock_wait  # type: ignore[method-assign]

    with (
        patch.object(worker, "_listen_loop", side_effect=mock_listen_loop),
        patch("asyncio.sleep", new_callable=AsyncMock),
    ):
        with pytest.raises(asyncio.CancelledError):
            await worker.run_forever()

    # The wakeup wait should NOT be called on the first loop iteration!
    assert call_count >= 2
    mock_wait.assert_not_called()


@pytest.mark.asyncio
async def test_run_forever_drains_underfilled_success_batches_without_poll_wait(
    worker: OutboxWorker,
):
    worker.batch_size = 20
    calls = 0

    async def process_one_successful_head() -> int:
        nonlocal calls
        calls += 1
        if calls <= 3:
            return 1
        raise asyncio.CancelledError

    async def wait_forever() -> None:
        await asyncio.Event().wait()

    worker.process_batch = process_one_successful_head  # type: ignore[method-assign]
    mock_wait = AsyncMock()
    worker._wakeup_event.wait = mock_wait  # type: ignore[method-assign]

    with patch.object(worker, "_listen_loop", side_effect=wait_forever):
        with pytest.raises(asyncio.CancelledError):
            await worker.run_forever()

    assert calls == 4
    mock_wait.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_forever_waits_after_empty_or_all_locked_poll(
    worker: OutboxWorker,
):
    calls = 0

    async def empty_batch_then_cancel() -> int:
        nonlocal calls
        calls += 1
        return 0

    async def wait_forever() -> None:
        await asyncio.Event().wait()

    worker.process_batch = empty_batch_then_cancel  # type: ignore[method-assign]
    mock_wait = AsyncMock(side_effect=asyncio.CancelledError)
    worker._wakeup_event.wait = mock_wait  # type: ignore[method-assign]

    with patch.object(worker, "_listen_loop", side_effect=wait_forever):
        with pytest.raises(asyncio.CancelledError):
            await worker.run_forever()

    assert calls == 1
    mock_wait.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_forever_waits_after_retryable_failure_even_for_full_batch(
    worker: OutboxWorker,
):
    worker.batch_size = 2
    calls = 0

    async def failed_full_batch() -> int:
        nonlocal calls
        calls += 1
        # A second batch means the worker did not wait; end the loop there.
        if calls > 1:
            worker._is_running = False
        _OUTBOX_BATCH_RETRY_PENDING.set(True)
        return worker.batch_size

    async def wait_forever() -> None:
        await asyncio.Event().wait()

    worker.process_batch = failed_full_batch  # type: ignore[method-assign]
    mock_wait = AsyncMock(side_effect=asyncio.CancelledError)
    worker._wakeup_event.wait = mock_wait  # type: ignore[method-assign]

    with patch.object(worker, "_listen_loop", side_effect=wait_forever):
        with pytest.raises(asyncio.CancelledError):
            await worker.run_forever()

    assert calls == 1
    mock_wait.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_forever_waits_after_deferred_underfilled_batch(
    worker: OutboxWorker,
):
    worker.batch_size = 2
    calls = 0

    async def deferred_batch() -> int:
        nonlocal calls
        calls += 1
        _OUTBOX_BATCH_RETRY_PENDING.set(True)
        return 0

    async def wait_forever() -> None:
        await asyncio.Event().wait()

    worker.process_batch = deferred_batch  # type: ignore[method-assign]
    mock_wait = AsyncMock(side_effect=asyncio.CancelledError)
    worker._wakeup_event.wait = mock_wait  # type: ignore[method-assign]

    with patch.object(worker, "_listen_loop", side_effect=wait_forever):
        with pytest.raises(asyncio.CancelledError):
            await worker.run_forever()

    assert calls == 1
    mock_wait.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_forever_retry_marker_isolated_from_overlapping_task(
    worker: OutboxWorker,
):
    calls = 0
    child_entered = asyncio.Event()
    release_child = asyncio.Event()
    child_marked_retry = asyncio.Event()

    async def mark_retry_in_child_task() -> None:
        child_entered.set()
        await release_child.wait()
        _OUTBOX_BATCH_RETRY_PENDING.set(True)
        child_marked_retry.set()

    async def successful_batch_with_overlapping_retry_task() -> int:
        nonlocal calls
        calls += 1
        if calls == 1:
            child = asyncio.create_task(mark_retry_in_child_task())
            await child_entered.wait()
            release_child.set()
            await child_marked_retry.wait()
            await child
            return 1
        raise asyncio.CancelledError

    worker.process_batch = successful_batch_with_overlapping_retry_task  # type: ignore[method-assign]
    mock_wait = AsyncMock()
    worker._wakeup_event.wait = mock_wait  # type: ignore[method-assign]

    async def wait_forever() -> None:
        await asyncio.Event().wait()

    with patch.object(worker, "_listen_loop", side_effect=wait_forever):
        with pytest.raises(asyncio.CancelledError):
            await worker.run_forever()

    assert calls == 2
    mock_wait.assert_not_awaited()


@pytest.mark.asyncio
async def test_process_batch_releases_db_session_before_external_dispatch(
    db_session, monkeypatch
):
    """Only the per-event claim lock, not the batch read, spans dispatch."""
    import contextlib

    from app.models.domain_events import StoredEvent

    active_sessions = 0
    sessions_seen_during_dispatch: list[int] = []

    @contextlib.asynccontextmanager
    async def tracking_session():
        nonlocal active_sessions
        active_sessions += 1
        try:
            yield db_session
        finally:
            active_sessions -= 1

    monkeypatch.setattr("app.workers.outbox.async_session", tracking_session)

    se1 = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=str(uuid.uuid4()),
        payload={"user_id": "u1", "email": "a@example.com"},
    )
    se2 = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=str(uuid.uuid4()),
        payload={"user_id": "u2", "email": "b@example.com"},
    )
    db_session.add_all([se1, se2])
    await db_session.flush()

    worker = OutboxWorker(batch_size=2)

    async def observe_dispatch(_event: Any) -> None:
        sessions_seen_during_dispatch.append(active_sessions)

    monkeypatch.setattr(worker, "_dispatch_event", observe_dispatch)

    processed = await worker.process_batch()
    assert processed == 2
    # The batch read session is closed; the single open session holds the
    # dispatched row's FOR UPDATE SKIP LOCKED claim until its outcome commits.
    assert sessions_seen_during_dispatch == [1, 1]
    await db_session.refresh(se1)
    await db_session.refresh(se2)
    assert se1.processed_at is not None
    assert se2.processed_at is not None


@pytest.mark.asyncio
async def test_process_batch_commits_each_event_independently(db_session, monkeypatch):
    """Commit failure on event #2 must not lose committed progress for event #1."""
    import contextlib

    from app.models.domain_events import StoredEvent

    @contextlib.asynccontextmanager
    async def shared_session():
        yield db_session

    monkeypatch.setattr("app.workers.outbox.async_session", shared_session)

    se1 = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=str(uuid.uuid4()),
        payload={"user_id": "u1", "email": "a@example.com"},
    )
    se2 = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=str(uuid.uuid4()),
        payload={"user_id": "u2", "email": "b@example.com"},
    )
    db_session.add_all([se1, se2])
    await db_session.flush()

    original_commit = db_session.commit
    commit_count = 0

    async def fail_on_second_commit() -> None:
        nonlocal commit_count
        commit_count += 1
        if commit_count == 2:
            raise RuntimeError("transient commit error on event #2")
        await original_commit()

    monkeypatch.setattr(db_session, "commit", fail_on_second_commit)

    worker = OutboxWorker(batch_size=2)
    monkeypatch.setattr(worker, "_dispatch_event", AsyncMock())

    with pytest.raises(RuntimeError, match="transient commit error on event #2"):
        await worker.process_batch()

    assert commit_count == 2
    await db_session.refresh(se1)
    assert se1.processed_at is not None


@pytest.mark.asyncio
async def test_process_batch_throttles_backlog_count_query(db_session, monkeypatch):
    """Idle rapid polls must not run COUNT(*) on every cycle."""
    import contextlib

    @contextlib.asynccontextmanager
    async def shared_session():
        yield db_session

    monkeypatch.setattr("app.workers.outbox.async_session", shared_session)

    count_queries = 0
    original_execute = db_session.execute

    async def spy_execute(statement, *args, **kwargs):
        nonlocal count_queries
        if "count(" in str(statement).lower():
            count_queries += 1
        return await original_execute(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "execute", spy_execute)

    now = 1000.0
    monkeypatch.setattr("app.workers.outbox.time.monotonic", lambda: now)

    worker = OutboxWorker(batch_size=5, backlog_count_interval=30.0)
    assert await worker.process_batch() == 0
    assert await worker.process_batch() == 0
    assert await worker.process_batch() == 0
    assert count_queries == 1

    # After interval elapses, COUNT(*) refreshes again
    now += 31.0
    assert await worker.process_batch() == 0
    assert count_queries == 2


@pytest.mark.asyncio
async def test_process_batch_excludes_in_flight_events_from_concurrent_worker(
    db_session, monkeypatch
):
    """Concurrent worker skips in-flight head and its successor while picking unrelated."""
    import contextlib
    from datetime import UTC, datetime, timedelta

    from app.models.domain_events import StoredEvent

    @contextlib.asynccontextmanager
    async def shared_session():
        yield db_session

    monkeypatch.setattr("app.workers.outbox.async_session", shared_session)

    base = datetime(2026, 1, 1, tzinfo=UTC)
    agg_a = str(uuid.uuid4())
    agg_b = str(uuid.uuid4())
    head = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=agg_a,
        sequence_number=1,
        payload={"user_id": agg_a, "email": "a@example.com"},
        created_at=base,
    )
    successor = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=agg_a,
        sequence_number=2,
        payload={"user_id": agg_a, "email": "a@example.com"},
        created_at=base + timedelta(seconds=1),
    )
    unrelated = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=agg_b,
        sequence_number=1,
        payload={"user_id": agg_b, "email": "b@example.com"},
        created_at=base + timedelta(seconds=2),
    )
    db_session.add_all([head, successor, unrelated])
    await db_session.flush()

    head_started = asyncio.Event()
    release_head = asyncio.Event()
    w1_ids: list[uuid.UUID] = []
    w2_ids: list[uuid.UUID] = []

    async def w1_dispatch(ev: Any) -> None:
        w1_ids.append(ev.id)
        head_started.set()
        await release_head.wait()

    async def w2_dispatch(ev: Any) -> None:
        w2_ids.append(ev.id)

    w1 = OutboxWorker(batch_size=1)
    w2 = OutboxWorker(batch_size=2)
    monkeypatch.setattr(w1, "_dispatch_event", w1_dispatch)
    monkeypatch.setattr(w2, "_dispatch_event", w2_dispatch)

    task1 = asyncio.create_task(w1.process_batch())
    try:
        await asyncio.wait_for(head_started.wait(), timeout=2)
        assert await w2.process_batch() == 1
        assert w2_ids == [unrelated.id]
        # Second poll while head is still in-flight must NOT pick head or successor
        assert await w2.process_batch() == 0
    finally:
        release_head.set()
        assert await asyncio.wait_for(task1, timeout=2) == 1

    assert w1_ids == [head.id]
    # Once head commits, successor becomes eligible
    assert await w2.process_batch() == 1
    assert w2_ids == [unrelated.id, successor.id]


@pytest.mark.asyncio
@pytest.mark.parametrize("first_attempt_fails", [False, True])
async def test_workers_sharing_a_fetched_row_cannot_both_claim_it(
    db_session, monkeypatch, first_attempt_fails: bool
):
    """Separate worker processes that fetched one row dispatch it exactly once."""
    import contextlib

    from app.models.domain_events import StoredEvent
    from app.workers import outbox as outbox_module

    @contextlib.asynccontextmanager
    async def shared_session():
        yield db_session

    monkeypatch.setattr("app.workers.outbox.async_session", shared_session)
    # Worker processes do not share the process-local in-flight registry.
    monkeypatch.setattr(outbox_module, "_IN_FLIGHT_EVENT_IDS", set())

    event = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=str(uuid.uuid4()),
        payload={"user_id": "u1", "email": "a@example.com"},
    )
    db_session.add(event)
    await db_session.flush()

    first = OutboxWorker(batch_size=1)
    second = OutboxWorker(batch_size=1)
    first_snapshot, _ = await first._fetch_batch()
    outbox_module._IN_FLIGHT_EVENT_IDS.clear()
    second_snapshot, _ = await second._fetch_batch()
    assert [ev.id for ev in first_snapshot] == [event.id]
    assert [ev.id for ev in second_snapshot] == [event.id]

    dispatches: list[tuple[str, uuid.UUID]] = []

    async def first_dispatch(ev: Any) -> None:
        dispatches.append(("first", ev.id))
        if first_attempt_fails:
            raise RuntimeError("broker unavailable")

    async def second_dispatch(ev: Any) -> None:
        dispatches.append(("second", ev.id))

    monkeypatch.setattr(first, "_dispatch_event", first_dispatch)
    monkeypatch.setattr(second, "_dispatch_event", second_dispatch)

    assert await first._process_claimed_event(first_snapshot[0]) == 0
    # The second snapshot is stale: the row is resolved or carries a new
    # error count, so its claim must not dispatch the event again.
    assert await second._process_claimed_event(second_snapshot[0]) == 0

    assert dispatches == [("first", event.id)]
    await db_session.refresh(event)
    if first_attempt_fails:
        assert event.processed_at is None
        assert event.error_count == 1
    else:
        assert event.processed_at is not None
        assert event.error_count == 0


@pytest.mark.asyncio
async def test_process_batch_poison_pill_dlq_runtime_error_marks_failed_and_commits(
    db_session, monkeypatch
):
    """Mark malformed terminal MFA event failed without a DLQ row or pending retry.

    Verifies the failed event is committed without creating a DLQ row or leaving
    retry pending.
    """
    import contextlib

    from sqlalchemy import select

    from app.models.domain_events import StoredEvent
    from app.models.failed_outbox_events import FailedOutboxEvent

    @contextlib.asynccontextmanager
    async def shared_session():
        yield db_session

    monkeypatch.setattr("app.workers.outbox.async_session", shared_session)

    se = StoredEvent(
        id=uuid.uuid4(),
        event_type="auth.mfa_email.requested",
        aggregate_type="MfaChallenge",
        aggregate_id=str(uuid.uuid4()),
        payload={"delivery_id": "not-a-valid-uuid"},
        error_count=0,
    )
    db_session.add(se)
    await db_session.flush()

    worker = OutboxWorker(batch_size=1, max_retries=1)
    monkeypatch.setattr(
        worker, "_dispatch_event", AsyncMock(side_effect=ValueError("delivery failed"))
    )

    assert await worker.process_batch() == 1
    await db_session.refresh(se)
    assert se.error_count == 1
    assert se.status == "failed"
    assert se.processed_at is not None
    assert _OUTBOX_BATCH_RETRY_PENDING.get() is False
    dlq_rows = (
        (
            await db_session.execute(
                select(FailedOutboxEvent).where(
                    FailedOutboxEvent.original_event_id == se.id
                )
            )
        )
        .scalars()
        .all()
    )
    assert dlq_rows == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("exc_type", "exc_message"),
    [
        (ConnectionError, "session exit failed"),
        (asyncio.CancelledError, None),
    ],
    ids=["connection-error", "cancelled-error"],
)
async def test_process_batch_releases_in_flight_ids_when_fetch_session_exit_fails(
    db_session,
    monkeypatch: pytest.MonkeyPatch,
    exc_type: type[BaseException],
    exc_message: str | None,
) -> None:
    """Failing async_session().__aexit__ during fetch must not leak in-flight IDs."""
    from app.models.domain_events import StoredEvent
    from app.workers import outbox as outbox_module

    failed_once = False

    class _SharedSession:
        async def __aenter__(self) -> Any:
            return db_session

        async def __aexit__(
            self,
            exc_type_arg: type[BaseException] | None,
            exc: BaseException | None,
            tb: Any,
        ) -> bool:
            nonlocal failed_once
            if not failed_once:
                failed_once = True
                if exc_message is not None:
                    raise exc_type(exc_message)
                raise exc_type()
            return False

    monkeypatch.setattr(outbox_module, "async_session", _SharedSession)
    monkeypatch.setattr(outbox_module, "_IN_FLIGHT_EVENT_IDS", set())

    event = StoredEvent(
        id=uuid.uuid4(),
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id=str(uuid.uuid4()),
        payload={"user_id": "u1", "email": "a@example.com"},
    )
    db_session.add(event)
    await db_session.flush()

    worker = OutboxWorker(batch_size=1)
    dispatches: list[uuid.UUID] = []

    async def record_dispatch(ev: Any) -> None:
        dispatches.append(ev.id)

    monkeypatch.setattr(worker, "_dispatch_event", record_dispatch)

    try:
        with pytest.raises(exc_type, match=exc_message):
            await worker.process_batch()
        assert event.id not in outbox_module._IN_FLIGHT_EVENT_IDS

        assert await worker.process_batch() == 1
        assert dispatches == [event.id]
        await db_session.refresh(event)
        assert event.processed_at is not None
    finally:
        outbox_module._IN_FLIGHT_EVENT_IDS.discard(event.id)


# ---------------------------------------------------------------------------
# The push loop: a slow push batch never holds back other events
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_forever_drains_push_events_in_a_loop_of_their_own(monkeypatch):
    main = OutboxWorker(poll_interval=2.5, batch_size=7, max_retries=4)
    drained: list[OutboxWorker] = []
    both_draining = asyncio.Event()

    async def drain(self: OutboxWorker) -> None:
        drained.append(self)
        if len(drained) == 2:
            both_draining.set()
        await both_draining.wait()

    monkeypatch.setattr(OutboxWorker, "_drain", drain)
    monkeypatch.setattr(main, "_listen_loop", AsyncMock())

    await asyncio.wait_for(main.run_forever(), timeout=5)

    (push,) = [worker for worker in drained if worker is not main]
    assert (push.push_only, main.push_only) == (True, False)
    assert (push.poll_interval, push.batch_size, push.max_retries) == (2.5, 7, 4)
    assert push._is_running is True
    assert main._push_worker is None


@pytest.mark.asyncio
async def test_a_notification_wakes_both_loops_and_stop_ends_both() -> None:
    main = OutboxWorker()
    push = OutboxWorker(push_only=True)
    main._push_worker = push
    main._is_running = push._is_running = True

    main._on_notification()
    assert main._wakeup_event.is_set()
    assert push._wakeup_event.is_set()

    push._wakeup_event.clear()
    await main.stop()
    assert (main._is_running, push._is_running) == (False, False)
    assert push._wakeup_event.is_set()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kwargs", "has_push_loop", "expected"),
    [
        ({}, True, ["news.created"]),
        ({"push_only": True}, False, ["notification.delivery_requested"]),
        ({}, False, ["news.created", "notification.delivery_requested"]),
    ],
    ids=["beside-a-push-loop", "the-push-loop", "one-batch-by-hand"],
)
async def test_each_loop_takes_its_own_events(
    db_session, monkeypatch, kwargs, has_push_loop, expected
):
    from app.models.domain_events import StoredEvent

    db_session.add_all(
        StoredEvent(
            id=uuid.uuid4(),
            event_type=event_type,
            aggregate_type=event_type,
            aggregate_id=str(uuid.uuid4()),
            payload={},
        )
        for event_type in ("notification.delivery_requested", "news.created")
    )
    await db_session.commit()
    worker = OutboxWorker(batch_size=10, **kwargs)
    if has_push_loop:
        worker._push_worker = OutboxWorker(push_only=True)
    dispatched: list[str] = []

    async def record(event: Any) -> None:
        dispatched.append(event.event_type)

    monkeypatch.setattr(worker, "_dispatch_event", record)

    await worker.process_batch()

    assert sorted(dispatched) == expected
