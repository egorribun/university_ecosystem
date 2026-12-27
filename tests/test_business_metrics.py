"""Tests for business metrics helper functions."""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

import app.core.metrics as metrics
from app.core.metrics import (
    _LOGIN_FAILURE,
    _LOGIN_SUCCESS,
    _NOTIFICATIONS_DELIVERED,
    _NOTIFICATIONS_FAILED,
)
from tests.helpers.log_events import captured_log_events

_skip_no_prom = pytest.mark.skipif(
    _LOGIN_SUCCESS is None, reason="prometheus_client not configured"
)


@_skip_no_prom
def test_record_login_success():
    """Test login success metric recording."""
    from app.core.metrics import record_login_success

    mock_labels = MagicMock()
    with patch.object(
        _LOGIN_SUCCESS, "labels", return_value=mock_labels
    ) as mock_method:
        record_login_success()
        mock_method.assert_called_once_with(method="password")
        mock_labels.inc.assert_called_once()


@pytest.mark.skipif(_LOGIN_FAILURE is None, reason="prometheus_client not configured")
def test_record_login_failure():
    """Test login failure metric recording with reason."""
    from app.core.metrics import record_login_failure

    mock_labels = MagicMock()
    with patch.object(
        _LOGIN_FAILURE, "labels", return_value=mock_labels
    ) as mock_method:
        record_login_failure("invalid_password")
        mock_method.assert_called_once_with(reason="invalid_password")
        mock_labels.inc.assert_called_once()


@pytest.mark.skipif(_LOGIN_FAILURE is None, reason="prometheus_client not configured")
def test_record_login_failure_default_reason():
    """Test login failure with default reason."""
    from app.core.metrics import record_login_failure

    mock_labels = MagicMock()
    with patch.object(
        _LOGIN_FAILURE, "labels", return_value=mock_labels
    ) as mock_method:
        record_login_failure()
        mock_method.assert_called_once_with(reason="invalid_credentials")


@pytest.mark.skipif(
    _NOTIFICATIONS_DELIVERED is None, reason="prometheus_client not configured"
)
def test_record_notification_delivered():
    """Test notification delivered metric."""
    from app.core.metrics import record_notification_delivered

    mock_labels = MagicMock()
    with patch.object(
        _NOTIFICATIONS_DELIVERED, "labels", return_value=mock_labels
    ) as mock_method:
        record_notification_delivered("push")
        mock_method.assert_called_once_with(type="push")
        mock_labels.inc.assert_called_once()


@pytest.mark.skipif(
    _NOTIFICATIONS_FAILED is None, reason="prometheus_client not configured"
)
def test_record_notification_failed():
    """Test notification failed metric."""
    from app.core.metrics import record_notification_failed

    mock_labels = MagicMock()
    with patch.object(
        _NOTIFICATIONS_FAILED, "labels", return_value=mock_labels
    ) as mock_method:
        record_notification_failed("email", "timeout")
        mock_method.assert_called_once_with(type="email", reason="timeout")
        mock_labels.inc.assert_called_once()


def test_pool_gauges_follow_the_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    pool = SimpleNamespace(size=lambda: 5, checkedout=lambda: 2, overflow=lambda: -3)
    monkeypatch.setattr(
        metrics, "engine", SimpleNamespace(sync_engine=SimpleNamespace(pool=pool))
    )
    names = ("SIZE", "CHECKEDOUT", "OVERFLOW")
    gauges = {name: MagicMock() for name in names}
    for name, gauge in gauges.items():
        monkeypatch.setattr(metrics, f"_DB_POOL_{name}", gauge)

    metrics._record_pool_metrics()

    written = [gauges[name].set.call_args.args[0] for name in names]
    assert written == [5.0, 2.0, 0.0]


def test_failed_pool_reading_is_only_noted(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(metrics, "engine", SimpleNamespace())

    with captured_log_events(metrics) as events:
        metrics._record_pool_metrics()

    assert events == [
        {
            "event": "Failed to collect pool metrics",
            "log_level": "debug",
            "exc_info": True,
        }
    ]


def test_failure_counter_receives_its_labels(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failed = MagicMock()
    monkeypatch.setattr(metrics, "_NOTIFICATIONS_FAILED", failed)

    metrics.record_notification_failed("push", "expired")

    failed.labels.assert_called_once_with(type="push", reason="expired")
    failed.labels.return_value.inc.assert_called_once_with()
