"""Pure-function and lifecycle tests for app/services/webpush.py.

Targets lightweight utilities that do not require database connections or
real VAPID credentials.
"""

from __future__ import annotations

import asyncio
from unittest.mock import MagicMock, patch

from app.services import webpush as webpush_mod
from app.services.webpush import (
    _mask_endpoint,
    _sanitize_vibrate,
    cleanup,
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


# ---------------------------------------------------------------------------
# cleanup()
# ---------------------------------------------------------------------------


def test_cleanup_no_op_when_nothing_initialized():
    """cleanup() should not raise when no engine is initialized."""
    # Reset module state
    original_engine = webpush_mod._sync_engine
    original_session = webpush_mod._Session
    webpush_mod._sync_engine = None
    webpush_mod._Session = None

    try:
        assert (cleanup()) is None  # should not raise
        assert webpush_mod._sync_engine is None
        assert webpush_mod._Session is None
    finally:
        webpush_mod._sync_engine = original_engine
        webpush_mod._Session = original_session


def test_cleanup_disposes_engine():
    """cleanup() disposes of the engine and clears state."""
    mock_engine = MagicMock()
    mock_session = MagicMock()

    original_engine = webpush_mod._sync_engine
    original_session = webpush_mod._Session
    webpush_mod._sync_engine = mock_engine
    webpush_mod._Session = mock_session

    try:
        cleanup()
        mock_engine.dispose.assert_called_once()
        assert webpush_mod._sync_engine is None
        assert webpush_mod._Session is None
    finally:
        webpush_mod._sync_engine = original_engine
        webpush_mod._Session = original_session


# ---------------------------------------------------------------------------
# _get_sync_url
# ---------------------------------------------------------------------------


def test_get_sync_url_asyncpg_converts_to_psycopg():
    """asyncpg driver suffix should be replaced with psycopg."""
    from app.services.webpush import _get_sync_url

    original_cache = webpush_mod._sync_url_cache
    webpush_mod._sync_url_cache = None

    try:
        with patch("app.services.webpush.settings") as mock_settings:
            mock_settings.database_url = "postgresql+asyncpg://user:pass@localhost/db"  # pragma: allowlist secret
            url = _get_sync_url()
            assert "asyncpg" not in url.drivername
            assert "psycopg" in url.drivername
    finally:
        webpush_mod._sync_url_cache = original_cache


def test_get_sync_url_aiosqlite_converts_to_sqlite():
    """aiosqlite driver suffix should be replaced with sqlite."""
    from app.services.webpush import _get_sync_url

    original_cache = webpush_mod._sync_url_cache
    webpush_mod._sync_url_cache = None

    try:
        with patch("app.services.webpush.settings") as mock_settings:
            mock_settings.database_url = "sqlite+aiosqlite:///./test.db"
            url = _get_sync_url()
            assert "aiosqlite" not in url.drivername
            assert url.drivername == "sqlite"
    finally:
        webpush_mod._sync_url_cache = original_cache


def test_get_sync_url_caches_result():
    """Second call returns same cached URL without re-computation."""
    from app.services.webpush import _get_sync_url

    original_cache = webpush_mod._sync_url_cache
    webpush_mod._sync_url_cache = None

    try:
        with patch("app.services.webpush.settings") as mock_settings:
            mock_settings.database_url = "sqlite+aiosqlite:///./test.db"
            url1 = _get_sync_url()
            url2 = _get_sync_url()
            assert url1 is url2
    finally:
        webpush_mod._sync_url_cache = original_cache


def test_cleanup_branches():
    """Test all branches of engine/session cleanup."""
    from app.services.webpush import cleanup

    # 1. Both None
    with (
        patch("app.services.webpush._sync_engine", None),
        patch("app.services.webpush._Session", None),
    ):
        cleanup()

    # 2. _Session is not None, engine is None
    mock_session = MagicMock()
    with (
        patch("app.services.webpush._sync_engine", None),
        patch("app.services.webpush._Session", mock_session),
    ):
        cleanup()

    # 3. _Session is None, engine is not None
    mock_engine = MagicMock()
    with (
        patch("app.services.webpush._sync_engine", mock_engine),
        patch("app.services.webpush._Session", None),
    ):
        cleanup()
        mock_engine.dispose.assert_called_once()

    # 4. Engine dispose raises error
    mock_engine_err = MagicMock()
    mock_engine_err.dispose.side_effect = OSError("dispose failed")
    with (
        patch("app.services.webpush._sync_engine", mock_engine_err),
        patch("app.services.webpush._Session", None),
        patch("app.services.webpush.logger") as mock_logger,
    ):
        cleanup()
        mock_logger.exception.assert_called_once()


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
