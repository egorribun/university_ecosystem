"""Shutdown and early-stop tests for the outbox push loop."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest

from app.workers.outbox import OutboxWorker


@pytest.mark.asyncio
async def test_stop_drains_in_flight_push_batch_without_cancelling_push_task(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = OutboxWorker(poll_interval=60.0)
    main_entered = asyncio.Event()
    push_in_flight = asyncio.Event()
    release_push = asyncio.Event()
    main_drain_done = asyncio.Event()
    push_task_ref: list[asyncio.Task[None]] = []
    push_cancelled = False
    push_completed = False

    async def _fake_listen() -> None:
        await asyncio.Event().wait()

    original_drain = OutboxWorker._drain
    original_push_loop = OutboxWorker._push_loop

    async def _tracked_drain(self: OutboxWorker) -> None:
        try:
            await original_drain(self)
        finally:
            if not self.push_only:
                main_drain_done.set()

    async def _tracked_push_loop(self: OutboxWorker, target: OutboxWorker) -> None:
        current = asyncio.current_task()
        if current is not None:
            push_task_ref.append(current)
        await original_push_loop(self, target)

    async def _fake_process_batch(self: OutboxWorker) -> int:
        nonlocal push_cancelled, push_completed
        if self.push_only:
            push_in_flight.set()
            try:
                await release_push.wait()
            except asyncio.CancelledError:
                push_cancelled = True
                raise
            push_completed = True
            return 0
        main_entered.set()
        return 0

    monkeypatch.setattr(worker, "_listen_loop", _fake_listen)
    monkeypatch.setattr(OutboxWorker, "_drain", _tracked_drain)
    monkeypatch.setattr(OutboxWorker, "_push_loop", _tracked_push_loop)
    monkeypatch.setattr(OutboxWorker, "process_batch", _fake_process_batch)

    run_task = asyncio.create_task(worker.run_forever())
    try:
        await asyncio.wait_for(
            asyncio.gather(main_entered.wait(), push_in_flight.wait()),
            timeout=5.0,
        )
        await worker.stop()
        await asyncio.wait_for(main_drain_done.wait(), timeout=5.0)
        # Yield two event-loop turns so shutdown enters finally and delivers any cancellation.
        loop = asyncio.get_running_loop()
        for _ in range(2):
            turn = loop.create_future()
            loop.call_soon(turn.set_result, None)
            await turn

        assert len(push_task_ref) == 1
        assert push_task_ref[0].cancelling() == 0
        assert not push_task_ref[0].cancelled()
        assert not run_task.done()
        assert push_cancelled is False

        release_push.set()
        await asyncio.wait_for(run_task, timeout=5.0)

        assert push_completed is True
        assert push_cancelled is False
        assert worker._push_worker is None
    finally:
        release_push.set()
        if not run_task.done():
            run_task.cancel()
            await asyncio.gather(run_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_push_loop_returns_without_fetching_when_stop_already_requested(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = OutboxWorker(poll_interval=60.0)
    push_worker = OutboxWorker(poll_interval=60.0, push_only=True)
    push_worker._stop_requested = True
    push_worker._is_running = False

    async def _stop_on_unexpected_fetch() -> tuple[list[object], int]:
        # Stop the loop immediately if the buggy path enters _drain.
        push_worker._is_running = False
        push_worker._wakeup_event.set()
        return [], 0

    fetch_mock = AsyncMock(side_effect=_stop_on_unexpected_fetch)
    monkeypatch.setattr(push_worker, "_fetch_batch", fetch_mock)

    await worker._push_loop(push_worker)

    assert fetch_mock.await_count == 0
    assert push_worker._is_running is False


@pytest.mark.asyncio
async def test_run_forever_cancels_auxiliary_tasks_when_drain_exits_without_stop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = OutboxWorker(poll_interval=60.0)
    push_started = asyncio.Event()
    main_exited = asyncio.Event()
    listen_cancelled = False
    push_cancelled = False

    async def _fake_listen() -> None:
        nonlocal listen_cancelled
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            listen_cancelled = True
            raise

    async def _fake_process_batch(self: OutboxWorker) -> int:
        nonlocal push_cancelled
        if self.push_only:
            push_started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                push_cancelled = True
                raise
            return 0
        await push_started.wait()
        self._is_running = False
        main_exited.set()
        return 1

    monkeypatch.setattr(worker, "_listen_loop", _fake_listen)
    monkeypatch.setattr(OutboxWorker, "process_batch", _fake_process_batch)

    await asyncio.wait_for(worker.run_forever(), timeout=5.0)

    assert worker._stop_requested is False
    assert main_exited.is_set()
    assert listen_cancelled is True
    assert push_cancelled is True
    assert worker._push_worker is None
