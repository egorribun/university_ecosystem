"""Behavioural tests for in-memory rate limit cleanup lifecycle and pruning."""

from __future__ import annotations

import asyncio
import threading
from collections.abc import AsyncIterator, Callable
from types import SimpleNamespace

import pytest

from app.core.ratelimit import cleanup
from app.core.ratelimit.strategies import memory
from app.core.ratelimit.strategies.memory import (
    MemorySlidingWindowStrategy,
    clear_memory_state,
)
from tests.helpers.log_events import captured_log_events


@pytest.fixture(autouse=True)
async def _reset_rate_limit_cleanup() -> AsyncIterator[None]:
    await cleanup.stop_memory_cleanup_task()
    clear_memory_state()
    try:
        yield
    finally:
        await cleanup.stop_memory_cleanup_task()
        clear_memory_state()


def _use_clock(monkeypatch: pytest.MonkeyPatch, now: Callable[[], float]) -> None:
    """Give the limiter and its cleanup loop a clock of their own."""
    fake = SimpleNamespace(time=now)
    monkeypatch.setattr(memory, "time", fake)
    monkeypatch.setattr(cleanup, "time", fake)


def _install_tick_sleep(
    monkeypatch: pytest.MonkeyPatch,
    *,
    ticks: int,
) -> tuple[list[object], asyncio.Event]:
    intervals: list[object] = []
    finished = asyncio.Event()
    calls = 0

    async def _fake_sleep(seconds: object) -> None:
        nonlocal calls
        intervals.append(seconds)
        calls += 1
        if calls <= ticks:
            return
        finished.set()
        await asyncio.Event().wait()

    # Only the module under test gets the fake: other tasks on the shared event
    # loop keep the real asyncio.sleep.
    monkeypatch.setattr(
        cleanup,
        "asyncio",
        SimpleNamespace(
            sleep=_fake_sleep,
            CancelledError=asyncio.CancelledError,
            get_running_loop=asyncio.get_running_loop,
        ),
    )
    return intervals, finished


async def _run_cleanup_ticks(
    monkeypatch: pytest.MonkeyPatch,
    *,
    interval_seconds: int,
    ticks: int = 1,
) -> list[object]:
    intervals, finished = _install_tick_sleep(monkeypatch, ticks=ticks)
    cleanup.start_memory_cleanup_task(interval_seconds=interval_seconds)
    await finished.wait()
    await cleanup.stop_memory_cleanup_task()
    return intervals


async def test_start_and_stop_manage_named_idempotent_background_task(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    intervals, finished = _install_tick_sleep(monkeypatch, ticks=0)

    cleanup.start_memory_cleanup_task()
    await finished.wait()
    matching = [
        task
        for task in asyncio.all_tasks()
        if task.get_name() == "ratelimit_memory_cleanup"
    ]
    assert len(matching) == 1
    assert intervals == [300]

    cleanup.start_memory_cleanup_task(interval_seconds=60)
    still_matching = [
        task
        for task in asyncio.all_tasks()
        if task.get_name() == "ratelimit_memory_cleanup"
    ]
    assert still_matching == matching

    await cleanup.stop_memory_cleanup_task()
    remaining = [
        task
        for task in asyncio.all_tasks()
        if task.get_name() == "ratelimit_memory_cleanup" and not task.done()
    ]
    assert remaining == []

    # Calling stop a second time is a no-op.
    await cleanup.stop_memory_cleanup_task()


def test_start_without_running_event_loop_does_not_raise() -> None:
    errors: list[BaseException] = []

    def _run_in_thread() -> None:
        try:
            cleanup.start_memory_cleanup_task(interval_seconds=60)
        except BaseException as err:
            errors.append(err)

    worker = threading.Thread(target=_run_in_thread)
    worker.start()
    worker.join(timeout=2.0)
    assert not worker.is_alive()
    assert errors == []


async def test_cleanup_enforces_one_hour_floor_and_inclusive_cutoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1_000_000.0]
    _use_clock(monkeypatch, lambda: clock[0])
    strategy = MemorySlidingWindowStrategy("floor")

    assert (await strategy.check("exact-edge", 1, 60)).allowed is True
    clock[0] = 1_000_001.0
    assert (await strategy.check("still-fresh", 1, 60)).allowed is True

    clock[0] = 1_003_600.0
    with captured_log_events(cleanup) as events:
        intervals = await _run_cleanup_ticks(monkeypatch, interval_seconds=60)

    assert intervals == [60, 60]
    assert events == []
    # Probe with a wider 2-hour window so only cleanup eviction can allow reuse.
    assert (await strategy.check("exact-edge", 1, 7200)).allowed is True
    assert (await strategy.check("still-fresh", 1, 7200)).allowed is False


async def test_cleanup_scales_max_age_to_twelve_intervals_above_one_hour(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [999_900.0]
    _use_clock(monkeypatch, lambda: clock[0])
    strategy = MemorySlidingWindowStrategy("scaled")

    assert (await strategy.check("over-scale", 1, 60)).allowed is True
    clock[0] = 1_000_000.0
    assert (await strategy.check("under-scale", 1, 60)).allowed is True

    clock[0] = 1_004_799.0
    await _run_cleanup_ticks(monkeypatch, interval_seconds=400)

    # With interval 400s, max_age is 4800s: age 4899s is pruned, age 4799s stays.
    assert (await strategy.check("over-scale", 1, 7200)).allowed is True
    assert (await strategy.check("under-scale", 1, 7200)).allowed is False


async def test_cleanup_prunes_only_expired_timestamps_in_mixed_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1_000_000.0]
    _use_clock(monkeypatch, lambda: clock[0])
    strategy = MemorySlidingWindowStrategy("mixed")

    first = await strategy.check("client", 2, 3000)
    assert first.allowed is True
    assert first.remaining == 1

    clock[0] = 1_002_000.0
    second = await strategy.check("client", 2, 3000)
    assert second.allowed is True
    assert second.remaining == 0

    clock[0] = 1_003_600.0
    await _run_cleanup_ticks(monkeypatch, interval_seconds=60)

    # Only the 1_000_000.0 entry expired; the 1_002_000.0 entry still occupies 1 slot.
    probe = await strategy.check("client", 2, 7200)
    assert probe.allowed is True
    assert probe.remaining == 0


async def test_cleanup_honors_long_window_retention_and_resets_it_after_eviction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1_000_000.0]
    _use_clock(monkeypatch, lambda: clock[0])
    strategy = MemorySlidingWindowStrategy("daily")

    assert (await strategy.check("client", 1, 86400)).allowed is True

    clock[0] = 1_007_200.0
    with captured_log_events(cleanup) as events:
        await _run_cleanup_ticks(monkeypatch, interval_seconds=60)
    assert events == []

    denied = await strategy.check("client", 1, 86400)
    assert denied.allowed is False
    assert denied.retry_after == 79200

    # At exact 24-hour expiration the key and its long retention metadata are removed.
    clock[0] = 1_086_400.0
    await _run_cleanup_ticks(monkeypatch, interval_seconds=60)
    assert (await strategy.check("client", 1, 60)).allowed is True

    # Because the old 86400s entry was evicted, the fresh 60s entry expires at 1h.
    clock[0] = 1_090_000.0
    await _run_cleanup_ticks(monkeypatch, interval_seconds=60)
    assert (await strategy.check("client", 1, 7200)).allowed is True


async def test_cleanup_logs_unexpected_error_and_prunes_on_next_tick(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1_000_000.0]
    _use_clock(monkeypatch, lambda: clock[0])
    strategy = MemorySlidingWindowStrategy("recover")
    assert (await strategy.check("client", 1, 60)).allowed is True

    boom = RuntimeError("clock read failed")
    calls = 0

    def _flaky_time() -> float:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise boom
        return 1_007_200.0

    clock[0] = 1_007_200.0
    monkeypatch.setattr(cleanup, "time", SimpleNamespace(time=_flaky_time))
    with captured_log_events(cleanup) as events:
        await _run_cleanup_ticks(monkeypatch, interval_seconds=60, ticks=2)

    assert events == [
        {
            "event": "Error in memory rate limit cleanup task: %s",
            "positional_args": (boom,),
            "log_level": "error",
        }
    ]
    assert (await strategy.check("client", 1, 10000)).allowed is True
