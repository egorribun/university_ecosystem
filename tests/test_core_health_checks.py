"""Readiness checks of app.core.health."""

from __future__ import annotations

import asyncio
from collections.abc import Coroutine

import pytest

import app.core.spicedb as spicedb_module
from app.core import health
from app.core.health import check_spicedb_health


class _ReadyChannel:
    async def channel_ready(self) -> None:
        return None


class _ClosableChannelIter:
    def __init__(self, channel: _ReadyChannel) -> None:
        self._channel = channel
        self.closed = False

    async def __anext__(self) -> _ReadyChannel:
        return self._channel

    async def aclose(self) -> None:
        self.closed = True


class _NoCloseChannelIter:
    def __init__(
        self,
        channel: _ReadyChannel | None = None,
        error: Exception | None = None,
    ) -> None:
        self._channel = channel
        self._error = error

    async def __anext__(self) -> _ReadyChannel | None:
        if self._error is not None:
            raise self._error
        return self._channel


class _SyncCloseChannelIter:
    def __init__(self, channel: _ReadyChannel) -> None:
        self._channel = channel
        self.closed = False

    async def __anext__(self) -> _ReadyChannel:
        return self._channel

    def aclose(self) -> None:
        self.closed = True


def _make_counter(values: list[float]):
    readings = iter(values)

    def _next() -> float:
        return next(readings)

    return _next


@pytest.mark.asyncio
async def test_check_spicedb_health_default_timeout_latency_and_aclose(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first_iter = _ClosableChannelIter(_ReadyChannel())
    second_iter = _ClosableChannelIter(_ReadyChannel())
    iters = iter([first_iter, second_iter])
    observed_timeouts: list[float | None] = []
    real_wait_for = asyncio.wait_for

    async def _recording_wait_for(
        coro: Coroutine[object, object, object], *, timeout: float | None = None
    ) -> object:
        observed_timeouts.append(timeout)
        return await real_wait_for(coro, timeout=timeout)

    monkeypatch.setattr(
        spicedb_module, "get_async_spicedb_channel", lambda: next(iters)
    )
    monkeypatch.setattr(health.asyncio, "wait_for", _recording_wait_for)
    monkeypatch.setattr(
        health.time, "perf_counter", _make_counter([10.0, 10.125, 20.0, 20.25])
    )

    first_result = await check_spicedb_health()
    second_result = await check_spicedb_health(timeout_s=0.5)

    assert first_result == ("ok", 125.0)
    assert second_result == ("ok", 250.0)
    assert observed_timeouts == [2.0, 0.5]
    assert first_iter.closed is True
    assert second_iter.closed is True


@pytest.mark.asyncio
async def test_check_spicedb_health_outer_error_latency_and_missing_aclose(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        spicedb_module,
        "get_async_spicedb_channel",
        lambda: _NoCloseChannelIter(error=RuntimeError("channel boom")),
    )
    monkeypatch.setattr(health.time, "perf_counter", _make_counter([10.0, 10.25]))

    result = await check_spicedb_health()

    assert result == ("error", 250.0)


@pytest.mark.asyncio
async def test_check_spicedb_health_missing_and_sync_aclose(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sync_iter = _SyncCloseChannelIter(_ReadyChannel())
    iters = iter([_NoCloseChannelIter(channel=_ReadyChannel()), sync_iter])
    monkeypatch.setattr(
        spicedb_module, "get_async_spicedb_channel", lambda: next(iters)
    )
    monkeypatch.setattr(
        health.time, "perf_counter", _make_counter([10.0, 10.125, 20.0, 20.125])
    )

    no_close_result = await check_spicedb_health()
    sync_close_result = await check_spicedb_health()

    assert no_close_result == ("ok", 125.0)
    assert sync_close_result == ("ok", 125.0)
    assert sync_iter.closed is True
