"""Behaviour tests for surviving mutants in ``app.core.metrics``."""

from __future__ import annotations

import logging

import pytest

from app.core import metrics


class _ListHandler(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


class _BrokenCounter:
    def labels(self, *, rule: str) -> _BrokenCounter:
        raise RuntimeError(f"counter backend failed for {rule}")

    def inc(self) -> None:
        raise AssertionError("unreachable")


def test_record_abac_access_denied_logs_debug_with_exception_info_on_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    logger = logging.getLogger("test.mut.be1.metrics.abac")
    logger.handlers.clear()
    logger.setLevel(logging.DEBUG)
    logger.propagate = False
    handler = _ListHandler()
    logger.addHandler(handler)

    monkeypatch.setattr(metrics, "logger", logger)
    monkeypatch.setattr(metrics, "_ABAC_ACCESS_DENIED", _BrokenCounter())

    try:
        metrics.record_abac_access_denied("subnet")
    finally:
        logger.removeHandler(handler)

    assert len(handler.records) == 1
    record = handler.records[0]
    assert record.levelno == logging.DEBUG
    assert record.getMessage() == "Failed to record ABAC access denied"
    assert record.exc_info is not None
    exc_type, exc_value, exc_tb = record.exc_info
    assert exc_type is RuntimeError
    assert str(exc_value) == "counter backend failed for subnet"
    assert exc_tb is not None
