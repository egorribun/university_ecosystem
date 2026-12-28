"""Async worker responsible for generating notification reminders."""

from __future__ import annotations

import asyncio
import signal
from typing import TYPE_CHECKING

from app.core.config import settings
from app.core.database import async_session, wait_db
from app.core.logging import get_logger
from app.core.observability import (
    WorkerMetrics,
    configure_worker_observability,
    create_worker_metrics,
    create_worker_monitoring_app,
    start_worker_monitoring_server,
)
from app.services import webpush
from app.services.audit_chain_check import AuditChainCheck
from app.services.notifications import generate_schedule_reminders

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

logger = get_logger(__name__)

__all__ = [
    "NotificationsScheduler",
    "async_session",
    "asyncio",
    "run_worker",
]


class NotificationsScheduler:
    """Run the schedule reminder generator on a fixed interval."""

    def __init__(
        self,
        *,
        poll_seconds: int,
        window_minutes: int,
        max_backoff_seconds: int,
        metrics: WorkerMetrics | None = None,
    ) -> None:
        self.poll_seconds = max(1, int(poll_seconds))
        self.window_minutes = max(1, int(window_minutes))
        self.max_backoff_seconds = max(1, int(max_backoff_seconds))
        self.metrics = metrics

    async def run_once(self) -> int:
        async with async_session() as db:
            created = await generate_schedule_reminders(
                db, window_minutes=self.window_minutes
            )
            await db.commit()
        return created

    async def run_forever(self) -> None:
        consecutive_failures = 0

        try:
            while True:
                sleep_for = self.poll_seconds
                try:
                    created = await self.run_once()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # RZ-22-01-JUSTIFIED: handler-nak — top-level worker loop must not crash on any error
                    consecutive_failures += 1
                    backoff_seconds = min(
                        self.poll_seconds * (2 ** min(consecutive_failures, 5)),
                        self.max_backoff_seconds,
                    )
                    sleep_for = backoff_seconds
                    if self.metrics is not None:
                        self.metrics.record_failure()
                    logger.error(
                        "Failed to generate schedule reminders",
                        extra={
                            "error_type": type(exc).__name__,
                            "attempt": consecutive_failures,
                            "backoff_seconds": backoff_seconds,
                        },
                    )
                else:
                    consecutive_failures = 0
                    if self.metrics is not None:
                        self.metrics.record_success(created)
                    if created:
                        logger.info(
                            "Generated %s schedule reminder notifications", created
                        )
                await asyncio.sleep(sleep_for)
        except asyncio.CancelledError:
            logger.info("Notifications scheduler loop cancelled")
            raise


async def _wait_for_signals(stop_event: asyncio.Event) -> None:
    loop = asyncio.get_running_loop()
    handled_signals = [signal.SIGINT, signal.SIGTERM]

    def _handler(*_: object) -> None:
        stop_event.set()

    for sig in handled_signals:
        try:
            loop.add_signal_handler(sig, _handler)
        except NotImplementedError:
            signal.signal(sig, lambda *_: stop_event.set())

    await stop_event.wait()


async def run_worker() -> None:
    """Entrypoint for the standalone notifications worker."""

    from app.core.database import engine

    configure_worker_observability(worker_name="notifications", engine=engine)
    metrics = create_worker_metrics("notifications_scheduler")

    monitor_stop: Callable[[], Awaitable[None]] | None = None
    metrics_port = settings.notifications_worker_metrics_port
    if metrics_port and metrics_port > 0:
        monitor_app = create_worker_monitoring_app(
            worker_name="notifications", metrics=metrics
        )
        monitor_stop = await start_worker_monitoring_server(
            monitor_app,
            host=settings.notifications_worker_metrics_host,
            port=metrics_port,
        )

    await wait_db(max_attempts=10)

    stop_event = asyncio.Event()

    scheduler = NotificationsScheduler(
        poll_seconds=settings.notifications_scheduler_poll_seconds,
        window_minutes=settings.notifications_scheduler_window_minutes,
        max_backoff_seconds=settings.notifications_scheduler_max_backoff_seconds,
        metrics=metrics,
    )

    # The nightly check of the audit chains shares the worker, not its loop.
    audit_check = AuditChainCheck(registry=metrics.registry)

    logger.info(
        "Notifications worker starting (poll=%ss, window=%smin)",
        scheduler.poll_seconds,
        scheduler.window_minutes,
    )

    async with asyncio.TaskGroup() as tg:
        scheduler_task = tg.create_task(scheduler.run_forever())
        audit_task = tg.create_task(audit_check.run_forever())
        tg.create_task(_wait_for_signals(stop_event))

        # Wait for the stop signal
        await stop_event.wait()

        # Cancel the loops when signal is received
        scheduler_task.cancel()
        audit_task.cancel()

    if monitor_stop is not None:
        await monitor_stop()
    webpush.cleanup()

    logger.info("Notifications worker stopped")


async def main() -> None:
    await run_worker()


if __name__ == "__main__":
    asyncio.run(main())
