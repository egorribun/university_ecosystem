"""Tests for notifications worker module.

Coverage targets:
- NotificationsScheduler: run_once, run_forever (error handling)
- start_notifications_scheduler: task management
"""

import asyncio
import signal
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest
from prometheus_client import CollectorRegistry

from app.core import database
from app.core.observability import WorkerMetrics
from app.workers import notifications as notifications_worker
from app.workers.notifications import (
    NotificationsScheduler,
    start_notifications_scheduler,
)
from tests.helpers.log_events import captured_log_events


@pytest.fixture
def mock_metrics():
    """Create mock WorkerMetrics."""
    metrics = MagicMock()
    metrics.record_success = MagicMock()
    metrics.record_failure = MagicMock()
    return metrics


# ============================================================
# NotificationsScheduler tests
# ============================================================


@pytest.mark.asyncio
async def test_scheduler_init_normalization():
    """Test parameter normalization in constructor."""
    scheduler = NotificationsScheduler(
        poll_seconds=0, window_minutes=-5, max_backoff_seconds=10
    )
    assert scheduler.poll_seconds == 1
    assert scheduler.window_minutes == 1
    assert scheduler.max_backoff_seconds == 10


@pytest.mark.asyncio
async def test_scheduler_run_once():
    """Test run_once execution."""
    scheduler = NotificationsScheduler(
        poll_seconds=60, window_minutes=30, max_backoff_seconds=3600
    )

    with patch("app.workers.notifications.generate_schedule_reminders", return_value=5):
        with patch("app.workers.notifications.async_session") as mock_session_factory:
            mock_session_factory.return_value.__aenter__.return_value = AsyncMock()
            result = await scheduler.run_once()

    assert result == 5


@pytest.mark.asyncio
async def test_scheduler_run_forever_success(mock_metrics):
    """Test successful iteration in run_forever."""
    scheduler = NotificationsScheduler(
        poll_seconds=0.1, window_minutes=30, max_backoff_seconds=1, metrics=mock_metrics
    )

    call_count = 0

    async def mock_run_once():
        nonlocal call_count
        call_count += 1
        if call_count >= 2:
            raise asyncio.CancelledError()
        return 3

    with patch.object(scheduler, "run_once", side_effect=mock_run_once):
        with pytest.raises(asyncio.CancelledError):
            await scheduler.run_forever()

    assert call_count >= 2
    mock_metrics.record_success.assert_called_with(3)


@pytest.mark.asyncio
async def test_scheduler_run_forever_failure(mock_metrics):
    """Test error handling and backoff in run_forever."""
    scheduler = NotificationsScheduler(
        poll_seconds=0.1, window_minutes=30, max_backoff_seconds=1, metrics=mock_metrics
    )

    call_count = 0

    async def mock_run_once():
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            raise ValueError("Test error")
        raise asyncio.CancelledError()

    with patch.object(scheduler, "run_once", side_effect=mock_run_once):
        with pytest.raises(asyncio.CancelledError):
            await scheduler.run_forever()

    mock_metrics.record_failure.assert_called_once()


# ============================================================
# start_notifications_scheduler tests
# ============================================================


@pytest.mark.asyncio
async def test_start_notifications_scheduler_lifecycle():
    """Test starting and stopping the scheduler."""
    with patch(
        "app.workers.notifications.NotificationsScheduler"
    ) as mock_scheduler_cls:
        mock_scheduler = mock_scheduler_cls.return_value
        mock_scheduler.run_forever = AsyncMock()

        stop_fn = await start_notifications_scheduler(
            poll_seconds=60, window_minutes=30, max_backoff_seconds=3600
        )

        assert callable(stop_fn)
        await stop_fn()


class _FakeSession:
    async def __aenter__(self) -> _FakeSession:
        return self

    async def __aexit__(self, *_args: object) -> bool:
        return False

    async def commit(self) -> None:
        return None


@pytest.mark.asyncio
async def test_run_forever_backoff_progression_cap_reset_and_logs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metrics = MagicMock(spec=WorkerMetrics)
    scheduler = notifications_worker.NotificationsScheduler(
        poll_seconds=2,
        window_minutes=5,
        max_backoff_seconds=200,
        metrics=metrics,
    )
    outcomes: list[int | BaseException] = [
        RuntimeError("fail-1"),
        RuntimeError("fail-2"),
        RuntimeError("fail-3"),
        RuntimeError("fail-4"),
        RuntimeError("fail-5"),
        RuntimeError("fail-6"),
        3,
        RuntimeError("fail-after-reset"),
        asyncio.CancelledError(),
    ]
    index = 0

    async def fake_generate(_db: object, *, window_minutes: int) -> int:
        nonlocal index
        assert window_minutes == 5
        outcome = outcomes[index]
        index += 1
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(notifications_worker, "async_session", _FakeSession)
    monkeypatch.setattr(
        notifications_worker, "generate_schedule_reminders", fake_generate
    )
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)

    with captured_log_events(notifications_worker) as events:
        with pytest.raises(asyncio.CancelledError):
            await scheduler.run_forever()

    assert sleeps == [4, 8, 16, 32, 64, 64, 2, 4]
    assert metrics.record_failure.call_count == 7
    assert metrics.record_success.call_args_list == [call(3)]

    logged = [
        (item["log_level"], item["event"], item.get("positional_args", ()))
        for item in events
    ]
    failure = ("error", "Failed to generate schedule reminders", ())
    assert [entry for entry in logged if entry[0] == "error"] == [failure] * 7
    assert [entry for entry in logged if entry[0] == "info"] == [
        ("info", "Generated %s schedule reminder notifications", (3,)),
        ("info", "Notifications scheduler loop cancelled", ()),
    ]
    assert {
        item["extra"]["error_type"] for item in events if item["log_level"] == "error"
    } == {"RuntimeError"}


@pytest.mark.asyncio
async def test_start_notifications_scheduler_overrides_metrics_and_stop_existing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        notifications_worker,
        "settings",
        SimpleNamespace(
            notifications_scheduler_poll_seconds=99,
            notifications_scheduler_window_minutes=88,
            notifications_scheduler_max_backoff_seconds=777,
        ),
    )
    monkeypatch.setattr(notifications_worker, "async_session", _FakeSession)
    observed_windows: list[int] = []

    async def fake_generate(_db: object, *, window_minutes: int) -> int:
        observed_windows.append(window_minutes)
        raise RuntimeError("boom")

    sleeps: list[float] = []
    ready = asyncio.Event()
    hold = asyncio.Event()

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)
        if len(sleeps) >= 2:
            ready.set()
            await hold.wait()

    monkeypatch.setattr(
        notifications_worker, "generate_schedule_reminders", fake_generate
    )
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)

    metrics = MagicMock(spec=WorkerMetrics)
    notifications_worker._scheduler_task = None
    try:
        stop_first = await notifications_worker.start_notifications_scheduler(
            poll_seconds=3,
            window_minutes=11,
            max_backoff_seconds=10,
            metrics=metrics,
        )
        await ready.wait()
        stop_second = await notifications_worker.start_notifications_scheduler()
        await stop_second()
        assert notifications_worker._scheduler_task is None
        await stop_first()
    finally:
        hold.set()
        if notifications_worker._scheduler_task is not None:
            notifications_worker._scheduler_task.cancel()
            notifications_worker._scheduler_task = None

    assert observed_windows == [11, 11]
    assert sleeps == [6, 10]
    assert metrics.record_failure.call_count == 2


@pytest.mark.asyncio
async def test_start_notifications_scheduler_suppresses_finished_task_exception(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(notifications_worker, "async_session", _FakeSession)

    async def fake_generate(_db: object, *, window_minutes: int) -> int:
        del window_minutes
        return 0

    async def failing_sleep(delay: float) -> None:
        del delay
        raise RuntimeError("sleep boom")

    monkeypatch.setattr(
        notifications_worker, "generate_schedule_reminders", fake_generate
    )
    monkeypatch.setattr(asyncio, "sleep", failing_sleep)

    notifications_worker._scheduler_task = None
    try:
        stop = await notifications_worker.start_notifications_scheduler(
            poll_seconds=1,
            window_minutes=5,
            max_backoff_seconds=10,
        )
        task = notifications_worker._scheduler_task
        assert task is not None
        with pytest.raises(RuntimeError, match="sleep boom"):
            await task
        assert task.done()
        await stop()
        assert notifications_worker._scheduler_task is None
    finally:
        notifications_worker._scheduler_task = None


@pytest.mark.asyncio
async def test_wait_for_signals_registers_expected_signals_and_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    loop_registered: list[signal.Signals] = []

    class _SupportedLoop:
        def add_signal_handler(
            self, sig: signal.Signals, callback: object, *args: object
        ) -> None:
            loop_registered.append(sig)
            if sig == signal.SIGTERM and callable(callback):
                callback(*args)

    stop_event = asyncio.Event()
    monkeypatch.setattr(asyncio, "get_running_loop", _SupportedLoop)
    await notifications_worker._wait_for_signals(stop_event)
    assert loop_registered == [signal.SIGINT, signal.SIGTERM]
    assert stop_event.is_set() is True

    fallback_registered: list[signal.Signals] = []

    class _UnsupportedLoop:
        def add_signal_handler(
            self, sig: signal.Signals, callback: object, *args: object
        ) -> None:
            del sig, callback, args
            raise NotImplementedError

    def fake_signal(sig: signal.Signals, handler: object) -> None:
        fallback_registered.append(sig)
        if sig == signal.SIGTERM and callable(handler):
            handler(sig, None)

    fallback_stop = asyncio.Event()
    monkeypatch.setattr(asyncio, "get_running_loop", _UnsupportedLoop)
    monkeypatch.setattr(signal, "signal", fake_signal)
    await notifications_worker._wait_for_signals(fallback_stop)
    assert fallback_registered == [signal.SIGINT, signal.SIGTERM]
    assert fallback_stop.is_set() is True


@pytest.mark.asyncio
async def test_run_worker_wiring_metrics_port_one_and_logs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        notifications_worker,
        "settings",
        SimpleNamespace(
            notifications_worker_metrics_port=1,
            notifications_worker_metrics_host="127.0.0.1",
            notifications_scheduler_poll_seconds=7,
            notifications_scheduler_window_minutes=9,
            notifications_scheduler_max_backoff_seconds=30,
        ),
    )

    obs_calls: list[dict[str, object]] = []
    metrics_calls: list[str] = []
    monitor_app_calls: list[dict[str, object]] = []
    server_calls: list[tuple[object, str, int]] = []
    wait_db_calls: list[dict[str, object]] = []
    monitor_stopped: list[bool] = []
    cleanup_calls: list[bool] = []

    sentinel_metrics = MagicMock(spec=WorkerMetrics)
    sentinel_metrics.registry = CollectorRegistry()
    sentinel_app = object()

    def fake_obs(*, worker_name: str, engine: object) -> None:
        obs_calls.append({"worker_name": worker_name, "engine": engine})

    def fake_create_metrics(name: str) -> MagicMock:
        metrics_calls.append(name)
        return sentinel_metrics

    def fake_create_app(*, worker_name: str, metrics: object) -> object:
        monitor_app_calls.append({"worker_name": worker_name, "metrics": metrics})
        return sentinel_app

    async def fake_monitor_stop() -> None:
        monitor_stopped.append(True)

    async def fake_start_server(app: object, *, host: str, port: int) -> object:
        server_calls.append((app, host, port))
        return fake_monitor_stop

    async def fake_wait_db(*, max_attempts: int) -> None:
        wait_db_calls.append({"max_attempts": max_attempts})

    iteration_done = asyncio.Event()

    async def fake_generate(_db: object, *, window_minutes: int) -> int:
        assert window_minutes == 9
        return 0

    async def fake_sleep(delay: float) -> None:
        del delay
        iteration_done.set()
        await asyncio.Event().wait()

    async def fake_wait_signals(stop_event: asyncio.Event) -> None:
        await iteration_done.wait()
        stop_event.set()

    monkeypatch.setattr(
        notifications_worker, "configure_worker_observability", fake_obs
    )
    monkeypatch.setattr(
        notifications_worker, "create_worker_metrics", fake_create_metrics
    )
    monkeypatch.setattr(
        notifications_worker, "create_worker_monitoring_app", fake_create_app
    )
    monkeypatch.setattr(
        notifications_worker, "start_worker_monitoring_server", fake_start_server
    )
    monkeypatch.setattr(notifications_worker, "wait_db", fake_wait_db)
    monkeypatch.setattr(notifications_worker, "async_session", _FakeSession)
    monkeypatch.setattr(
        notifications_worker, "generate_schedule_reminders", fake_generate
    )
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    monkeypatch.setattr(notifications_worker, "_wait_for_signals", fake_wait_signals)
    monkeypatch.setattr(
        notifications_worker.webpush,
        "cleanup",
        lambda: cleanup_calls.append(True),
    )

    with captured_log_events(notifications_worker) as events:
        await notifications_worker.run_worker()

    assert obs_calls == [{"worker_name": "notifications", "engine": database.engine}]
    assert metrics_calls == ["notifications_scheduler"]
    assert monitor_app_calls == [
        {"worker_name": "notifications", "metrics": sentinel_metrics}
    ]
    assert server_calls == [(sentinel_app, "127.0.0.1", 1)]
    assert wait_db_calls == [{"max_attempts": 10}]
    assert sentinel_metrics.record_success.call_args_list == [call(0)]
    assert monitor_stopped == [True]
    assert cleanup_calls == [True]

    logged = [
        (item["event"], item.get("positional_args", ()))
        for item in events
        if item["log_level"] == "info"
    ]
    assert ("Notifications worker starting (poll=%ss, window=%smin)", (7, 9)) in logged
    assert ("Notifications worker stopped", ()) in logged


@pytest.mark.asyncio
@pytest.mark.parametrize("port", [-1, None])
async def test_run_worker_skips_monitoring_server_for_invalid_ports(
    monkeypatch: pytest.MonkeyPatch,
    port: int | None,
) -> None:
    monkeypatch.setattr(
        notifications_worker,
        "settings",
        SimpleNamespace(
            notifications_worker_metrics_port=port,
            notifications_worker_metrics_host="127.0.0.1",
            notifications_scheduler_poll_seconds=7,
            notifications_scheduler_window_minutes=9,
            notifications_scheduler_max_backoff_seconds=30,
        ),
    )
    app_calls: list[object] = []
    server_calls: list[object] = []

    def fail_create_app(**kwargs: object) -> object:
        app_calls.append(kwargs)
        raise AssertionError("monitoring app must not be created")

    async def fail_start_server(*args: object, **kwargs: object) -> object:
        server_calls.append((args, kwargs))
        raise AssertionError("monitoring server must not start")

    async def fake_wait_db(*, max_attempts: int) -> None:
        del max_attempts

    async def fake_generate(_db: object, *, window_minutes: int) -> int:
        del window_minutes
        return 0

    async def fake_sleep(delay: float) -> None:
        del delay
        await asyncio.Event().wait()

    async def fake_wait_signals(stop_event: asyncio.Event) -> None:
        stop_event.set()

    monkeypatch.setattr(
        notifications_worker,
        "configure_worker_observability",
        lambda **_kwargs: None,
    )
    monkeypatch.setattr(
        notifications_worker,
        "create_worker_metrics",
        lambda _name: MagicMock(spec=WorkerMetrics, registry=CollectorRegistry()),
    )
    monkeypatch.setattr(
        notifications_worker, "create_worker_monitoring_app", fail_create_app
    )
    monkeypatch.setattr(
        notifications_worker, "start_worker_monitoring_server", fail_start_server
    )
    monkeypatch.setattr(notifications_worker, "wait_db", fake_wait_db)
    monkeypatch.setattr(notifications_worker, "async_session", _FakeSession)
    monkeypatch.setattr(
        notifications_worker, "generate_schedule_reminders", fake_generate
    )
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    monkeypatch.setattr(notifications_worker, "_wait_for_signals", fake_wait_signals)
    monkeypatch.setattr(notifications_worker.webpush, "cleanup", lambda: None)

    await notifications_worker.run_worker()

    assert app_calls == []
    assert server_calls == []
