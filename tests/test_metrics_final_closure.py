from __future__ import annotations

import logging
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.core import metrics


def test_record_pool_metrics_handles_pool_without_checkedout_method(monkeypatch):
    pool = SimpleNamespace(
        size=lambda: 4,
        overflow=lambda: 1,
        checkedin=lambda: 3,
    )
    monkeypatch.setattr(
        metrics,
        "engine",
        SimpleNamespace(sync_engine=SimpleNamespace(pool=pool)),
    )
    pool_size = MagicMock()
    checked_out = MagicMock()
    overflow = MagicMock()
    checked_in = MagicMock()
    monkeypatch.setattr(metrics, "_DB_POOL_SIZE", pool_size)
    monkeypatch.setattr(metrics, "_DB_POOL_CHECKEDOUT", checked_out)
    monkeypatch.setattr(metrics, "_DB_POOL_OVERFLOW", overflow)
    monkeypatch.setattr(metrics, "_DB_POOL_CHECKEDIN", checked_in)

    metrics._record_pool_metrics()

    pool_size.set.assert_called_once_with(4.0)
    checked_out.set.assert_not_called()
    overflow.set.assert_called_once_with(1.0)
    checked_in.set.assert_called_once_with(3.0)

    monkeypatch.setattr(
        metrics,
        "engine",
        SimpleNamespace(
            sync_engine=SimpleNamespace(
                pool=SimpleNamespace(overflow=lambda: 0, checkedin=lambda: 0)
            )
        ),
    )
    metrics._record_pool_metrics()


def test_notification_queue_metrics_registry_is_already_default():
    current = SimpleNamespace(registry=metrics.REGISTRY)
    with (
        patch(
            "app.core.observability.get_notification_queue_metrics",
            return_value=current,
        ) as get_metrics,
        patch(
            "app.core.observability.reinitialize_notification_queue_metrics"
        ) as reinitialize,
    ):
        metrics._ensure_notification_queue_metrics_registry()

    get_metrics.assert_called_once_with()
    reinitialize.assert_not_called()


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
