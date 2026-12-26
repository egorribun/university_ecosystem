"""Closure tests for optional pool statistics and health success/timeout paths."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from app.core import health, spicedb
from app.core.health import (
    HealthStatus,
    check_database_connectivity,
    check_database_health,
    check_spicedb_health,
)


@pytest.mark.asyncio
async def test_database_health_handles_engine_without_pool():
    db = SimpleNamespace(execute=AsyncMock())

    with patch(
        "app.core.database.get_read_engine",
        return_value=SimpleNamespace(pool=None),
    ):
        result = await check_database_health(db)

    assert result.status is HealthStatus.HEALTHY
    assert result.pool_size is None
    assert result.pool_checked_out is None


@pytest.mark.asyncio
async def test_database_connectivity_returns_false_on_wait_timeout():
    db = SimpleNamespace(execute=AsyncMock())

    async def timeout_and_close(coro, *, timeout):
        coro.close()
        raise TimeoutError

    with patch(
        "app.core.health.asyncio.wait_for",
        new_callable=AsyncMock,
        side_effect=timeout_and_close,
    ):
        assert await check_database_connectivity(db, timeout_ms=25) is False


@pytest.mark.asyncio
async def test_spicedb_health_returns_ok_when_channel_is_ready():
    channel = SimpleNamespace(channel_ready=AsyncMock())

    async def channel_source():
        yield channel

    with patch("app.core.spicedb.get_async_spicedb_channel", channel_source):
        status, latency = await check_spicedb_health()

    assert status == "ok"
    assert latency >= 0


@pytest.mark.asyncio
async def test_spicedb_health_reports_disabled_when_channel_is_none():
    async def channel_source():
        yield None

    with patch("app.core.spicedb.get_async_spicedb_channel", channel_source):
        assert await check_spicedb_health() == ("disabled", 0.0)


@pytest.mark.asyncio
async def test_spicedb_health_reports_error_on_channel_timeout():
    channel = SimpleNamespace(channel_ready=AsyncMock(side_effect=TimeoutError))

    async def channel_source():
        yield channel

    with patch("app.core.spicedb.get_async_spicedb_channel", channel_source):
        status, latency = await check_spicedb_health()

    assert status == "error"
    assert latency >= 0


@pytest.mark.asyncio
async def test_spicedb_health_reports_error_when_channel_source_fails():
    async def channel_source():
        raise RuntimeError("spicedb unavailable")
        yield None

    with patch("app.core.spicedb.get_async_spicedb_channel", channel_source):
        status, latency = await check_spicedb_health()

    assert status == "error"
    assert latency >= 0


class _Channel:
    def __init__(self, *, ready: bool) -> None:
        self.ready = ready

    async def channel_ready(self) -> None:
        if not self.ready:
            await asyncio.get_running_loop().create_future()


class _ChannelSource:
    """Hands out one channel and notes that it was given back."""

    def __init__(self, channel: object) -> None:
        self.channel = channel
        self.closed = False

    def __aiter__(self) -> _ChannelSource:
        return self

    async def __anext__(self) -> object:
        return self.channel

    async def aclose(self) -> None:
        self.closed = True


def _probe(monkeypatch: pytest.MonkeyPatch, source: object) -> list[float]:
    """Point the probe at ``source`` and a fixed clock; return the wait limits."""
    limits: list[float] = []

    async def wait_for(waited: object, timeout: float) -> object:
        limits.append(timeout)
        return await asyncio.wait_for(waited, timeout=min(timeout, 0.01))

    clock = iter([2.0, 2.0625])
    monkeypatch.setattr(spicedb, "get_async_spicedb_channel", lambda: source)
    monkeypatch.setattr(health, "asyncio", SimpleNamespace(wait_for=wait_for))
    monkeypatch.setattr(health, "time", SimpleNamespace(perf_counter=clock.__next__))
    return limits


@pytest.mark.asyncio
async def test_reachable_spicedb_is_ok_with_its_latency(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = _ChannelSource(_Channel(ready=True))
    limits = _probe(monkeypatch, source)

    assert await check_spicedb_health() == ("ok", 62.5)
    assert limits == [2.0]
    assert source.closed is True


@pytest.mark.asyncio
async def test_silent_spicedb_is_an_error_and_the_channel_is_given_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = _ChannelSource(_Channel(ready=False))
    limits = _probe(monkeypatch, source)

    assert await check_spicedb_health(timeout_s=0.5) == ("error", 62.5)
    assert limits == [0.5]
    assert source.closed is True


@pytest.mark.asyncio
async def test_broken_spicedb_channel_is_an_error_with_its_latency(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = _ChannelSource(object())
    _probe(monkeypatch, source)

    assert await check_spicedb_health() == ("error", 62.5)
    assert source.closed is True


@pytest.mark.asyncio
async def test_switched_off_spicedb_reports_no_latency(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = _ChannelSource(None)
    _probe(monkeypatch, source)

    assert await check_spicedb_health() == ("disabled", 0.0)
    assert source.closed is True


@pytest.mark.asyncio
async def test_channel_source_without_a_close_step_is_accepted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _Plain:
        async def __anext__(self) -> object:
            return None

    _probe(monkeypatch, _Plain())

    assert await check_spicedb_health() == ("disabled", 0.0)
