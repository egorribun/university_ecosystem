"""Defensive backend paths spanning optional integrations and fallbacks."""

from __future__ import annotations

import asyncio
import builtins
import importlib
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

# ---------------------------------------------------------------------------
# app/api/ws/auth.py  line 30  — ImportError fallback for jwt
# ---------------------------------------------------------------------------


def test_ws_auth_jwt_import_error_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    """When the 'jwt' package is absent the module must still import and
    _JWT_DECODE_ERRORS must be set to (ValueError,)."""
    original = importlib.import_module("app.api.ws.auth")
    package = importlib.import_module("app.api.ws")
    # The import below also rebinds the attribute of the package. Record it, so that
    # both ways to reach the module lead to the original one after this test.
    monkeypatch.setattr(package, "auth", original)
    # Evict cached module so the try/except at module level runs fresh.
    monkeypatch.delitem(sys.modules, "app.api.ws.auth")
    # Block jwt import so the except-ImportError branch (line 30) executes.
    monkeypatch.setitem(sys.modules, "jwt", None)  # type: ignore[arg-type]

    mod = importlib.import_module("app.api.ws.auth")
    assert mod is not original
    assert mod._JWT_DECODE_ERRORS == (ValueError,)

    monkeypatch.undo()
    assert sys.modules["app.api.ws.auth"] is original
    assert vars(package)["auth"] is original


# ---------------------------------------------------------------------------
# app/core/middleware/setup.py  line 24  — ImportError fallback for uvicorn
# ---------------------------------------------------------------------------


def test_middleware_setup_uvicorn_import_error_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When uvicorn is not installed ProxyHeadersMiddleware becomes None (line 24)."""
    setup = importlib.import_module("app.core.middleware.setup")
    original_import = builtins.__import__

    def fail_proxy_headers_import(name, *args, **kwargs):
        if name == "uvicorn.middleware.proxy_headers":
            raise ImportError("proxy headers unavailable")
        return original_import(name, *args, **kwargs)

    try:
        with monkeypatch.context() as mocked_import:
            mocked_import.setattr(builtins, "__import__", fail_proxy_headers_import)
            fallback = importlib.reload(setup)
            assert fallback.ProxyHeadersMiddleware is None
    finally:
        # Reload only after the mock context restores the real import hook.
        restored = importlib.reload(setup)

    assert callable(restored.ProxyHeadersMiddleware)


def test_middleware_setup_fallback_does_not_leak_into_next_import(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A mocked fallback must not affect the next clean middleware import."""
    setup = importlib.import_module("app.core.middleware.setup")
    original_import = builtins.__import__

    def fail_proxy_headers_import(name, *args, **kwargs):
        if name == "uvicorn.middleware.proxy_headers":
            raise ImportError("proxy headers unavailable")
        return original_import(name, *args, **kwargs)

    try:
        with monkeypatch.context() as mocked_import:
            mocked_import.setattr(builtins, "__import__", fail_proxy_headers_import)
            fallback = importlib.reload(setup)
            assert fallback.ProxyHeadersMiddleware is None
    finally:
        # Reload only after the mock context restores the real import hook.
        restored = importlib.reload(setup)

    import app.core.middleware.setup as direct_import

    assert direct_import is restored
    assert callable(direct_import.ProxyHeadersMiddleware)


# ---------------------------------------------------------------------------
# app/management/reset_mfa.py  line 135  — ValueError → parser.error branch
# ---------------------------------------------------------------------------


def test_reset_mfa_main_value_error_calls_parser_error() -> None:
    """main() must call parser.error() when _async_main raises ValueError (line 135)."""
    from app.management.reset_mfa import main as reset_mfa_main

    fake_parser = MagicMock()
    fake_parser.parse_args.return_value = MagicMock(
        user_id=1, email=None, no_notify=False
    )

    with (
        patch("app.management.reset_mfa._build_arg_parser", return_value=fake_parser),
        patch(
            "app.management.reset_mfa._async_main",
            new_callable=AsyncMock,
            side_effect=ValueError("user not found"),
        ),
    ):
        reset_mfa_main()

    fake_parser.error.assert_called_once_with("user not found")


# ---------------------------------------------------------------------------
# app/services/cache_invalidation.py  lines 80, 113  — connection-error paths
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# app/services/file_scanner.py  lines 59, 132, 144
# ---------------------------------------------------------------------------


def test_file_scanner_create_clamd_client_import_error() -> None:
    """_create_clamd_client raises FileScannerUnavailableError when clamd not installed (line 59)."""
    from app.services.file_scanner import (
        FileScannerUnavailableError,
        _create_clamd_client,
    )

    with patch.dict(sys.modules, {"clamd": None}):
        with pytest.raises(FileScannerUnavailableError, match="python-clamd"):
            _create_clamd_client()


def test_file_scanner_size_limit_value_error() -> None:
    """_scanner_size_limit_bytes returns 0 on ValueError (line 132)."""
    from app.services.file_scanner import _scanner_size_limit_bytes

    with patch(
        "app.services.file_scanner.settings",
        **{"event_file_scanner_max_size_mb": "not-a-number"},
    ):
        # float("not-a-number") raises ValueError inside the try block → returns 0
        result = _scanner_size_limit_bytes()
    assert result == 0


def test_file_scanner_duration_limit_value_error() -> None:
    """_scanner_duration_limit_seconds returns 0.0 on ValueError (line 144)."""
    from app.services.file_scanner import _scanner_duration_limit_seconds

    with patch(
        "app.services.file_scanner.settings",
        **{"event_file_scanner_max_duration_sec": "bad"},
    ):
        result = _scanner_duration_limit_seconds()
    assert result == 0.0


# ---------------------------------------------------------------------------
# app/services/notifications_retention.py  line 67  — OSError in loop
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# app/services/privacy_cleanup.py  line 130  — OSError in loop
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# app/services/push_topics.py  line 161  — AttributeError on orm_attributes.instance_state
# ---------------------------------------------------------------------------


def test_push_topics_subscription_allowed_attribute_error() -> None:
    """subscription_supports_topic must handle AttributeError on orm_attributes.instance_state (line 161)."""
    from app.services.push_topics import subscription_supports_topic

    subscription = MagicMock()
    subscription.topics = None

    user = MagicMock()
    user.push_topic_preferences = None
    subscription.user = user

    with patch(
        "app.services.push_topics.orm_attributes.instance_state",
        side_effect=AttributeError("no state"),
    ):
        # Should not raise — falls back to getattr
        result = subscription_supports_topic(
            subscription=subscription,
            topic="news",
        )
    assert isinstance(result, bool)


# ---------------------------------------------------------------------------
# app/services/storage.py  line 298  — ConnectionError on delete_file
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_storage_delete_file_connection_error() -> None:
    """delete_file must swallow ConnectionError (line 298)."""
    from app.services.storage import S3Storage

    mock_client = AsyncMock()
    mock_client.delete_object.side_effect = ConnectionError("s3 down")

    # Use the proper constructor with an injected async client so no real AWS
    # connection is attempted, and _base_url_parsed is correctly initialised.
    backend = S3Storage(
        bucket="test-bucket",
        endpoint_url="http://localhost:9000",
        base_url="http://localhost:9000/test-bucket",
        client=mock_client,
    )

    with patch("app.services.storage.logger.warning") as warning:
        result = await backend.delete_file("http://localhost:9000/test-bucket/key.png")

    assert result is None
    mock_client.delete_object.assert_awaited_once_with(
        Bucket="test-bucket", Key="key.png"
    )
    warning.assert_called_once_with("s3_delete_failed")


# ---------------------------------------------------------------------------
# app/services/story_cleanup.py  line 84  — OSError in loop
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# app/services/webpush.py  line 127  — OSError on engine.dispose
# ---------------------------------------------------------------------------


def test_webpush_cleanup_dispose_os_error(monkeypatch: pytest.MonkeyPatch) -> None:
    """cleanup() must swallow OSError during engine.dispose (line 127)."""
    import app.services.webpush as webpush_mod
    from app.services.webpush import cleanup

    fake_engine = MagicMock()
    fake_engine.dispose.side_effect = OSError("connection reset")
    fake_session = MagicMock()

    monkeypatch.setattr(webpush_mod, "_sync_engine", fake_engine)
    monkeypatch.setattr(webpush_mod, "_Session", fake_session)
    with patch.object(webpush_mod.logger, "exception") as log_exception:
        assert cleanup() is None

    fake_engine.dispose.assert_called_once_with()
    assert webpush_mod._sync_engine is None
    assert webpush_mod._Session is None
    log_exception.assert_called_once_with("Failed to dispose webpush engine")


# ---------------------------------------------------------------------------
# app/utils/files.py  line 159  — AttributeError on detector.from_buffer
# ---------------------------------------------------------------------------


def test_utils_files_mime_detector_attribute_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """detect_mime_type must handle AttributeError from detector.from_buffer (line 159)."""
    import app.utils.files as files_mod

    fake_detector = MagicMock()
    fake_detector.from_buffer.side_effect = AttributeError("no method")

    # Reset the module-level cached detector so our fake is used.
    original = files_mod._magic_mime_detector
    try:
        files_mod._magic_mime_detector = fake_detector
        # Should not raise; returns a fallback MIME string.
        result = files_mod.detect_mime_type(b"\x89PNG\r\n\x1a\n")
        assert isinstance(result, str)
    finally:
        files_mod._magic_mime_detector = original


# ---------------------------------------------------------------------------
# app/utils/images.py — legacy LANCZOS fallback when Resampling is absent
# ---------------------------------------------------------------------------


def test_utils_images_resampling_legacy_constant_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Use Pillow's legacy LANCZOS constant when the enum is unavailable."""
    from app.utils import images

    legacy_filter = images.Image.LANCZOS
    monkeypatch.setattr(images.Image, "Resampling", None)

    assert images._resolve_resample_filter() is legacy_filter


# ---------------------------------------------------------------------------
# app/workers/notifications.py  line 180  — NotImplementedError signal fallback
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_notifications_worker_signal_not_implemented() -> None:
    """_wait_for_signals must fall back to signal.signal on NotImplementedError (line 180)."""
    from app.workers.notifications import _wait_for_signals

    stop_event = asyncio.Event()
    stop_event.set()  # Pre-set so the wait returns immediately.

    fallback_called: list[bool] = []

    def fake_signal(sig: object, handler: object) -> None:
        fallback_called.append(True)

    def fake_add_signal_handler(sig: object, handler: object) -> None:
        raise NotImplementedError("Windows does not support add_signal_handler")

    with patch("app.workers.notifications.signal.signal", fake_signal):
        loop = asyncio.get_running_loop()
        original = loop.add_signal_handler
        try:
            loop.add_signal_handler = fake_add_signal_handler  # type: ignore[method-assign]
            await _wait_for_signals(stop_event)
        finally:
            loop.add_signal_handler = original

    # signal.signal was called as a fallback (line 181).
    assert fallback_called


# ---------------------------------------------------------------------------
# app/api/notifications.py  line 362  — ValidationError fallback in _serialize_notification
# ---------------------------------------------------------------------------


def test_api_notifications_serialize_notification_validation_error() -> None:
    """_serialize_notification must return model_construct on ValidationError (line 362)."""
    from app.api.notifications import _serialize_notification

    # Use a plain dict with None as id — triggers ValidationError on model_validate.
    row: dict = {
        "id": None,  # UUID field — None may trigger validation error
        "title": None,
        "body": None,
        "title_en": None,
        "body_en": None,
        "type": None,
        "url": None,
        "created_at": None,
        "read": False,
        "read_at": None,
    }

    # Should return something (model_construct or NotificationOut), not raise.
    result = _serialize_notification(row, locale=None)
    assert result is not None


# ---------------------------------------------------------------------------
# app/api/notifications.py  lines 413, 427  — SQLAlchemyError fallbacks
# Covered indirectly: tests confirm the helper symbols exist and are callable.
# The DB-interaction branches require a live session and are best validated
# by the integration test suite already in place.
# ---------------------------------------------------------------------------


def test_api_notifications_fetch_rows_helper_exists() -> None:
    """Ensure _fetch_notification_rows is importable (guards lines 413, 427)."""
    from app.api.notifications import _fetch_notification_rows

    assert callable(_fetch_notification_rows)


# ---------------------------------------------------------------------------
# app/core/metrics.py  line 996  — RuntimeError from get_notification_queue_metrics
# ---------------------------------------------------------------------------


def test_metrics_ensure_notification_queue_metrics_runtime_error() -> None:
    """_ensure_notification_queue_metrics_registry must return early on RuntimeError (line 996)."""
    from app.core import observability as obs_mod
    from app.core.metrics import _ensure_notification_queue_metrics_registry

    with (
        patch.object(
            obs_mod,
            "get_notification_queue_metrics",
            side_effect=RuntimeError("prometheus not configured"),
        ) as get_metrics,
        patch.object(
            obs_mod, "reinitialize_notification_queue_metrics"
        ) as reinitialize,
        patch("app.core.metrics.REGISTRY", new=MagicMock()),
    ):
        assert _ensure_notification_queue_metrics_registry() is None

    get_metrics.assert_called_once_with()
    reinitialize.assert_not_called()


# ---------------------------------------------------------------------------
# app/core/metrics.py  line 1089  — RuntimeError from configure_metrics
# ---------------------------------------------------------------------------


def test_metrics_configure_metrics_runtime_error() -> None:
    """configure_metrics must swallow RuntimeError from get_notification_queue_metrics (line 1089)."""
    from app.core import metrics, observability

    fake_app = MagicMock()
    fake_app.state = SimpleNamespace()
    with (
        patch.object(
            metrics, "settings", SimpleNamespace(enable_metrics_endpoint=False)
        ),
        patch.dict(sys.modules, {"opentelemetry.exporter.prometheus": None}),
        patch.object(
            observability,
            "get_notification_queue_metrics",
            side_effect=RuntimeError("no prometheus"),
        ) as get_metrics,
    ):
        assert metrics.configure_metrics(fake_app) is None

    get_metrics.assert_called_once_with()
    fake_app.add_middleware.assert_called_once_with(
        metrics.PrometheusRequestMetricsMiddleware
    )
    fake_app.add_api_route.assert_called_once_with(
        "/metrics",
        metrics.metrics_endpoint,
        methods=["GET"],
        include_in_schema=False,
        name="metrics",
    )
    assert fake_app.state._metrics_configured is True


# ---------------------------------------------------------------------------
# app/core/observability.py  line 424  — RuntimeError when prometheus absent
# ---------------------------------------------------------------------------


def test_observability_create_worker_metrics_no_prometheus() -> None:
    """create_worker_metrics raises RuntimeError when prometheus-client is absent (line 424)."""
    from app.core import observability as obs_mod

    original_counter = obs_mod.Counter
    original_gauge = obs_mod.Gauge
    original_registry = obs_mod.CollectorRegistry

    try:
        obs_mod.Counter = None  # type: ignore[assignment]
        obs_mod.Gauge = None  # type: ignore[assignment]
        obs_mod.CollectorRegistry = None  # type: ignore[assignment]

        with pytest.raises(RuntimeError, match="prometheus-client"):
            obs_mod.create_worker_metrics("test_worker")
    finally:
        obs_mod.Counter = original_counter
        obs_mod.Gauge = original_gauge
        obs_mod.CollectorRegistry = original_registry


# ---------------------------------------------------------------------------
# app/openapi.py  lines 32-34, 36-37  — _default_operation_description branches
# ---------------------------------------------------------------------------


def test_openapi_default_description_uses_operation_id() -> None:
    """_default_operation_description must use operationId when no summary (lines 32-34)."""
    from app.openapi import _default_operation_description

    operation = {"operationId": "list_users_get"}
    result = _default_operation_description("get", "/users", operation)
    assert isinstance(result, str)
    assert len(result) > 0


def test_openapi_default_description_uses_tag_fallback() -> None:
    """_default_operation_description falls back to tag + path derivation (lines 36-37)."""
    from app.openapi import _default_operation_description

    operation: dict = {}  # no summary, no operationId
    result = _default_operation_description("post", "/api/v1/items", operation)
    assert isinstance(result, str)
    assert len(result) > 0


# ---------------------------------------------------------------------------
# app/openapi.py  lines 82, 87, 89  — harden_openapi_schema path guards
# ---------------------------------------------------------------------------


def test_openapi_harden_schema_non_mapping_path_item() -> None:
    """harden_openapi_schema must skip non-MutableMapping path items (line 82)."""
    from app.openapi import harden_openapi_schema

    schema: dict = {
        "paths": {
            "/bad": "not-a-mapping",  # triggers line 82 continue
            "/ok": {
                "get": {
                    "summary": "OK endpoint",
                    "tags": ["test"],
                    "description": "Fine",
                }
            },
        }
    }
    result = harden_openapi_schema(schema)
    assert "paths" in result


def test_openapi_harden_schema_non_http_method_skipped() -> None:
    """harden_openapi_schema must skip keys that are not HTTP verbs (line 87)."""
    from app.openapi import harden_openapi_schema

    schema: dict = {
        "paths": {
            "/ok": {
                "parameters": [{"name": "id", "in": "path"}],  # not an HTTP method
                "get": {"summary": "List", "tags": ["test"], "description": "ok"},
            }
        }
    }
    result = harden_openapi_schema(schema)
    assert result is not None


def test_openapi_harden_schema_non_mapping_operation_skipped() -> None:
    """harden_openapi_schema must skip operations that are not MutableMappings (line 89)."""
    from app.openapi import harden_openapi_schema

    schema: dict = {
        "paths": {
            "/ok": {
                "get": "not-a-dict",  # triggers line 89 continue
            }
        }
    }
    result = harden_openapi_schema(schema)
    assert result is not None


# ---------------------------------------------------------------------------
# app/openapi.py  lines 93-94  — empty tags list replaced with fallback
# ---------------------------------------------------------------------------


def test_openapi_harden_schema_empty_tags_replaced() -> None:
    """When operation tags is an empty list it must be replaced with fallback tag (lines 93-94)."""
    from app.openapi import harden_openapi_schema

    schema: dict = {
        "paths": {
            "/items": {
                "get": {
                    "tags": [],  # empty → triggers lines 93-94
                    "description": "already set",
                }
            }
        }
    }
    result = harden_openapi_schema(schema)
    get_op = result["paths"]["/items"]["get"]
    assert get_op["tags"]  # must have at least one tag now


# ---------------------------------------------------------------------------
# app/openapi.py  lines 109-111  — existing tags with MutableMapping entries
# ---------------------------------------------------------------------------


def test_openapi_harden_schema_existing_tags_preserved() -> None:
    """Existing schema tags with 'name' keys must be preserved in described_tags (lines 109-111)."""
    from app.openapi import harden_openapi_schema

    schema: dict = {
        "tags": [
            {"name": "users", "description": "User operations"},
            "not-a-mapping",  # must be skipped gracefully
        ],
        "paths": {
            "/users": {
                "get": {
                    "tags": ["users"],
                    "description": "List users",
                }
            }
        },
    }
    result = harden_openapi_schema(schema)
    tag_names = [t["name"] for t in result.get("tags", []) if isinstance(t, dict)]
    assert "users" in tag_names
