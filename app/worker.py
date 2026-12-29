# This is a dedicated entrypoint for the NATS JetStream task worker.
# In production, run:
#   python -m app.worker

import asyncio
import signal
from collections.abc import Callable
from contextlib import suppress
from types import SimpleNamespace

from app.core.di_provider import create_dishka_container
from app.core.logging import configure_logging, get_logger
from app.core.nats_broker import broker, set_app
from app.tasks import cleanups, email

logger = get_logger(__name__)
# Keep task modules referenced so they stay imported and register with the broker.
_REGISTERED_TASK_MODULES = (cleanups, email)


def _install_signal_handlers(
    loop: asyncio.AbstractEventLoop,
    on_shutdown: Callable[[], object],
) -> list[signal.Signals]:
    """Register SIGTERM/SIGINT handlers when supported by the running event loop."""
    installed: list[signal.Signals] = []
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, on_shutdown)
        except NotImplementedError:
            # Windows ProactorEventLoop does not implement add_signal_handler.
            break
        installed.append(sig)
    return installed


async def main() -> None:
    """Main entrypoint for starting the NATS JetStream task worker."""
    # Standalone workers do not pass through the ASGI application bootstrap;
    # install the same redacting structlog/stdlib bridge before any record is
    # emitted so PII cannot escape through the default structlog renderer.
    configure_logging()
    container = create_dishka_container()
    set_app(SimpleNamespace(state=SimpleNamespace(dishka_container=container)))
    logger.info("NATS Task Worker entrypoint initialized.")

    loop = asyncio.get_running_loop()
    worker_task = asyncio.create_task(broker.run_worker())
    installed_signals: list[signal.Signals] = []
    try:
        installed_signals = _install_signal_handlers(loop, worker_task.cancel)
        await worker_task
    except asyncio.CancelledError:
        logger.info("NATS Task Worker shutdown requested; stopping cleanly.")
    finally:
        for sig in installed_signals:
            loop.remove_signal_handler(sig)
        if not worker_task.done():
            worker_task.cancel()
            with suppress(asyncio.CancelledError):
                await worker_task
        set_app(None)
        await broker.close()
        await container.close()


def run() -> None:
    """Run the worker process and treat an operator interrupt as a clean exit."""
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    run()
