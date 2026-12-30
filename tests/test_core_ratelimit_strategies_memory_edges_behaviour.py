"""Edge-case behaviour tests for MemorySlidingWindowStrategy.check."""

from __future__ import annotations

import asyncio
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

    composed_a = compose_identifier("shards", key_a)
    composed_b = compose_identifier("shards", key_b)
    locked_keys: list[str] = []
    real_shard_lock = memory._shard_lock

    def recording_shard_lock(lock_key: str) -> threading.Lock:
        locked_keys.append(lock_key)
        return real_shard_lock(lock_key)

    monkeypatch.setattr(memory, "_shard_lock", recording_shard_lock)

    results_b: list[RateLimitInfo] = []
    errors_b: list[Exception] = []

    def run_check_b() -> None:
        try:
            results_b.append(
                asyncio.run(strategy.check(key_b, limit=1, window_seconds=60))
            )
        except Exception as exc:
            errors_b.append(exc)

    thread_b = threading.Thread(target=run_check_b)
    with real_shard_lock(composed_a):
        thread_b.start()
        thread_b.join(timeout=5.0)

    expected = RateLimitInfo(allowed=False, remaining=0, retry_after=60)
    assert not thread_b.is_alive()
    assert errors_b == []
    assert results_b == [expected]
    assert locked_keys == [composed_b]
    assert await strategy.check(key_a, limit=1, window_seconds=60) == expected
    assert locked_keys == [composed_b, composed_a]
