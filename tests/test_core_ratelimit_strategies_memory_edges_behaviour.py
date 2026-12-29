"""Edge-case behaviour tests for MemorySlidingWindowStrategy.check."""

from __future__ import annotations

import asyncio
import collections
import math
import threading
from collections.abc import Iterator
from types import SimpleNamespace

import pytest

from app.core.ratelimit.models import RateLimitInfo
from app.core.ratelimit.strategies import memory
from app.core.ratelimit.utils import compose_identifier


class _FixedClock:
    """Deterministic time.time() provider."""

    def __init__(self, now: float) -> None:
        self.now = now

    def time(self) -> float:
        return self.now


@pytest.fixture(autouse=True)
def _clean_memory_windows() -> Iterator[None]:
    memory.clear_memory_state()
    yield
    memory.clear_memory_state()


def _pick_distinct_shard_keys(namespace: str) -> tuple[str, str]:
    """Return two keys whose composed identifiers map to distinct shards."""
    first = "shard-alpha"
    first_lock = memory._shard_lock(compose_identifier(namespace, first))
    for index in range(1, 513):
        candidate = f"shard-beta-{index}"
        candidate_lock = memory._shard_lock(compose_identifier(namespace, candidate))
        if candidate_lock is not first_lock:
            return first, candidate
    raise AssertionError("expected two keys mapped to distinct shard locks")


@pytest.mark.asyncio
async def test_plain_deque_upgrade_preserves_unexpired_hits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _FixedClock(1000.0)
    monkeypatch.setattr(memory, "time", SimpleNamespace(time=clock.time))
    strategy = memory.MemorySlidingWindowStrategy(namespace="upgrade")

    mixed_key = compose_identifier("upgrade", "mixed")
    memory._memory_windows[mixed_key] = collections.deque([940.0, 990.0])

    assert await strategy.check(
        "mixed", limit=2, window_seconds=60, record=False
    ) == RateLimitInfo(allowed=True, remaining=1, retry_after=0)
    assert await strategy.check("mixed", limit=2, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )
    assert await strategy.check("mixed", limit=2, window_seconds=60) == RateLimitInfo(
        allowed=False, remaining=0, retry_after=50
    )

    saturated_key = compose_identifier("upgrade", "saturated")
    memory._memory_windows[saturated_key] = collections.deque([995.0])

    assert await strategy.check(
        "saturated", limit=1, window_seconds=60
    ) == RateLimitInfo(allowed=False, remaining=0, retry_after=55)

    expired_key = compose_identifier("upgrade", "expired")
    memory._memory_windows[expired_key] = collections.deque([939.0, 940.0])

    assert await strategy.check(
        "expired", limit=1, window_seconds=60, record=False
    ) == RateLimitInfo(allowed=True, remaining=1, retry_after=0)
    assert expired_key not in memory._memory_windows


@pytest.mark.asyncio
async def test_plain_deque_upgrade_with_record_evicts_expired_before_appending(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _FixedClock(1000.0)
    monkeypatch.setattr(memory, "time", SimpleNamespace(time=clock.time))
    strategy = memory.MemorySlidingWindowStrategy(namespace="upgrade")

    expired_key = compose_identifier("upgrade", "expired-record")
    memory._memory_windows[expired_key] = collections.deque([930.0, 940.0])

    assert await strategy.check(
        "expired-record", limit=1, window_seconds=60
    ) == RateLimitInfo(allowed=True, remaining=0, retry_after=0)
    assert await strategy.check(
        "expired-record", limit=1, window_seconds=60
    ) == RateLimitInfo(allowed=False, remaining=0, retry_after=60)


@pytest.mark.asyncio
async def test_record_false_leaves_fresh_and_populated_windows_consistent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _FixedClock(1000.0)
    monkeypatch.setattr(memory, "time", SimpleNamespace(time=clock.time))
    strategy = memory.MemorySlidingWindowStrategy(namespace="probe")
    composed_key = compose_identifier("probe", "fresh")

    assert await strategy.check(
        "fresh", limit=2, window_seconds=60, record=False
    ) == RateLimitInfo(allowed=True, remaining=2, retry_after=0)
    assert composed_key not in memory._memory_windows

    assert await strategy.check("fresh", limit=2, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=1, retry_after=0
    )
    assert await strategy.check(
        "fresh", limit=2, window_seconds=60, record=False
    ) == RateLimitInfo(allowed=True, remaining=1, retry_after=0)
    assert await strategy.check("fresh", limit=2, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )
    assert await strategy.check(
        "fresh", limit=2, window_seconds=60, record=False
    ) == RateLimitInfo(allowed=False, remaining=0, retry_after=60)

    clock.now = 1060.0
    assert await strategy.check(
        "fresh", limit=2, window_seconds=60, record=False
    ) == RateLimitInfo(allowed=True, remaining=2, retry_after=0)
    assert composed_key not in memory._memory_windows


@pytest.mark.asyncio
async def test_distinct_shards_do_not_block_each_other_across_loops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _FixedClock(1000.0)
    monkeypatch.setattr(memory, "time", SimpleNamespace(time=clock.time))
    strategy = memory.MemorySlidingWindowStrategy(namespace="shards")
    key_a, key_b = _pick_distinct_shard_keys("shards")

    assert await strategy.check(key_a, limit=1, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )
    assert await strategy.check(key_b, limit=1, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )

    barrier = threading.Barrier(2)

    def gated_ceil(value: float) -> int:
        barrier.wait(timeout=5.0)
        return math.ceil(value)

    monkeypatch.setattr(memory, "math", SimpleNamespace(ceil=gated_ceil))

    results_a: list[RateLimitInfo] = []
    results_b: list[RateLimitInfo] = []
    errors_a: list[threading.BrokenBarrierError] = []
    errors_b: list[threading.BrokenBarrierError] = []

    def run_check(
        target_key: str,
        out_results: list[RateLimitInfo],
        out_errors: list[threading.BrokenBarrierError],
    ) -> None:
        completed = False
        try:
            out_results.append(
                asyncio.run(strategy.check(target_key, limit=1, window_seconds=60))
            )
            completed = True
        except threading.BrokenBarrierError as exc:
            out_errors.append(exc)
        finally:
            if not completed:
                barrier.abort()

    thread_a = threading.Thread(target=run_check, args=(key_a, results_a, errors_a))
    thread_b = threading.Thread(target=run_check, args=(key_b, results_b, errors_b))
    started: list[threading.Thread] = []
    try:
        for thread in (thread_a, thread_b):
            thread.start()
            started.append(thread)
    finally:
        if len(started) < 2:
            barrier.abort()
        for thread in started:
            thread.join(timeout=10.0)

    expected = [RateLimitInfo(allowed=False, remaining=0, retry_after=60)]
    assert not thread_a.is_alive()
    assert not thread_b.is_alive()
    assert errors_a == []
    assert errors_b == []
    assert results_a == expected
    assert results_b == expected
