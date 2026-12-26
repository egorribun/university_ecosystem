"""Behavioural tests for database engine creation, proxies, and monitoring."""

from __future__ import annotations

import logging
import random
import uuid
from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from sqlalchemy import Column, Integer, String, event, inspect, text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine
from sqlalchemy.orm import DeclarativeBase
from sqlalchemy.pool import NullPool

from app.core import database as database_module
from app.core.config import settings
from app.core.tenant import (
    get_bypass_rls,
    get_current_tenant,
    invalidate_mvp_tenant_cache,
    set_bypass_rls,
    set_current_tenant,
)
from app.models.tenant import Tenant
from tests.helpers.log_events import captured_log_events


class _ItemBase(DeclarativeBase):
    pass


class _NoteRow(_ItemBase):
    __tablename__ = "engine_setup_notes"

    id = Column(Integer, primary_key=True)
    title = Column(String(64), nullable=False)


class _PoolEvents(event.Events):
    def checkout(self, dbapi_conn: object, rec: object, proxy: object) -> None:
        pass

    def checkin(self, dbapi_conn: object, rec: object) -> None:
        pass

    def invalidate(
        self, dbapi_conn: object, rec: object, exc: Exception | None
    ) -> None:
        pass

    def checkout_failed(self, exc: Exception, pool: object) -> None:
        pass


class _FakePool:
    dispatch = event.dispatcher(_PoolEvents)

    def __init__(self, *, pool_size: int, pool_overflow: int) -> None:
        self._pool_size = pool_size
        self._pool_overflow = pool_overflow

    def size(self) -> int:
        return self._pool_size

    def overflow(self) -> int:
        return self._pool_overflow


class _LevelAwareLogger:
    """Thin adapter forwarding log calls while exposing level filtering."""

    def __init__(self, bound: object, *, min_level: int) -> None:
        self._bound = bound
        self._min_level = min_level

    def is_enabled_for(self, level: int) -> bool:
        return level >= self._min_level

    def debug(self, *args: object, **kwargs: object) -> object:
        return self._bound.debug(*args, **kwargs)

    def info(self, *args: object, **kwargs: object) -> object:
        return self._bound.info(*args, **kwargs)

    def warning(self, *args: object, **kwargs: object) -> object:
        return self._bound.warning(*args, **kwargs)

    def error(self, *args: object, **kwargs: object) -> object:
        return self._bound.error(*args, **kwargs)


class _CallableTarget:
    def __init__(self) -> None:
        self.label = "ready"
        self.__wrapped__ = ""

    def __call__(self, value: int, *, flag: str) -> tuple[int, str]:
        return (value, flag)


class _CapturedAsyncResource:
    def __init__(self, *, return_value: str) -> None:
        self._return_value = return_value
        self.entered = False
        self.exit_args: tuple[object, object, object] | None = None

    async def __aenter__(self) -> str:
        self.entered = True
        return self._return_value

    async def __aexit__(
        self, exc_type: object, exc_val: object, exc_tb: object
    ) -> bool:
        self.exit_args = (exc_type, exc_val, exc_tb)
        return False


class _DisposeTracker:
    def __init__(self, real_sync_engine: object, label: str, log: list[str]) -> None:
        self._real = real_sync_engine
        self._label = label
        self._log = log

    def dispose(self) -> None:
        self._log.append(self._label)
        self._real.dispose()


def _unwrap_sqlite_conn(dbapi_connection: object) -> object:
    conn = dbapi_connection
    if hasattr(conn, "dbapi_connection"):
        conn = conn.dbapi_connection
    if hasattr(conn, "_conn"):
        conn = conn._conn
    return conn


@pytest.fixture
async def isolated_database_state() -> AsyncIterator[None]:
    saved_engine = database_module._engine
    saved_session = database_module._async_session
    saved_replica = database_module._read_replica_engine
    saved_read_factory = database_module._read_session_factory
    saved_metrics = database_module._pool_metrics
    saved_start_time = database_module._query_start_time.get()
    saved_tenant = get_current_tenant()
    saved_bypass = get_bypass_rls()
    saved_mvp_tenant = settings.mvp_tenant_id
    created: list[AsyncEngine] = []

    database_module._pool_metrics = database_module.PoolHealthMetrics()
    database_module._query_start_time.set(None)
    try:
        yield
    finally:
        for candidate in (
            database_module._engine,
            database_module._read_replica_engine,
        ):
            if (
                candidate is not None
                and candidate is not saved_engine
                and candidate is not saved_replica
                and isinstance(candidate, AsyncEngine)
            ):
                created.append(candidate)
        database_module._engine = saved_engine
        database_module._async_session = saved_session
        database_module._read_replica_engine = saved_replica
        database_module._read_session_factory = saved_read_factory
        database_module._pool_metrics = saved_metrics
        database_module._query_start_time.set(saved_start_time)
        set_current_tenant(saved_tenant)
        set_bypass_rls(saved_bypass)
        settings.mvp_tenant_id = saved_mvp_tenant
        invalidate_mvp_tenant_cache()
        for eng in created:
            await eng.dispose()


def _make_memory_engine() -> AsyncEngine:
    return create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=NullPool)


def _sqlite_url(path: Path) -> str:
    return f"sqlite+aiosqlite:///{path.as_posix()}"


def _make_settings_ns(
    *,
    database_url: str,
    replica_url: str | None = None,
    include_replica_attr: bool = True,
    slow_query_logging_enabled: bool = False,
    slow_query_threshold_ms: float = 500.0,
) -> SimpleNamespace:
    data: dict[str, object] = {
        "database_url": database_url,
        "slow_query_logging_enabled": slow_query_logging_enabled,
        "slow_query_threshold_ms": slow_query_threshold_ms,
    }
    if include_replica_attr:
        data["database_read_replica_url"] = replica_url
    return SimpleNamespace(**data)


def test_pool_health_metrics_lifecycle_and_floor() -> None:
    metrics = database_module.PoolHealthMetrics()
    assert metrics.get_snapshot() == {
        "total_checkouts": 0,
        "total_checkins": 0,
        "total_invalidations": 0,
        "active_connections": 0,
        "peak_active_connections": 0,
        "failed_checkouts": 0,
    }

    metrics.record_checkin()
    assert metrics.total_checkins == 1
    assert metrics.active_connections == 0
    assert metrics.peak_active_connections == 0

    metrics.record_checkout()
    metrics.record_checkout()
    metrics.record_checkout()
    assert metrics.total_checkouts == 3
    assert metrics.active_connections == 3
    assert metrics.peak_active_connections == 3

    metrics.record_checkin()
    assert metrics.total_checkins == 2
    assert metrics.active_connections == 2
    assert metrics.peak_active_connections == 3

    metrics.record_checkin()
    metrics.record_checkin()
    assert metrics.total_checkins == 4
    assert metrics.active_connections == 0
    assert metrics.peak_active_connections == 3

    metrics.record_invalidation()
    metrics.record_invalidation()
    metrics.record_failed_checkout()
    metrics.record_failed_checkout()
    assert metrics.total_invalidations == 2
    assert metrics.failed_checkouts == 2

    metrics.record_checkout()
    assert metrics.active_connections == 1
    assert metrics.peak_active_connections == 3
    metrics.reset_peak_active_connections()
    assert metrics.peak_active_connections == 1
    assert metrics.get_snapshot() == {
        "total_checkouts": 4,
        "total_checkins": 4,
        "total_invalidations": 2,
        "active_connections": 1,
        "peak_active_connections": 1,
        "failed_checkouts": 2,
    }


def test_lazy_proxy_forwarding_and_lazy_initialization(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    holder: list[_CallableTarget] = []

    def fake_init() -> None:
        holder.append(_CallableTarget())

    monkeypatch.setattr(database_module, "init_database", fake_init)
    proxy = database_module._LazyProxy(
        lambda: holder[0] if holder else None,
        "engine",
    )

    assert proxy.label == "ready"
    assert proxy(7, flag="ok") == (7, "ok")
    assert bool(proxy) is True
    assert len(holder) == 1

    proxy.__wrapped__ = "wrapped-marker"
    assert holder[0].__wrapped__ == "wrapped-marker"

    with pytest.raises(AttributeError, match="Direct attribute mutation on 'engine'"):
        proxy.custom_attr = 123

    container = [10, 20, 30]
    container_proxy = database_module._LazyProxy(lambda: container, "items")
    assert len(container_proxy) == 3
    assert list(container_proxy) == [10, 20, 30]
    assert 20 in container_proxy
    assert 99 not in container_proxy


def test_lazy_proxy_reports_uninitialized_error(
    isolated_database_state: None,
) -> None:
    proxy = database_module._LazyProxy(lambda: None, "engine")

    with pytest.raises(RuntimeError) as caught:
        _ = proxy.url

    assert str(caught.value) == (
        "Database engine could not be initialized. "
        "Ensure Settings are correctly configured."
    )
    assert repr(proxy) == "<_LazyProxy for engine (uninitialized)>"


@pytest.mark.asyncio
async def test_lazy_proxy_async_context_manager_forwards_exit_details() -> None:
    normal_resource = _CapturedAsyncResource(return_value="ok")
    normal_proxy = database_module._LazyProxy(lambda: normal_resource, "resource")
    async with normal_proxy as entered:
        assert entered == "ok"
    assert normal_resource.entered is True
    assert normal_resource.exit_args == (None, None, None)

    failing_resource = _CapturedAsyncResource(return_value="ok")
    failing_proxy = database_module._LazyProxy(lambda: failing_resource, "resource")
    boom = ValueError("boom")
    with pytest.raises(ValueError, match="boom"):
        async with failing_proxy:
            raise boom
    assert failing_resource.exit_args is not None
    exc_type, exc_val, exc_tb = failing_resource.exit_args
    assert exc_type is ValueError
    assert exc_val is boom
    assert exc_tb is not None


def test_log_slow_query_truncation_boundary_and_fields() -> None:
    stand_in = SimpleNamespace(logger=None)
    exact_1500 = "  SELECT\n" + ("a" * 1489) + "  "
    assert len(exact_1500) == 1500
    over_1500 = "  SELECT\n" + ("b" * 1490) + "  "
    assert len(over_1500) == 1501

    with (
        captured_log_events(stand_in) as events,
        patch.object(database_module, "slow_query_logger", stand_in.logger),
    ):
        database_module._log_slow_query(exact_1500, 525.5, 500.0, False)
        database_module._log_slow_query(over_1500, 610.25, 250.0, True)

    assert len(events) == 2
    first, second = events
    assert first == {
        "event": "Slow query detected: %.2fms",
        "log_level": "warning",
        "positional_args": (525.5,),
        "extra": {
            "elapsed_ms": 525.5,
            "statement": "SELECT " + ("a" * 1489),
            "statement_length": 1500,
            "executemany": False,
            "threshold_ms": 500.0,
        },
    }
    assert second == {
        "event": "Slow query detected: %.2fms",
        "log_level": "warning",
        "positional_args": (610.25,),
        "extra": {
            "elapsed_ms": 610.25,
            "statement": "SELECT " + ("b" * 1490) + " ...",
            "statement_length": 1501,
            "executemany": True,
            "threshold_ms": 250.0,
        },
    }


def test_after_cursor_execute_threshold_boundary_and_default(
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stand_in = SimpleNamespace(logger=None)
    clock = [10.0]
    monkeypatch.setattr(
        database_module, "time", SimpleNamespace(perf_counter=lambda: clock[0])
    )

    with (
        captured_log_events(stand_in) as events,
        patch.object(database_module, "slow_query_logger", stand_in.logger),
        patch.object(
            database_module,
            "settings",
            SimpleNamespace(slow_query_threshold_ms=250.0),
        ),
    ):
        database_module._after_cursor_execute(None, None, "SELECT 0", None, None, False)

        database_module._before_cursor_execute(
            None, None, "SELECT 1", None, None, False
        )
        assert database_module._query_start_time.get() == 10.0
        clock[0] = 10.249
        database_module._after_cursor_execute(None, None, "SELECT 1", None, None, False)
        assert database_module._query_start_time.get() is None

        clock[0] = 20.0
        database_module._before_cursor_execute(None, None, "SELECT 2", None, None, True)
        clock[0] = 20.25
        database_module._after_cursor_execute(None, None, "SELECT 2", None, None, True)
        assert database_module._query_start_time.get() is None

    with (
        captured_log_events(stand_in) as default_events,
        patch.object(database_module, "slow_query_logger", stand_in.logger),
        patch.object(database_module, "settings", SimpleNamespace()),
    ):
        clock[0] = 30.0
        database_module._before_cursor_execute(
            None, None, "SELECT 3", None, None, False
        )
        clock[0] = 30.5
        database_module._after_cursor_execute(None, None, "SELECT 3", None, None, False)

    assert events == [
        {
            "event": "Slow query detected: %.2fms",
            "log_level": "warning",
            "positional_args": (250.0,),
            "extra": {
                "elapsed_ms": 250.0,
                "statement": "SELECT 2",
                "statement_length": 8,
                "executemany": True,
                "threshold_ms": 250.0,
            },
        }
    ]
    assert default_events == [
        {
            "event": "Slow query detected: %.2fms",
            "log_level": "warning",
            "positional_args": (500.0,),
            "extra": {
                "elapsed_ms": 500.0,
                "statement": "SELECT 3",
                "statement_length": 8,
                "executemany": False,
                "threshold_ms": 500.0,
            },
        }
    ]


@pytest.mark.asyncio
async def test_setup_slow_query_logging_real_sqlite_and_idempotence(
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    slow_stand_in = SimpleNamespace(logger=None)
    clock = [100.0]
    step = [0.0078125]
    call_count = [0]

    def fake_perf_counter() -> float:
        call_count[0] += 1
        if call_count[0] % 2 == 1:
            return clock[0]
        return clock[0] + step[0]

    monkeypatch.setattr(
        database_module, "time", SimpleNamespace(perf_counter=fake_perf_counter)
    )

    engine = _make_memory_engine()
    try:
        with (
            captured_log_events(database_module) as info_events,
            captured_log_events(slow_stand_in) as slow_events,
            patch.object(database_module, "slow_query_logger", slow_stand_in.logger),
        ):
            database_module._setup_slow_query_logging(engine, SimpleNamespace())
            database_module._setup_slow_query_logging(
                engine, SimpleNamespace(slow_query_logging_enabled=False)
            )
            database_module._setup_slow_query_logging(
                engine,
                SimpleNamespace(
                    slow_query_logging_enabled=True,
                    slow_query_threshold_ms=31.25,
                ),
            )
            database_module._setup_slow_query_logging(
                engine,
                SimpleNamespace(
                    slow_query_logging_enabled=True,
                    slow_query_threshold_ms=1.0,
                ),
            )

            assert event.contains(
                engine.sync_engine,
                "before_cursor_execute",
                database_module._before_cursor_execute,
            )

            async with engine.begin() as conn:
                step[0] = 0.0078125
                await conn.execute(text("CREATE TABLE timing_probe (id INTEGER)"))
                step[0] = 0.03125
                await conn.execute(
                    text("INSERT INTO timing_probe (id) VALUES (:v)"),
                    [{"v": 1}, {"v": 2}],
                )
    finally:
        await engine.dispose()

    assert info_events == [
        {
            "event": "Slow query logging enabled",
            "log_level": "info",
            "threshold_ms": 31.25,
        }
    ]
    assert slow_events == [
        {
            "event": "Slow query detected: %.2fms",
            "log_level": "warning",
            "positional_args": (31.25,),
            "extra": {
                "elapsed_ms": 31.25,
                "statement": "INSERT INTO timing_probe (id) VALUES (?)",
                "statement_length": 40,
                "executemany": True,
                "threshold_ms": 31.25,
            },
        }
    ]


@pytest.mark.asyncio
async def test_setup_slow_query_logging_default_threshold(
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    slow_stand_in = SimpleNamespace(logger=None)
    ticks = iter([5.0, 5.5])
    monkeypatch.setattr(
        database_module, "time", SimpleNamespace(perf_counter=lambda: next(ticks))
    )

    engine = _make_memory_engine()
    try:
        with (
            captured_log_events(database_module) as info_events,
            captured_log_events(slow_stand_in) as slow_events,
            patch.object(database_module, "slow_query_logger", slow_stand_in.logger),
        ):
            database_module._setup_slow_query_logging(
                engine, SimpleNamespace(slow_query_logging_enabled=True)
            )
            async with engine.connect() as conn:
                await conn.execute(text("SELECT 1"))
    finally:
        await engine.dispose()

    assert info_events == [
        {
            "event": "Slow query logging enabled",
            "log_level": "info",
            "threshold_ms": 500.0,
        }
    ]
    assert len(slow_events) == 1
    assert slow_events[0]["extra"]["threshold_ms"] == 500.0
    assert slow_events[0]["extra"]["elapsed_ms"] == 500.0


@pytest.mark.asyncio
async def test_pool_health_monitoring_real_sqlite_and_debug_filtering(
    isolated_database_state: None,
) -> None:
    stand_in = SimpleNamespace(logger=None)
    engine = _make_memory_engine()
    try:
        with (
            captured_log_events(database_module) as info_events,
            captured_log_events(stand_in) as pool_events,
        ):
            bound = stand_in.logger.bind()
            debug_logger = _LevelAwareLogger(bound, min_level=logging.DEBUG)
            with patch.object(database_module, "pool_health_logger", debug_logger):
                database_module._setup_pool_health_monitoring(engine)
                async with engine.connect() as conn:
                    await conn.execute(text("SELECT 1"))
                    await conn.invalidate()

            info_logger = _LevelAwareLogger(bound, min_level=logging.INFO)
            with patch.object(database_module, "pool_health_logger", info_logger):
                async with engine.connect() as conn:
                    await conn.execute(text("SELECT 1"))
    finally:
        await engine.dispose()

    assert info_events == [
        {
            "event": "Pool health monitoring enabled (size=%s, overflow=%s)",
            "log_level": "info",
            "positional_args": ("N/A", "N/A"),
        }
    ]
    assert pool_events == [
        {
            "event": "Connection checkout: active=%d",
            "log_level": "debug",
            "positional_args": (1,),
        },
        {
            "event": "Connection invalidated",
            "log_level": "warning",
            "active_connections": 1,
            "exception_type": "None",
        },
        {
            "event": "Connection checkin: active=%d",
            "log_level": "debug",
            "positional_args": (0,),
        },
    ]
    snapshot = database_module.get_pool_health_metrics()
    assert snapshot["total_checkouts"] == 2
    assert snapshot["total_checkins"] == 2
    assert snapshot["total_invalidations"] == 1
    assert snapshot["active_connections"] == 0


def test_pool_health_monitoring_custom_pool_clamping_and_failed_checkout(
    isolated_database_state: None,
) -> None:
    stand_in = SimpleNamespace(logger=None)
    negative_pool = _FakePool(pool_size=5, pool_overflow=-2)
    positive_pool = _FakePool(pool_size=8, pool_overflow=3)

    with (
        captured_log_events(database_module) as info_events,
        captured_log_events(stand_in) as pool_events,
        patch.object(database_module, "pool_health_logger", stand_in.logger),
    ):
        database_module._setup_pool_health_monitoring(
            SimpleNamespace(sync_engine=SimpleNamespace(pool=negative_pool))
        )
        database_module._setup_pool_health_monitoring(
            SimpleNamespace(sync_engine=SimpleNamespace(pool=positive_pool))
        )
        negative_pool.dispatch.checkout_failed(TimeoutError("exhausted"), negative_pool)

    assert info_events == [
        {
            "event": "Pool health monitoring enabled (size=%s, overflow=%s)",
            "log_level": "info",
            "positional_args": (5, 0),
        },
        {
            "event": "Pool health monitoring enabled (size=%s, overflow=%s)",
            "log_level": "info",
            "positional_args": (8, 3),
        },
    ]
    assert pool_events == [
        {
            "event": "Pool checkout failed (exhausted)",
            "log_level": "error",
            "failed_total": 1,
            "pool_size": 5,
        }
    ]
    assert database_module.get_pool_health_metrics()["failed_checkouts"] == 1


@pytest.mark.asyncio
async def test_create_session_factory_primary_and_replica_with_masking(
    tmp_path: Path,
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    primary_url = _sqlite_url(tmp_path / "u@p@primary.db")
    replica_url = _sqlite_url(tmp_path / "u@p@replica.db")
    cfg = _make_settings_ns(
        database_url=primary_url,
        replica_url=replica_url,
        slow_query_logging_enabled=True,
        slow_query_threshold_ms=10.0,
    )
    slow_stand_in = SimpleNamespace(logger=None)
    calls = [0]

    def fake_perf_counter() -> float:
        calls[0] += 1
        return 10.0 if calls[0] % 2 == 1 else 10.015625

    monkeypatch.setattr(
        database_module, "time", SimpleNamespace(perf_counter=fake_perf_counter)
    )

    primary: AsyncEngine | None = None
    replica: AsyncEngine | None = None
    try:
        with (
            captured_log_events(database_module) as events,
            captured_log_events(slow_stand_in) as slow_events,
            patch.object(database_module, "slow_query_logger", slow_stand_in.logger),
        ):
            primary, session_factory, replica = database_module.create_session_factory(
                cfg
            )
            assert replica is not None
            assert isinstance(primary.sync_engine.pool, NullPool)
            assert isinstance(replica.sync_engine.pool, NullPool)
            assert primary.sync_engine.hide_parameters is True
            assert replica.sync_engine.hide_parameters is True

            async with primary.begin() as conn:
                await conn.run_sync(_ItemBase.metadata.create_all)
            async with session_factory() as session:
                assert session.sync_session.expire_on_commit is False
                row = _NoteRow(title="kept")
                session.add(row)
                await session.commit()
                assert inspect(row).expired is False
                assert row.title == "kept"
            primary_slow_count = len(slow_events)
            assert primary_slow_count >= 1
            slow_events.clear()

            async with replica.connect() as conn:
                await conn.execute(text("SELECT 1"))
            assert len(slow_events) == 1
            assert slow_events[0]["extra"]["threshold_ms"] == 10.0
            assert slow_events[0]["extra"]["elapsed_ms"] == 15.625
    finally:
        if replica is not None:
            await replica.dispose()
        if primary is not None:
            await primary.dispose()

    debug_events = [e for e in events if e["log_level"] == "debug"]
    assert debug_events == [
        {
            "event": "Creating engine for URL: ...@%s",
            "log_level": "debug",
            "positional_args": ("primary.db",),
        }
    ]
    assert {
        "event": "Read replica engine configured",
        "log_level": "info",
    } in events
    slow_enabled = [e for e in events if e["event"] == "Slow query logging enabled"]
    assert len(slow_enabled) == 2
    assert all(e["threshold_ms"] == 10.0 for e in slow_enabled)


@pytest.mark.asyncio
async def test_create_session_factory_without_at_sign_or_replica(
    isolated_database_state: None,
) -> None:
    cfg = _make_settings_ns(
        database_url="sqlite+aiosqlite:///:memory:",
        replica_url=None,
    )
    with captured_log_events(database_module) as events:
        primary, _factory, replica = database_module.create_session_factory(cfg)
    try:
        assert replica is None
    finally:
        await primary.dispose()

    assert [e for e in events if e["log_level"] == "debug"] == [
        {
            "event": "Creating engine for URL: ...@%s",
            "log_level": "debug",
            "positional_args": ("<configured>",),
        }
    ]


@pytest.mark.asyncio
async def test_init_database_default_idempotence_and_replacement(
    tmp_path: Path,
    isolated_database_state: None,
) -> None:
    database_module._engine = None
    database_module._async_session = None
    database_module._read_replica_engine = None
    database_module._read_session_factory = None

    with captured_log_events(database_module) as default_events:
        database_module.init_database()
        first_engine = database_module._engine
        assert first_engine is not None
        database_module.init_database()
        assert database_module._engine is first_engine

    assert (
        sum(
            1
            for e in default_events
            if e["event"] == "Database initialised: %s (replica: %s)"
        )
        == 1
    )

    disposed: list[str] = []
    first_url = _sqlite_url(tmp_path / "u@p@primary.db")
    replica_url = _sqlite_url(tmp_path / "u@p@replica.db")
    second_url = _sqlite_url(tmp_path / "second.db")

    first_cfg = _make_settings_ns(database_url=first_url, replica_url=replica_url)
    second_cfg = _make_settings_ns(database_url=second_url, replica_url=None)

    with captured_log_events(database_module) as events:
        database_module.init_database(first_cfg)
        old_primary = database_module._engine
        old_replica = database_module._read_replica_engine
        assert old_primary is not None
        assert old_replica is not None
        assert str(old_primary.url) == first_url
        assert str(old_replica.url) == replica_url
        assert database_module.get_read_engine() is old_replica

        async with old_replica.begin() as conn:
            await conn.run_sync(_ItemBase.metadata.create_all)
        async with database_module.read_session_factory() as session:
            assert session.bind is old_replica
            assert session.sync_session.expire_on_commit is False
            row = _NoteRow(title="replica-note")
            session.add(row)
            await session.commit()
            assert inspect(row).expired is False

        with (
            patch.object(
                old_primary,
                "sync_engine",
                _DisposeTracker(old_primary.sync_engine, "primary", disposed),
            ),
            patch.object(
                old_replica,
                "sync_engine",
                _DisposeTracker(old_replica.sync_engine, "replica", disposed),
            ),
        ):
            database_module.init_database(second_cfg)

        new_primary = database_module._engine
        assert new_primary is not None
        assert new_primary is not old_primary
        assert str(new_primary.url) == second_url
        assert database_module._read_replica_engine is None
        assert database_module.get_read_engine() is new_primary
        async with database_module.read_session_factory() as session:
            assert session.bind is new_primary

    assert disposed == ["replica", "primary"]
    init_logs = [
        e for e in events if e["event"] == "Database initialised: %s (replica: %s)"
    ]
    assert init_logs == [
        {
            "event": "Database initialised: %s (replica: %s)",
            "log_level": "info",
            "positional_args": ("primary.db", "replica.db"),
        },
        {
            "event": "Database initialised: %s (replica: %s)",
            "log_level": "info",
            "positional_args": ("<configured>", "none"),
        },
    ]


@pytest.mark.asyncio
async def test_init_database_masking_and_stub_replacement(
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    no_at_with_replica = _make_settings_ns(
        database_url="sqlite+aiosqlite:///:memory:",
        replica_url="sqlite+aiosqlite:///:memory:",
    )
    missing_replica_attr = _make_settings_ns(
        database_url="sqlite+aiosqlite:///:memory:",
        include_replica_attr=False,
    )

    monkeypatch.setattr(database_module, "_engine", SimpleNamespace())
    monkeypatch.setattr(
        database_module,
        "_read_replica_engine",
        SimpleNamespace(sync_engine=None),
    )

    with captured_log_events(database_module) as events:
        database_module.init_database(no_at_with_replica)
        first_primary = database_module._engine
        first_replica = database_module._read_replica_engine
        database_module.init_database(missing_replica_attr)
        if first_replica is not None:
            await first_replica.dispose()
        if first_primary is not None:
            await first_primary.dispose()

    init_logs = [
        e for e in events if e["event"] == "Database initialised: %s (replica: %s)"
    ]
    assert init_logs == [
        {
            "event": "Database initialised: %s (replica: %s)",
            "log_level": "info",
            "positional_args": ("<configured>", "none"),
        },
        {
            "event": "Database initialised: %s (replica: %s)",
            "log_level": "info",
            "positional_args": ("<configured>", "none"),
        },
    ]


def test_init_database_double_checked_lock_avoids_second_engine(
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sentinel = object()
    called = [False]

    class _RaceLock:
        def __enter__(self) -> _RaceLock:
            monkeypatch.setattr(database_module, "_engine", sentinel)
            return self

        def __exit__(self, *_args: object) -> bool:
            return False

    def fail_if_called(*_args: object, **_kwargs: object) -> object:
        called[0] = True
        raise AssertionError("create_session_factory must not run")

    monkeypatch.setattr(database_module, "_engine", None)
    monkeypatch.setattr(database_module, "_init_lock", _RaceLock())
    monkeypatch.setattr(database_module, "create_session_factory", fail_if_called)

    database_module.init_database()

    assert called[0] is False
    assert database_module._engine is sentinel


def test_get_read_engine_initializes_and_fails_when_missing(
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    database_module._engine = None
    database_module._read_replica_engine = None
    monkeypatch.setattr(database_module, "init_database", lambda: None)

    with pytest.raises(RuntimeError) as caught:
        database_module.get_read_engine()
    assert str(caught.value) == "Database engine could not be initialized."


@pytest.mark.asyncio
async def test_get_read_engine_uses_replica_without_initializing_primary(
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    replica_engine = _make_memory_engine()

    def fail_if_called() -> None:
        raise AssertionError("init_database must not run")

    try:
        database_module._engine = None
        database_module._read_replica_engine = replica_engine
        monkeypatch.setattr(database_module, "init_database", fail_if_called)

        assert database_module.get_read_engine() is replica_engine
    finally:
        await replica_engine.dispose()


@pytest.mark.asyncio
async def test_get_db_and_get_read_db_validate_tenant_against_session(
    tmp_path: Path,
    isolated_database_state: None,
) -> None:
    tenant_id = uuid.uuid4()
    engine = create_async_engine(
        _sqlite_url(tmp_path / "tenant.db"), poolclass=NullPool
    )
    try:
        async with engine.begin() as conn:
            await conn.run_sync(
                lambda sync_conn: Tenant.__table__.create(sync_conn, checkfirst=True)
            )
            await conn.execute(
                Tenant.__table__.insert().values(
                    id=tenant_id,
                    name="Campus",
                    slug=f"campus-{tenant_id.hex[:8]}",
                    is_active=True,
                )
            )

        factory = database_module.async_sessionmaker(
            engine, expire_on_commit=False, class_=AsyncSession
        )
        database_module._engine = engine
        database_module._async_session = factory
        database_module._read_replica_engine = engine
        database_module._read_session_factory = factory
        settings.mvp_tenant_id = tenant_id
        set_current_tenant(tenant_id)
        set_bypass_rls(False)

        db_gen = database_module.get_db()
        session = await anext(db_gen)
        assert isinstance(session, AsyncSession)
        await db_gen.aclose()

        read_gen = database_module.get_read_db()
        read_session = await anext(read_gen)
        assert isinstance(read_session, AsyncSession)
        await read_gen.aclose()
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_check_replication_lag_values_and_error_logging(
    isolated_database_state: None,
) -> None:
    database_module._read_replica_engine = None
    assert await database_module.check_replication_lag() is None

    lag_value: list[int | None] = [250]
    udf_engine = _make_memory_engine()

    @event.listens_for(udf_engine.sync_engine, "connect")
    def _register_wal_helpers(dbapi_connection: object, _record: object) -> None:
        raw = _unwrap_sqlite_conn(dbapi_connection)
        create_fn = raw.create_function
        create_fn("pg_last_wal_receive_lsn", 0, lambda: 1500)
        create_fn("pg_last_wal_replay_lsn", 0, lambda: 1250)
        create_fn("pg_wal_lsn_diff", 2, lambda _a, _b: lag_value[0])

    try:
        database_module._read_replica_engine = udf_engine
        assert await database_module.check_replication_lag() == 250.0
        lag_value[0] = None
        assert await database_module.check_replication_lag() == 0.0
    finally:
        await udf_engine.dispose()

    plain_engine = _make_memory_engine()
    try:
        database_module._read_replica_engine = plain_engine
        with captured_log_events(database_module) as events:
            assert await database_module.check_replication_lag() is None
    finally:
        await plain_engine.dispose()

    assert events == [
        {
            "event": "Failed to check replication lag",
            "log_level": "warning",
            "exc_info": True,
        }
    ]


@pytest.mark.asyncio
async def test_wait_db_retries_backoff_cap_and_exhaustion(
    isolated_database_state: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempts = [0]
    fail_until = [100]
    failure = OSError("db unreachable")
    engine = _make_memory_engine()

    @event.listens_for(engine.sync_engine, "do_connect")
    def _fail_connect(*_args: object, **_kwargs: object) -> None:
        attempts[0] += 1
        if attempts[0] <= fail_until[0]:
            raise failure

    waits: list[float] = []
    bounds: list[tuple[float, float]] = []

    async def fake_wait(delay: float) -> None:
        waits.append(delay)

    def fake_uniform(low: float, high: float) -> float:
        bounds.append((low, high))
        return high * 0.5

    monkeypatch.setattr(database_module, "_engine", engine)
    monkeypatch.setattr(database_module, "asyncio", SimpleNamespace(sleep=fake_wait))
    monkeypatch.setattr(random, "uniform", fake_uniform)

    try:
        with (
            captured_log_events(database_module) as default_events,
            pytest.raises(RuntimeError) as caught,
        ):
            await database_module.wait_db()
        assert attempts[0] == 5
        assert str(caught.value) == (
            "Database connection failed after 5 attempts: db unreachable"
        )
        assert caught.value.__cause__ is failure
        assert len(waits) == 4
        assert bounds == [(0, 1.0), (0, 2.0), (0, 4.0), (0, 8.0)]
        assert waits == [0.5, 1.0, 2.0, 4.0]
        assert [e["log_level"] for e in default_events] == [
            "warning",
            "warning",
            "warning",
            "warning",
            "error",
        ]
        assert [e["exc_info"] for e in default_events] == [
            False,
            False,
            False,
            False,
            True,
        ]
        assert [(e["event"], e["positional_args"]) for e in default_events] == [
            ("Database unavailable on attempt %s/%s: %s", (1, 5, failure)),
            ("Database unavailable on attempt %s/%s: %s", (2, 5, failure)),
            ("Database unavailable on attempt %s/%s: %s", (3, 5, failure)),
            ("Database unavailable on attempt %s/%s: %s", (4, 5, failure)),
            ("Database unavailable on attempt %s/%s: %s", (5, 5, failure)),
        ]

        attempts[0] = 0
        waits.clear()
        bounds.clear()
        with pytest.raises(RuntimeError, match="after 7 attempts"):
            await database_module.wait_db(max_attempts=7)
        assert bounds == [
            (0, 1.0),
            (0, 2.0),
            (0, 4.0),
            (0, 8.0),
            (0, 16.0),
            (0, 30.0),
        ]
        assert waits == [0.5, 1.0, 2.0, 4.0, 8.0, 15.0]

        attempts[0] = 0
        waits.clear()
        bounds.clear()
        await database_module.wait_db(max_attempts=0)
        assert attempts[0] == 0
        assert waits == []

        attempts[0] = 0
        waits.clear()
        bounds.clear()
        with (
            captured_log_events(database_module) as single_events,
            pytest.raises(RuntimeError, match="after 1 attempts"),
        ):
            await database_module.wait_db(max_attempts=1)
        assert attempts[0] == 1
        assert waits == []
        assert [e["log_level"] for e in single_events] == ["error"]
        assert single_events[0]["exc_info"] is True

        attempts[0] = 0
        fail_until[0] = 1
        waits.clear()
        bounds.clear()
        with captured_log_events(database_module) as recover_events:
            await database_module.wait_db(max_attempts=3)
        assert attempts[0] == 2
        assert len(waits) == 1
        assert [e["log_level"] for e in recover_events] == ["warning"]
    finally:
        await engine.dispose()
