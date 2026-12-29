from __future__ import annotations

from typing import NoReturn

import pytest
from sqlalchemy.exc import OperationalError
from sqlalchemy.pool import PoolProxiedConnection

from app.core import database
from tests.helpers.log_events import captured_log_events


def test_counting_null_pool_connect_returns_proxied_connection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metrics = database.PoolHealthMetrics()
    monkeypatch.setattr(database, "_pool_metrics", metrics)

    class FakeConnection:
        def __init__(self) -> None:
            self.closed = False

        def rollback(self) -> None:
            pass

        def commit(self) -> None:
            pass

        def close(self) -> None:
            self.closed = True

    fake_connection = FakeConnection()
    pool = database._CountingNullPool(creator=lambda: fake_connection)

    with captured_log_events(database, "pool_health_logger") as events:
        connection = pool.connect()
        assert isinstance(connection, PoolProxiedConnection)
        assert connection.is_valid is True
        assert connection.dbapi_connection is fake_connection
        connection.close()

    assert connection.is_valid is False
    assert fake_connection.closed is True
    assert database.get_pool_health_metrics()["failed_checkouts"] == 0
    assert events == []


def test_counting_null_pool_connect_failure_records_and_logs_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metrics = database.PoolHealthMetrics()
    monkeypatch.setattr(database, "_pool_metrics", metrics)

    def failing_creator() -> NoReturn:
        raise RuntimeError("connect failed")

    pool = database._CountingNullPool(creator=failing_creator)

    with captured_log_events(database, "pool_health_logger") as events:
        with pytest.raises(RuntimeError, match="connect failed"):
            pool.connect()
        with pytest.raises(RuntimeError, match="connect failed"):
            pool.connect()

    assert database.get_pool_health_metrics()["failed_checkouts"] == 2
    assert events == [
        {
            "event": "Pool checkout failed",
            "log_level": "error",
            "failed_total": 1,
            "pool_size": "N/A",
            "exception_type": "RuntimeError",
        },
        {
            "event": "Pool checkout failed",
            "log_level": "error",
            "failed_total": 2,
            "pool_size": "N/A",
            "exception_type": "RuntimeError",
        },
    ]


def test_counting_null_pool_connect_forwards_pool_instance_on_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metrics = database.PoolHealthMetrics()
    monkeypatch.setattr(database, "_pool_metrics", metrics)

    class SizedNullPool(database._CountingNullPool):
        def size(self) -> int:
            return 3

    class DriverConnectionError(Exception):
        sqlstate = "08006"

    driver_error = DriverConnectionError(
        "DETAIL:  Key (email)=(member@example.test) already exists."
    )
    error = OperationalError(None, None, driver_error)

    def failing_creator() -> NoReturn:
        raise error

    pool = SizedNullPool(creator=failing_creator)

    with captured_log_events(database, "pool_health_logger") as events:
        with pytest.raises(OperationalError) as exc_info:
            pool.connect()

    assert exc_info.value is error
    assert database.get_pool_health_metrics()["failed_checkouts"] == 1
    assert events == [
        {
            "event": "Pool checkout failed",
            "log_level": "error",
            "failed_total": 1,
            "pool_size": 3,
            "exception_type": "OperationalError",
            "database_error": "DriverConnectionError: SQLSTATE 08006",
        }
    ]


def test_on_invalidate_without_exception_counts_and_logs_warning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metrics = database.PoolHealthMetrics()
    monkeypatch.setattr(database, "_pool_metrics", metrics)
    metrics.record_checkout()

    with captured_log_events(database, "pool_health_logger") as events:
        database._on_invalidate(None, None, None)

    snapshot = database.get_pool_health_metrics()
    assert snapshot["total_invalidations"] == 1
    assert snapshot["active_connections"] == 1
    assert events == [
        {
            "event": "Connection invalidated",
            "log_level": "warning",
            "active_connections": 1,
            "exception_type": "None",
        }
    ]


def test_on_invalidate_with_database_error_logs_safe_fields(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metrics = database.PoolHealthMetrics()
    monkeypatch.setattr(database, "_pool_metrics", metrics)
    metrics.record_checkout()

    class DriverConnectionError(Exception):
        sqlstate = "08006"

    driver_error = DriverConnectionError(
        "DETAIL:  Key (email)=(member@example.test) already exists."
    )
    error = OperationalError(None, None, driver_error)

    with captured_log_events(database, "pool_health_logger") as events:
        database._on_invalidate(None, None, error)

    snapshot = database.get_pool_health_metrics()
    assert snapshot["total_invalidations"] == 1
    assert snapshot["active_connections"] == 1
    assert events == [
        {
            "event": "Connection invalidated",
            "log_level": "warning",
            "active_connections": 1,
            "exception_type": "OperationalError",
            "database_error": "DriverConnectionError: SQLSTATE 08006",
        }
    ]


def test_on_invalidate_with_non_database_exception_omits_database_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metrics = database.PoolHealthMetrics()
    monkeypatch.setattr(database, "_pool_metrics", metrics)
    metrics.record_checkout()

    with captured_log_events(database, "pool_health_logger") as events:
        database._on_invalidate(None, None, RuntimeError("reset failed"))

    snapshot = database.get_pool_health_metrics()
    assert snapshot["total_invalidations"] == 1
    assert snapshot["active_connections"] == 1
    assert events == [
        {
            "event": "Connection invalidated",
            "log_level": "warning",
            "active_connections": 1,
            "exception_type": "RuntimeError",
        }
    ]
