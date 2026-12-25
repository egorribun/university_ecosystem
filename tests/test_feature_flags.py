"""Feature-flag evaluation and lifecycle tests."""

import subprocess
import sys
import textwrap
import threading
import time
from collections.abc import Iterator
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from openfeature.evaluation_context import EvaluationContext
from openfeature.exception import ProviderNotReadyError

from app.core import feature_flags as feature_flags_module
from app.core.feature_flags import (
    _FlagDefinition,
    initialize_feature_flags,
    is_enabled,
    is_enabled_sync,
    list_feature_flags,
    shutdown_feature_flags,
)
from tests.helpers.log_events import captured_log_events

FLAG_ALPHA = "test-alpha"
FLAG_BETA = "test-beta"
FLAG_GAMMA = "test-gamma"
FLAG_DELTA = "test-delta"

# The production registry is intentionally empty until a flag has a real call
# site, so the snapshot machinery is exercised against this test registry.
_TEST_DEFINITIONS = (
    _FlagDefinition(FLAG_ALPHA, False, "Alpha test flag."),
    _FlagDefinition(FLAG_BETA, False, "Beta test flag."),
    _FlagDefinition(FLAG_GAMMA, True, "Gamma test flag."),
    _FlagDefinition(FLAG_DELTA, False, "Delta test flag."),
)


@pytest.fixture(autouse=True)
def _isolate_openfeature_provider() -> Iterator[None]:
    """Keep unit tests from opening a real background gRPC channel."""
    with patch("app.core.feature_flags._provider_initialized", True):
        yield


@pytest.fixture
def registered_flags() -> Iterator[None]:
    with patch.object(feature_flags_module, "_FLAG_DEFINITIONS", _TEST_DEFINITIONS):
        yield


def test_production_registry_registers_no_unconsumed_flags():
    """No flag is registered until a call site evaluates it."""
    assert feature_flags_module._FLAG_DEFINITIONS == ()


def test_list_feature_flags_is_empty_for_an_empty_registry():
    provider_metadata = SimpleNamespace(
        name="flagd Provider", is_default_provider=False
    )
    with (
        patch("openfeature.api.get_client") as get_client,
        patch("openfeature.api.get_provider_metadata", return_value=provider_metadata),
    ):
        assert list_feature_flags() == []

    get_client.return_value.get_boolean_details.assert_not_called()


@pytest.mark.asyncio
async def test_is_enabled_calls_openfeature():
    """Test that is_enabled correctly interacts with OpenFeature API."""
    with patch("openfeature.api.get_client") as mock_get_client:
        mock_client = MagicMock()
        mock_client.get_boolean_value.return_value = True
        mock_get_client.return_value = mock_client

        result = await is_enabled(FLAG_ALPHA, context={"user_id": "42"})

        assert result is True
        mock_client.get_boolean_value.assert_called_once()
        args, _kwargs = mock_client.get_boolean_value.call_args
        assert args[0] == FLAG_ALPHA
        assert isinstance(args[2], EvaluationContext)
        assert args[2].attributes == {"user_id": "42"}


def test_is_enabled_sync_calls_openfeature():
    """Test that is_enabled_sync correctly interacts with OpenFeature API."""
    with patch("openfeature.api.get_client") as mock_get_client:
        mock_client = MagicMock()
        mock_client.get_boolean_value.return_value = False
        mock_get_client.return_value = mock_client

        result = is_enabled_sync(FLAG_GAMMA, default=True)

        assert result is False
        mock_client.get_boolean_value.assert_called_once_with(FLAG_GAMMA, True, None)


@pytest.mark.asyncio
async def test_is_enabled_handles_exceptions():
    """Test that is_enabled falls back to default on provider errors."""
    with patch("openfeature.api.get_client", side_effect=Exception("Provider down")):
        result = await is_enabled("some-flag", default=True)
        assert result is True


@pytest.mark.usefixtures("registered_flags")
def test_list_feature_flags_reports_evaluation_and_gitops_ownership():
    details = MagicMock(
        value=True,
        reason="TARGETING_MATCH",
    )
    provider_metadata = SimpleNamespace(
        name="flagd Provider", is_default_provider=False
    )
    with (
        patch("openfeature.api.get_client") as get_client,
        patch("openfeature.api.get_provider_metadata", return_value=provider_metadata),
    ):
        get_client.return_value.get_boolean_details.return_value = details
        flags = list_feature_flags()

    assert len(flags) == 4
    assert flags[0] == {
        "name": FLAG_ALPHA,
        "enabled": True,
        "default": False,
        "description": "Alpha test flag.",
        "provider": "flagd Provider",
        "evaluation_reason": "TARGETING_MATCH",
        "management": "gitops",
        "config_path": "k8s/flagd/flags.json",
    }
    assert get_client.return_value.get_boolean_details.call_count == 4
    assert [
        call.args[0]
        for call in get_client.return_value.get_boolean_details.call_args_list
    ] == [
        FLAG_ALPHA,
        FLAG_BETA,
        FLAG_GAMMA,
        FLAG_DELTA,
    ]
    assert [
        call.args[1]
        for call in get_client.return_value.get_boolean_details.call_args_list
    ] == [False, False, True, False]


@pytest.mark.usefixtures("registered_flags")
def test_list_feature_flags_reports_unavailable_provider_with_fallbacks():
    provider_error = RuntimeError("provider at 192.0.2.25 unavailable")
    with (
        patch(
            "openfeature.api.get_provider_metadata",
            return_value=SimpleNamespace(
                name="FlagdProvider", is_default_provider=False
            ),
        ),
        patch("openfeature.api.get_client", side_effect=provider_error),
        patch("app.core.feature_flags.logger.warning") as warning,
    ):
        flags = list_feature_flags()

    warning.assert_called_once_with(
        "Feature flag diagnostics unavailable: %s", "RuntimeError"
    )
    assert [flag["enabled"] for flag in flags] == [False, False, True, False]
    assert {flag["provider"] for flag in flags} == {"unavailable"}
    assert {flag["evaluation_reason"] for flag in flags} == {"ERROR"}


@pytest.mark.usefixtures("registered_flags")
def test_list_feature_flags_reports_default_noop_provider_as_unavailable():
    """The SDK no-op provider must never look like a healthy control plane."""
    provider_metadata = SimpleNamespace(
        name="No-op Provider",
        is_default_provider=True,
    )
    with (
        patch("openfeature.api.get_client") as get_client,
        patch("openfeature.api.get_provider_metadata", return_value=provider_metadata),
        patch("app.core.feature_flags.logger.warning") as warning,
    ):
        flags = list_feature_flags()

    get_client.return_value.get_boolean_details.assert_not_called()
    warning.assert_called_once_with(
        "Feature flag diagnostics are using the OpenFeature no-op provider"
    )
    assert [flag["enabled"] for flag in flags] == [False, False, True, False]
    assert {flag["provider"] for flag in flags} == {"unavailable"}
    assert {flag["evaluation_reason"] for flag in flags} == {"ERROR"}


@pytest.mark.usefixtures("registered_flags")
def test_list_feature_flags_isolates_an_individual_evaluation_failure():
    details = MagicMock(value=True, reason="DEFAULT")
    evaluation_error = RuntimeError("bad flag")
    with (
        patch("openfeature.api.get_client") as get_client,
        patch(
            "openfeature.api.get_provider_metadata",
            return_value=SimpleNamespace(
                name="FlagdProvider", is_default_provider=False
            ),
        ),
        patch("app.core.feature_flags.logger.debug") as debug,
    ):
        get_client.return_value.get_boolean_details.side_effect = [
            evaluation_error,
            details,
            details,
            details,
        ]
        flags = list_feature_flags()

    assert flags[0]["enabled"] is False
    assert flags[0]["evaluation_reason"] == "ERROR"
    assert all(flag["provider"] == "FlagdProvider" for flag in flags)
    assert [flag["evaluation_reason"] for flag in flags[1:]] == [
        "DEFAULT",
        "DEFAULT",
        "DEFAULT",
    ]
    debug.assert_called_once_with(
        "Feature flag diagnostics failed for %s: %s",
        FLAG_ALPHA,
        evaluation_error,
    )


@pytest.mark.asyncio
async def test_feature_flag_initialization_warning_omits_provider_details(caplog):
    provider = MagicMock(side_effect=ValueError("resolver at 192.0.2.26 unavailable"))
    with (
        patch("openfeature.contrib.provider.flagd.FlagdProvider", provider),
        patch.object(feature_flags_module, "_provider_initialized", False),
    ):
        await initialize_feature_flags()
        await initialize_feature_flags()
        provider.assert_called_once()

    assert "Failed to initialize flagd provider: ValueError" in caplog.text
    assert "192.0.2.26" not in caplog.text


@pytest.mark.asyncio
async def test_feature_flags_additional_coverage():
    await initialize_feature_flags()
    await shutdown_feature_flags()

    with patch("openfeature.api.get_client", side_effect=Exception("Sync error")):
        assert is_enabled_sync("some-flag", default=True) is True

    from app.core.feature_flags import _ensure_provider

    with patch("app.core.feature_flags._provider_initialized", True):
        # Should return immediately
        _ensure_provider()

    # Provider construction errors degrade to safe call-site defaults.
    import sys

    mock_flagd = MagicMock()
    mock_flagd.FlagdProvider = MagicMock(side_effect=ValueError("Flagd init error"))
    with patch.dict(sys.modules, {"openfeature.contrib.provider.flagd": mock_flagd}):
        with patch("app.core.feature_flags._provider_initialized", False):
            _ensure_provider()

    # Packaging errors degrade to safe call-site defaults and are logged.
    import builtins

    orig_import = builtins.__import__

    def mock_import(name, *args, **kwargs):
        if "openfeature" in name:
            raise ImportError("Simulated import error")
        return orig_import(name, *args, **kwargs)

    with patch("builtins.__import__", side_effect=mock_import):
        with patch("app.core.feature_flags._provider_initialized", False):
            _ensure_provider()

    # Evaluation remains fail-safe if the SDK cannot be imported at runtime.
    with patch("builtins.__import__", side_effect=mock_import):
        res = await is_enabled("some-flag", default=True)
        assert res is True

    with patch("builtins.__import__", side_effect=mock_import):
        res = is_enabled_sync("some-flag", default=True)
        assert res is True


def test_flagd_provider_is_a_required_runtime_dependency():
    from openfeature.contrib.provider.flagd import FlagdProvider

    assert FlagdProvider is not None


def test_real_flagd_provider_shutdown_releases_background_resources() -> None:
    """Shutting down mid-initialization leaves no flagd thread racing exit.

    Closing the channel under an in-flight ``GrpcResolver.connect()`` let gRPC's
    poll thread fail on the closed channel while the interpreter exited, which
    printed ``Exception in thread`` and occasionally aborted the process.
    """
    script = textwrap.dedent(
        """
        import asyncio
        import threading

        from openfeature.contrib.provider.flagd import FlagdProvider

        from app.core import feature_flags

        provider = FlagdProvider(host="127.0.0.1", port=65534)
        with feature_flags._provider_lock:
            feature_flags._start_provider(provider)
            feature_flags._provider_initialized = True
        asyncio.run(feature_flags.shutdown_feature_flags())

        assert feature_flags._provider_initialized is False
        assert feature_flags._provider_thread is None
        resolver = provider.resolver
        assert resolver.active is False
        resolver_threads = [
            getattr(resolver, name, None) for name in ("monitor_thread", "thread", "timer")
        ]
        live = [
            thread.name
            for thread in resolver_threads
            if thread is not None and thread.is_alive()
        ]
        live += [
            thread.name
            for thread in threading.enumerate()
            if thread.name == "flagd-provider-init"
        ]
        assert not live, live
        asyncio.run(feature_flags.shutdown_feature_flags())
        """
    )

    try:
        completed = subprocess.run(  # noqa: S603 - fixed interpreter and script
            [sys.executable, "-X", "faulthandler", "-c", script],
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
        )
    except subprocess.TimeoutExpired as exc:
        pytest.fail(
            f"flagd shutdown subprocess timed out; stderr:\n{exc.stderr!s}",
            pytrace=False,
        )

    # faulthandler dumps every thread's stack on an abort, so stderr explains it.
    assert completed.returncode == 0, (
        f"flagd shutdown subprocess exited with {completed.returncode}; "
        f"stderr:\n{completed.stderr}"
    )
    assert "Exception in thread" not in completed.stderr, completed.stderr


@pytest.mark.asyncio
async def test_shutdown_feature_flags_is_best_effort_and_resets_lifecycle():
    # No initializer is in flight here. An initializer thread left by an earlier
    # test in this worker would otherwise be joined by shutdown and could log
    # its own warning into the mock below.
    with (
        patch.object(feature_flags_module, "_provider_initialized", True),
        patch.object(feature_flags_module, "_provider_thread", None),
        patch(
            "openfeature.api.shutdown",
            side_effect=RuntimeError("resolver at 192.0.2.27 failed to stop"),
        ),
        patch.object(feature_flags_module.logger, "warning") as warning,
    ):
        await shutdown_feature_flags()
        assert feature_flags_module._provider_initialized is False

    warning.assert_called_once_with(
        "Failed to shut down OpenFeature provider: %s", "RuntimeError"
    )


def test_initializer_registers_the_provider_and_waits_for_it() -> None:
    provider = MagicMock()
    with patch("openfeature.api.set_provider_and_wait") as set_provider_and_wait:
        feature_flags_module._initialize_provider(provider)

    set_provider_and_wait.assert_called_once_with(provider)


def test_initializer_failure_logs_only_the_error_class() -> None:
    with (
        patch(
            "openfeature.api.set_provider_and_wait",
            side_effect=ProviderNotReadyError("flagd at 192.0.2.28 is not ready"),
        ),
        patch.object(feature_flags_module.logger, "warning") as warning,
    ):
        feature_flags_module._initialize_provider(MagicMock())

    warning.assert_called_once_with(
        "flagd provider is not ready: %s", "ProviderNotReadyError"
    )


def test_shutdown_joins_the_initializer_before_closing_then_resolver_threads() -> None:
    """The channel closes only after initialization; then its threads are joined."""
    order: list[str] = []
    stop_listener = threading.Event()
    initializer = threading.Thread(target=lambda: None, name="flagd-provider-init")
    monitor = threading.Thread(target=lambda: None, name="monitor")
    listener = threading.Thread(target=stop_listener.wait, args=(5,), name="listener")
    timer = threading.Timer(60, lambda: None)
    for thread in (initializer, monitor, listener, timer):
        thread.start()
    monitor.join(timeout=5)
    provider = SimpleNamespace(
        resolver=SimpleNamespace(monitor_thread=monitor, thread=listener, timer=timer)
    )
    join_before = feature_flags_module._join_before

    def recording_join(thread: threading.Thread, deadline: float) -> None:
        order.append(thread.name)
        join_before(thread, deadline)

    def close_channel() -> None:
        order.append("shutdown")
        stop_listener.set()

    try:
        with (
            patch.object(feature_flags_module, "_provider_thread", initializer),
            patch.object(
                feature_flags_module, "_join_before", side_effect=recording_join
            ),
            patch(
                "openfeature.api.get_client",
                return_value=SimpleNamespace(provider=provider),
            ),
            patch("openfeature.api.shutdown", side_effect=close_channel),
        ):
            feature_flags_module._shutdown_provider()
            assert feature_flags_module._provider_thread is None
    finally:
        stop_listener.set()
        timer.cancel()

    # A cancelled timer may finish before it is collected, so it is optional.
    assert order[:3] == ["flagd-provider-init", "shutdown", "listener"]
    assert order[3:] in ([], [timer.name])
    assert timer.finished.is_set()
    for thread in (initializer, listener, timer):
        thread.join(timeout=5)
        assert not thread.is_alive()


def test_join_before_warns_when_a_thread_outlives_the_deadline() -> None:
    release = threading.Event()
    blocked = threading.Thread(target=release.wait, args=(5,), name="stuck-resolver")
    blocked.start()
    try:
        with patch.object(feature_flags_module.logger, "warning") as warning:
            feature_flags_module._join_before(blocked, time.monotonic() - 1)
    finally:
        release.set()
        blocked.join(timeout=5)

    warning.assert_called_once_with(
        "Feature flag provider thread outlived shutdown: %s", "stuck-resolver"
    )


@pytest.mark.asyncio
async def test_admin_feature_flag_handlers_delegate_and_reject_legacy_writes():
    """Keep the thin HTTP adapter covered without database or gRPC side effects."""
    from app.api.admin import feature_flags as admin_feature_flags

    snapshot = {
        "name": FLAG_ALPHA,
        "enabled": False,
        "default": False,
        "description": "Alpha test flag.",
        "provider": "unavailable",
        "evaluation_reason": "ERROR",
        "management": "gitops",
        "config_path": "k8s/flagd/flags.json",
    }
    with patch.object(
        admin_feature_flags,
        "list_feature_flag_snapshots",
        return_value=[snapshot],
    ) as list_snapshots:
        result = await admin_feature_flags.list_feature_flags(MagicMock())

    assert result == [snapshot]
    list_snapshots.assert_called_once_with()

    with pytest.raises(HTTPException) as caught:
        await admin_feature_flags.reject_feature_flag_update(
            FLAG_ALPHA,
            MagicMock(),
        )

    assert caught.value.status_code == 405
    assert caught.value.headers == {"Allow": "GET"}
    assert "k8s/flagd/flags.json" in str(caught.value.detail)


def test_the_synchronous_check_passes_the_targeting_attributes():
    with patch("openfeature.api.get_client") as get_client:
        client = get_client.return_value
        client.get_boolean_value.return_value = True

        assert is_enabled_sync(FLAG_GAMMA, context={"user_id": "42"}) is True

    name, default, context = client.get_boolean_value.call_args.args
    assert (name, default) == (FLAG_GAMMA, False)
    assert context.attributes == {"user_id": "42"}


def test_a_failed_synchronous_check_keeps_the_default_and_names_the_flag():
    failure = RuntimeError("provider is down")

    with (
        patch("openfeature.api.get_client", side_effect=failure),
        captured_log_events(feature_flags_module) as events,
    ):
        assert is_enabled_sync(FLAG_GAMMA, default=True) is True

    assert {
        "event": "Feature flag evaluation failed for %s: %s",
        "log_level": "debug",
        "positional_args": (FLAG_GAMMA, failure),
    } in events
