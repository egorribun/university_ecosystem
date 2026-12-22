"""Behaviour tests for surviving mutants in ``app.core.metrics``."""

from __future__ import annotations

import logging

import pytest

from app.core import metrics


class _BrokenCounter:
    def labels(self, *, rule: str) -> _BrokenCounter:
        raise RuntimeError(f"counter backend failed for {rule}")

    def inc(self) -> None:
        raise AssertionError("unreachable")


def test_record_abac_access_denied_logs_debug_with_exception_info_on_failure(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    # A stdlib logger in place of the structlog one, so caplog sees the call as made.
    logger = logging.getLogger("test.mut.be1.metrics.abac")
    monkeypatch.setattr(metrics, "logger", logger)
    monkeypatch.setattr(metrics, "_ABAC_ACCESS_DENIED", _BrokenCounter())

    with caplog.at_level(logging.DEBUG, logger=logger.name):
        metrics.record_abac_access_denied("subnet")

    [record] = [item for item in caplog.records if item.name == logger.name]
    assert record.levelno == logging.DEBUG
    assert record.getMessage() == "Failed to record ABAC access denied"
    assert record.exc_info is not None
    exc_type, exc_value, exc_tb = record.exc_info
    assert exc_type is RuntimeError
    assert str(exc_value) == "counter backend failed for subnet"
    assert exc_tb is not None
