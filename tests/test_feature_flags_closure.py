"""Closure tests for provider initialization success and DCL recheck."""

from __future__ import annotations

import sys
from types import ModuleType, SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from openfeature import api as feature_api

from app.core import feature_flags
from tests.helpers.log_events import captured_log_events


def test_ensure_provider_initializes_flagd_provider_successfully():
    provider = MagicMock()
    flagd_module = ModuleType("openfeature.contrib.provider.flagd")
    flagd_module.FlagdProvider = MagicMock(return_value=provider)

    with (
        patch.object(feature_flags, "_provider_initialized", False),
        patch.object(feature_flags, "_provider_thread", None),
        patch.dict(sys.modules, {"openfeature.contrib.provider.flagd": flagd_module}),
        patch("openfeature.api.set_provider_and_wait") as set_provider_and_wait,
        patch(
            "app.core.config.settings",
            SimpleNamespace(
                integrations=SimpleNamespace(flagd_host="flagd", flagd_port=8013)
            ),
        ),
    ):
        feature_flags._ensure_provider()
        initializer = feature_flags._provider_thread
        assert initializer is not None
        assert initializer.name == "flagd-provider-init"
        assert initializer.daemon is True
        # The initializer is owned by the module so shutdown can join it.
        initializer.join(timeout=5)
        assert not initializer.is_alive()
        assert feature_flags._provider_initialized is True

    flagd_module.FlagdProvider.assert_called_once_with(host="flagd", port=8013)
    set_provider_and_wait.assert_called_once_with(provider)


def test_ensure_provider_double_check_returns_after_another_initializer_wins():
    class WinningLock:
        def __enter__(self):
            feature_flags._provider_initialized = True

        def __exit__(self, exc_type, exc, traceback):
            return False

    with (
        patch.object(feature_flags, "_provider_initialized", False),
        patch.object(feature_flags, "_provider_lock", WinningLock()),
    ):
        feature_flags._ensure_provider()
        assert feature_flags._provider_initialized is True


async def test_ensure_provider_does_not_retry_after_import_error():
    import builtins

    original_import = builtins.__import__
    attempts = 0

    def failing_import(name, *args, **kwargs):
        nonlocal attempts
        if name == "openfeature.contrib.provider.flagd":
            attempts += 1
            raise ImportError("missing flagd")
        return original_import(name, *args, **kwargs)

    with (
        patch.object(feature_flags, "_provider_initialized", False),
        patch.object(feature_flags, "_provider_thread", None),
        patch("builtins.__import__", side_effect=failing_import),
    ):
        await feature_flags.initialize_feature_flags()
        await feature_flags.initialize_feature_flags()

    assert attempts == 1


async def test_ensure_provider_does_not_retry_after_construction_error():
    provider = MagicMock(side_effect=RuntimeError("flagd unavailable"))
    flagd_module = ModuleType("openfeature.contrib.provider.flagd")
    flagd_module.FlagdProvider = provider

    with (
        patch.object(feature_flags, "_provider_initialized", False),
        patch.object(feature_flags, "_provider_thread", None),
        patch.dict(sys.modules, {"openfeature.contrib.provider.flagd": flagd_module}),
    ):
        await feature_flags.initialize_feature_flags()
        await feature_flags.initialize_feature_flags()

    assert provider.call_count == 1


def test_resolver_threads_filters_live_threads_cancels_timer_and_handles_missing_attrs():
    import threading

    assert feature_flags._resolver_threads(object()) == []

    stop = threading.Event()
    live = threading.Thread(target=stop.wait, args=(5,), name="live-resolver")
    dead = threading.Thread(target=lambda: None, name="dead-resolver")
    non_thread_alive = SimpleNamespace(is_alive=lambda: True)
    pending_timer = threading.Timer(60, lambda: None)

    live.start()
    dead.start()
    dead.join(timeout=5)
    try:
        partial_provider = SimpleNamespace(resolver=SimpleNamespace(thread=live))
        assert feature_flags._resolver_threads(partial_provider) == [live]

        mixed_provider = SimpleNamespace(
            resolver=SimpleNamespace(
                monitor_thread=dead,
                thread=live,
                timer=non_thread_alive,
            )
        )
        assert feature_flags._resolver_threads(mixed_provider) == [live]

        timer_provider = SimpleNamespace(resolver=SimpleNamespace(timer=pending_timer))
        threads = feature_flags._resolver_threads(timer_provider)
        assert pending_timer.finished.is_set() is True
        assert threads == []
    finally:
        pending_timer.cancel()
        stop.set()
        live.join(timeout=5)


def test_shutdown_provider_orders_initializer_shutdown_and_resolver_joins_with_budget(
    monkeypatch,
):
    import threading

    monkeypatch.setattr(feature_flags.time, "monotonic", lambda: 200.0)
    events: list[tuple[str, float | None]] = []
    stop = threading.Event()
    initializer = threading.Thread(target=stop.wait, args=(5,), name="flagd-init")
    resolver_thread = threading.Thread(
        target=stop.wait, args=(5,), name="resolver-thread"
    )
    initializer.start()
    resolver_thread.start()
    provider = SimpleNamespace(resolver=SimpleNamespace(thread=resolver_thread))

    def record_join(thread: threading.Thread, deadline: float) -> None:
        events.append((thread.name, deadline))

    def record_shutdown() -> None:
        events.append(("shutdown", None))

    try:
        with (
            patch.object(feature_flags, "_provider_thread", initializer),
            patch.object(feature_flags, "_join_before", side_effect=record_join),
            patch(
                "openfeature.api.get_client",
                return_value=SimpleNamespace(provider=provider),
            ),
            patch("openfeature.api.shutdown", side_effect=record_shutdown),
        ):
            feature_flags._shutdown_provider()
            assert feature_flags._provider_thread is None

        assert events == [
            ("flagd-init", 205.0),
            ("shutdown", None),
            ("resolver-thread", 205.0),
        ]

        events.clear()
        with (
            patch.object(feature_flags, "_provider_thread", None),
            patch.object(feature_flags, "_join_before", side_effect=record_join),
            patch(
                "openfeature.api.get_client",
                return_value=SimpleNamespace(provider=provider),
            ),
            patch("openfeature.api.shutdown", side_effect=record_shutdown),
        ):
            feature_flags._shutdown_provider()

        assert events == [
            ("shutdown", None),
            ("resolver-thread", 205.0),
        ]
    finally:
        stop.set()
        initializer.join(timeout=5)
        resolver_thread.join(timeout=5)


async def test_shutdown_feature_flags_allows_reinitialization_after_failure(
    monkeypatch,
):
    provider = MagicMock()
    flagd_module = ModuleType("openfeature.contrib.provider.flagd")
    flagd_module.FlagdProvider = MagicMock(return_value=provider)

    monkeypatch.setattr(feature_flags, "_provider_initialized", True)
    monkeypatch.setattr(feature_flags, "_provider_thread", None)
    with patch.object(
        feature_flags, "_shutdown_provider", side_effect=RuntimeError("boom")
    ):
        await feature_flags.shutdown_feature_flags()

    with (
        patch.dict(sys.modules, {"openfeature.contrib.provider.flagd": flagd_module}),
        patch.object(feature_flags, "_start_provider") as start_provider,
    ):
        await feature_flags.initialize_feature_flags()

    flagd_module.FlagdProvider.assert_called_once()
    start_provider.assert_called_once_with(provider)


def _provider(
    monkeypatch: pytest.MonkeyPatch, *, default: bool, client: object
) -> None:
    monkeypatch.setattr(feature_flags, "_ensure_provider", lambda: None)
    monkeypatch.setattr(
        feature_api,
        "get_provider_metadata",
        lambda: SimpleNamespace(is_default_provider=default, name="gitops-provider"),
    )
    monkeypatch.setattr(feature_api, "get_client", lambda: client)
    definition = SimpleNamespace(
        name="sample-flag", default=True, description="A flag", config_path="flags"
    )
    monkeypatch.setattr(feature_flags, "_FLAG_DEFINITIONS", (definition,))


def test_missing_flag_provider_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    _provider(monkeypatch, default=True, client=None)

    with captured_log_events(feature_flags) as events:
        snapshots = feature_flags.list_feature_flags()

    assert snapshots
    assert events == [
        {
            "event": "Feature flag diagnostics are using the OpenFeature no-op provider",
            "log_level": "warning",
        }
    ]


def test_flag_that_cannot_be_read_keeps_its_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = SimpleNamespace(
        get_boolean_details=MagicMock(side_effect=LookupError("broken"))
    )
    _provider(monkeypatch, default=False, client=client)

    with captured_log_events(feature_flags) as events:
        snapshots = feature_flags.list_feature_flags()

    assert [item["evaluation_reason"] for item in snapshots] == ["ERROR"] * len(
        snapshots
    )
    assert {item["provider"] for item in snapshots} == {"gitops-provider"}
    assert [item["enabled"] for item in snapshots] == [
        item["default"] for item in snapshots
    ]
    first = events[0]
    assert first["event"] == "Feature flag diagnostics failed for %s: %s"
    assert first["log_level"] == "debug"
    assert first["positional_args"][0] == snapshots[0]["name"]
    assert str(first["positional_args"][1]) == "broken"
