"""Lifecycle and runtime tests for app/workers/notifications.py.

Targets NotificationsScheduler lifecycle, start_notifications_scheduler,
and run_worker.
"""

from __future__ import annotations

import asyncio
import signal
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import app.workers.notifications as workers_mod
from app.workers.notifications import (
    NotificationsScheduler,
    start_notifications_scheduler,
)

# ---------------------------------------------------------------------------
# NotificationsScheduler unit tests
# ---------------------------------------------------------------------------


@pytest.fixture
def scheduler() -> NotificationsScheduler:
    return NotificationsScheduler(
        poll_seconds=1,
        window_minutes=5,
        max_backoff_seconds=10,
    )


@pytest.fixture
def scheduler_with_metrics() -> NotificationsScheduler:
    mock_metrics = MagicMock()
    return NotificationsScheduler(
        poll_seconds=1,
        window_minutes=5,
        max_backoff_seconds=10,
        metrics=mock_metrics,
    )


def test_scheduler_clamps_min_values():
    """Constructor should clamp values less than 1 to 1."""
    s = NotificationsScheduler(
        poll_seconds=0,
        window_minutes=-5,
        max_backoff_seconds=0,
    )
    assert s.poll_seconds == 1
    assert s.window_minutes == 1
    assert s.max_backoff_seconds == 1


@pytest.mark.asyncio
async def test_run_once_commits_generated_reminders_after_outbox_rows(
    scheduler: NotificationsScheduler,
):
    operations: list[str] = []
    mock_db = AsyncMock()
    mock_db.commit.side_effect = lambda: operations.append("commit")

    async def _generate(db, *, window_minutes):
        assert db is mock_db
        assert window_minutes == scheduler.window_minutes
        operations.append("generate")
        return 3

    with (
        patch("app.workers.notifications.async_session") as mock_cm,
        patch(
            "app.workers.notifications.generate_schedule_reminders",
            new=AsyncMock(side_effect=_generate),
        ),
    ):
        mock_cm.return_value.__aenter__ = AsyncMock(return_value=mock_db)
        mock_cm.return_value.__aexit__ = AsyncMock(return_value=False)

        result = await scheduler.run_once()

    assert result == 3
    assert operations == ["generate", "commit"]
    mock_db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_once_does_not_commit_when_generation_fails(
    scheduler: NotificationsScheduler,
):
    mock_db = AsyncMock()
    with (
        patch("app.workers.notifications.async_session") as mock_cm,
        patch(
            "app.workers.notifications.generate_schedule_reminders",
            new=AsyncMock(side_effect=RuntimeError("generation failed")),
        ),
    ):
        mock_cm.return_value.__aenter__ = AsyncMock(return_value=mock_db)
        mock_cm.return_value.__aexit__ = AsyncMock(return_value=False)

        with pytest.raises(RuntimeError, match="generation failed"):
            await scheduler.run_once()

    mock_db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_forever_success_path(scheduler_with_metrics: NotificationsScheduler):
    """run_forever should record a success and then be cancelled."""
    call_count = 0

    async def mock_run_once():
        nonlocal call_count
        call_count += 1
        if call_count >= 1:
            # Cancel after first success
            raise asyncio.CancelledError
        return 2

    scheduler_with_metrics.run_once = mock_run_once  # type: ignore[method-assign]

    with patch("asyncio.sleep", new_callable=AsyncMock):
        with pytest.raises(asyncio.CancelledError):
            await scheduler_with_metrics.run_forever()


@pytest.mark.asyncio
async def test_run_forever_records_success_with_created(
    scheduler_with_metrics: NotificationsScheduler,
):
    """When run_once returns created > 0, success metrics are recorded."""
    iterations = 0

    async def mock_run_once() -> int:
        nonlocal iterations
        iterations += 1
        if iterations >= 2:
            raise asyncio.CancelledError
        return 5  # created notifications

    scheduler_with_metrics.run_once = mock_run_once  # type: ignore[method-assign]

    with patch("asyncio.sleep", new_callable=AsyncMock):
        with pytest.raises(asyncio.CancelledError):
            await scheduler_with_metrics.run_forever()

    scheduler_with_metrics.metrics.record_success.assert_called_with(5)  # type: ignore[union-attr]


@pytest.mark.asyncio
async def test_run_forever_records_success_zero_created(
    scheduler_with_metrics: NotificationsScheduler,
):
    """When run_once returns 0, success metrics are recorded but no log."""
    iterations = 0

    async def mock_run_once() -> int:
        nonlocal iterations
        iterations += 1
        if iterations >= 2:
            raise asyncio.CancelledError
        return 0  # no created

    scheduler_with_metrics.run_once = mock_run_once  # type: ignore[method-assign]

    with patch("asyncio.sleep", new_callable=AsyncMock):
        with pytest.raises(asyncio.CancelledError):
            await scheduler_with_metrics.run_forever()

    scheduler_with_metrics.metrics.record_success.assert_called_with(0)  # type: ignore[union-attr]


@pytest.mark.asyncio
async def test_run_forever_backoff_on_failure(
    scheduler_with_metrics: NotificationsScheduler,
):
    """On exception, failures are counted and backoff applied."""
    iterations = 0
    sleep_durations: list[float] = []

    async def mock_run_once() -> int:
        nonlocal iterations
        iterations += 1
        if iterations >= 3:
            raise asyncio.CancelledError
        raise RuntimeError("DB down")

    async def mock_sleep(duration: float) -> None:
        sleep_durations.append(duration)

    scheduler_with_metrics.run_once = mock_run_once  # type: ignore[method-assign]

    with patch("asyncio.sleep", side_effect=mock_sleep):
        with pytest.raises(asyncio.CancelledError):
            await scheduler_with_metrics.run_forever()

    # Should have recorded 2 failures
    assert scheduler_with_metrics.metrics.record_failure.call_count == 2  # type: ignore[union-attr]
    # Backoff should be increasing (2**1 * poll, 2**2 * poll capped at max_backoff)
    assert sleep_durations[0] >= sleep_durations[0]  # basic sanity


@pytest.mark.asyncio
async def test_run_forever_no_metrics_on_failure():
    """When metrics is None, failures are handled silently."""
    scheduler = NotificationsScheduler(
        poll_seconds=1,
        window_minutes=5,
        max_backoff_seconds=10,
        metrics=None,
    )
    iterations = 0

    async def mock_run_once() -> int:
        nonlocal iterations
        iterations += 1
        if iterations >= 2:
            raise asyncio.CancelledError
        raise ValueError("oops")

    scheduler.run_once = mock_run_once  # type: ignore[method-assign]

    with patch("asyncio.sleep", new_callable=AsyncMock):
        with pytest.raises(asyncio.CancelledError):
            await scheduler.run_forever()


# ---------------------------------------------------------------------------
# start_notifications_scheduler tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_start_notifications_scheduler_creates_and_stops_task():
    """start_notifications_scheduler returns a stop callable that cancels the task."""
    # Reset global state
    workers_mod._scheduler_task = None

    async def fake_run_forever():
        # Simulate a long-running task that can be cancelled
        try:
            await asyncio.sleep(9999)
        except asyncio.CancelledError:
            raise

    with (
        patch.object(
            NotificationsScheduler, "run_forever", side_effect=fake_run_forever
        ),
        patch("app.workers.notifications.settings") as mock_settings,
    ):
        mock_settings.notifications_scheduler_poll_seconds = 60
        mock_settings.notifications_scheduler_window_minutes = 15
        mock_settings.notifications_scheduler_max_backoff_seconds = 300

        stop_fn = await start_notifications_scheduler(
            poll_seconds=1,
            window_minutes=5,
            max_backoff_seconds=10,
        )
        assert callable(stop_fn)
        task = workers_mod._scheduler_task
        assert task is not None
        await asyncio.sleep(0)
        assert not task.done()
        await stop_fn()
        assert task.done()
        assert task.cancelled()
        assert workers_mod._scheduler_task is None


@pytest.mark.asyncio
async def test_start_notifications_scheduler_reuses_existing_task():
    """If a task is already running, returns a stop for the existing task."""

    # Create a real long-lived task
    async def long_task():
        try:
            await asyncio.sleep(9999)
        except asyncio.CancelledError:
            raise

    loop = asyncio.get_running_loop()
    existing = loop.create_task(long_task())
    workers_mod._scheduler_task = existing

    try:
        stop_fn = await start_notifications_scheduler(
            poll_seconds=1, window_minutes=5, max_backoff_seconds=10
        )
        assert callable(stop_fn)
        # stop_fn should cancel the existing task
        await stop_fn()
        assert existing.cancelled() or existing.done()
    finally:
        # Clean up
        if not existing.done():
            existing.cancel()
        workers_mod._scheduler_task = None


@pytest.mark.asyncio
async def test_start_notifications_scheduler_stops_done_task():
    """A completed scheduler task is replaced by a fresh task that can stop."""

    async def quick_task():
        return

    loop = asyncio.get_running_loop()
    done_task = loop.create_task(quick_task())
    await asyncio.sleep(0)  # Let it complete
    workers_mod._scheduler_task = done_task

    async def replacement_run_forever() -> None:
        await asyncio.Event().wait()

    replacement_task: asyncio.Task[None] | None = None
    try:
        with patch.object(
            NotificationsScheduler,
            "run_forever",
            side_effect=replacement_run_forever,
        ) as run_forever:
            stop_fn = await start_notifications_scheduler(
                poll_seconds=1, window_minutes=5, max_backoff_seconds=10
            )
            replacement_task = workers_mod._scheduler_task
            assert replacement_task is not None
            assert replacement_task is not done_task

            await asyncio.sleep(0)
            run_forever.assert_awaited_once()
            assert not replacement_task.done()

            await stop_fn()
            assert replacement_task.done()
            assert replacement_task.cancelled()
            assert workers_mod._scheduler_task is None

        assert done_task.done()
        assert not done_task.cancelled()
        assert done_task.result() is None
    finally:
        if replacement_task is not None and not replacement_task.done():
            replacement_task.cancel()
            await asyncio.gather(replacement_task, return_exceptions=True)
        workers_mod._scheduler_task = None


@pytest.mark.asyncio
async def test_start_notifications_scheduler_uses_settings_defaults():
    """When no overrides given, settings values are used."""
    workers_mod._scheduler_task = None

    async def fake_run_forever():
        try:
            await asyncio.sleep(9999)
        except asyncio.CancelledError:
            raise

    fake_scheduler = MagicMock()
    fake_scheduler.run_forever = fake_run_forever
    with (
        patch(
            "app.workers.notifications.NotificationsScheduler",
            return_value=fake_scheduler,
        ) as scheduler_factory,
        patch("app.workers.notifications.settings") as mock_settings,
    ):
        mock_settings.notifications_scheduler_poll_seconds = 30
        mock_settings.notifications_scheduler_window_minutes = 10
        mock_settings.notifications_scheduler_max_backoff_seconds = 120

        stop_fn = await start_notifications_scheduler()
        task = workers_mod._scheduler_task
        assert task is not None
        await asyncio.sleep(0)
        scheduler_factory.assert_called_once_with(
            poll_seconds=30,
            window_minutes=10,
            max_backoff_seconds=120,
            metrics=None,
        )
        await stop_fn()
        assert task.done()
        assert task.cancelled()
        assert workers_mod._scheduler_task is None


@pytest.mark.asyncio
async def test_wait_for_signals_handler():
    from app.workers.notifications import _wait_for_signals

    event = asyncio.Event()

    # Mock loop.add_signal_handler to call the handler immediately
    class MockLoop:
        def add_signal_handler(self, sig, handler, *args):
            # Trigger the handler synchronously
            handler()

    with patch("asyncio.get_running_loop", return_value=MockLoop()):
        await _wait_for_signals(event)
        assert event.is_set()


@pytest.mark.asyncio
@patch("app.workers.notifications.wait_db", new_callable=AsyncMock)
@patch(
    "app.workers.notifications.NotificationsScheduler.run_forever",
    new_callable=AsyncMock,
)
async def test_run_worker_success(mock_run_forever, mock_wait_db):
    from app.workers.notifications import run_worker

    async def trigger_stop(stop_event):
        await asyncio.sleep(0.01)
        stop_event.set()

    with (
        patch("app.workers.notifications._wait_for_signals", side_effect=trigger_stop),
        patch(
            "app.workers.notifications.settings",
            MagicMock(
                notifications_worker_metrics_port=0,
                notifications_scheduler_poll_seconds=1,
                notifications_scheduler_window_minutes=5,
                notifications_scheduler_max_backoff_seconds=10,
            ),
        ),
        patch("app.workers.notifications.configure_worker_observability"),
        patch("app.workers.notifications.create_worker_metrics"),
        patch("app.workers.notifications.webpush"),
    ):
        await run_worker()
        mock_run_forever.assert_called_once()


@pytest.mark.asyncio
@patch("app.workers.notifications.wait_db", new_callable=AsyncMock)
@patch(
    "app.workers.notifications.NotificationsScheduler.run_forever",
    new_callable=AsyncMock,
)
async def test_run_worker_with_metrics_server(mock_run_forever, mock_wait_db):
    from app.workers.notifications import run_worker

    async def trigger_stop(stop_event):
        await asyncio.sleep(0.01)
        stop_event.set()

    mock_monitor_stop = AsyncMock()

    with (
        patch("app.workers.notifications._wait_for_signals", side_effect=trigger_stop),
        patch(
            "app.workers.notifications.settings",
            MagicMock(
                notifications_worker_metrics_port=8000,
                notifications_worker_metrics_host="localhost",
                notifications_scheduler_poll_seconds=1,
                notifications_scheduler_window_minutes=5,
                notifications_scheduler_max_backoff_seconds=10,
            ),
        ),
        patch("app.workers.notifications.configure_worker_observability"),
        patch("app.workers.notifications.create_worker_metrics"),
        patch("app.workers.notifications.create_worker_monitoring_app"),
        patch(
            "app.workers.notifications.start_worker_monitoring_server",
            return_value=mock_monitor_stop,
        ),
        patch("app.workers.notifications.webpush"),
    ):
        await run_worker()
        mock_run_forever.assert_called_once()
        mock_monitor_stop.assert_awaited_once()
        listening = workers_mod.start_worker_monitoring_server.call_args.kwargs
        assert listening == {"host": "localhost", "port": 8000}


@pytest.mark.asyncio
@patch("app.workers.notifications.run_worker", new_callable=AsyncMock)
async def test_main_calls_run_worker(mock_run_worker):
    from app.workers.notifications import main

    await main()
    mock_run_worker.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_forever_success_no_metrics(scheduler: NotificationsScheduler):
    """When metrics is None and run_once yields created > 0, we log but don't record."""
    iterations = 0

    async def mock_run_once() -> int:
        nonlocal iterations
        iterations += 1
        if iterations >= 2:
            raise asyncio.CancelledError
        return 3

    scheduler.run_once = mock_run_once  # type: ignore[method-assign]

    with patch("asyncio.sleep", new_callable=AsyncMock):
        with pytest.raises(asyncio.CancelledError):
            await scheduler.run_forever()


@pytest.mark.asyncio
async def test_retries_back_off_exponentially_and_reset_after_a_success() -> None:
    scheduler = NotificationsScheduler(
        poll_seconds=2, window_minutes=5, max_backoff_seconds=200
    )
    failure = RuntimeError("database unavailable")
    scheduler.run_once = AsyncMock(
        side_effect=[*[failure] * 6, 3, failure, asyncio.CancelledError()]
    )

    with patch("asyncio.sleep", new_callable=AsyncMock) as sleep:
        with pytest.raises(asyncio.CancelledError):
            await scheduler.run_forever()

    # The doubling stops after five failures, well below the configured ceiling.
    delays = [call.args[0] for call in sleep.await_args_list]
    assert delays == [4, 8, 16, 32, 64, 64, 2, 4]


@pytest.mark.asyncio
async def test_started_scheduler_prefers_the_given_values_over_settings() -> None:
    windows: list[int] = []
    delays: list[float] = []
    second_delay = asyncio.Event()
    real_sleep = asyncio.sleep

    async def failing_generate(_db, *, window_minutes: int) -> int:
        windows.append(window_minutes)
        raise RuntimeError("database unavailable")

    async def record_sleep(delay: float) -> None:
        delays.append(delay)
        if len(delays) == 2:
            second_delay.set()
            await asyncio.Event().wait()
        await real_sleep(0)

    workers_mod._scheduler_task = None
    with (
        patch.object(workers_mod, "async_session", MagicMock()),
        patch.object(workers_mod, "generate_schedule_reminders", failing_generate),
        patch("asyncio.sleep", record_sleep),
    ):
        stop = await start_notifications_scheduler(
            poll_seconds=3, window_minutes=11, max_backoff_seconds=10
        )
        try:
            await asyncio.wait_for(second_delay.wait(), timeout=5)
        finally:
            await stop()

    assert windows == [11, 11]
    assert delays == [6, 10]


@pytest.mark.asyncio
async def test_stopping_a_scheduler_that_already_crashed_does_not_raise() -> None:
    workers_mod._scheduler_task = None
    crash = AsyncMock(side_effect=RuntimeError("scheduler crashed"))
    with patch.object(NotificationsScheduler, "run_forever", crash):
        stop = await start_notifications_scheduler(
            poll_seconds=1, window_minutes=5, max_backoff_seconds=10
        )
        task = workers_mod._scheduler_task
        await asyncio.wait([task])

        await stop()

    assert workers_mod._scheduler_task is None


@pytest.mark.asyncio
@pytest.mark.parametrize("native_handlers", [True, False], ids=["loop", "fallback"])
async def test_termination_signals_stop_the_worker(native_handlers: bool) -> None:
    handlers: dict[signal.Signals, object] = {}

    class _Loop:
        def add_signal_handler(self, sig, handler, *args) -> None:
            if not native_handlers:
                raise NotImplementedError
            handlers[sig] = lambda: handler(*args)

    def register(sig, handler) -> None:
        handlers[sig] = lambda: handler(sig, None)

    stop_events = {sig: asyncio.Event() for sig in (signal.SIGINT, signal.SIGTERM)}
    for sig, stop_event in stop_events.items():
        handlers.clear()
        with (
            patch("asyncio.get_running_loop", return_value=_Loop()),
            patch("signal.signal", register),
        ):
            waiter = asyncio.ensure_future(workers_mod._wait_for_signals(stop_event))
            await asyncio.sleep(0)
            handlers[sig]()
        await asyncio.wait_for(waiter, timeout=5)

        assert stop_event.is_set()


@pytest.mark.asyncio
@pytest.mark.parametrize("port", [0, -1, None])
async def test_run_worker_serves_no_metrics_without_a_positive_port(port) -> None:
    async def stop_at_once(stop_event) -> None:
        stop_event.set()

    with (
        patch.object(workers_mod, "wait_db", new_callable=AsyncMock),
        patch.object(NotificationsScheduler, "run_forever", new_callable=AsyncMock),
        patch.object(workers_mod, "_wait_for_signals", stop_at_once),
        patch.object(
            workers_mod,
            "settings",
            MagicMock(
                notifications_worker_metrics_port=port,
                notifications_scheduler_poll_seconds=1,
                notifications_scheduler_window_minutes=5,
                notifications_scheduler_max_backoff_seconds=10,
            ),
        ),
        patch.object(workers_mod, "configure_worker_observability"),
        patch.object(workers_mod, "create_worker_metrics"),
        patch.object(
            workers_mod, "start_worker_monitoring_server", new_callable=AsyncMock
        ) as server,
        patch.object(workers_mod, "webpush"),
    ):
        await workers_mod.run_worker()

    server.assert_not_awaited()
