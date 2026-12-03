"""Feature flag evaluation via OpenFeature + flagd.

MOD-21-09 (audit 2026-03-25 Wave 21): Integrates with the existing flagd
deployment (k8s/flagd/) for gradual rollouts, A/B testing, and kill switches.

Usage:
    from app.core.feature_flags import is_enabled

    if await is_enabled("example-flag", context={"user_id": str(user.id)}):
        ...
"""

from __future__ import annotations

import asyncio
import threading
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal, TypedDict

from app.core.logging import get_logger

if TYPE_CHECKING:
    from openfeature.provider import FeatureProvider

logger = get_logger(__name__)

FEATURE_FLAG_CONFIG_PATH = "k8s/flagd/flags.json"
FEATURE_FLAG_MANAGEMENT: Literal["gitops"] = "gitops"


@dataclass(frozen=True, slots=True)
class _FlagDefinition:
    name: str
    default: bool
    description: str


class FeatureFlagSnapshot(TypedDict):
    """Read-only view of one registered flag and its effective evaluation."""

    name: str
    enabled: bool
    default: bool
    description: str
    provider: str
    evaluation_reason: str
    management: Literal["gitops"]
    config_path: str


# Registered flags, kept in sync with k8s/flagd/flags.json by
# tests/test_feature_flag_architecture_contract.py.  Register a flag only
# together with the call site that evaluates it: a flag nothing reads would
# show up on the admin diagnostics page as a switch that controls nothing.
_FLAG_DEFINITIONS: tuple[_FlagDefinition, ...] = ()

_provider_initialized = False
_provider_lock = threading.Lock()  # RZ-33-29: DCL per RZ-30-01
# OpenFeature's asynchronous set_provider() initializes on an anonymous daemon
# thread. Shutdown could then close the gRPC channel while that thread is still
# in GrpcResolver.connect(), which reactivates the resolver and subscribes to
# the closed channel; gRPC's poll thread then fails during interpreter exit.
# Owning the initializer lets shutdown wait for it before closing the channel.
_provider_thread: threading.Thread | None = None
# One budget covers the initializer (bounded by the flagd deadline, 500 ms by
# default) and the resolver threads that stop once the channel is closed.
_SHUTDOWN_TIMEOUT_SECONDS = 5.0
_RESOLVER_THREAD_ATTRIBUTES = ("monitor_thread", "thread", "timer")


def _initialize_provider(provider: FeatureProvider) -> None:
    """Register ``provider`` and wait for its first flagd connection attempt."""
    try:
        from openfeature import api as of_api

        of_api.set_provider_and_wait(provider)
    except Exception as exc:  # RZ-22-01-JUSTIFIED: external flagd control-plane failure degrades to defaults while the provider reconnects (reviewed TD-27-04)
        logger.warning("flagd provider is not ready: %s", type(exc).__name__)


def _start_provider(provider: FeatureProvider) -> None:
    """Initialize ``provider`` on a thread that shutdown can join.

    The caller holds ``_provider_lock``.
    """
    global _provider_thread
    thread = threading.Thread(
        target=_initialize_provider,
        args=(provider,),
        name="flagd-provider-init",
        daemon=True,
    )
    thread.start()
    _provider_thread = thread


def _join_before(thread: threading.Thread, deadline: float) -> None:
    thread.join(timeout=max(0.0, deadline - time.monotonic()))
    if thread.is_alive():
        logger.warning(
            "Feature flag provider thread outlived shutdown: %s", thread.name
        )


def _resolver_threads(provider: object) -> list[threading.Thread]:
    """Return the live flagd resolver threads, cancelling a pending error timer."""
    resolver = getattr(provider, "resolver", None)
    threads: list[threading.Thread] = []
    for attribute in _RESOLVER_THREAD_ATTRIBUTES:
        thread = getattr(resolver, attribute, None)
        if isinstance(thread, threading.Timer):
            thread.cancel()
        if isinstance(thread, threading.Thread) and thread.is_alive():
            threads.append(thread)
    return threads


def _shutdown_provider() -> None:
    """Close the provider and its channel, then join its background threads."""
    global _provider_thread
    deadline = time.monotonic() + _SHUTDOWN_TIMEOUT_SECONDS
    with _provider_lock:
        initializer, _provider_thread = _provider_thread, None
    if initializer is not None:
        _join_before(initializer, deadline)

    from openfeature import api as of_api

    provider = of_api.get_client().provider
    of_api.shutdown()
    for thread in _resolver_threads(provider):
        _join_before(thread, deadline)


def _ensure_provider() -> None:
    """Lazily initialize the OpenFeature provider on first use."""
    global _provider_initialized
    if _provider_initialized:  # RZ-33-29: fast path — no lock after init
        return
    with _provider_lock:  # RZ-33-29: slow path — double-checked locking
        if _provider_initialized:
            return  # type: ignore[unreachable]  # RZ-33-29: DCL — reachable under concurrent access
        try:
            from openfeature.contrib.provider.flagd import FlagdProvider

            from app.core.config import settings

            host = settings.integrations.flagd_host
            port = settings.integrations.flagd_port

            _start_provider(FlagdProvider(host=host, port=port))
            _provider_initialized = True
            logger.info(
                "OpenFeature flagd provider initialization started",
                host=host,
                port=port,
            )
        except ImportError:
            logger.error(
                "Required OpenFeature flagd provider is unavailable; "
                "feature flags will use call-site defaults"
            )
            _provider_initialized = True  # Don't retry
        except Exception as exc:  # RZ-22-01-JUSTIFIED: external flagd control-plane failure degrades to defaults (reviewed TD-27-04)
            logger.warning(
                "Failed to initialize flagd provider: %s", type(exc).__name__
            )
            _provider_initialized = True  # Don't retry on every call


async def is_enabled(
    flag_name: str,
    *,
    default: bool = False,
    context: dict[str, Any] | None = None,
) -> bool:
    """Evaluate a boolean feature flag.

    Returns the flag value from flagd, or ``default`` if the provider is
    unavailable or the flag is not defined.  This function never raises.
    """
    _ensure_provider()
    try:
        from openfeature import api as of_api
        from openfeature.evaluation_context import EvaluationContext

        client = of_api.get_client()
        eval_ctx = EvaluationContext(attributes=context) if context else None
        result: bool = client.get_boolean_value(flag_name, default, eval_ctx)
        return result
    except ImportError:
        return default
    except Exception as exc:  # RZ-22-01-JUSTIFIED: external flagd evaluation failure degrades to default (reviewed TD-27-04)
        logger.debug("Feature flag evaluation failed for %s: %s", flag_name, exc)
        return default


def is_enabled_sync(
    flag_name: str,
    *,
    default: bool = False,
    context: dict[str, Any] | None = None,
) -> bool:
    """Synchronous variant for non-async code paths (middleware, config)."""
    _ensure_provider()
    try:
        from openfeature import api as of_api
        from openfeature.evaluation_context import EvaluationContext

        client = of_api.get_client()
        eval_ctx = EvaluationContext(attributes=context) if context else None
        result: bool = client.get_boolean_value(flag_name, default, eval_ctx)
        return result
    except ImportError:
        return default
    except Exception as exc:  # RZ-22-01-JUSTIFIED: external flagd evaluation failure degrades to default (reviewed TD-27-04)
        logger.debug("Feature flag evaluation failed for %s: %s", flag_name, exc)
        return default


def _snapshot_from_details(
    definition: _FlagDefinition,
    *,
    enabled: bool,
    provider: str,
    reason: str,
) -> FeatureFlagSnapshot:
    return {
        "name": definition.name,
        "enabled": enabled,
        "default": definition.default,
        "description": definition.description,
        "provider": provider,
        "evaluation_reason": reason,
        "management": FEATURE_FLAG_MANAGEMENT,
        "config_path": FEATURE_FLAG_CONFIG_PATH,
    }


def _unavailable_snapshots() -> list[FeatureFlagSnapshot]:
    return [
        _snapshot_from_details(
            definition,
            enabled=definition.default,
            provider="unavailable",
            reason="ERROR",
        )
        for definition in _FLAG_DEFINITIONS
    ]


def list_feature_flags() -> list[FeatureFlagSnapshot]:
    """Return effective flag values without implying a mutable control plane.

    Flag definitions are owned by the version-controlled flagd ConfigMap.  If
    the provider cannot evaluate an individual flag, that entry explicitly
    reports the registered call-site fallback and ``ERROR`` as its reason.
    """
    _ensure_provider()
    try:
        from openfeature import api as of_api

        provider_metadata = of_api.get_provider_metadata()
        # The SDK exposes this marker on every supported provider metadata
        # object.  Missing metadata is not a healthy control-plane signal, so
        # fail closed instead of treating an unknown provider as authoritative.
        is_default_provider = provider_metadata.is_default_provider
        if is_default_provider:
            logger.warning(
                "Feature flag diagnostics are using the OpenFeature no-op provider"
            )
            return _unavailable_snapshots()
        client = of_api.get_client()
        provider_name = provider_metadata.name
    except Exception as exc:  # RZ-22-01-JUSTIFIED: read-only diagnostics must remain available when the optional flag control plane is down
        logger.warning("Feature flag diagnostics unavailable: %s", type(exc).__name__)
        return _unavailable_snapshots()

    snapshots: list[FeatureFlagSnapshot] = []
    for definition in _FLAG_DEFINITIONS:
        try:
            details = client.get_boolean_details(definition.name, definition.default)
            snapshots.append(
                _snapshot_from_details(
                    definition,
                    enabled=bool(details.value),
                    provider=provider_name,
                    reason=str(details.reason),
                )
            )
        except Exception as exc:  # RZ-22-01-JUSTIFIED: one malformed/unavailable flag must not hide diagnostics for the remaining registry
            logger.debug(
                "Feature flag diagnostics failed for %s: %s", definition.name, exc
            )
            snapshots.append(
                _snapshot_from_details(
                    definition,
                    enabled=definition.default,
                    provider=provider_name,
                    reason="ERROR",
                )
            )
    return snapshots


async def initialize_feature_flags() -> None:
    """Initialize the process-wide OpenFeature provider during app startup."""
    _ensure_provider()


async def shutdown_feature_flags() -> None:
    """Release provider resources and permit clean initialization in a new lifespan.

    Waits (bounded) for an in-flight initialization, closes the provider and its
    gRPC channel, and joins the resolver threads, so no flagd background thread
    is left to race interpreter shutdown. Calling it again is a no-op.
    """
    global _provider_initialized
    try:
        await asyncio.to_thread(_shutdown_provider)
    except Exception as exc:  # RZ-22-01-JUSTIFIED: best-effort shutdown must not prevent the rest of application teardown
        logger.warning(
            "Failed to shut down OpenFeature provider: %s", type(exc).__name__
        )
    finally:
        with _provider_lock:
            _provider_initialized = False
