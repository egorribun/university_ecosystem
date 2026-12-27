"""Behaviour tests for MemorySlidingWindowStrategy and state clearing."""

from __future__ import annotations

from collections.abc import Iterator
from types import SimpleNamespace

import pytest

from app.core.ratelimit.models import RateLimitInfo
from app.core.ratelimit.strategies import memory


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


@pytest.mark.asyncio
async def test_default_namespace_shares_bucket_with_explicit_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _FixedClock(1000.0)
    monkeypatch.setattr(memory, "time", SimpleNamespace(time=clock.time))
    implicit = memory.MemorySlidingWindowStrategy()
    explicit = memory.MemorySlidingWindowStrategy(namespace="default")

    first = await implicit.check("client-a", limit=1, window_seconds=60)
    second = await explicit.check("client-a", limit=1, window_seconds=60)

    assert first == RateLimitInfo(allowed=True, remaining=0, retry_after=0)
    assert second == RateLimitInfo(allowed=False, remaining=0, retry_after=60)


@pytest.mark.asyncio
async def test_keys_are_isolated_and_non_positive_limits_or_windows_allow(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _FixedClock(1000.0)
    monkeypatch.setattr(memory, "time", SimpleNamespace(time=clock.time))
    strategy = memory.MemorySlidingWindowStrategy(namespace="api")

    assert await strategy.check("alpha", limit=1, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )
    assert await strategy.check("beta", limit=1, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )

    for limit, window, expected_remaining in (
        (0, 60, 0),
        (-5, 60, 0),
        (3, 0, 3),
        (3, -10, 3),
    ):
        for _ in range(2):
            result = await strategy.check(
                "bypass-key", limit=limit, window_seconds=window
            )
            assert result == RateLimitInfo(
                allowed=True, remaining=expected_remaining, retry_after=0
            )


@pytest.mark.asyncio
async def test_sliding_window_exact_eviction_and_zero_retry_after_clamp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _FixedClock(1000.0)
    monkeypatch.setattr(memory, "time", SimpleNamespace(time=clock.time))
    strategy = memory.MemorySlidingWindowStrategy(namespace="edge")

    assert await strategy.check("exact", limit=1, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )
    clock.now = 1059.5
    assert await strategy.check("exact", limit=1, window_seconds=60) == RateLimitInfo(
        allowed=False, remaining=0, retry_after=1
    )
    clock.now = 1060.0
    assert await strategy.check("exact", limit=1, window_seconds=60) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )

    clock.now = 0.2
    assert await strategy.check("fp", limit=1, window_seconds=1) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )
    clock.now = 1.2
    assert await strategy.check("fp", limit=1, window_seconds=1) == RateLimitInfo(
        allowed=False, remaining=0, retry_after=0
    )

    memory.clear_memory_state()
    assert await strategy.check("fp", limit=1, window_seconds=1) == RateLimitInfo(
        allowed=True, remaining=0, retry_after=0
    )
