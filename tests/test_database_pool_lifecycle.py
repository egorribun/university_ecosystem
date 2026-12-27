from __future__ import annotations

from contextlib import AsyncExitStack
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import event
from sqlalchemy.exc import OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import AsyncAdaptedQueuePool

from app.core import database as database_module
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_real_async_pool_metrics_track_normal_checkins(monkeypatch):
    metrics = database_module.PoolHealthMetrics()
    monkeypatch.setattr(database_module, "_pool_metrics", metrics)
    engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=AsyncAdaptedQueuePool,
        pool_size=2,
        max_overflow=0,
        pool_timeout=1,
    )
    async with AsyncExitStack() as stack:
        stack.push_async_callback(engine.dispose)
        database_module._setup_pool_health_monitoring(engine)
        first = await stack.enter_async_context(engine.connect())
        second = await stack.enter_async_context(engine.connect())
        assert metrics.active_connections == 2

        await first.close()
        assert metrics.active_connections == 1
        assert (await second.exec_driver_sql("SELECT 1")).scalar_one() == 1
        assert metrics.active_connections == 1
        await second.close()
        assert metrics.get_snapshot() == {
            "total_checkouts": 2,
            "total_checkins": 2,
            "total_invalidations": 0,
            "active_connections": 0,
            "peak_active_connections": 2,
            "failed_checkouts": 0,
        }


@pytest.mark.asyncio
async def test_real_async_pool_invalidation_checkin_and_record_reuse(monkeypatch):
    metrics = database_module.PoolHealthMetrics()
    monkeypatch.setattr(database_module, "_pool_metrics", metrics)
    engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=AsyncAdaptedQueuePool,
        pool_size=2,
        max_overflow=0,
        pool_timeout=1,
    )
    async with AsyncExitStack() as stack:
        stack.push_async_callback(engine.dispose)
        database_module._setup_pool_health_monitoring(engine)
        checkout_records = []
        event.listen(
            engine.sync_engine.pool,
            "checkout",
            lambda _dbapi, record, _proxy: checkout_records.append(record),
        )
        first = await stack.enter_async_context(engine.connect())
        second = await stack.enter_async_context(engine.connect())
        first_record = checkout_records[0]
        assert metrics.active_connections == 2

        # Hard invalidation returns its pool record before this await completes.
        await first.invalidate()
        assert metrics.total_invalidations == 1
        assert metrics.total_checkins == 1
        assert metrics.active_connections == 1
        await first.close()
        assert metrics.total_checkins == 1
        assert metrics.active_connections == 1
        assert (await second.exec_driver_sql("SELECT 1")).scalar_one() == 1

        replacement = await stack.enter_async_context(engine.connect())
        assert checkout_records[-1] is first_record
        assert metrics.active_connections == 2
        assert (await replacement.exec_driver_sql("SELECT 1")).scalar_one() == 1
        await replacement.close()
        assert metrics.active_connections == 1
        await second.close()
        assert metrics.get_snapshot() == {
            "total_checkouts": 3,
            "total_checkins": 3,
            "total_invalidations": 1,
            "active_connections": 0,
            "peak_active_connections": 2,
            "failed_checkouts": 0,
        }


@pytest.mark.asyncio
async def test_real_async_pool_idle_invalidation_preserves_other_checkout(monkeypatch):
    metrics = database_module.PoolHealthMetrics()
    monkeypatch.setattr(database_module, "_pool_metrics", metrics)
    engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=AsyncAdaptedQueuePool,
        pool_size=2,
        max_overflow=0,
        pool_timeout=1,
    )
    async with AsyncExitStack() as stack:
        stack.push_async_callback(engine.dispose)
        database_module._setup_pool_health_monitoring(engine)
        checkout_records = []
        event.listen(
            engine.sync_engine.pool,
            "checkout",
            lambda _dbapi, record, _proxy: checkout_records.append(record),
        )
        first = await stack.enter_async_context(engine.connect())
        second = await stack.enter_async_context(engine.connect())
        idle_record = checkout_records[0]
        await first.close()
        assert metrics.total_checkins == 1
        assert metrics.active_connections == 1

        # Run the synchronous pool API in SQLAlchemy's async-driver bridge.
        await second.run_sync(lambda _connection: idle_record.invalidate())
        assert metrics.total_invalidations == 1
        assert metrics.total_checkins == 1
        assert metrics.active_connections == 1
        assert (await second.exec_driver_sql("SELECT 1")).scalar_one() == 1
        await second.close()
        assert metrics.get_snapshot() == {
            "total_checkouts": 2,
            "total_checkins": 2,
            "total_invalidations": 1,
            "active_connections": 0,
            "peak_active_connections": 2,
            "failed_checkouts": 0,
        }


@pytest.mark.asyncio
async def test_dispose_database_disposes_primary_and_replica_and_is_idempotent(
    monkeypatch,
):
    """dispose_database disposes both engines and handles empty state."""
    from unittest.mock import AsyncMock, MagicMock

    primary = MagicMock()
    primary.dispose = AsyncMock()
    replica = MagicMock()
    replica.dispose = AsyncMock()

    monkeypatch.setattr(database_module, "_engine", primary)
    monkeypatch.setattr(database_module, "_async_session", MagicMock())
    monkeypatch.setattr(database_module, "_read_replica_engine", replica)
    monkeypatch.setattr(database_module, "_read_session_factory", MagicMock())

    await database_module.dispose_database()

    replica.dispose.assert_awaited_once_with()
    primary.dispose.assert_awaited_once_with()
    assert database_module._engine is None
    assert database_module._async_session is None
    assert database_module._read_replica_engine is None
    assert database_module._read_session_factory is None

    # Idempotent when neither engine is initialized
    await database_module.dispose_database()
    replica.dispose.assert_awaited_once_with()
    primary.dispose.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_a_connection_that_cannot_be_opened_is_counted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    metrics = database_module.PoolHealthMetrics()
    monkeypatch.setattr(database_module, "_pool_metrics", metrics)
    missing = (tmp_path / "no-such-directory" / "app.db").as_posix()
    engine, _sessions, _replica = database_module.create_session_factory(
        SimpleNamespace(
            database_url=f"sqlite+aiosqlite:///{missing}",
            database_read_replica_url=None,
            slow_query_logging_enabled=False,
        )
    )
    try:
        with captured_log_events(database_module, "pool_health_logger") as events:
            with pytest.raises(OperationalError):
                await engine.connect()
    finally:
        await engine.dispose()

    assert metrics.failed_checkouts == 1
    # Error type and sanitized failure kind only: driver text names hosts and accounts.
    assert events == [
        {
            "event": "Pool checkout failed",
            "log_level": "error",
            "failed_total": 1,
            "pool_size": "N/A",
            "exception_type": "OperationalError",
            "database_error": "OperationalError: connection or server failure",
        }
    ]
    # The library's pool records stay where the logging setup expects them.
    assert engine.sync_engine.pool.logger.name == "sqlalchemy.pool.impl.NullPool"


@pytest.mark.asyncio
async def test_an_exhausted_pool_counts_every_refused_checkout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metrics = database_module.PoolHealthMetrics()
    monkeypatch.setattr(database_module, "_pool_metrics", metrics)
    # captured_log_events wraps ReturnLogger, which has no isEnabledFor().
    monkeypatch.setattr(database_module, "is_logger_enabled", lambda *_args: False)
    built = database_module._build_engine_kwargs(
        SimpleNamespace(
            database_url="postgresql+asyncpg://db.example/university",
            database_statement_cache_size=0,
            database_pool_size=1,
            database_max_overflow=0,
            database_pool_timeout=0,
            database_pool_recycle=600,
        )
    )
    # The pool that PostgreSQL engines get, with a driver that needs no server.
    engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=built.get("poolclass", AsyncAdaptedQueuePool),
        pool_size=built["pool_size"],
        max_overflow=built["max_overflow"],
        pool_timeout=built["pool_timeout"],
    )
    database_module._setup_pool_health_monitoring(engine)
    try:
        with captured_log_events(database_module, "pool_health_logger") as events:
            async with engine.connect():
                with pytest.raises(PoolTimeoutError):
                    await engine.connect()
            assert metrics.failed_checkouts == 1

            # Disposing replaces the pool: the new one counts as well.
            await engine.dispose()
            async with engine.connect():
                with pytest.raises(PoolTimeoutError):
                    await engine.connect()
    finally:
        await engine.dispose()

    assert metrics.failed_checkouts == 2
    assert metrics.total_checkouts == 2
    assert [event_["pool_size"] for event_ in events] == [1, 1]
    assert engine.sync_engine.pool.logger.name == (
        "sqlalchemy.pool.impl.AsyncAdaptedQueuePool"
    )
