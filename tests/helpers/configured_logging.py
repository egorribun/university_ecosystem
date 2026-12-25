"""Run ``configure_logging`` against a buffer for one test."""

from __future__ import annotations

import io
import json
import logging
import sys
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any
from unittest.mock import MagicMock, patch

import structlog

import app.core.logging as logging_mod
from app.core import database_error_privacy


@contextmanager
def configured(
    *, sentry_registration: MagicMock | None = None, **options: Any
) -> Iterator[io.StringIO]:
    """Configure logging into a buffer.

    Use only under the ``preserve_logging_configuration`` fixture, which gives
    back the formatters, levels, server loggers and the structlog setup. The
    global Sentry processor is never registered.
    """
    root = logging.getLogger()
    handlers = root.handlers[:]
    context = structlog.contextvars.get_contextvars()
    buffer = io.StringIO()
    stdout = sys.stdout
    try:
        structlog.contextvars.clear_contextvars()
        root.handlers[:] = []
        sys.stdout = buffer
        logging_mod._configured = False
        with patch.object(
            database_error_privacy,
            "register_sentry_processor",
            sentry_registration or MagicMock(),
        ):
            logging_mod.configure_logging(**options)
        yield buffer
    finally:
        sys.stdout = stdout
        root.handlers[:] = handlers
        structlog.contextvars.clear_contextvars()
        structlog.contextvars.bind_contextvars(**context)


def fresh_logger(name: str | None = None) -> Any:
    """A logger that no earlier configuration has cached."""
    return logging_mod.get_logger(name or f"tests.pipeline.{uuid.uuid4().hex}")


def last_line(buffer: io.StringIO) -> str:
    return buffer.getvalue().rstrip("\n").split("\n")[-1]


def last_record(buffer: io.StringIO) -> dict[str, Any]:
    return json.loads(last_line(buffer))
