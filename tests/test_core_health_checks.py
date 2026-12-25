"""Readiness checks of app.core.health."""

from __future__ import annotations

import asyncio
from collections.abc import Coroutine
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.sql.elements import TextClause

import app.core.database as database_module
import app.core.spicedb as spicedb_module
from app.core import health
from app.core.health import (
    HealthStatus,
    check_database_connectivity,
    check_database_health,
    check_spicedb_health,
)
from tests.helpers.log_events import captured_log_events


class _RecordingDb:
    """Runs each statement on an in-memory database and keeps what it returned."""

    def __init__(self, error: Exception | None = None) -> None:
        self.answers: list[object] = []
        self._error = error

    async def execute(self, statement: TextClause) -> None:
        if self._error is not None:
            raise self._error
        engine = create_engine("sqlite://")
        with engine.connect() as connection:
            self.answers.append(connection.execute(statement).scalar_one())
        engine.dispose()


class _SilentDb:
    async def execute(self, statement: object) -> None:
        await asyncio.Event().wait()


def _logged(events) -> list[tuple[str, str, tuple[object, ...]]]:
    return [
        (item["log_level"], item["event"], item.get("positional_args", ()))
        for item in events
    ]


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
async def test_check_database_health_query_missing_pool_and_healthy_boundary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = _RecordingDb()
    monkeypatch.setattr(database_module, "get_read_engine", lambda: SimpleNamespace())
    monkeypatch.setattr(health.time, "perf_counter", _make_counter([0.0, 0.05]))

    result = await check_database_health(db)

    assert db.answers == [1]
    assert result.status is HealthStatus.HEALTHY
    assert result.latency_ms == 50.0
    assert result.message == "Database responding normally"
    assert result.pool_size is None
    assert result.pool_checked_out is None
    assert result.error is None


@pytest.mark.asyncio
async def test_check_database_health_degraded_upper_boundary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = _RecordingDb()
    monkeypatch.setattr(
        database_module, "get_read_engine", lambda: SimpleNamespace(pool=None)
    )
    monkeypatch.setattr(health.time, "perf_counter", _make_counter([0.0, 0.2]))

    result = await check_database_health(db)

    assert result.status is HealthStatus.DEGRADED
    assert result.latency_ms == 200.0
    assert result.message == "Database slow: 200.0ms latency"


@pytest.mark.asyncio
async def test_check_database_health_logs_pool_stats_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = _RecordingDb()
    pool_error = RuntimeError("engine offline")

    def _raise_pool_error() -> object:
        raise pool_error

    monkeypatch.setattr(database_module, "get_read_engine", _raise_pool_error)
    monkeypatch.setattr(health.time, "perf_counter", _make_counter([0.0, 0.01]))

    with captured_log_events(health) as events:
        result = await check_database_health(db)

    assert result.status is HealthStatus.HEALTHY
    assert result.pool_size is None
    assert result.pool_checked_out is None
    assert _logged(events) == [
        ("debug", "Failed to fetch pool stats: %s", (pool_error,))
    ]


@pytest.mark.asyncio
async def test_check_database_health_sqlalchemy_error_latency_and_log(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_error = SQLAlchemyError("db boom")
    db = _RecordingDb(error=db_error)
    monkeypatch.setattr(health.time, "perf_counter", _make_counter([10.0, 10.125]))

    with captured_log_events(health) as events:
        result = await check_database_health(db)

    assert _logged(events) == [
        ("error", "Database health check failed: %s", (db_error,))
    ]
    assert result.status is HealthStatus.UNHEALTHY
    assert result.latency_ms == 125.0
    assert result.message == "Database connection failed"
    assert result.error == "db boom"
    assert result.pool_size is None
    assert result.pool_checked_out is None


@pytest.mark.asyncio
async def test_check_database_connectivity_default_timeout_and_query(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = _RecordingDb()
    observed_timeouts: list[float | None] = []
    real_wait_for = asyncio.wait_for

    async def _recording_wait_for(
        coro: Coroutine[object, object, object], *, timeout: float | None = None
    ) -> object:
        observed_timeouts.append(timeout)
        return await real_wait_for(coro, timeout=timeout)

    monkeypatch.setattr(health.asyncio, "wait_for", _recording_wait_for)

    assert await check_database_connectivity(db) is True
    assert await check_database_connectivity(db, timeout_ms=250) is True
    assert observed_timeouts == [5.0, 0.25]
    assert db.answers == [1, 1]


@pytest.mark.asyncio
async def test_check_database_connectivity_timeout_logs_warning() -> None:
    with captured_log_events(health) as events:
        assert await check_database_connectivity(_SilentDb(), timeout_ms=1) is False

    assert _logged(events) == [
        ("warning", "Database connectivity check timed out after %.0fms", (1,))
    ]


@pytest.mark.asyncio
async def test_check_database_connectivity_error_logs_warning() -> None:
    conn_error = RuntimeError("conn lost")
    db = _RecordingDb(error=conn_error)

    with captured_log_events(health) as events:
        assert await check_database_connectivity(db, timeout_ms=100) is False

    assert _logged(events) == [
        ("warning", "Database connectivity check failed: %s", (conn_error,))
    ]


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
