"""Unit tests for ProgressiveDelayTracker."""

from __future__ import annotations

import time
import typing
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from redis.exceptions import RedisError

from app.core.ratelimit import delay as delay_module
from app.core.ratelimit.delay import (
    PROGRESSIVE_DELAY_MAX,
    PROGRESSIVE_DELAY_STEPS,
    PROGRESSIVE_DELAY_TTL,
    ProgressiveDelayInfo,
    ProgressiveDelayTracker,
    _delay_memory,
    _delay_memory_lock,
    _DelayEntry,
    clear_delay_memory,
)
from app.core.ratelimit.fastapi import get_progressive_delay_tracker


def test_clear_delay_memory_removes_all_in_memory_entries():
    _delay_memory["closure-key"] = 4

    clear_delay_memory()

    assert "closure-key" not in _delay_memory


class TestProgressiveDelayCalculation:
    """Tests for delay calculation logic."""

    @pytest.fixture
    def tracker(self) -> ProgressiveDelayTracker:
        return ProgressiveDelayTracker()

    def test_zero_failures_returns_no_delay(self, tracker) -> None:
        """No delay for zero failures."""
        assert tracker._calculate_delay(0) == 0.0

    def test_negative_failures_returns_no_delay(self, tracker) -> None:
        """Negative failures treated as no failures."""
        assert tracker._calculate_delay(-5) == 0.0

    def test_first_failure_returns_first_step(self, tracker) -> None:
        """First failure returns first delay step."""
        assert tracker._calculate_delay(1) == PROGRESSIVE_DELAY_STEPS[0]

    def test_delay_increases_with_failures(self, tracker) -> None:
        """Delay increases progressively with failures."""
        delays = [tracker._calculate_delay(i) for i in range(1, 6)]
        for i in range(1, len(delays)):
            assert delays[i] >= delays[i - 1]

    def test_delay_capped_at_max(self, tracker) -> None:
        """Delay does not exceed maximum."""
        assert tracker._calculate_delay(100) <= PROGRESSIVE_DELAY_MAX


class TestProgressiveDelayTrackerMemory:
    """Tests for ProgressiveDelayTracker with memory backend."""

    @pytest.fixture(autouse=True)
    async def clear_memory(self) -> typing.AsyncGenerator[None]:
        """Clear memory storage before each test."""
        async with _delay_memory_lock:
            _delay_memory.clear()
        yield
        async with _delay_memory_lock:
            _delay_memory.clear()

    @pytest.mark.asyncio(loop_scope="session")
    async def test_record_failure_increments_count(self) -> None:
        """Record failure increments failure counter."""
        tracker = ProgressiveDelayTracker()
        info1 = await tracker.record_failure("test:user1")
        assert info1.failures == 1
        assert info1.delay_seconds > 0
        assert info1.should_delay is True

        info2 = await tracker.record_failure("test:user1")
        assert info2.failures == 2

    @pytest.mark.asyncio(loop_scope="session")
    async def test_get_delay_without_recording(self) -> None:
        """Get delay returns current state without recording."""
        tracker = ProgressiveDelayTracker()
        await tracker.record_failure("test:user2")

        info = await tracker.get_delay("test:user2")
        assert info.failures == 1

        # Should still be 1 after get_delay
        info2 = await tracker.get_delay("test:user2")
        assert info2.failures == 1

    @pytest.mark.asyncio(loop_scope="session")
    async def test_reset_clears_failures(self) -> None:
        """Reset clears failure count for identifier."""
        tracker = ProgressiveDelayTracker()
        await tracker.record_failure("test:user3")
        await tracker.record_failure("test:user3")

        info = await tracker.get_delay("test:user3")
        assert info.failures == 2

        await tracker.reset("test:user3")

        info_after = await tracker.get_delay("test:user3")
        assert info_after.failures == 0
        assert info_after.should_delay is False

    @pytest.mark.asyncio(loop_scope="session")
    async def test_ttl_expiration_resets_failures(self) -> None:
        """Failures reset after TTL expiration."""
        tracker = ProgressiveDelayTracker(ttl_seconds=1)
        await tracker.record_failure("test:ttl")

        info = await tracker.get_delay("test:ttl")
        assert info.failures == 1

        # Simulate TTL expiration by patching time
        with patch("app.core.ratelimit.delay.time") as mock_time:
            mock_time.time.return_value = time.time() + 2
            info_expired = await tracker.get_delay("test:ttl")
            assert info_expired.failures == 0

    @pytest.mark.asyncio(loop_scope="session")
    async def test_different_identifiers_independent(self) -> None:
        """Different identifiers have independent counters."""
        tracker = ProgressiveDelayTracker()
        await tracker.record_failure("ip:1.1.1.1")
        await tracker.record_failure("ip:1.1.1.1")
        await tracker.record_failure("ip:2.2.2.2")

        info1 = await tracker.get_delay("ip:1.1.1.1")
        info2 = await tracker.get_delay("ip:2.2.2.2")

        assert info1.failures == 2
        assert info2.failures == 1

    @pytest.mark.asyncio(loop_scope="session")
    async def test_apply_delay_if_needed_applies_delay(self) -> None:
        """Apply delay if needed actually waits."""
        tracker = ProgressiveDelayTracker()
        await tracker.record_failure("test:delay")

        # start = time.time()
        with patch.object(tracker, "get_delay") as mock_get:
            mock_get.return_value = ProgressiveDelayInfo(
                failures=1, delay_seconds=0.01, should_delay=True
            )
            with patch("asyncio.sleep", new_callable=AsyncMock) as mock_sleep:
                await tracker.apply_delay_if_needed("test:delay")
                mock_sleep.assert_called_once_with(0.01)

    @pytest.mark.asyncio(loop_scope="session")
    async def test_apply_delay_if_needed_no_delay_when_zero(self) -> None:
        """No sleep called when delay is zero."""
        tracker = ProgressiveDelayTracker()

        with patch("asyncio.sleep", new_callable=AsyncMock) as mock_sleep:
            info = await tracker.apply_delay_if_needed("test:no_failure")
            mock_sleep.assert_not_called()
            assert info.should_delay is False

    @pytest.mark.asyncio(loop_scope="session")
    async def test_memory_pruning_on_failure(self) -> None:
        """Memory backend prunes stale items on failure recording."""
        tracker = ProgressiveDelayTracker(ttl_seconds=1)
        async with _delay_memory_lock:
            _delay_memory["test:stale"] = _DelayEntry(
                1, time.time() - PROGRESSIVE_DELAY_TTL - 1, PROGRESSIVE_DELAY_TTL
            )

        from app.core.ratelimit import delay as delay_module

        with patch.object(delay_module, "_delay_memory_last_cleanup", 0.0):
            await tracker.record_failure("test:new_req")

        async with _delay_memory_lock:
            assert "test:stale" not in _delay_memory


class TestProgressiveDelayTrackerRedis:
    """Tests for ProgressiveDelayTracker with Redis backend."""

    @pytest.fixture
    def mock_redis_client(self) -> MagicMock:
        """Create mock Redis client."""
        client = MagicMock()
        client.incr = AsyncMock(return_value=1)
        client.expire = AsyncMock()
        client.get = AsyncMock(return_value=b"1")
        client.delete = AsyncMock()

        # Mock pipeline
        mock_pipe = MagicMock()
        mock_pipe.incr = MagicMock()
        mock_pipe.expire = MagicMock()
        mock_pipe.execute = AsyncMock(return_value=[1, True])
        client.pipeline.return_value = mock_pipe

        return client

    @pytest.mark.asyncio(loop_scope="session")
    async def test_redis_fallback_on_error(self) -> None:
        """Falls back to memory on Redis error."""
        tracker = ProgressiveDelayTracker(redis_url="redis://localhost:6379")

        async def failing_get_client(url):
            raise RedisError("Connection failed")

        with patch(
            "app.core.ratelimit.delay.get_shared_client",
            side_effect=failing_get_client,
        ):
            # Should fall back to memory without raising
            info = await tracker.record_failure("test:fallback")
            assert info.failures == 1

    @pytest.mark.asyncio(loop_scope="session")
    async def test_get_delay_redis_error_fallback(self) -> None:
        """Get delay falls back to memory on RedisError."""
        tracker = ProgressiveDelayTracker(redis_url="redis://localhost:6379")
        async with _delay_memory_lock:
            _delay_memory[tracker._make_key("test:fb_get")] = _DelayEntry(
                4, time.time(), PROGRESSIVE_DELAY_TTL
            )

        async def failing_get(key):
            raise RedisError("Connection failure")

        with patch("app.core.ratelimit.delay.get_shared_client") as mock_get_client:
            mock_client = MagicMock()
            mock_client.get = failing_get
            mock_get_client.return_value = mock_client

            info = await tracker.get_delay("test:fb_get")
            assert info.failures == 4

    @pytest.mark.asyncio(loop_scope="session")
    async def test_reset_redis_error_swallowed(self) -> None:
        """Reset swallows RedisError/OSError and pops local memory."""
        tracker = ProgressiveDelayTracker(redis_url="redis://localhost:6379")
        async with _delay_memory_lock:
            _delay_memory[tracker._make_key("test:fb_reset")] = _DelayEntry(
                2, time.time(), PROGRESSIVE_DELAY_TTL
            )

        async def failing_delete(key):
            raise OSError("OS connection refused")

        with patch("app.core.ratelimit.delay.get_shared_client") as mock_get_client:
            mock_client = MagicMock()
            mock_client.delete = failing_delete
            mock_get_client.return_value = mock_client

            await tracker.reset("test:fb_reset")
            # should still pop local memory
            async with _delay_memory_lock:
                assert tracker._make_key("test:fb_reset") not in _delay_memory


class TestProgressiveDelayTrackerConfig:
    """Tests for ProgressiveDelayTracker configuration."""

    def test_custom_delay_steps(self) -> None:
        """Custom delay steps are respected."""
        tracker = ProgressiveDelayTracker(delay_steps=(0.1, 0.2, 0.5))
        assert tracker._delay_steps == (0.1, 0.2, 0.5)

    def test_custom_max_delay(self) -> None:
        """Custom max delay is respected."""
        tracker = ProgressiveDelayTracker(max_delay=5.0)
        assert tracker._max_delay == 5.0

    def test_custom_ttl(self) -> None:
        """Custom TTL is respected."""
        tracker = ProgressiveDelayTracker(ttl_seconds=60)
        assert tracker._ttl == 60

    def test_custom_key_prefix(self) -> None:
        """Custom key prefix is used."""
        tracker = ProgressiveDelayTracker(key_prefix="custom-prefix")
        key = tracker._make_key("test")
        assert key == "custom-prefix:test"


class TestGlobalProgressiveDelayTracker:
    """Tests for global tracker instance."""

    def test_get_progressive_delay_tracker_returns_instance(self) -> None:
        """Global getter returns tracker instance."""
        tracker = get_progressive_delay_tracker()
        assert isinstance(tracker, ProgressiveDelayTracker)

    def test_get_progressive_delay_tracker_factory(self) -> None:
        """New instance returned on subsequent calls for test isolation."""
        tracker1 = get_progressive_delay_tracker()
        tracker2 = get_progressive_delay_tracker()
        assert tracker1 is not tracker2
        assert isinstance(tracker1, ProgressiveDelayTracker)
        assert isinstance(tracker2, ProgressiveDelayTracker)


def _make_redis_client(
    *,
    execute_result: list[object] | None = None,
    get_result: bytes | None = None,
) -> tuple[MagicMock, MagicMock]:
    pipe = MagicMock()
    pipe.incr = MagicMock()
    pipe.expire = MagicMock()
    pipe.execute = AsyncMock(return_value=execute_result or [1, 1])

    client = MagicMock()
    client.pipeline = MagicMock(return_value=pipe)
    client.get = AsyncMock(return_value=get_result)
    client.delete = AsyncMock()
    return client, pipe


@pytest.mark.asyncio(loop_scope="session")
async def test_record_failure_redis_uses_transactional_pipeline_and_first_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis_url = "redis://example:6379/0"
    client, pipe = _make_redis_client(execute_result=[1, 9])
    get_client = AsyncMock(return_value=client)
    monkeypatch.setattr(delay_module, "get_shared_client", get_client)

    tracker = ProgressiveDelayTracker(redis_url=redis_url, ttl_seconds=120)
    info = await tracker.record_failure("subject")

    get_client.assert_awaited_once_with(redis_url)
    client.pipeline.assert_called_once_with(transaction=True)
    pipe.incr.assert_called_once_with("progressive_delay:subject")
    pipe.expire.assert_called_once_with("progressive_delay:subject", 120)
    pipe.execute.assert_awaited_once_with()
    assert info == ProgressiveDelayInfo(
        failures=1,
        delay_seconds=1.0,
        should_delay=True,
    )


@pytest.mark.asyncio(loop_scope="session")
async def test_record_failure_redis_zero_failures_does_not_delay(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis_url = "redis://example:6379/0"
    client, _pipe = _make_redis_client(execute_result=[0, 1])
    monkeypatch.setattr(
        delay_module, "get_shared_client", AsyncMock(return_value=client)
    )

    tracker = ProgressiveDelayTracker(redis_url=redis_url, ttl_seconds=120)
    info = await tracker.record_failure("subject")

    assert info == ProgressiveDelayInfo(
        failures=0,
        delay_seconds=0.0,
        should_delay=False,
    )


@pytest.mark.asyncio(loop_scope="session")
async def test_record_failure_cleanup_interval_exact_boundary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1010.0]
    stale_key = "progressive_delay:stale"
    memory = {stale_key: _DelayEntry(2, 100.0, 60)}
    monkeypatch.setattr(delay_module.time, "time", lambda: now[0])
    monkeypatch.setattr(delay_module, "_delay_memory", memory)
    monkeypatch.setattr(delay_module, "_delay_memory_last_cleanup", 1000.0)

    tracker = ProgressiveDelayTracker(ttl_seconds=60)
    await tracker.record_failure("before-boundary")

    assert stale_key in memory

    now[0] = 1300.0
    await tracker.record_failure("at-boundary")

    assert stale_key not in memory


@pytest.mark.asyncio(loop_scope="session")
async def test_record_failure_and_get_delay_memory_defaults_and_ttl_boundary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [10.0]
    monkeypatch.setattr(delay_module.time, "time", lambda: now[0])
    monkeypatch.setattr(delay_module, "_delay_memory", {})
    monkeypatch.setattr(delay_module, "_delay_memory_last_cleanup", 10.0)

    tracker = ProgressiveDelayTracker(ttl_seconds=60)

    missing = await tracker.get_delay("subject")
    assert missing == ProgressiveDelayInfo(
        failures=0,
        delay_seconds=0.0,
        should_delay=False,
    )

    first = await tracker.record_failure("subject")
    assert first == ProgressiveDelayInfo(
        failures=1,
        delay_seconds=1.0,
        should_delay=True,
    )

    observed = await tracker.get_delay("subject")
    assert observed == ProgressiveDelayInfo(
        failures=1,
        delay_seconds=1.0,
        should_delay=True,
    )

    now[0] = 70.0
    at_boundary = await tracker.record_failure("subject")
    assert at_boundary == ProgressiveDelayInfo(
        failures=2,
        delay_seconds=2.0,
        should_delay=True,
    )


@pytest.mark.asyncio(loop_scope="session")
async def test_record_failure_memory_zero_delay_step_sets_should_delay_false(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(delay_module, "_delay_memory", {})
    monkeypatch.setattr(delay_module, "_delay_memory_last_cleanup", 0.0)

    tracker = ProgressiveDelayTracker(delay_steps=(0.0, 2.0), max_delay=5.0)
    info = await tracker.record_failure("zero-step")

    assert info == ProgressiveDelayInfo(
        failures=1,
        delay_seconds=0.0,
        should_delay=False,
    )


@pytest.mark.asyncio(loop_scope="session")
async def test_get_delay_redis_passes_url_and_key_and_computes_delay(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis_url = "redis://example:6379/0"
    client, _pipe = _make_redis_client(get_result=b"1")
    get_client = AsyncMock(return_value=client)
    monkeypatch.setattr(delay_module, "get_shared_client", get_client)

    tracker = ProgressiveDelayTracker(redis_url=redis_url)
    present = await tracker.get_delay("subject")

    get_client.assert_awaited_once_with(redis_url)
    client.get.assert_awaited_once_with("progressive_delay:subject")
    assert present == ProgressiveDelayInfo(
        failures=1,
        delay_seconds=1.0,
        should_delay=True,
    )

    client.get = AsyncMock(return_value=None)
    absent = await tracker.get_delay("empty")
    assert absent == ProgressiveDelayInfo(
        failures=0,
        delay_seconds=0.0,
        should_delay=False,
    )


@pytest.mark.asyncio(loop_scope="session")
async def test_reset_redis_passes_url_and_prefixed_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis_url = "redis://example:6379/0"
    client, _pipe = _make_redis_client()
    get_client = AsyncMock(return_value=client)
    monkeypatch.setattr(delay_module, "get_shared_client", get_client)
    monkeypatch.setattr(delay_module, "_delay_memory", {})

    tracker = ProgressiveDelayTracker(redis_url=redis_url)
    await tracker.reset("subject")

    get_client.assert_awaited_once_with(redis_url)
    client.delete.assert_awaited_once_with("progressive_delay:subject")


@pytest.mark.asyncio(loop_scope="session")
async def test_apply_delay_if_needed_looks_up_requested_identifier(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(delay_module, "_delay_memory", {})
    monkeypatch.setattr(delay_module, "_delay_memory_last_cleanup", 0.0)
    sleep = AsyncMock()
    monkeypatch.setattr(delay_module.asyncio, "sleep", sleep)

    tracker = ProgressiveDelayTracker()
    await tracker.record_failure("target")
    info = await tracker.apply_delay_if_needed("target")

    assert info == ProgressiveDelayInfo(
        failures=1,
        delay_seconds=1.0,
        should_delay=True,
    )
    sleep.assert_awaited_once_with(1.0)


class _DelayStore:
    """A stand-in for Redis: counters with a lifetime, changed in one transaction."""

    def __init__(self) -> None:
        self.counts: dict[str, int] = {}
        self.lifetimes: dict[str, int] = {}
        self.transactions: list[bool] = []
        self.queued: list[tuple[str, tuple]] = []

    def pipeline(self, transaction: bool = True) -> _DelayStore:
        self.transactions.append(transaction)
        self.queued = []
        return self

    def incr(self, key: str) -> None:
        self.queued.append(("incr", (key,)))

    def expire(self, key: str, seconds: int) -> None:
        self.queued.append(("expire", (key, seconds)))

    async def execute(self) -> list[object]:
        results: list[object] = []
        for name, args in self.queued:
            if name == "incr":
                self.counts[args[0]] = self.counts.get(args[0], 0) + 1
                results.append(self.counts[args[0]])
            else:
                self.lifetimes[args[0]] = args[1]
                results.append(True)
        return results

    async def get(self, key: str) -> str | None:
        return str(self.counts[key]) if key in self.counts else None

    async def delete(self, key: str) -> None:
        self.counts.pop(key, None)


@pytest.fixture
def store(monkeypatch: pytest.MonkeyPatch) -> typing.Iterator[_DelayStore]:
    shared = _DelayStore()

    async def client(url: str) -> _DelayStore:
        assert url == "redis://store:6379/0"
        return shared

    monkeypatch.setattr(delay_module, "get_shared_client", client)
    yield shared


def _shared_tracker() -> ProgressiveDelayTracker:
    return ProgressiveDelayTracker(redis_url="redis://store:6379/0", ttl_seconds=90)


@pytest.mark.asyncio
async def test_shared_failures_grow_the_delay_up_to_the_cap(
    store: _DelayStore,
) -> None:
    tracker = _shared_tracker()

    seen = [await tracker.record_failure("who") for _ in range(8)]

    assert [info.failures for info in seen] == [1, 2, 3, 4, 5, 6, 7, 8]
    assert [info.delay_seconds for info in seen] == [1, 2, 5, 10, 20, 30, 30, 30]
    assert all(info.should_delay is True for info in seen)
    assert store.lifetimes == {"progressive_delay:who": 90}
    assert set(store.transactions) == {True}


@pytest.mark.asyncio
async def test_shared_delay_is_read_and_cleared(store: _DelayStore) -> None:
    tracker = _shared_tracker()
    empty = await tracker.get_delay("who")
    await tracker.record_failure("who")
    one = await tracker.get_delay("who")

    await tracker.reset("who")

    assert (empty.failures, empty.delay_seconds, empty.should_delay) == (0, 0.0, False)
    assert (one.failures, one.delay_seconds, one.should_delay) == (1, 1.0, True)
    assert store.counts == {}


@pytest.mark.asyncio
async def test_apply_waits_exactly_the_delay_of_the_caller(
    store: _DelayStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    waits: list[float] = []

    async def note(seconds: float) -> None:
        waits.append(seconds)

    tracker = _shared_tracker()
    await tracker.record_failure("who")
    await tracker.record_failure("who")
    monkeypatch.setattr(
        delay_module,
        "asyncio",
        MagicMock(sleep=note),
    )

    info = await tracker.apply_delay_if_needed("who")

    assert info.delay_seconds == 2.0
    assert waits == [2.0]


@pytest.mark.asyncio
async def test_local_count_lives_exactly_as_long_as_the_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_delay_memory()
    now = [10_000.0]
    monkeypatch.setattr(delay_module, "time", MagicMock(time=lambda: now[0]))
    tracker = ProgressiveDelayTracker(ttl_seconds=90)
    try:
        first = await tracker.record_failure("who")
        now[0] += 90
        second = await tracker.record_failure("who")
        now[0] += 90
        held = await tracker.get_delay("who")
    finally:
        clear_delay_memory()

    assert (first.failures, first.delay_seconds, first.should_delay) == (1, 1.0, True)
    assert second.failures == 2
    assert (held.failures, held.should_delay) == (2, True)


@pytest.mark.asyncio
async def test_an_unknown_caller_has_no_local_delay() -> None:
    clear_delay_memory()

    info = await ProgressiveDelayTracker(ttl_seconds=90).get_delay("never-seen")

    assert (info.failures, info.delay_seconds, info.should_delay) == (0, 0.0, False)
