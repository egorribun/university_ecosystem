from __future__ import annotations

import asyncio
import logging
import os
import re
import socket
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable, Mapping
from contextlib import (
    AbstractContextManager,
    asynccontextmanager,
    nullcontext,
    suppress,
)
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, NoReturn, cast

import uvicorn
from fastapi import FastAPI
from opentelemetry import metrics, trace
from opentelemetry._logs import set_logger_provider
from opentelemetry.baggage.propagation import W3CBaggagePropagator
from opentelemetry.exporter.otlp.proto.grpc._log_exporter import OTLPLogExporter
from opentelemetry.exporter.otlp.proto.grpc.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
from opentelemetry.instrumentation.redis import RedisInstrumentor
from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor
from opentelemetry.propagate import set_global_textmap
from opentelemetry.propagators.composite import CompositePropagator
from opentelemetry.sdk._logs import LoggerProvider
from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk.trace.sampling import ParentBased, TraceIdRatioBased
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator
from starlette.responses import JSONResponse, Response

try:
    from prometheus_client import (
        CONTENT_TYPE_LATEST,
        REGISTRY,
        CollectorRegistry,
        Counter,
        Gauge,
        Histogram,
        generate_latest,
    )
except (
    Exception
):  # RZ-22-01-JUSTIFIED: optional dependency — prometheus_client may not be installed
    CONTENT_TYPE_LATEST = "text/plain; version=0.0.4; charset=utf-8"
    CollectorRegistry: Any = None  # type: ignore[no-redef]
    Counter: Any = None  # type: ignore[no-redef]
    Gauge: Any = None  # type: ignore[no-redef]
    Histogram: Any = None  # type: ignore[no-redef]
    REGISTRY: Any = None  # type: ignore[no-redef]

    def _generate_latest_fallback(
        registry: Any = REGISTRY, escaping: str = ""
    ) -> bytes:
        raise RuntimeError("prometheus-client is required for worker metrics")

    generate_latest = _generate_latest_fallback


try:
    from sentry_sdk import init as sentry_init
    from sentry_sdk.integrations.fastapi import FastApiIntegration
    from sentry_sdk.integrations.logging import LoggingIntegration

    try:
        from sentry_sdk.integrations.opentelemetry import (
            SentrySpanProcessor,
        )
    except Exception:  # RZ-22-01-JUSTIFIED: optional dependency — SentrySpanProcessor may not be available
        SentrySpanProcessor: Any = None  # type: ignore[no-redef]
except (
    Exception
):  # RZ-22-01-JUSTIFIED: optional dependency — sentry_sdk may not be installed
    sentry_init: Any = None  # type: ignore[no-redef]
    FastApiIntegration: Any = None  # type: ignore[no-redef]
    LoggingIntegration: Any = None  # type: ignore[no-redef]
    SentrySpanProcessor: Any = None  # type: ignore[no-redef]


from app.core.config import settings
from app.core.middleware.request_id import request_id_ctx
from app.core.otel_logging import RedactingLoggingHandler as LoggingHandler
from app.core.otel_span_privacy import ScrubbingSpanExporter

if TYPE_CHECKING:
    from sentry_sdk._types import Event, Hint
    from sqlalchemy.ext.asyncio import AsyncEngine

_otel_configured = False
_otel_shutdown = False
_sqlalchemy_instrumented = False
_otel_tracer_provider: TracerProvider | None = None
_otel_meter_provider: MeterProvider | None = None
_otel_logger_provider: LoggerProvider | None = None
_otel_logging_handler: LoggingHandler | None = None
_periodic_task_metrics: dict[str, PeriodicTaskMetrics] = {}

# Re-entrant locks to prevent double-init races and nested deadlocks under concurrent startup
_otel_lock = threading.RLock()

_request_id_ctx: ContextVar[str | None] = ContextVar("request_id", default=None)
_trace_id_ctx: ContextVar[str | None] = ContextVar("trace_id", default=None)

_OTEL_SDK_DISABLED_VALUES = frozenset({"1", "true", "yes", "on"})


def _otel_sdk_disabled() -> bool:
    """Return whether the standard OpenTelemetry SDK disable flag is active.

    ``OTEL_SDK_DISABLED`` is a process-level kill switch defined by the
    OpenTelemetry environment-variable specification.  Check it before any
    provider or exporter is constructed so short-lived workers and mutation
    processes do not start SDK threads or fork-sensitive callbacks.
    """

    value = os.getenv("OTEL_SDK_DISABLED")
    return value is not None and value.strip().lower() in _OTEL_SDK_DISABLED_VALUES


def _active_span_trace_id() -> str | None:
    span = trace.get_current_span()
    span_context = span.get_span_context()
    if span_context is not None and span_context.is_valid:
        return f"{span_context.trace_id:032x}"
    return None


def get_request_id() -> str | None:
    return _request_id_ctx.get(None) or (request_id_ctx.get("") or None)


def get_trace_id() -> str | None:
    return _trace_id_ctx.get(None) or _active_span_trace_id()


def _resolve_current_trace_id() -> str | None:
    return _active_span_trace_id() or _trace_id_ctx.get(None) or get_request_id()


from app.core.logging import (  # noqa: E402
    configure_logging as _configure_structured_logging,
)
from app.core.logging import get_logger  # noqa: E402

_logger = get_logger(__name__)


def _resolve_headers(value: str) -> Mapping[str, str]:
    headers: dict[str, str] = {}
    if not value:
        return headers
    parts: Iterable[str] = value.split(",")
    for part in parts:
        if not part.strip():
            continue
        key, _, val = part.partition("=")
        if key and val:
            headers[key.strip()] = val.strip()
    return headers


def _configure_logging() -> None:
    """Delegates logging setup to the central structlog configuration.

    M-001 (audit 2026-03-10): All logging is now unified in app/core/logging.py.
    The custom JSONLogFormatter and CorrelationIdMiddleware previously defined
    here have been removed to eliminate duplicate logic and ensure consistent
    request ID binding via structlog contextvars.
    """
    _configure_structured_logging(
        level=getattr(logging, settings.log_level.upper(), logging.INFO),
        json_output=settings.environment not in {"development", "local", "testing"},
    )


# Request headers that cannot carry a token, a cookie or a client address.
_SENTRY_REQUEST_HEADERS = frozenset(
    {
        "accept",
        "accept-encoding",
        "accept-language",
        "content-length",
        "content-type",
        "host",
        "user-agent",
        "x-request-id",
    }
)


def _without_request_secrets(event: Event, _hint: Hint) -> Event:
    """Drop from an outgoing event what a request may carry a secret in."""
    request = event.get("request")
    if request:
        request.pop("cookies", None)
        request.pop("data", None)
        request.pop("query_string", None)
        headers = request.get("headers")
        if isinstance(headers, dict):
            request["headers"] = {
                name: value
                for name, value in headers.items()
                if name.lower() in _SENTRY_REQUEST_HEADERS
            }
    return event


def _configure_sentry(tracer_provider: TracerProvider | None) -> None:
    if (
        not settings.sentry_dsn
        or sentry_init is None
        or LoggingIntegration is None
        or FastApiIntegration is None
    ):
        return

    from sentry_sdk.integrations.redis import RedisIntegration

    sentry_logging = LoggingIntegration(level=logging.INFO, event_level=logging.ERROR)
    release = (settings.service_version or "").strip() or None
    sentry_init(
        dsn=settings.sentry_dsn,
        environment=settings.sentry_environment or settings.environment,
        traces_sample_rate=settings.sentry_traces_sample_rate,
        profiles_sample_rate=settings.sentry_profiles_sample_rate,
        integrations=[FastApiIntegration(), sentry_logging],
        send_default_pii=False,
        # Frame locals and request bodies hold passwords and tokens.
        include_local_variables=False,
        max_request_body_size="never",
        before_send=_without_request_secrets,
        before_send_transaction=_without_request_secrets,
        # Its spans and breadcrumbs name Redis keys; a WebSocket ticket is in one.
        disabled_integrations=[RedisIntegration],
        release=release,
    )

    if tracer_provider is not None and SentrySpanProcessor is not None:
        tracer_provider.add_span_processor(SentrySpanProcessor())


def _build_otel_resource_attributes() -> dict[str, str]:
    attributes = {
        "service.name": settings.otel_service_name,
        "service.instance.id": socket.gethostname(),
        "deployment.environment": settings.environment,
    }
    version = (settings.service_version or "").strip()
    if version:
        attributes["service.version"] = version
    return attributes


def _create_otel_resource() -> Resource:
    return Resource.create(_build_otel_resource_attributes())


def _shutdown_otel_provider(provider: object | None) -> None:
    if provider is None:
        return
    with suppress(Exception):
        try:
            cast(Any, provider).shutdown(timeout_millis=1200)
        except TypeError:
            cast(Any, provider).shutdown()


def _shutdown_otel_providers_bounded(providers: Iterable[object | None]) -> None:
    threads = [
        threading.Thread(
            target=_shutdown_otel_provider,
            args=(provider,),
            name=f"otel-shutdown-{index}",
            daemon=True,
        )
        for index, provider in enumerate(providers, start=1)
        if provider is not None
    ]
    started_threads: list[threading.Thread] = []
    for thread in threads:
        try:
            thread.start()
        except RuntimeError:
            continue
        started_threads.append(thread)

    # Keep both failed startup and normal process teardown below the public
    # 2.05 s SLA even if an exporter ignores the SDK timeout argument.
    deadline = time.monotonic() + 1.8
    for thread in started_threads:
        remaining = max(0.0, deadline - time.monotonic())
        thread.join(timeout=remaining)
        if thread.is_alive():
            _logger.warning(
                "OpenTelemetry provider shutdown exceeded timeout; continuing without flush"
            )


def _configure_otel(engine: AsyncEngine) -> TracerProvider | None:
    global _otel_configured, _otel_meter_provider, _otel_tracer_provider
    global _otel_logger_provider, _otel_logging_handler, _otel_shutdown
    global _sqlalchemy_instrumented
    if not settings.enable_otel or _otel_sdk_disabled():
        return None
    # The OpenTelemetry Python globals are write-once. Once providers owned by
    # this process have been shut down, constructing replacements would create
    # exporter workers that the rejected global registration cannot own.
    if _otel_shutdown:
        return None
    # Double-checked locking prevents concurrent threads from both
    # passing the first guard and registering providers more than once.
    with _otel_lock:
        if _otel_shutdown:
            return None  # type: ignore[unreachable]
        if _otel_tracer_provider is not None:
            _otel_configured = True
            return _otel_tracer_provider

        tracer_provider: TracerProvider | None = None
        meter_provider: MeterProvider | None = None
        logger_provider: LoggerProvider | None = None
        logging_handler: LoggingHandler | None = None
        try:
            resource = _create_otel_resource()

            sampler = ParentBased(
                TraceIdRatioBased(max(min(settings.otel_trace_sampler_ratio, 1.0), 0.0))
            )
            tracer_provider = TracerProvider(resource=resource, sampler=sampler)

            otlp_headers = _resolve_headers(settings.otel_exporter_otlp_headers)

            # Export calls must finish inside the public 2.05 s process-shutdown
            # budget; otherwise SDK worker threads can outlive logging teardown.
            span_exporter_kwargs: dict[str, Any] = {"timeout": 0.75}
            if settings.otel_exporter_otlp_endpoint:
                span_exporter_kwargs["endpoint"] = settings.otel_exporter_otlp_endpoint
            if otlp_headers:
                span_exporter_kwargs["headers"] = otlp_headers
            span_exporter = ScrubbingSpanExporter(
                OTLPSpanExporter(**span_exporter_kwargs)
            )
            tracer_provider.add_span_processor(BatchSpanProcessor(span_exporter))
            trace.set_tracer_provider(tracer_provider)

            # Propagate both trace context and W3C Baggage across service boundaries
            # (FastAPI → Go gateway → WS-hub). Must be set after the tracer provider.
            set_global_textmap(
                CompositePropagator(
                    [TraceContextTextMapPropagator(), W3CBaggagePropagator()]
                )
            )

            meter_readers: list[Any] = []
            if settings.enable_otel_metrics:
                metric_exporter_kwargs: dict[str, Any] = {"timeout": 0.75}
                if settings.otel_exporter_otlp_endpoint:
                    metric_exporter_kwargs["endpoint"] = (
                        settings.otel_exporter_otlp_endpoint
                    )
                if otlp_headers:
                    metric_exporter_kwargs["headers"] = otlp_headers
                metric_exporter = OTLPMetricExporter(**metric_exporter_kwargs)
                reader = PeriodicExportingMetricReader(metric_exporter)
                meter_readers.append(reader)

            backend_metrics_port = getattr(settings, "backend_metrics_port", 0)
            dedicated_metrics_enabled = (
                isinstance(backend_metrics_port, int)
                and not isinstance(backend_metrics_port, bool)
                and backend_metrics_port > 0
            )
            if (
                getattr(settings, "enable_metrics_endpoint", False) is True
                or dedicated_metrics_enabled
            ):
                try:
                    from opentelemetry.exporter.prometheus import PrometheusMetricReader
                except ImportError:
                    _logger.debug(
                        "opentelemetry-exporter-prometheus not installed; "
                        "skipping PrometheusMetricReader in unified OTEL MeterProvider"
                    )
                else:
                    meter_readers.append(PrometheusMetricReader())

            meter_provider = MeterProvider(
                resource=resource, metric_readers=meter_readers
            )
            metrics.set_meter_provider(meter_provider)

            if settings.enable_otel_logs:
                logger_provider = LoggerProvider(resource=resource)
                log_exporter_kwargs: dict[str, Any] = {"timeout": 0.75}
                if settings.otel_exporter_otlp_endpoint:
                    log_exporter_kwargs["endpoint"] = (
                        settings.otel_exporter_otlp_endpoint
                    )
                if otlp_headers:
                    log_exporter_kwargs["headers"] = otlp_headers
                log_exporter = OTLPLogExporter(**log_exporter_kwargs)
                logger_provider.add_log_record_processor(
                    BatchLogRecordProcessor(log_exporter)
                )
                set_logger_provider(logger_provider)
                logging_handler = LoggingHandler(
                    level=logging.NOTSET, logger_provider=logger_provider
                )
                logging.getLogger().addHandler(logging_handler)

            if not _sqlalchemy_instrumented:
                try:
                    SQLAlchemyInstrumentor().instrument(
                        engine=engine.sync_engine,
                        tracer_provider=tracer_provider,
                        enable_metrics=settings.enable_otel_metrics,
                        meter_provider=meter_provider
                        if settings.enable_otel_metrics
                        else None,
                        enable_commenter=True,
                        commenter_options={"opentelemetry_values": True},
                    )
                    _sqlalchemy_instrumented = True
                except RuntimeError:
                    # Already instrumented or engine incompatible
                    _sqlalchemy_instrumented = True

            # Instrument Redis if not already instrumented
            try:
                RedisInstrumentor().instrument(
                    tracer_provider=tracer_provider,
                )
            except RuntimeError:
                # Already instrumented
                pass

            # Instrument HTTPX if not already instrumented
            try:
                HTTPXClientInstrumentor().instrument(
                    tracer_provider=tracer_provider,
                )
            except RuntimeError:
                # Already instrumented
                pass
        except Exception:  # RZ-22-01-JUSTIFIED: fail-closed OTEL initialization cleanup
            # Provider registration is process-global and write-once. A partial
            # startup is therefore terminal for this process: tear down every
            # locally-created worker immediately and refuse unsafe retries.
            if logging_handler is not None:
                with suppress(Exception):
                    logging.getLogger().removeHandler(logging_handler)
            _shutdown_otel_providers_bounded(
                (logger_provider, meter_provider, tracer_provider)
            )
            _otel_shutdown = True
            _otel_configured = False
            raise

        # Keep ownership of the providers created by this lifecycle even when
        # an in-process global registration is rejected with only a warning;
        # shutdown must terminate local exporter workers, never foreign globals.
        _otel_tracer_provider = tracer_provider
        _otel_meter_provider = meter_provider
        _otel_logger_provider = logger_provider
        _otel_logging_handler = logging_handler
        _otel_configured = True
        return tracer_provider


def configure_observability(app: FastAPI, *, engine: AsyncEngine) -> None:
    """Configure logging and telemetry for API handlers and background tasks."""

    if not getattr(app.state, "observability_configured", False):
        _configure_logging()
        tracer_provider = _configure_otel(engine)
        _configure_sentry(tracer_provider)

        # ``otel_instrumented`` is an explicit boolean lifecycle marker.  Use
        # an identity check so a missing state attribute gets the documented
        # ``False`` default (and cannot be confused with an arbitrary
        # false-y value such as ``None`` supplied by an integration).
        otel_instrumented = getattr(app.state, "otel_instrumented", False)
        if tracer_provider is not None and otel_instrumented is False:
            try:
                FastAPIInstrumentor.instrument_app(
                    app,
                    tracer_provider=tracer_provider,
                    meter_provider=_otel_meter_provider,
                )
            except RuntimeError:
                # Already instrumented
                pass
            app.state.otel_instrumented = True

        app.state.observability_configured = True


def shutdown_observability() -> None:
    global _otel_configured, _otel_logger_provider, _otel_logging_handler
    global _otel_meter_provider, _otel_shutdown, _otel_tracer_provider
    with _otel_lock:
        provider = _otel_tracer_provider
        meter_provider = _otel_meter_provider
        logger_provider = _otel_logger_provider
        owned_lifecycle = any(
            item is not None for item in (provider, meter_provider, logger_provider)
        )

        # Clear ownership before potentially blocking SDK shutdown calls so a
        # concurrent or repeated teardown cannot target the same provider twice.
        _otel_tracer_provider = None
        _otel_meter_provider = None
        _otel_logger_provider = None
        _otel_configured = False
        if owned_lifecycle:
            _otel_shutdown = True

    if _otel_logging_handler is not None:
        with suppress(
            Exception
        ):  # RZ-22-01-JUSTIFIED: safe removal of otel log handler
            logging.getLogger().removeHandler(_otel_logging_handler)
        _otel_logging_handler = None

    # Daemon workers keep shutdown bounded even if an exporter ignores its
    # timeout; no best-effort telemetry flush may keep the process alive.
    _shutdown_otel_providers_bounded((logger_provider, meter_provider, provider))


def _sanitize_metric_name(name: str) -> str:
    normalized = re.sub(r"[^a-zA-Z0-9_]", "_", name).strip("_")
    return normalized or "worker"


@dataclass
class WorkerMetrics:
    """Prometheus-compatible counters for long-running workers."""

    name: str
    registry: CollectorRegistry
    runs_total: Counter
    failures_total: Counter
    notifications_created_total: Counter
    last_run_timestamp: Gauge
    last_success_timestamp: Gauge
    heartbeat_timestamp: Gauge
    _last_run: float | None = None
    _last_success: float | None = None
    _last_failure: float | None = None
    _last_cycle_succeeded: bool = field(
        default=True, init=False, repr=False, compare=False
    )

    def mark_startup(self) -> None:
        now = time.time()
        self.heartbeat_timestamp.set(now)
        self._last_run = now

    def record_success(self, notifications_created: int = 0) -> None:
        self._record_cycle(success=True, notifications_created=notifications_created)

    def record_failure(self) -> None:
        self._record_cycle(success=False, notifications_created=0)

    def _record_cycle(self, *, success: bool, notifications_created: int) -> None:
        now = time.time()
        self.last_run_timestamp.set(now)
        self.heartbeat_timestamp.set(now)
        self._last_run = now
        if notifications_created:
            self.notifications_created_total.inc(notifications_created)
        if success:
            self.runs_total.inc()
            self.last_success_timestamp.set(now)
            self._last_success = now
        else:
            self.failures_total.inc()
            self._last_failure = now
        self._last_cycle_succeeded = success

    @property
    def last_run(self) -> float | None:
        return self._last_run

    @property
    def last_success(self) -> float | None:
        return self._last_success

    @property
    def last_failure(self) -> float | None:
        return self._last_failure

    @property
    def status(self) -> str:
        return "ok" if self._last_cycle_succeeded else "degraded"


def create_worker_metrics(name: str) -> WorkerMetrics:
    if CollectorRegistry is None or Counter is None or Gauge is None:
        raise RuntimeError("prometheus-client is required to create worker metrics")

    metric_name = _sanitize_metric_name(name)
    registry = CollectorRegistry()
    runs = Counter(
        f"{metric_name}_runs_total",
        "Total successful scheduler iterations",
        registry=registry,
    )
    failures = Counter(
        f"{metric_name}_failures_total",
        "Total failed scheduler iterations",
        registry=registry,
    )
    notifications_created = Counter(
        f"{metric_name}_notifications_created_total",
        "Total notifications created by the scheduler",
        registry=registry,
    )
    last_run = Gauge(
        f"{metric_name}_last_run_timestamp_seconds",
        "Timestamp of the last scheduler iteration",
        registry=registry,
    )
    last_success = Gauge(
        f"{metric_name}_last_success_timestamp_seconds",
        "Timestamp of the last successful scheduler iteration",
        registry=registry,
    )
    heartbeat = Gauge(
        f"{metric_name}_heartbeat_timestamp_seconds",
        "Heartbeat timestamp updated on every scheduler iteration",
        registry=registry,
    )

    metrics = WorkerMetrics(
        name=name,
        registry=registry,
        runs_total=runs,
        failures_total=failures,
        notifications_created_total=notifications_created,
        last_run_timestamp=last_run,
        last_success_timestamp=last_success,
        heartbeat_timestamp=heartbeat,
    )
    metrics.mark_startup()
    return metrics


@dataclass(slots=True)
class PeriodicTaskRun:
    metrics: PeriodicTaskMetrics
    _deleted_total: int = 0

    def observe_deleted(self, value: int | Iterable[int | None] | None) -> None:
        total = 0
        if value is None:
            total = 0
        elif isinstance(value, Iterable) and not isinstance(value, str | bytes):
            for item in value:
                total += _coerce_deleted_value(item)
        else:
            total = _coerce_deleted_value(value)
        if total > 0:
            self._deleted_total += total

    @property
    def deleted_total(self) -> int:
        return self._deleted_total


def _coerce_deleted_value(value: Any) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    return number if number > 0 else 0


@dataclass(slots=True)
class PeriodicTaskMetrics:
    name: str
    metric_prefix: str
    runs_total: Counter
    errors_total: Counter
    deleted_total: Counter
    duration_seconds: Histogram

    @asynccontextmanager
    async def track_execution(self) -> AsyncIterator[PeriodicTaskRun]:
        run = PeriodicTaskRun(self)
        start = time.perf_counter()
        try:
            yield run
        except asyncio.CancelledError:
            raise
        except Exception:  # RZ-22-01-JUSTIFIED: re-raise-after-cleanup — records metrics then re-raises
            elapsed = max(time.perf_counter() - start, 0.0)
            self.errors_total.inc()
            self.duration_seconds.observe(elapsed)
            raise
        else:
            elapsed = max(time.perf_counter() - start, 0.0)
            self.runs_total.inc()
            if run.deleted_total > 0:
                self.deleted_total.inc(run.deleted_total)
            self.duration_seconds.observe(elapsed)


def get_periodic_task_metrics(
    name: str, *, registry: CollectorRegistry | None = None
) -> PeriodicTaskMetrics:
    if Counter is None or Histogram is None:
        raise RuntimeError("prometheus-client is required for periodic task metrics")

    metric_key = _sanitize_metric_name(name)
    if registry is None and metric_key in _periodic_task_metrics:
        return _periodic_task_metrics[metric_key]

    target_registry = registry or REGISTRY
    prefix = f"periodic_task_{metric_key}"
    runs = Counter(
        f"{prefix}_runs_total",
        "Total successful executions of the periodic task",
        registry=target_registry,
    )
    errors = Counter(
        f"{prefix}_errors_total",
        "Total exceptions raised by the periodic task",
        registry=target_registry,
    )
    deleted = Counter(
        f"{prefix}_deleted_total",
        "Total database rows deleted by the periodic task",
        registry=target_registry,
    )
    duration = Histogram(
        f"{prefix}_duration_seconds",
        "Runtime of the periodic task execution in seconds",
        buckets=(
            0.01,
            0.05,
            0.1,
            0.5,
            1.0,
            2.5,
            5.0,
            10.0,
            30.0,
            60.0,
            120.0,
        ),
        registry=target_registry,
    )

    metrics = PeriodicTaskMetrics(
        name=name,
        metric_prefix=prefix,
        runs_total=runs,
        errors_total=errors,
        deleted_total=deleted,
        duration_seconds=duration,
    )
    if registry is None:
        _periodic_task_metrics[metric_key] = metrics
    return metrics


def create_worker_monitoring_app(
    *, worker_name: str, metrics: WorkerMetrics
) -> FastAPI:
    """Build a lightweight ASGI app exposing worker metrics and health."""

    app = FastAPI(title=f"{worker_name} worker monitor", docs_url=None, redoc_url=None)

    @app.get("/healthz")
    async def healthz() -> JSONResponse:
        payload = {
            "status": metrics.status,
            "worker": worker_name,
            "last_run": metrics.last_run,
            "last_success": metrics.last_success,
            "last_failure": metrics.last_failure,
        }
        return JSONResponse(payload)

    @app.get("/metrics")
    async def metrics_endpoint() -> Response:
        content = generate_latest(metrics.registry)
        return Response(content, media_type=CONTENT_TYPE_LATEST)

    return app


def create_metrics_app(
    *,
    title: str,
    registry: Any = None,
    before_scrape: Callable[[], Awaitable[None]] | None = None,
) -> FastAPI:
    """Build an isolated ASGI app serving Prometheus metrics only."""

    resolved_registry = registry if registry is not None else REGISTRY
    if resolved_registry is None:
        raise RuntimeError("prometheus-client is required for the metrics listener")

    app = FastAPI(
        title=title,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        telemetry={
            "auto_configure": False,
            "tracing": False,
            "metrics": False,
            "logs": False,
            "operation_spans": False,
        },
    )

    @app.get("/metrics")
    async def metrics_endpoint() -> Response:
        if before_scrape is not None:
            await before_scrape()
        content = generate_latest(resolved_registry)
        return Response(
            content,
            media_type=CONTENT_TYPE_LATEST,
            headers={
                "Cache-Control": "no-store",
                "Pragma": "no-cache",
            },
        )

    return app


def _raise_monitoring_startup_error(
    task: asyncio.Task[BaseException | None], *, host: str, port: int
) -> NoReturn:
    exc: BaseException | None = task.exception()
    if exc is None:
        exc = task.result()
    if exc is not None:
        raise RuntimeError(
            f"Metrics server failed to start on {host}:{port}: {exc}"
        ) from exc
    raise RuntimeError(f"Metrics server on {host}:{port} exited before starting")


def _no_signal_capture() -> AbstractContextManager[None]:
    return nullcontext()


async def start_worker_monitoring_server(
    app: FastAPI, *, host: str, port: int
) -> Callable[[], Awaitable[None]]:
    """Start an embedded Uvicorn server for worker monitoring endpoints."""

    if port <= 0:
        raise ValueError("port must be a positive integer")

    config = uvicorn.Config(
        app,
        host=host,
        port=port,
        loop="asyncio",
        access_log=False,
        log_config=None,
        lifespan="on",
    )
    server = uvicorn.Server(config)
    if hasattr(server, "capture_signals"):
        vars(server)["capture_signals"] = _no_signal_capture

    async def _run_server() -> BaseException | None:
        try:
            await server.serve()
        except SystemExit as exc:
            return exc
        return None

    task: asyncio.Task[BaseException | None] = asyncio.create_task(_run_server())

    # Wait for server to start - handle both old (Event) and new (bool) Uvicorn versions
    started = getattr(server, "started", None)
    if started is not None and hasattr(started, "wait"):
        # Old Uvicorn: started is an asyncio.Event
        wait_task: asyncio.Task[Any] = asyncio.create_task(started.wait())
        wait_set: set[asyncio.Task[Any]] = {wait_task, task}
        _, _ = await asyncio.wait(wait_set, return_when=asyncio.FIRST_COMPLETED)
        if not started.is_set():
            wait_task.cancel()
            with suppress(asyncio.CancelledError):
                await wait_task
            _raise_monitoring_startup_error(task, host=host, port=port)
        await wait_task
    else:
        # New Uvicorn (0.30+): started is a bool, poll until ready
        for _ in range(100):  # 10 second timeout
            if getattr(server, "started", False):
                break
            if task.done():
                _raise_monitoring_startup_error(task, host=host, port=port)
            await asyncio.sleep(0.1)
        else:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
            raise RuntimeError(
                f"Metrics server on {host}:{port} timed out after 10s while starting"
            )

    async def _stop() -> None:
        if not server.should_exit:
            server.should_exit = True
        await task

    return _stop


def configure_worker_observability(
    *, worker_name: str | None = None, engine: AsyncEngine | None = None
) -> None:
    """Configure logging and telemetry for standalone worker processes."""

    _configure_logging()
    if settings.enable_otel and engine is not None:
        # Resource and global tracer provider are registered inside _configure_otel.
        _configure_otel(engine)

    if worker_name:
        _logger.info("Worker %s observability configured", worker_name)
