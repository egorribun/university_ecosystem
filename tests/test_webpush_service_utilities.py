"""Pure-function and lifecycle tests for app/services/webpush.py.

Targets lightweight utilities that do not require database connections or
real VAPID credentials.
"""

from __future__ import annotations

import asyncio
from unittest.mock import patch

from app.services.webpush import (
    _mask_endpoint,
    _sanitize_vibrate,
    json_dumps,
)

# ---------------------------------------------------------------------------
# json_dumps
# ---------------------------------------------------------------------------


def test_json_dumps_basic():
    assert json_dumps({"key": "value"}) == '{"key": "value"}'


def test_json_dumps_unicode_not_escaped():
    """Non-ASCII characters should NOT be escaped."""
    result = json_dumps({"msg": "Привет"})
    assert "Привет" in result


def test_json_dumps_empty_dict():
    assert json_dumps({}) == "{}"


# ---------------------------------------------------------------------------
# _mask_endpoint
# ---------------------------------------------------------------------------


def test_mask_endpoint_none():
    assert _mask_endpoint(None) is None


def test_mask_endpoint_empty_string():
    assert _mask_endpoint("") is None


def test_mask_endpoint_whitespace_only():
    assert _mask_endpoint("   ") is None


def test_mask_endpoint_valid_url():
    result = _mask_endpoint("https://fcm.googleapis.com/push/abc123")
    assert result is not None
    assert "https://fcm.googleapis.com" in result
    assert "#" in result  # includes digest


def test_mask_endpoint_redacts_url_userinfo():
    userinfo = "fixture-user" + ":" + "fixture-pass" + "@"
    endpoint = "https://" + userinfo + "push.example.test/push-token"

    result = _mask_endpoint(endpoint)

    assert result is not None
    assert "fixture-user" not in result
    assert "fixture-pass" not in result
    assert "https://push.example.test" in result


def test_mask_endpoint_no_scheme():
    result = _mask_endpoint("just-a-path/no-scheme")
    assert result is not None
    assert "#" in result  # just digest format


# ---------------------------------------------------------------------------
# _sanitize_vibrate
# ---------------------------------------------------------------------------


def test_sanitize_vibrate_list_of_ints():
    assert _sanitize_vibrate([100, 50, 200]) == [100, 50, 200]


def test_sanitize_vibrate_mixed_types():
    result = _sanitize_vibrate([100, "bad", 200.5, None])
    assert result == [100, 200]


def test_sanitize_vibrate_empty_list():
    assert _sanitize_vibrate([]) == []


def test_sanitize_vibrate_not_a_list():
    assert _sanitize_vibrate("not a list") == []
    assert _sanitize_vibrate(None) == []  # type: ignore[arg-type]
    assert _sanitize_vibrate(42) == []  # type: ignore[arg-type]


def test_sanitize_vibrate_tuple():
    """Tuples are also accepted."""
    result = _sanitize_vibrate((100, 200))
    assert result == [100, 200]


def test_get_push_semaphore_is_cached_per_event_loop():
    """Reuse a limiter within one loop without sharing it across loops."""
    from app.services.webpush import _get_push_semaphore

    async def get_semaphore_twice():
        semaphore = _get_push_semaphore()
        assert _get_push_semaphore() is semaphore
        return semaphore

    first_loop_semaphore = asyncio.run(get_semaphore_twice())
    second_loop_semaphore = asyncio.run(get_semaphore_twice())

    assert second_loop_semaphore is not first_loop_semaphore


def test_log_event_branches():
    """Test log event under various logger configurations and endpoints."""
    from app.services.webpush import _log_event

    # 1. Root logger is logger (same)
    with (
        patch("app.services.webpush.logger") as mock_logger,
        patch("logging.getLogger", return_value=mock_logger),
    ):
        _log_event("test_event", level=10, key="val")
        mock_logger.log.assert_called_once()

    # 2. Endpoint missing from fields
    with patch("app.services.webpush.logger") as mock_logger:
        _log_event("test_event", key="val")
        mock_logger.log.assert_called_once()
