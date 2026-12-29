"""Behavioral tests for outbox worker shutdown, restart, and listener retries."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import asyncpg
import pytest

from app.workers import outbox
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
async def test_outbox_main_waits_exact_eight_seconds_for_in_flight_drain(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr("app.core.database.init_database", lambda: None)
    monkeypatch.setattr("app.core.database.wait_db", AsyncMock())
    monkeypatch.setattr("app.core.events.register_event_listeners", AsyncMock())
    monkeypatch.setattr(
        "app.services.event_handlers.configure_event_handlers", lambda: None
    )

    async def stop_on_signal(stop_event: asyncio.Event) -> None:
        stop_event.set()

    monkeypatch.setattr(outbox, "_wait_for_signals", stop_on_signal)
    monkeypatch.setenv("OUTBOX_WORKER_RUNTIME_DIR", str(tmp_path / "runtime"))

    observed_timeouts: list[float | None] = []
    real_wait = asyncio.wait

    async def record_wait(
        fs: Iterable[asyncio.Future[Any]],
        *,
        timeout: float | None = None,
        return_when: str = asyncio.ALL_COMPLETED,
    ) -> tuple[set[asyncio.Future[Any]], set[asyncio.Future[Any]]]:
        observed_timeouts.append(timeout)
        return await real_wait(fs, timeout=timeout, return_when=return_when)

    monkeypatch.setattr(outbox.asyncio, "wait", record_wait)
    worker = SimpleNamespace(run_forever=AsyncMock(), stop=AsyncMock())

    with (
        patch.object(outbox, "OutboxWorker", return_value=worker),
        patch("app.core.nats_broker.broker.connect", new_callable=AsyncMock),
        patch("app.core.nats_broker.broker.close", new_callable=AsyncMock),
    ):
        await outbox.main()

    assert observed_timeouts == [8.0]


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
            asyncpg.InsufficientResourcesError("no slots"),
            id="insufficient-resources",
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
    paused_for: list[float] = []

    async def fail_once_then_stop(*_args: object, **_kwargs: object) -> object:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise error
        worker._is_running = False
        raise asyncio.CancelledError()

    async def no_pause(seconds: float) -> None:
        paused_for.append(seconds)

    monkeypatch.setattr(asyncpg, "connect", fail_once_then_stop)
    monkeypatch.setattr(asyncio, "sleep", no_pause)

    await worker._listen_loop()

    assert attempts == 2
    assert paused_for == [5]
