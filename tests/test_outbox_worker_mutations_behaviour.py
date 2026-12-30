"""Behavioral tests for outbox worker restart and listener retries."""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime
from pathlib import Path

import asyncpg
import pytest

from app.workers.outbox import OutboxWorker, _ClaimedEvent


def _make_claimed_event(event_id: uuid.UUID) -> _ClaimedEvent:
    return _ClaimedEvent(
        id=event_id,
        event_type="chat.message.created",
        aggregate_type="Chat",
        aggregate_id=str(uuid.uuid4()),
        aggregate_id_uuid=None,
        sequence_number=None,
        payload={},
        metadata_=None,
        error_count=0,
        created_at=datetime(2026, 1, 1, tzinfo=UTC),
    )


@pytest.mark.asyncio
async def test_outbox_worker_restarts_cleanly_after_stop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = OutboxWorker(poll_interval=0.01)
    await worker.stop()

    first = _make_claimed_event(uuid.uuid4())
    second = _make_claimed_event(uuid.uuid4())
    processed: list[uuid.UUID] = []
    fetch_calls = 0

    async def fake_listen_loop() -> None:
        await asyncio.Event().wait()

    async def fake_push_loop(_target: OutboxWorker) -> None:
        return None

    async def fake_fetch_batch() -> tuple[list[_ClaimedEvent], int]:
        nonlocal fetch_calls
        fetch_calls += 1
        if fetch_calls == 1:
            return [first, second], 2
        await worker.stop()
        return [], 0

    async def fake_process_claimed_event(claimed: _ClaimedEvent) -> int:
        processed.append(claimed.id)
        await worker.stop()
        return 0

    monkeypatch.setattr(worker, "_listen_loop", fake_listen_loop)
    monkeypatch.setattr(worker, "_push_loop", fake_push_loop)
    monkeypatch.setattr(worker, "_fetch_batch", fake_fetch_batch)
    monkeypatch.setattr(worker, "_process_claimed_event", fake_process_claimed_event)

    await asyncio.wait_for(worker.run_forever(), timeout=5.0)

    assert processed == [first.id]
    assert fetch_calls == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        pytest.param(
            asyncpg.PostgresConnectionError("lost"),
            id="postgres-connection-error",
        ),
        pytest.param(
            asyncpg.CrashShutdownError("crash"),
            id="crash-shutdown",
        ),
    ],
)
async def test_listen_loop_retries_transient_postgres_and_shutdown_errors(
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
) -> None:
    worker = OutboxWorker(poll_interval=0.01)
    worker._is_running = True
    attempts = 0

    async def fail_once_then_stop(*_args: object, **_kwargs: object) -> object:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise error
        worker._is_running = False
        raise asyncio.CancelledError()

    async def no_pause(seconds: float) -> None:
        del seconds

    monkeypatch.setattr(asyncpg, "connect", fail_once_then_stop)
    monkeypatch.setattr(asyncio, "sleep", no_pause)

    await worker._listen_loop()

    assert attempts == 2


@pytest.mark.asyncio
async def test_main_waits_for_worker_drain_with_bounded_timeout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib

    import app.workers.outbox as outbox

    monkeypatch.setenv("OUTBOX_WORKER_RUNTIME_DIR", str(tmp_path))
    database = importlib.import_module("app.core.database")
    events = importlib.import_module("app.core.events")
    nats_module = importlib.import_module("app.core.nats_broker")
    handlers = importlib.import_module("app.services.event_handlers")

    async def noop_async(*_args: object, **_kwargs: object) -> None:
        return None

    ready = asyncio.Event()

    async def trigger_stop(stop_event: asyncio.Event) -> None:
        await ready.wait()
        stop_event.set()

    order: list[str] = []
    worker_tasks: list[asyncio.Task[None]] = []

    async def idle_worker(self: OutboxWorker) -> None:
        del self
        task = asyncio.current_task()
        if task is not None:
            worker_tasks.append(task)
        ready.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            order.append("cancel")
            raise

    original_stop = outbox.OutboxWorker.stop

    async def track_stop(self: OutboxWorker) -> None:
        assert len(worker_tasks) == 1
        assert worker_tasks[0].cancelling() == 0
        order.append("stop")
        await original_stop(self)

    observed_timeouts: list[float | None] = []

    async def capture_wait(
        aws: list[asyncio.Task[None]], *, timeout: float | None = None
    ) -> tuple[set[object], set[object]]:
        order.append("wait")
        assert len(worker_tasks) == 1
        assert list(aws) == worker_tasks
        assert not worker_tasks[0].done()
        assert not worker_tasks[0].cancelled()
        assert worker_tasks[0].cancelling() == 0
        observed_timeouts.append(timeout)
        return set(), set()

    monkeypatch.setattr(database, "init_database", lambda: None)
    monkeypatch.setattr(database, "wait_db", noop_async)
    monkeypatch.setattr(events, "register_event_listeners", noop_async)
    monkeypatch.setattr(handlers, "configure_event_handlers", lambda: None)
    monkeypatch.setattr(nats_module.broker, "connect", noop_async)
    monkeypatch.setattr(nats_module.broker, "close", noop_async)
    monkeypatch.setattr(outbox, "_wait_for_signals", trigger_stop)
    monkeypatch.setattr(outbox.OutboxWorker, "run_forever", idle_worker)
    monkeypatch.setattr(outbox.OutboxWorker, "stop", track_stop)
    monkeypatch.setattr(outbox.asyncio, "wait", capture_wait)

    await outbox.main()

    assert observed_timeouts == [8.0]
    assert order == ["stop", "wait", "cancel"]
