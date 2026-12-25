from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.core import database, health
from app.core.health import (
    DatabaseHealthResult,
    HealthStatus,
    check_database_connectivity,
    check_database_health,
)
from tests.helpers.log_events import captured_log_events


@pytest.fixture
def mock_db():
    db = MagicMock()
    # execute must be an AsyncMock because it's awaited
    db.execute = AsyncMock()
    # get_bind is synchronous in SQLAlchemy AsyncSession
    db.get_bind = MagicMock()
    return db


@pytest.mark.asyncio
async def test_check_database_health_healthy(mock_db):
    # Mock latency to be healthy
    with patch("time.perf_counter", side_effect=[0, 0.01]):  # 10ms
        result = await check_database_health(mock_db)
        assert result.status == HealthStatus.HEALTHY
        assert result.latency_ms == 10.0
        assert "normally" in result.message


@pytest.mark.asyncio
async def test_check_database_health_degraded(mock_db):
    # Mock latency to be degraded (slow)
    with patch("time.perf_counter", side_effect=[0, 0.1]):  # 100ms
        result = await check_database_health(mock_db)
        assert result.status == HealthStatus.DEGRADED
        assert "slow" in result.message


@pytest.mark.asyncio
async def test_check_database_health_very_slow(mock_db):
    # Mock latency to be very slow
    with patch("time.perf_counter", side_effect=[0, 0.3]):  # 300ms
        result = await check_database_health(mock_db)
        assert result.status == HealthStatus.DEGRADED
        assert "very slow" in result.message


@pytest.mark.asyncio
async def test_check_database_health_with_pool_stats(mock_db):
    class MockPool:
        def size(self):
            return 10

        def checkedout(self):
            return 2

    class MockEngine:
        pool = MockPool()

    with patch("app.core.database.get_read_engine", return_value=MockEngine()):
        result = await check_database_health(mock_db)
    assert result.pool_size == 10
    assert result.pool_checked_out == 2


@pytest.mark.asyncio
async def test_check_database_health_pool_stats_failure(mock_db):
    # Patch get_read_engine to raise, simulating pool stats unavailable
    with patch(
        "app.core.database.get_read_engine",
        side_effect=Exception("Engine unavailable"),
    ):
        result = await check_database_health(mock_db)
    assert result.pool_size is None
    assert result.pool_checked_out is None


@pytest.mark.asyncio
async def test_check_database_health_sqlalchemy_error(mock_db):
    mock_db.execute.side_effect = SQLAlchemyError("Connection failed")

    result = await check_database_health(mock_db)
    assert result.status == HealthStatus.UNHEALTHY
    assert result.error == "Connection failed"
    assert result.message == "Database connection failed"


@pytest.mark.asyncio
async def test_check_database_connectivity_success(mock_db):
    result = await check_database_connectivity(mock_db)
    assert result is True


@pytest.mark.asyncio
async def test_check_database_connectivity_failure(mock_db):
    mock_db.execute.side_effect = Exception("Fail")
    result = await check_database_connectivity(mock_db)
    assert result is False


def _clock(monkeypatch: pytest.MonkeyPatch, start: float, end: float) -> None:
    ticks = iter([start, end])
    monkeypatch.setattr(health, "time", SimpleNamespace(perf_counter=ticks.__next__))


def _engine(monkeypatch: pytest.MonkeyPatch, pool: object) -> None:
    monkeypatch.setattr(database, "get_read_engine", lambda: SimpleNamespace(pool=pool))


@pytest.fixture
async def real_session():
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with AsyncSession(engine) as session:
            yield session
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("start", "end", "latency", "status", "message"),
    [
        (0.0, 0.05, 50.0, HealthStatus.HEALTHY, "Database responding normally"),
        (2.0, 2.0625, 62.5, HealthStatus.DEGRADED, "Database slow: 62.5ms latency"),
        (0.0, 0.2, 200.0, HealthStatus.DEGRADED, "Database slow: 200.0ms latency"),
        (
            2.0,
            2.5,
            500.0,
            HealthStatus.DEGRADED,
            "Database very slow: 500.0ms latency",
        ),
    ],
)
async def test_health_grades_latency_and_reports_the_pool(
    start, end, latency, status, message, real_session, monkeypatch
) -> None:
    _clock(monkeypatch, start, end)
    _engine(monkeypatch, SimpleNamespace(size=lambda: 7, checkedout=lambda: 3))

    result = await check_database_health(real_session)

    assert result == DatabaseHealthResult(
        status=status,
        latency_ms=latency,
        message=message,
        pool_size=7,
        pool_checked_out=3,
    )


@pytest.mark.asyncio
async def test_unreadable_pool_is_noted_and_left_out(real_session, monkeypatch) -> None:
    failure = RuntimeError("no pool")

    def broken() -> object:
        raise failure

    _clock(monkeypatch, 0.0, 0.01)
    monkeypatch.setattr(database, "get_read_engine", broken)

    with captured_log_events(health) as events:
        result = await check_database_health(real_session)

    assert (result.pool_size, result.pool_checked_out) == (None, None)
    assert events == [
        {
            "event": "Failed to fetch pool stats: %s",
            "log_level": "debug",
            "positional_args": (failure,),
        }
    ]


@pytest.mark.asyncio
async def test_failed_query_is_unhealthy_with_the_reason(mock_db, monkeypatch) -> None:
    failure = SQLAlchemyError("connection refused")
    mock_db.execute.side_effect = failure
    _clock(monkeypatch, 2.0, 2.0625)

    with captured_log_events(health) as events:
        result = await check_database_health(mock_db)

    assert result == DatabaseHealthResult(
        status=HealthStatus.UNHEALTHY,
        latency_ms=62.5,
        message="Database connection failed",
        error="connection refused",
    )
    assert events == [
        {
            "event": "Database health check failed: %s",
            "log_level": "error",
            "positional_args": (failure,),
        }
    ]


@pytest.mark.asyncio
async def test_connectivity_of_a_real_database(real_session) -> None:
    assert await check_database_connectivity(real_session) is True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("options", "seconds"), [({}, 5.0), ({"timeout_ms": 250}, 0.25)]
)
async def test_connectivity_waits_the_asked_time_and_reports_a_timeout(
    options, seconds, real_session, monkeypatch
) -> None:
    limits: list[float] = []

    async def give_up(waited, timeout: float):
        limits.append(timeout)
        waited.close()
        raise TimeoutError

    monkeypatch.setattr(health, "asyncio", SimpleNamespace(wait_for=give_up))

    with captured_log_events(health) as events:
        assert await check_database_connectivity(real_session, **options) is False

    assert limits == [seconds]
    assert events == [
        {
            "event": "Database connectivity check timed out after %.0fms",
            "log_level": "warning",
            "positional_args": (options.get("timeout_ms", 5000),),
        }
    ]


@pytest.mark.asyncio
async def test_connectivity_failure_is_reported_with_the_reason(mock_db) -> None:
    failure = OSError("refused")
    mock_db.execute.side_effect = failure

    with captured_log_events(health) as events:
        assert await check_database_connectivity(mock_db) is False

    assert events == [
        {
            "event": "Database connectivity check failed: %s",
            "log_level": "warning",
            "positional_args": (failure,),
        }
    ]
