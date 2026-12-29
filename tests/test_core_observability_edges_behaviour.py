"""Behavioural edge checks for observability configuration and worker monitoring."""

from __future__ import annotations

import asyncio
import logging
import sys
import threading
from collections.abc import Iterator
from types import ModuleType, SimpleNamespace

import pytest
import uvicorn
from fastapi import FastAPI

from app.core import observability
from app.core.middleware.request_id import request_id_ctx
from tests.helpers.log_events import captured_log_events


@pytest.fixture(autouse=True)
def _isolate_observability_state(
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[None]:
    prev_configured = observability._otel_configured
    prev_shutdown = observability._otel_shutdown
    prev_sqlalchemy = observability._sqlalchemy_instrumented
    prev_tracer = observability._otel_tracer_provider
    prev_meter = observability._otel_meter_provider
    prev_logger = observability._otel_logger_provider
    prev_handler = observability._otel_logging_handler
    req_token = observability._request_id_ctx.set(None)
    trace_token = observability._trace_id_ctx.set(None)
    mw_req_token = request_id_ctx.set("")
    monkeypatch.delenv("OTEL_SDK_DISABLED", raising=False)
    observability._otel_configured = False
    observability._otel_shutdown = False
    observability._sqlalchemy_instrumented = False
    observability._otel_tracer_provider = None
    observability._otel_meter_provider = None
    observability._otel_logger_provider = None
    observability._otel_logging_handler = None
    try:
        yield
    finally:
        observability._otel_configured = prev_configured
        observability._otel_shutdown = prev_shutdown
        observability._sqlalchemy_instrumented = prev_sqlalchemy
        observability._otel_tracer_provider = prev_tracer
        observability._otel_meter_provider = prev_meter
        observability._otel_logger_provider = prev_logger
        observability._otel_logging_handler = prev_handler
        observability._request_id_ctx.reset(req_token)
        observability._trace_id_ctx.reset(trace_token)
        request_id_ctx.reset(mw_req_token)


def _base_otel_settings(**extra: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "log_level": "INFO",
        "environment": "testing",
        "enable_otel": True,
        "enable_otel_metrics": False,
        "enable_otel_logs": False,
        "otel_exporter_otlp_endpoint": "",
        "otel_exporter_otlp_headers": "",
        "otel_trace_sampler_ratio": 0.5,
        "otel_service_name": "campus-api",
        "service_version": "1.0.0",
        "sentry_dsn": "",
        "sentry_environment": "testing",
        "sentry_traces_sample_rate": 0.1,
        "sentry_profiles_sample_rate": 0.0,
    }
    values.update(extra)
    return SimpleNamespace(**values)


def _install_otel_boundaries(
    monkeypatch: pytest.MonkeyPatch,
) -> SimpleNamespace:
    resource = object()
    batch_processor = object()
    tracer_providers: list[FakeTracerProvider] = []
    meter_providers: list[FakeMeterProvider] = []
    sqlalchemy_calls: list[dict[str, object]] = []
    redis_calls: list[dict[str, object]] = []
    httpx_calls: list[dict[str, object]] = []
    set_tracers: list[object] = []
    set_meters: list[object] = []
    textmaps: list[object] = []
    span_exporter_calls: list[dict[str, object]] = []

    class FakeTracerProvider:
        def __init__(self, *, resource: object, sampler: object) -> None:
            self.resource = resource
            self.sampler = sampler
            self.span_processors: list[object] = []
            tracer_providers.append(self)

        def add_span_processor(self, processor: object) -> None:
            self.span_processors.append(processor)

    class FakeMeterProvider:
        def __init__(self, *, resource: object, metric_readers: list[object]) -> None:
            self.resource = resource
            self.metric_readers = list(metric_readers)
            meter_providers.append(self)

    class FakeSQLAlchemyInstrumentor:
        def instrument(self, **kwargs: object) -> None:
            sqlalchemy_calls.append(kwargs)

    class FakeRedisInstrumentor:
        def instrument(self, **kwargs: object) -> None:
            redis_calls.append(kwargs)

    class FakeHTTPXClientInstrumentor:
        def instrument(self, **kwargs: object) -> None:
            httpx_calls.append(kwargs)

    def make_span_exporter(**kwargs: object) -> object:
        span_exporter_calls.append(kwargs)
        return object()

    monkeypatch.setattr(observability, "_create_otel_resource", lambda: resource)
    monkeypatch.setattr(observability, "TracerProvider", FakeTracerProvider)
    monkeypatch.setattr(observability, "MeterProvider", FakeMeterProvider)
    monkeypatch.setattr(observability, "OTLPSpanExporter", make_span_exporter)
    monkeypatch.setattr(
        observability, "BatchSpanProcessor", lambda _exporter: batch_processor
    )
    monkeypatch.setattr(
        observability, "SQLAlchemyInstrumentor", FakeSQLAlchemyInstrumentor
    )
    monkeypatch.setattr(observability, "RedisInstrumentor", FakeRedisInstrumentor)
    monkeypatch.setattr(
        observability, "HTTPXClientInstrumentor", FakeHTTPXClientInstrumentor
    )
    monkeypatch.setattr(
        observability,
        "trace",
        SimpleNamespace(set_tracer_provider=set_tracers.append),
    )
    monkeypatch.setattr(
        observability,
        "metrics",
        SimpleNamespace(set_meter_provider=set_meters.append),
    )
    monkeypatch.setattr(observability, "set_global_textmap", textmaps.append)

    return SimpleNamespace(
        resource=resource,
        batch_processor=batch_processor,
        tracer_providers=tracer_providers,
        meter_providers=meter_providers,
        sqlalchemy_calls=sqlalchemy_calls,
        redis_calls=redis_calls,
        httpx_calls=httpx_calls,
        set_tracers=set_tracers,
        set_meters=set_meters,
        textmaps=textmaps,
        span_exporter_calls=span_exporter_calls,
    )


@pytest.mark.parametrize(
    ("flag_present", "flag_value", "expect_reader"),
    [
        pytest.param(False, None, False, id="missing-defaults-disabled"),
        pytest.param(True, False, False, id="explicit-false"),
        pytest.param(True, 1, False, id="truthy-non-bool-ignored"),
        pytest.param(True, True, True, id="explicit-true"),
    ],
)
def test_metrics_endpoint_reader_requires_explicit_true(
    monkeypatch: pytest.MonkeyPatch,
    flag_present: bool,
    flag_value: object,
    expect_reader: bool,
) -> None:
    created_readers: list[object] = []

    class FakePrometheusMetricReader:
        def __init__(self) -> None:
            created_readers.append(self)

    fake_prom_module = ModuleType("opentelemetry.exporter.prometheus")
    fake_prom_module.__dict__["PrometheusMetricReader"] = FakePrometheusMetricReader
    monkeypatch.setitem(
        sys.modules, "opentelemetry.exporter.prometheus", fake_prom_module
    )

    if flag_present:
        fake_settings = _base_otel_settings(enable_metrics_endpoint=flag_value)
    else:
        fake_settings = _base_otel_settings()
    monkeypatch.setattr(observability, "settings", fake_settings)
    sdk = _install_otel_boundaries(monkeypatch)
    monkeypatch.setattr(
        observability, "_configure_structured_logging", lambda **_kwargs: None
    )

    with captured_log_events(observability, name="_logger") as events:
        observability.configure_worker_observability(
            engine=SimpleNamespace(sync_engine=object())
        )

    assert len(sdk.tracer_providers) == 1
    assert len(sdk.meter_providers) == 1
    assert len(created_readers) == (1 if expect_reader else 0)
    assert sdk.meter_providers[0].metric_readers == created_readers
    assert sdk.meter_providers[0].resource is sdk.resource
    assert events == []


def test_missing_prometheus_exporter_is_logged_and_tracing_still_starts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        observability,
        "settings",
        _base_otel_settings(enable_metrics_endpoint=True),
    )
    monkeypatch.setitem(sys.modules, "opentelemetry.exporter.prometheus", None)
    sdk = _install_otel_boundaries(monkeypatch)
    monkeypatch.setattr(
        observability, "_configure_structured_logging", lambda **_kwargs: None
    )

    with captured_log_events(observability, name="_logger") as events:
        observability.configure_worker_observability(
            engine=SimpleNamespace(sync_engine=object())
        )

    assert sdk.set_tracers == sdk.tracer_providers
    assert len(sdk.tracer_providers) == 1
    assert sdk.meter_providers[0].metric_readers == []
    assert events == [
        {
            "event": (
                "opentelemetry-exporter-prometheus not installed; "
                "skipping PrometheusMetricReader in unified OTEL MeterProvider"
            ),
            "log_level": "debug",
        }
    ]


def test_configure_observability_wires_engine_and_tracer_provider(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_settings = _base_otel_settings(sentry_dsn="https://sentry.invalid/project")
    monkeypatch.setattr(observability, "settings", fake_settings)
    sdk = _install_otel_boundaries(monkeypatch)

    logging_calls: list[dict[str, object]] = []
    monkeypatch.setattr(
        observability,
        "_configure_structured_logging",
        lambda **kwargs: logging_calls.append(kwargs),
    )

    sentry_init_calls: list[dict[str, object]] = []
    sentry_processor = object()

    class FakeFastApiIntegration:
        pass

    class FakeLoggingIntegration:
        def __init__(self, *, level: int, event_level: int) -> None:
            self.level = level
            self.event_level = event_level

    monkeypatch.setattr(
        observability,
        "sentry_init",
        lambda **kwargs: sentry_init_calls.append(kwargs),
    )
    monkeypatch.setattr(observability, "FastApiIntegration", FakeFastApiIntegration)
    monkeypatch.setattr(observability, "LoggingIntegration", FakeLoggingIntegration)
    monkeypatch.setattr(observability, "SentrySpanProcessor", lambda: sentry_processor)

    fastapi_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []

    def record_fastapi_instrument(*args: object, **kwargs: object) -> None:
        fastapi_calls.append((args, kwargs))

    monkeypatch.setattr(
        observability.FastAPIInstrumentor,
        "instrument_app",
        record_fastapi_instrument,
    )

    app = FastAPI()
    engine = SimpleNamespace(sync_engine=object())

    observability.configure_observability(app, engine=engine)
    observability.configure_observability(app, engine=engine)

    assert logging_calls == [{"level": logging.INFO, "json_output": False}]
    assert sdk.span_exporter_calls == [{"timeout": 0.75}]
    assert sdk.sqlalchemy_calls == [
        {
            "engine": engine.sync_engine,
            "tracer_provider": sdk.tracer_providers[0],
            "enable_metrics": False,
            "meter_provider": None,
            "enable_commenter": True,
            "commenter_options": {"opentelemetry_values": True},
        }
    ]
    assert len(sentry_init_calls) == 1
    assert sdk.tracer_providers[0].span_processors == [
        sdk.batch_processor,
        sentry_processor,
    ]
    assert sdk.redis_calls == [{"tracer_provider": sdk.tracer_providers[0]}]
    assert sdk.httpx_calls == [{"tracer_provider": sdk.tracer_providers[0]}]
    assert fastapi_calls == [
        (
            (app,),
            {
                "tracer_provider": sdk.tracer_providers[0],
                "meter_provider": sdk.meter_providers[0],
            },
        )
    ]
    assert app.state.otel_instrumented is True
    assert app.state.observability_configured is True


def test_configure_observability_skips_fastapi_instrumentation_for_none_marker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_settings = _base_otel_settings()
    monkeypatch.setattr(observability, "settings", fake_settings)
    sdk = _install_otel_boundaries(monkeypatch)
    monkeypatch.setattr(
        observability, "_configure_structured_logging", lambda **_kwargs: None
    )
    fastapi_calls: list[object] = []
    monkeypatch.setattr(
        observability.FastAPIInstrumentor,
        "instrument_app",
        lambda *args, **kwargs: fastapi_calls.append((args, kwargs)),
    )

    app = FastAPI()
    app.state.otel_instrumented = None
    observability.configure_observability(
        app, engine=SimpleNamespace(sync_engine=object())
    )

    assert len(sdk.tracer_providers) == 1
    assert fastapi_calls == []
    assert app.state.otel_instrumented is None
    assert app.state.observability_configured is True


def test_shutdown_stops_every_provider_even_when_one_step_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    lock = threading.Lock()
    shut_down: list[tuple[str, int]] = []
    removed_handlers: list[logging.Handler] = []

    class RecordingProvider:
        def shutdown(self, timeout_millis: int) -> None:
            with lock:
                shut_down.append(("bounded", timeout_millis))

    class ZeroArgumentProvider:
        def shutdown(self) -> None:
            with lock:
                shut_down.append(("zero-argument", 0))

    class FailingProvider:
        def shutdown(self, timeout_millis: int) -> None:
            with lock:
                shut_down.append(("failing", timeout_millis))
            raise RuntimeError("shutdown failed")

    handler = logging.NullHandler()
    root = logging.getLogger()
    real_remove = root.removeHandler

    def fail_remove(target: logging.Handler) -> None:
        if target is not handler:  # the handlers of the test runner itself
            real_remove(target)
            return
        removed_handlers.append(target)
        raise RuntimeError("handler removal failed")

    observability._otel_tracer_provider = RecordingProvider()
    observability._otel_meter_provider = ZeroArgumentProvider()
    observability._otel_logger_provider = FailingProvider()
    observability._otel_logging_handler = handler
    observability._otel_configured = True
    observability._otel_shutdown = False
    monkeypatch.setattr(observability, "settings", _base_otel_settings())
    sdk = _install_otel_boundaries(monkeypatch)
    monkeypatch.setattr(
        observability, "_configure_structured_logging", lambda **_kwargs: None
    )
    monkeypatch.setattr(root, "removeHandler", fail_remove)

    observability.shutdown_observability()

    assert removed_handlers == [handler]
    assert sorted(shut_down) == [
        ("bounded", 1200),
        ("failing", 1200),
        ("zero-argument", 0),
    ]
    # A process that has shut telemetry down does not start it a second time.
    observability.configure_worker_observability(
        engine=SimpleNamespace(sync_engine=object())
    )
    assert sdk.tracer_providers == []


def test_worker_metrics_record_failure_updates_counters_and_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    timestamps = iter([10.0, 20.0, 30.0])
    monkeypatch.setattr(
        observability, "time", SimpleNamespace(time=lambda: next(timestamps))
    )

    metrics = observability.create_worker_metrics("edge_worker")
    metrics.record_success(notifications_created=2)
    metrics.record_failure()

    assert metrics.status == "degraded"
    assert metrics.last_run == 30.0
    assert metrics.last_success == 20.0
    assert metrics.last_failure == 30.0
    assert metrics.registry.get_sample_value("edge_worker_runs_total") == 1.0
    assert metrics.registry.get_sample_value("edge_worker_failures_total") == 1.0
    assert (
        metrics.registry.get_sample_value("edge_worker_notifications_created_total")
        == 2.0
    )
    assert (
        metrics.registry.get_sample_value("edge_worker_last_run_timestamp_seconds")
        == 30.0
    )
    assert (
        metrics.registry.get_sample_value("edge_worker_last_success_timestamp_seconds")
        == 20.0
    )
    assert (
        metrics.registry.get_sample_value("edge_worker_heartbeat_timestamp_seconds")
        == 30.0
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("port", [0, -1])
async def test_start_worker_monitoring_server_rejects_non_positive_port(
    port: int,
) -> None:
    with pytest.raises(ValueError, match=r"^port must be a positive integer$"):
        await observability.start_worker_monitoring_server(
            FastAPI(), host="127.0.0.1", port=port
        )


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_passes_real_config_to_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created: list[RecordingServer] = []

    class RecordingServer:
        def __init__(self, config: uvicorn.Config) -> None:
            self.config = config
            self.should_exit = False
            self.started = True
            self.served = False
            created.append(self)

        async def serve(self) -> None:
            self.served = True

    monkeypatch.setattr(observability.uvicorn, "Server", RecordingServer)
    app = FastAPI()

    stop = await observability.start_worker_monitoring_server(
        app, host="127.0.0.1", port=8123
    )
    await stop()
    await stop()

    assert len(created) == 1
    config = created[0].config
    assert isinstance(config, uvicorn.Config)
    assert config.app is app
    assert config.host == "127.0.0.1"
    assert config.port == 8123
    assert config.loop == "asyncio"
    assert config.access_log is False
    assert config.log_config is None
    assert config.lifespan == "on"
    assert created[0].should_exit is True
    assert created[0].served is True


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_awaits_event_started_flag(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created: list[EventServer] = []

    class EventServer:
        def __init__(self, config: uvicorn.Config) -> None:
            self.config = config
            self.should_exit = False
            self.started = asyncio.Event()
            self.served = False
            created.append(self)

        async def serve(self) -> None:
            self.served = True
            self.started.set()

    monkeypatch.setattr(observability.uvicorn, "Server", EventServer)

    stop = await observability.start_worker_monitoring_server(
        FastAPI(), host="127.0.0.1", port=8124
    )
    await stop()

    assert len(created) == 1
    assert isinstance(created[0].config, uvicorn.Config)
    assert created[0].config.port == 8124
    assert created[0].started.is_set() is True
    assert created[0].should_exit is True
    assert created[0].served is True
