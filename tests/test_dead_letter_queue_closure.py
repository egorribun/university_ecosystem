from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call

import pytest

import app.workers.dead_letter_queue as dlq_module
from app.models.dead_letter import JobStatus
from app.workers.dead_letter_queue import (
    DeadLetterQueue,
)
from tests.helpers.log_events import captured_log_events


def _job(*, retry_count: int = 0, max_retries: int = 3) -> SimpleNamespace:
    return SimpleNamespace(
        id=7,
        job_type="sync_record",
        job_hash="hash-value",
        payload='{"record_id": 42}',
        status=JobStatus.PENDING.value,
        retry_count=retry_count,
        max_retries=max_retries,
        next_retry_at=None,
        error_message=None,
        updated_at=None,
    )


@pytest.mark.asyncio
async def test_replay_without_handler_fails_safely_instead_of_losing_job() -> None:
    session = AsyncMock()
    queue = DeadLetterQueue(session)
    job = _job()
    queue.get_jobs_ready_for_retry = AsyncMock(side_effect=[[job], []])

    success, failed = await queue.auto_replay_jobs(
        handler=None,
        rate_limit_delay=0,
    )

    assert (success, failed) == (0, 1)
    assert job.status == JobStatus.PENDING.value
    assert job.error_message == (
        "No DB DLQ replay handler is configured for job type 'sync_record'"
    )


@pytest.mark.asyncio
async def test_circuit_breaker_denial_halts_replay_without_refetching() -> None:
    session = AsyncMock()
    queue = DeadLetterQueue(session)
    queue.get_jobs_ready_for_retry = AsyncMock(return_value=[_job()])
    queue.mark_job_retrying = AsyncMock()
    circuit_breaker = MagicMock()
    circuit_breaker.state.name = "CLOSED"
    circuit_breaker.admit_request.return_value = SimpleNamespace(allowed=False)

    assert await queue.auto_replay_jobs(
        handler=AsyncMock(),
        circuit_breaker=circuit_breaker,
        max_batches=3,
        rate_limit_delay=0,
    ) == (0, 0)

    queue.get_jobs_ready_for_retry.assert_awaited_once_with(limit=10)
    queue.mark_job_retrying.assert_not_awaited()


@pytest.mark.asyncio
async def test_replay_skips_when_lock_is_held_unless_forced() -> None:
    session = AsyncMock()
    queue = DeadLetterQueue(session)
    lock = DeadLetterQueue._replay_lock
    await lock.acquire()
    try:
        assert await queue.auto_replay_jobs(handler=AsyncMock()) == (0, 0)
    finally:
        lock.release()
    queue.get_jobs_ready_for_retry = AsyncMock(return_value=[])
    assert await queue.auto_replay_jobs(handler=AsyncMock(), force=True) == (0, 0)


@pytest.mark.asyncio
async def test_open_circuit_and_zero_batches_stop_without_querying() -> None:
    queue = DeadLetterQueue(AsyncMock())
    queue.get_jobs_ready_for_retry = AsyncMock(return_value=[])
    circuit_breaker = MagicMock()
    circuit_breaker.state.name = "OPEN"

    assert await queue.auto_replay_jobs(
        handler=AsyncMock(), circuit_breaker=circuit_breaker
    ) == (0, 0)
    queue.get_jobs_ready_for_retry.assert_not_awaited()

    assert await queue.auto_replay_jobs(handler=AsyncMock(), max_batches=0) == (0, 0)


@pytest.mark.asyncio
async def test_replay_records_circuit_success_and_permanent_failure() -> None:
    session = AsyncMock()
    queue = DeadLetterQueue(session)
    successful = _job()
    permanent = _job(retry_count=2, max_retries=3)
    queue.get_jobs_ready_for_retry = AsyncMock(
        side_effect=[[successful, permanent], []]
    )
    circuit_breaker = MagicMock()
    circuit_breaker.state.name = "CLOSED"
    admissions = [SimpleNamespace(allowed=True), SimpleNamespace(allowed=True)]
    circuit_breaker.admit_request.side_effect = admissions

    async def handler(job_type: str, payload: dict[str, object]) -> None:
        if payload["record_id"] == 42 and job_type == "sync_record":
            if successful.status == JobStatus.COMPLETED.value:
                raise OSError("permanent downstream failure")

    success, failed = await queue.auto_replay_jobs(
        handler=handler,
        circuit_breaker=circuit_breaker,
        rate_limit_delay=0,
    )

    assert (success, failed) == (1, 1)
    assert permanent.status == JobStatus.FAILED.value
    assert permanent.next_retry_at is None
    circuit_breaker.record_success.assert_called_once_with(admissions[0])
    circuit_breaker.record_failure.assert_called_once_with(admissions[1])
    assert circuit_breaker.abandon_request.call_args_list == [
        call(admissions[0]),
        call(admissions[1]),
    ]


@pytest.mark.asyncio
async def test_replay_continues_to_followup_batches_after_successful_batch() -> None:
    session = AsyncMock()
    queue = DeadLetterQueue(session)
    first = _job()
    second = _job()
    queue.get_jobs_ready_for_retry = AsyncMock(side_effect=[[first], [second], []])
    handler = AsyncMock()

    assert await queue.auto_replay_jobs(handler=handler, rate_limit_delay=0) == (2, 0)

    assert handler.await_count == 2
    assert queue.get_jobs_ready_for_retry.await_count == 3
    assert all(
        call.kwargs == {"limit": 10}
        for call in queue.get_jobs_ready_for_retry.await_args_list
    )


@pytest.mark.asyncio
async def test_replay_flushes_after_each_completed_batch() -> None:
    session = AsyncMock()
    queue = DeadLetterQueue(session)
    queue.mark_job_retrying = AsyncMock()
    queue.mark_job_completed = AsyncMock()
    queue.get_jobs_ready_for_retry = AsyncMock(side_effect=[[_job()], [_job()], []])

    result = await queue.auto_replay_jobs(handler=AsyncMock(), rate_limit_delay=0)

    assert result == (2, 0)
    assert session.flush.await_count == 2


_NOW = datetime(2026, 5, 4, 12, 0, tzinfo=UTC)


class _Clock(datetime):
    """A fixed clock on a host whose local time is five hours ahead of UTC."""

    @classmethod
    def now(cls, tz=None):
        if tz is None:
            return (_NOW + timedelta(hours=5)).replace(tzinfo=None)
        return _NOW.astimezone(tz)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dlq_module, "datetime", _Clock)


@pytest.fixture
def replay_lock(monkeypatch: pytest.MonkeyPatch) -> asyncio.Lock:
    lock = asyncio.Lock()
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", lock)
    return lock


def _queue_of(*batches: list) -> DeadLetterQueue:
    queue = DeadLetterQueue(AsyncMock())
    queue.get_jobs_ready_for_retry = AsyncMock(side_effect=[*batches, []])
    return queue


async def _fail(job_type: str, payload: dict) -> None:
    raise OSError("downstream " + "x" * 300)


async def test_replay_stops_after_ten_batches_by_default(replay_lock) -> None:
    queue = DeadLetterQueue(AsyncMock())
    queue.get_jobs_ready_for_retry = AsyncMock(return_value=[_job()])
    seen: list[bool] = []

    async def handler(job_type: str, payload: dict) -> None:
        seen.append(DeadLetterQueue._is_replaying)

    result = await queue.auto_replay_jobs(handler=handler, rate_limit_delay=0)

    assert result == (10, 0)
    assert seen == [True] * 10
    assert DeadLetterQueue._is_replaying is False


@pytest.mark.parametrize(
    ("options", "pauses"),
    [({}, [0.05]), ({"rate_limit_delay": 0.5}, [0.5]), ({"rate_limit_delay": 0}, [])],
    ids=["default", "configured", "disabled"],
)
async def test_replay_pauses_between_jobs_as_configured(
    replay_lock, monkeypatch: pytest.MonkeyPatch, options: dict, pauses: list
) -> None:
    pause = AsyncMock()
    monkeypatch.setattr(dlq_module.asyncio, "sleep", pause)

    await _queue_of([_job()]).auto_replay_jobs(handler=AsyncMock(), **options)

    assert [c.args[0] for c in pause.await_args_list] == pauses


@pytest.mark.parametrize(
    ("previous_retries", "delay"), [(0, 120.25), (2, 480.25), (9, 3600)]
)
async def test_failed_replay_is_rescheduled_with_bounded_exponential_backoff(
    replay_lock,
    clock: None,
    monkeypatch: pytest.MonkeyPatch,
    previous_retries: int,
    delay: float,
) -> None:
    jitter_ranges: list[tuple[float, float]] = []

    def pick(low: float, high: float) -> float:
        jitter_ranges.append((low, high))
        return 0.25

    monkeypatch.setattr(dlq_module.random, "uniform", pick)
    job = _job(retry_count=previous_retries, max_retries=20)

    with captured_log_events(dlq_module) as events:
        result = await _queue_of([job]).auto_replay_jobs(
            handler=_fail, rate_limit_delay=0
        )

    due = _NOW + timedelta(seconds=delay)
    assert result == (0, 1)
    assert jitter_ranges == [(0, 0.5)]
    assert (job.status, job.next_retry_at, job.updated_at) == ("pending", due, _NOW)
    assert events == [
        {
            "event": "DB DLQ job %d failed, scheduled retry #%d at %s",
            "positional_args": (7, previous_retries + 1, due.isoformat()),
            "log_level": "warning",
        }
    ]


async def test_exhausted_replay_is_reported_with_a_shortened_error(
    replay_lock,
) -> None:
    jobs = [_job(retry_count=2), _job(retry_count=2)]

    with captured_log_events(dlq_module) as events:
        result = await _queue_of(jobs).auto_replay_jobs(
            handler=_fail, rate_limit_delay=0
        )

    assert result == (0, 2)
    stored = "downstream " + "x" * 300
    assert [job.error_message for job in jobs] == [stored, stored]
    assert events == 2 * [
        {
            "event": "DB DLQ job %d permanently failed after %d retries: %s",
            "positional_args": (7, 3, stored[:200]),
            "log_level": "error",
        }
    ]


async def test_contended_quarantine_is_reported_by_job_id(replay_lock) -> None:
    contention = dlq_module.DeadLetterQuarantineContentionError()
    job = _job()

    with captured_log_events(dlq_module) as events:
        await _queue_of([job]).auto_replay_jobs(
            handler=AsyncMock(side_effect=contention), rate_limit_delay=0
        )

    assert job.error_message == str(contention)
    assert events[0] == {
        "event": "DB DLQ auth payload quarantine contended: job_id=%d",
        "positional_args": (7,),
        "log_level": "error",
    }


async def test_unreplayable_auth_jobs_are_tombstoned_and_counted(
    replay_lock, clock: None
) -> None:
    jobs = [_job(), _job()]
    for job in jobs:
        job.job_type = "app.tasks.email.send_auth_email"
    queue = _queue_of(jobs)
    queue.quarantine_auth_payload = AsyncMock()
    handler = AsyncMock()

    with captured_log_events(dlq_module) as events:
        result = await queue.auto_replay_jobs(handler=handler, rate_limit_delay=0)

    assert result == (0, 2)
    handler.assert_not_awaited()
    for job in jobs:
        assert job.status == "failed"
        assert job.next_retry_at is None
        assert job.updated_at == _NOW
        assert job.payload == dlq_module._QUARANTINED_AUTH_PAYLOAD
        assert job.error_message == dlq_module._QUARANTINED_AUTH_PAYLOAD
    assert events == 2 * [
        {
            "event": "DB DLQ auth job %d quarantined and marked permanently failed",
            "positional_args": (7,),
            "log_level": "warning",
        }
    ]


@pytest.mark.parametrize("state", ["OPEN", SimpleNamespace(name="OPEN")])
async def test_open_breaker_halts_replay_and_says_so(replay_lock, state) -> None:
    queue = _queue_of([_job()])

    with captured_log_events(dlq_module) as events:
        result = await queue.auto_replay_jobs(
            handler=AsyncMock(), circuit_breaker=SimpleNamespace(state=state)
        )

    assert result == (0, 0)
    queue.get_jobs_ready_for_retry.assert_not_awaited()
    assert events == [
        {
            "event": "Circuit breaker is OPEN; halting DB DLQ auto-replay",
            "log_level": "warning",
        }
    ]


async def test_unforced_replay_asks_the_breaker_without_forcing(replay_lock) -> None:
    breaker = MagicMock()
    breaker.state.name = "CLOSED"

    await _queue_of([_job()]).auto_replay_jobs(
        handler=AsyncMock(), circuit_breaker=breaker, rate_limit_delay=0
    )

    breaker.admit_request.assert_called_once_with(force=False)


async def test_second_replay_is_skipped_while_one_runs(replay_lock) -> None:
    queue = _queue_of([_job()])
    await replay_lock.acquire()
    try:
        with captured_log_events(dlq_module) as events:
            assert await queue.auto_replay_jobs(handler=AsyncMock()) == (0, 0)
    finally:
        replay_lock.release()

    queue.get_jobs_ready_for_retry.assert_not_awaited()
    assert events == [
        {
            "event": (
                "DB DLQ auto-replay already in progress; skipping thundering herd"
            ),
            "log_level": "info",
        }
    ]


async def test_forced_replay_gives_up_on_a_lock_that_stays_held(
    replay_lock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(dlq_module, "_REPLAY_LOCK_WAIT_SECONDS", 0.01)
    queue = _queue_of([_job()])
    await replay_lock.acquire()
    attempt: asyncio.Task | None = None
    try:
        with captured_log_events(dlq_module) as events:
            attempt = asyncio.create_task(
                queue.auto_replay_jobs(handler=AsyncMock(), force=True)
            )
            done, _ = await asyncio.wait({attempt}, timeout=2)
        assert attempt in done
        assert attempt.result() == (0, 0)
    finally:
        if attempt is not None and not attempt.done():
            attempt.cancel()
            await asyncio.gather(attempt, return_exceptions=True)
        replay_lock.release()

    queue.get_jobs_ready_for_retry.assert_not_awaited()
    assert events == [
        {
            "event": "DB DLQ auto-replay lock acquisition timed out; skipping",
            "log_level": "warning",
        }
    ]


async def _bind_to_running_loop(lock: asyncio.Lock) -> None:
    """A contended acquire ties an asyncio lock to the current event loop."""
    await lock.acquire()
    waiter = asyncio.create_task(lock.acquire())
    await asyncio.sleep(0)
    waiter.cancel()
    await asyncio.gather(waiter, return_exceptions=True)
    lock.release()


async def test_replay_lock_is_kept_within_one_event_loop(replay_lock) -> None:
    assert DeadLetterQueue._get_replay_lock() is replay_lock

    await _bind_to_running_loop(replay_lock)

    assert DeadLetterQueue._get_replay_lock() is replay_lock


async def test_replay_lock_of_another_event_loop_is_replaced_when_free(
    replay_lock,
) -> None:
    await asyncio.to_thread(asyncio.run, _bind_to_running_loop(replay_lock))

    lock = DeadLetterQueue._get_replay_lock()

    assert lock is not replay_lock
    assert DeadLetterQueue._get_replay_lock() is lock
