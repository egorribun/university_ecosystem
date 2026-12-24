from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest

from app.core.ratelimit import delay as delay_module
from app.core.ratelimit.delay import (
    ProgressiveDelayInfo,
    ProgressiveDelayTracker,
    _DelayEntry,
)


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
    assert delay_module._delay_memory_last_cleanup == 1000.0

    now[0] = 1300.0
    await tracker.record_failure("at-boundary")

    assert stale_key not in memory
    assert delay_module._delay_memory_last_cleanup == 1300.0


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
