"""Behavioural edge checks for observability configuration and worker monitoring."""

from __future__ import annotations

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
    tracer_providers: list[FakeTracerProvider] = []
    meter_providers: list[FakeMeterProvider] = []

    class FakeTracerProvider:
        def __init__(self, *, resource: object, sampler: object) -> None:
            self.resource = resource
            self.sampler = sampler
            tracer_providers.append(self)

        def add_span_processor(self, processor: object) -> None:
            del processor

    class FakeMeterProvider:
        def __init__(self, *, resource: object, metric_readers: list[object]) -> None:
            self.resource = resource
            self.metric_readers = list(metric_readers)
            meter_providers.append(self)

    class FakeInstrumentor:
        def instrument(self, **_kwargs: object) -> None:
            return None

    monkeypatch.setattr(observability, "_create_otel_resource", lambda: resource)
    monkeypatch.setattr(observability, "TracerProvider", FakeTracerProvider)
    monkeypatch.setattr(observability, "MeterProvider", FakeMeterProvider)
    monkeypatch.setattr(observability, "OTLPSpanExporter", lambda **_kwargs: object())
    monkeypatch.setattr(observability, "BatchSpanProcessor", lambda _exporter: object())
    monkeypatch.setattr(observability, "SQLAlchemyInstrumentor", FakeInstrumentor)
    monkeypatch.setattr(observability, "RedisInstrumentor", FakeInstrumentor)
    monkeypatch.setattr(observability, "HTTPXClientInstrumentor", FakeInstrumentor)
    monkeypatch.setattr(
        observability,
        "trace",
        SimpleNamespace(set_tracer_provider=lambda _provider: None),
    )
    monkeypatch.setattr(
        observability,
        "metrics",
        SimpleNamespace(set_meter_provider=lambda _provider: None),
    )
    monkeypatch.setattr(observability, "set_global_textmap", lambda _propagator: None)

    return SimpleNamespace(
        resource=resource,
        tracer_providers=tracer_providers,
        meter_providers=meter_providers,
    )


def test_metrics_endpoint_reader_requires_explicit_true(
    monkeypatch: pytest.MonkeyPatch,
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

    fake_settings = _base_otel_settings(enable_metrics_endpoint=1)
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
    assert created_readers == []
    assert sdk.meter_providers[0].metric_readers == []
    assert sdk.meter_providers[0].resource is sdk.resource
    assert events == []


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
    observability._otel_logger_provider = FailingProvider()
    observability._otel_logging_handler = handler
    observability._otel_configured = True
    observability._otel_shutdown = False
    monkeypatch.setattr(root, "removeHandler", fail_remove)

    observability.shutdown_observability()

    assert removed_handlers == [handler]
    assert sorted(shut_down) == [
        ("bounded", 1200),
        ("failing", 1200),
    ]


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
async def test_start_worker_monitoring_server_rejects_non_positive_port() -> None:
    with pytest.raises(ValueError, match=r"^port must be a positive integer$"):
        await observability.start_worker_monitoring_server(
            FastAPI(), host="127.0.0.1", port=-1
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
