"""Behaviour tests for surviving mutants in ``app.core.profiling``."""

from __future__ import annotations

import logging
import sys
from types import SimpleNamespace

import pytest

from app.core import profiling
from app.core.profiling import PyroscopeProfiler


class _ListHandler(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[tuple[int, str]] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append((record.levelno, record.getMessage()))


def _isolated_logger(name: str) -> tuple[logging.Logger, _ListHandler]:
    logger = logging.getLogger(name)
    logger.handlers.clear()
    logger.setLevel(logging.DEBUG)
    logger.propagate = False
    handler = _ListHandler()
    logger.addHandler(handler)
    return logger, handler


def test_pyroscope_configure_logs_application_and_server_address(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured: list[tuple[str, str]] = []

    def fake_configure(*, application_name: str, server_address: str) -> None:
        configured.append((application_name, server_address))

    logger, handler = _isolated_logger("test.mut.be1.profiling.success")
    monkeypatch.setattr(profiling, "_logger", logger)
    monkeypatch.setitem(
        sys.modules,
        "pyroscope",
        SimpleNamespace(configure=fake_configure),
    )

    try:
        PyroscopeProfiler(
            application_name="university-api",
            server_address="http://pyroscope.internal:4040",
        ).configure()
    finally:
        logger.removeHandler(handler)

    assert configured == [("university-api", "http://pyroscope.internal:4040")]
    assert handler.records == [
        (
            logging.INFO,
            "Pyroscope profiling configured for university-api at "
            "http://pyroscope.internal:4040",
        )
    ]


def test_pyroscope_configure_logs_exact_warning_when_package_is_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    logger, handler = _isolated_logger("test.mut.be1.profiling.missing")
    monkeypatch.setattr(profiling, "_logger", logger)
    monkeypatch.setitem(sys.modules, "pyroscope", None)

    try:
        PyroscopeProfiler().configure()
    finally:
        logger.removeHandler(handler)

    assert handler.records == [
        (
            logging.WARNING,
            "Pyroscope is enabled but the 'pyroscope-io' package is not installed. "
            "Profiling will be disabled.",
        )
    ]
