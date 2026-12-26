"""Behavioural tests for feature flag evaluation and provider lifecycle."""

from __future__ import annotations

import sys
import threading
from collections.abc import AsyncIterator, Callable
from types import ModuleType, SimpleNamespace

import openfeature.api as of_api
import pytest
from openfeature.evaluation_context import EvaluationContext
from openfeature.flag_evaluation import FlagResolutionDetails
from openfeature.provider import AbstractProvider
from openfeature.provider.metadata import Metadata

from app.core import feature_flags
from tests.helpers.log_events import captured_log_events


class _InMemoryFlagProvider(AbstractProvider):
    """Minimal OpenFeature provider serving deterministic flag responses."""

    def __init__(
        self,
        *,
        values: dict[str, bool] | None = None,
        init_error: Exception | None = None,
        init_entered: threading.Event | None = None,
        init_release: threading.Event | None = None,
        resolver: object | None = None,
    ) -> None:
        self._values = values or {}
        self._init_error = init_error
        self._init_entered = init_entered
        self._init_release = init_release
        self.init_thread_info: list[tuple[str, bool]] = []
        if resolver is not None:
            self.resolver = resolver

    def get_metadata(self) -> Metadata:
        return Metadata(name="in-memory-flagd")

    def initialize(
        self,
        evaluation_context: EvaluationContext | None = None,
    ) -> None:
        current = threading.current_thread()
        self.init_thread_info.append((current.name, current.daemon))
        if self._init_entered is not None:
            self._init_entered.set()
        if self._init_release is not None:
            self._init_release.wait()
        if self._init_error is not None:
            raise self._init_error

    def resolve_boolean_details(
        self,
        flag_key: str,
        default_value: bool,
        evaluation_context: EvaluationContext | None = None,
    ) -> FlagResolutionDetails[bool]:
        if flag_key == "targeted":
            user_id = (
                evaluation_context.attributes.get("user_id")
                if evaluation_context is not None
                else None
            )
            return FlagResolutionDetails(value=(user_id == "u-42"))
        return FlagResolutionDetails(value=self._values.get(flag_key, default_value))

    def resolve_string_details(
        self,
        flag_key: str,
        default_value: str,
        evaluation_context: EvaluationContext | None = None,
    ) -> FlagResolutionDetails[str]:
        return FlagResolutionDetails(value=default_value)

    def resolve_integer_details(
        self,
        flag_key: str,
        default_value: int,
        evaluation_context: EvaluationContext | None = None,
    ) -> FlagResolutionDetails[int]:
        return FlagResolutionDetails(value=default_value)

    def resolve_float_details(
        self,
        flag_key: str,
        default_value: float,
        evaluation_context: EvaluationContext | None = None,
    ) -> FlagResolutionDetails[float]:
        return FlagResolutionDetails(value=default_value)

    def resolve_object_details(
        self,
        flag_key: str,
        default_value: dict[str, object] | list[object],
        evaluation_context: EvaluationContext | None = None,
    ) -> FlagResolutionDetails[dict[str, object] | list[object]]:
        return FlagResolutionDetails(value=default_value)


class _ControlledResolverThread(threading.Thread):
    """Background thread whose join records the requested deadline budget."""

    def __init__(self, *, name: str, outlive: bool = False) -> None:
        super().__init__(name=name, daemon=True)
        self._started_event = threading.Event()
        self._gate = threading.Event()
        self._outlive = outlive
        self.join_timeouts: list[float | None] = []

    def run(self) -> None:
        self._started_event.set()
        self._gate.wait()

    def start_and_wait_ready(self) -> None:
        self.start()
        self._started_event.wait()

    def join(self, timeout: float | None = None) -> None:
        self.join_timeouts.append(timeout)
        if not self._outlive and timeout is not None and timeout > 0:
            self._gate.set()
            super().join(timeout=timeout)
        elif self._outlive:
            super().join(timeout=0.0)
        else:
            super().join(timeout=0.0)

    def release(self) -> None:
        self._gate.set()
        super().join(timeout=2.0)


def _install_fake_flagd(
    monkeypatch: pytest.MonkeyPatch,
    factory: object,
    *,
    host: str = "flags.internal",
    port: int = 9013,
) -> None:
    fake_flagd = ModuleType("openfeature.contrib.provider.flagd")
    fake_flagd.FlagdProvider = factory
    monkeypatch.setitem(sys.modules, "openfeature.contrib.provider.flagd", fake_flagd)
    monkeypatch.setattr(
        "app.core.config.settings",
        SimpleNamespace(integrations=SimpleNamespace(flagd_host=host, flagd_port=port)),
    )


def _use_clock(monkeypatch: pytest.MonkeyPatch, monotonic: Callable[[], float]) -> None:
    """Give the module under test its own clock.

    The event loop reads ``time.monotonic`` as well, so the process-wide
    function must stay untouched.
    """
    monkeypatch.setattr(feature_flags, "time", SimpleNamespace(monotonic=monotonic))


def _join_new_threads(before: set[threading.Thread]) -> None:
    for thread in set(threading.enumerate()) - before:
        if thread.name == "flagd-provider-init":
            thread.join(timeout=2.0)


@pytest.fixture(autouse=True)
async def _clean_feature_flag_state() -> AsyncIterator[None]:
    await feature_flags.shutdown_feature_flags()
    of_api.shutdown()
    try:
        yield
    finally:
        await feature_flags.shutdown_feature_flags()
        of_api.shutdown()


async def test_initialize_starts_daemon_provider_once_and_forwards_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    factory_calls: list[tuple[str, int]] = []
    provider = _InMemoryFlagProvider(values={"rollout": True})

    def _build_provider(*, host: str, port: int) -> _InMemoryFlagProvider:
        factory_calls.append((host, port))
        return provider

    _install_fake_flagd(monkeypatch, _build_provider, host="flags.internal", port=9013)
    before_threads = set(threading.enumerate())
    with captured_log_events(feature_flags) as first_events:
        await feature_flags.initialize_feature_flags()
    _join_new_threads(before_threads)

    assert factory_calls == [("flags.internal", 9013)]
    assert provider.init_thread_info == [("flagd-provider-init", True)]
    assert await feature_flags.is_enabled("rollout") is True
    assert first_events == [
        {
            "event": "OpenFeature flagd provider initialization started",
            "host": "flags.internal",
            "port": 9013,
            "log_level": "info",
        }
    ]

    with captured_log_events(feature_flags) as second_events:
        await feature_flags.initialize_feature_flags()
    assert len(factory_calls) == 1
    assert second_events == []


async def test_initialize_logs_error_when_flagd_module_is_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "openfeature.contrib.provider.flagd", None)

    with captured_log_events(feature_flags) as events:
        await feature_flags.initialize_feature_flags()

    assert events == [
        {
            "event": (
                "Required OpenFeature flagd provider is unavailable; "
                "feature flags will use call-site defaults"
            ),
            "log_level": "error",
        }
    ]
    assert await feature_flags.is_enabled("any-flag", default=True) is True

    with captured_log_events(feature_flags) as retry_events:
        await feature_flags.initialize_feature_flags()
    assert retry_events == []


async def test_initialize_logs_warning_when_provider_constructor_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _failing_provider(*, host: str, port: int) -> _InMemoryFlagProvider:
        raise RuntimeError("bad endpoint")

    _install_fake_flagd(monkeypatch, _failing_provider)

    with captured_log_events(feature_flags) as events:
        await feature_flags.initialize_feature_flags()

    assert events == [
        {
            "event": "Failed to initialize flagd provider: %s",
            "positional_args": ("RuntimeError",),
            "log_level": "warning",
        }
    ]

    with captured_log_events(feature_flags) as retry_events:
        await feature_flags.initialize_feature_flags()
    assert retry_events == []


async def test_background_initializer_failure_logs_warning_and_keeps_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = _InMemoryFlagProvider(init_error=RuntimeError("flagd unreachable"))

    def _build_provider(*, host: str, port: int) -> _InMemoryFlagProvider:
        return provider

    _install_fake_flagd(monkeypatch, _build_provider)
    with captured_log_events(feature_flags) as events:
        await feature_flags.initialize_feature_flags()
        await feature_flags.shutdown_feature_flags()

    assert {
        "event": "flagd provider is not ready: %s",
        "positional_args": ("RuntimeError",),
        "log_level": "warning",
    } in events
    assert await feature_flags.is_enabled("missing-flag", default=False) is False


async def test_async_and_sync_evaluation_honor_defaults_and_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = _InMemoryFlagProvider(values={"beta": True})

    def _build_provider(*, host: str, port: int) -> _InMemoryFlagProvider:
        return provider

    _install_fake_flagd(monkeypatch, _build_provider)
    before_threads = set(threading.enumerate())
    await feature_flags.initialize_feature_flags()
    _join_new_threads(before_threads)

    assert await feature_flags.is_enabled("fallback") is False
    assert await feature_flags.is_enabled("fallback", default=True) is True
    assert await feature_flags.is_enabled("beta") is True
    assert (
        await feature_flags.is_enabled("targeted", context={"user_id": "u-42"}) is True
    )
    assert (
        await feature_flags.is_enabled("targeted", context={"user_id": "other"})
        is False
    )

    assert feature_flags.is_enabled_sync("fallback") is False
    assert feature_flags.is_enabled_sync("fallback", default=True) is True
    assert feature_flags.is_enabled_sync("beta") is True
    assert (
        feature_flags.is_enabled_sync("targeted", context={"user_id": "u-42"}) is True
    )
    assert (
        feature_flags.is_enabled_sync("targeted", context={"user_id": "other"}) is False
    )


async def test_async_and_sync_evaluation_degrade_and_log_on_client_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    boom = RuntimeError("client boom")

    def _raise_client() -> object:
        raise boom

    _install_fake_flagd(
        monkeypatch,
        lambda *, host, port: _InMemoryFlagProvider(),
    )
    before_threads = set(threading.enumerate())
    await feature_flags.initialize_feature_flags()
    _join_new_threads(before_threads)
    monkeypatch.setattr(of_api, "get_client", _raise_client)

    with captured_log_events(feature_flags) as async_events:
        async_value = await feature_flags.is_enabled("broken-async", default=True)
    assert async_value is True
    assert async_events == [
        {
            "event": "Feature flag evaluation failed for %s: %s",
            "positional_args": ("broken-async", boom),
            "log_level": "debug",
        }
    ]

    with captured_log_events(feature_flags) as sync_events:
        sync_value = feature_flags.is_enabled_sync("broken-sync", default=False)
    assert sync_value is False
    assert sync_events == [
        {
            "event": "Feature flag evaluation failed for %s: %s",
            "positional_args": ("broken-sync", boom),
            "log_level": "debug",
        }
    ]


async def test_shutdown_warns_when_initializer_thread_outlives_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered = threading.Event()
    release = threading.Event()
    provider = _InMemoryFlagProvider(init_entered=entered, init_release=release)

    _install_fake_flagd(
        monkeypatch,
        lambda *, host, port: provider,
    )
    before_threads = set(threading.enumerate())
    clock_values = iter([100.0, 105.0, 105.0, 105.0])
    _use_clock(monkeypatch, lambda: next(clock_values, 105.0))
    try:
        await feature_flags.initialize_feature_flags()
        assert entered.wait(timeout=2.0)

        with captured_log_events(feature_flags) as events:
            await feature_flags.shutdown_feature_flags()

        assert events == [
            {
                "event": "Feature flag provider thread outlived shutdown: %s",
                "positional_args": ("flagd-provider-init",),
                "log_level": "warning",
            }
        ]
    finally:
        release.set()
        _join_new_threads(before_threads)


async def test_shutdown_joins_resolver_threads_with_remaining_budget_and_cancels_timer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monitor = _ControlledResolverThread(name="flagd-monitor", outlive=False)
    worker = _ControlledResolverThread(name="flagd-worker", outlive=False)
    timer_fired = threading.Event()
    timer = threading.Timer(3600.0, timer_fired.set)
    monitor.start_and_wait_ready()
    worker.start_and_wait_ready()
    timer.start()

    resolver = SimpleNamespace(
        monitor_thread=monitor,
        thread=worker,
        timer=timer,
    )
    provider = _InMemoryFlagProvider(resolver=resolver)
    of_api.set_provider_and_wait(provider)
    _use_clock(monkeypatch, lambda: 100.0)

    try:
        with captured_log_events(feature_flags) as events:
            await feature_flags.shutdown_feature_flags()

        assert events == []
        assert not monitor.is_alive()
        assert not worker.is_alive()
        assert monitor.join_timeouts == [5.0]
        assert worker.join_timeouts == [5.0]
        assert timer.finished.is_set()
        assert not timer_fired.is_set()
    finally:
        timer.cancel()
        timer.join(timeout=2.0)
        monitor.release()
        worker.release()


async def test_shutdown_warns_when_resolver_thread_outlives_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monitor = _ControlledResolverThread(name="flagd-monitor", outlive=True)
    monitor.start_and_wait_ready()
    provider = _InMemoryFlagProvider(resolver=SimpleNamespace(monitor_thread=monitor))
    of_api.set_provider_and_wait(provider)
    _use_clock(monkeypatch, lambda: 100.0)

    try:
        with captured_log_events(feature_flags) as events:
            await feature_flags.shutdown_feature_flags()

        assert events == [
            {
                "event": "Feature flag provider thread outlived shutdown: %s",
                "positional_args": ("flagd-monitor",),
                "log_level": "warning",
            }
        ]
    finally:
        monitor.release()


async def test_shutdown_handles_provider_without_resolver_attribute() -> None:
    provider = _InMemoryFlagProvider()
    of_api.set_provider_and_wait(provider)

    with captured_log_events(feature_flags) as events:
        await feature_flags.shutdown_feature_flags()

    assert events == []


async def test_shutdown_logs_warning_on_error_and_allows_reinitialization(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _failing_shutdown() -> None:
        raise RuntimeError("close error")

    factory_calls: list[tuple[str, int]] = []

    def _build_provider(*, host: str, port: int) -> _InMemoryFlagProvider:
        factory_calls.append((host, port))
        return _InMemoryFlagProvider(values={"reinit": True})

    _install_fake_flagd(monkeypatch, _build_provider)
    before_threads = set(threading.enumerate())
    await feature_flags.initialize_feature_flags()
    _join_new_threads(before_threads)

    # A context of its own: the real shutdown is back before any assertion, so a
    # failing one cannot make the fixture teardown raise and keep the provider.
    with monkeypatch.context() as failing, captured_log_events(feature_flags) as events:
        failing.setattr(of_api, "shutdown", _failing_shutdown)
        await feature_flags.shutdown_feature_flags()

    assert events == [
        {
            "event": "Failed to shut down OpenFeature provider: %s",
            "positional_args": ("RuntimeError",),
            "log_level": "warning",
        }
    ]

    before_reinit = set(threading.enumerate())
    await feature_flags.initialize_feature_flags()
    _join_new_threads(before_reinit)
    assert len(factory_calls) == 2
    assert await feature_flags.is_enabled("reinit") is True
