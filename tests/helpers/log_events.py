"""Structured log events of one module, independent of the logging configuration."""

from collections.abc import Iterator
from contextlib import contextmanager
from types import ModuleType
from unittest.mock import patch

import structlog
from structlog.testing import LogCapture, ReturnLogger
from structlog.typing import EventDict


@contextmanager
def captured_log_events(
    module: ModuleType, name: str = "logger"
) -> Iterator[list[EventDict]]:
    """Collect the events that the logger ``module.<name>`` emits inside the block.

    The module gets its own logger for the duration of the block, so neither the
    global structlog configuration nor a logger cached earlier can change what is
    collected. Each event holds ``event``, ``log_level`` and the passed fields.
    """
    capture = LogCapture()
    logger = structlog.wrap_logger(
        ReturnLogger(),
        processors=[capture],
        wrapper_class=structlog.stdlib.BoundLogger,
        context_class=dict,
        cache_logger_on_first_use=False,
    )
    with patch.object(module, name, logger):
        yield capture.entries
