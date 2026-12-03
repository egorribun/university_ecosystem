"""Closure tests for provider initialization success and DCL recheck."""

from __future__ import annotations

import sys
from types import ModuleType, SimpleNamespace
from unittest.mock import MagicMock, patch

from app.core import feature_flags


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
