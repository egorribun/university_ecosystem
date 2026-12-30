"""TDD tests for observability correlation, unified MeterProvider, and worker lifecycle."""

from __future__ import annotations

import asyncio
import builtins
import signal
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest
from fastapi import FastAPI
from opentelemetry.sdk.metrics import MeterProvider
from prometheus_client import CollectorRegistry

from app import worker
from app.core import metrics as metrics_module
from app.core import observability
from app.core.middleware.request_id import request_id_ctx
from tests.helpers.log_events import captured_log_events


def test_be_core_011_get_request_id_falls_back_to_middleware_contextvar() -> None:
    obs_token = observability._request_id_ctx.set(None)
    mw_token = request_id_ctx.set("")
    try:
        assert observability.get_request_id() is None

        request_id_ctx.set("mw-req-123")
        assert observability.get_request_id() == "mw-req-123"

        observability._request_id_ctx.set("obs-req-456")
        assert observability.get_request_id() == "obs-req-456"
    finally:
        observability._request_id_ctx.reset(obs_token)
        request_id_ctx.reset(mw_token)


def test_be_core_011_get_trace_id_falls_back_to_active_otel_span_without_recursion() -> (
    None
):
    valid_span = MagicMock()
    valid_span.get_span_context.return_value = SimpleNamespace(
        is_valid=True,
        trace_id=0x0123456789ABCDEF0123456789ABCDEF,
    )
    invalid_span = MagicMock()
    invalid_span.get_span_context.return_value = SimpleNamespace(is_valid=False)

    trace_token = observability._trace_id_ctx.set(None)
    req_token = observability._request_id_ctx.set(None)
    mw_token = request_id_ctx.set("")
    expected_trace_id = f"{0x0123456789ABCDEF0123456789ABCDEF:032x}"
    try:
        with patch.object(
            observability.trace, "get_current_span", return_value=valid_span
        ):
            assert observability.get_trace_id() == expected_trace_id
            assert observability._resolve_current_trace_id() == expected_trace_id

        with patch.object(
            observability.trace, "get_current_span", return_value=invalid_span
        ):
            assert observability.get_trace_id() is None
            assert observability._resolve_current_trace_id() is None

        observability._trace_id_ctx.set("explicit-trace-id")
        with patch.object(
            observability.trace, "get_current_span", return_value=valid_span
        ):
            assert observability.get_trace_id() == "explicit-trace-id"
            assert observability._resolve_current_trace_id() == expected_trace_id
    finally:
        observability._trace_id_ctx.reset(trace_token)
        observability._request_id_ctx.reset(req_token)
        request_id_ctx.reset(mw_token)


def test_be_core_018_configure_otel_attaches_prometheus_reader_when_enabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    observability.shutdown_observability()
    observability._otel_shutdown = False
    observability._otel_configured = False
    observability._otel_tracer_provider = None
    observability._otel_meter_provider = None
    monkeypatch.setattr(observability, "_sqlalchemy_instrumented", True)

    settings_obj = SimpleNamespace(
        enable_otel=True,
        enable_otel_metrics=False,
        enable_otel_logs=False,
        enable_metrics_endpoint=True,
        backend_metrics_port=0,
        otel_exporter_otlp_endpoint="",
        otel_exporter_otlp_headers="",
        otel_trace_sampler_ratio=1.0,
        otel_service_name="test-service",
        environment="testing",
        service_version="",
    )
    fake_reader = MagicMock(name="prometheus-reader")
    fake_prom_mod = SimpleNamespace(
        PrometheusMetricReader=MagicMock(return_value=fake_reader)
    )
    resource = MagicMock(name="otel-resource")
    try:
        with (
            patch.dict(
                sys.modules, {"opentelemetry.exporter.prometheus": fake_prom_mod}
            ),
            patch.object(observability, "settings", settings_obj),
            patch.object(observability, "_create_otel_resource", return_value=resource),
            patch.object(observability, "TracerProvider", return_value=MagicMock()),
            patch.object(
                observability, "MeterProvider", return_value=MagicMock()
            ) as meter_provider_cls,
            patch.object(observability, "OTLPSpanExporter"),
            patch.object(observability, "BatchSpanProcessor"),
            patch.object(observability, "trace"),
            patch.object(observability, "metrics"),
            patch.object(observability, "set_global_textmap"),
            patch.object(observability, "RedisInstrumentor"),
            patch.object(observability, "HTTPXClientInstrumentor"),
        ):
            observability._configure_otel(MagicMock())

        meter_provider_cls.assert_called_once_with(
            resource=resource, metric_readers=[fake_reader]
        )
    finally:
        observability.shutdown_observability()
        observability._otel_shutdown = False
        observability._otel_configured = False
        observability._otel_tracer_provider = None
        observability._otel_meter_provider = None


def test_be_core_018_configure_otel_handles_missing_prometheus_exporter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    observability.shutdown_observability()
    observability._otel_shutdown = False
    observability._otel_configured = False
    observability._otel_tracer_provider = None
    observability._otel_meter_provider = None
    monkeypatch.setattr(observability, "_sqlalchemy_instrumented", True)

    settings_obj = SimpleNamespace(
        enable_otel=True,
        enable_otel_metrics=False,
        enable_otel_logs=False,
        enable_metrics_endpoint=True,
        backend_metrics_port=0,
        otel_exporter_otlp_endpoint="",
        otel_exporter_otlp_headers="",
        otel_trace_sampler_ratio=1.0,
        otel_service_name="test-service",
        environment="testing",
        service_version="",
    )
    resource = MagicMock(name="otel-resource")
    real_import = builtins.__import__

    def _missing_prometheus_exporter(name: str, *args: object, **kwargs: object):
        if name == "opentelemetry.exporter.prometheus":
            raise ImportError("optional prometheus exporter missing")
        return real_import(name, *args, **kwargs)

    try:
        with (
            patch.object(
                builtins, "__import__", side_effect=_missing_prometheus_exporter
            ),
            patch.object(observability, "settings", settings_obj),
            patch.object(observability, "_create_otel_resource", return_value=resource),
            patch.object(observability, "TracerProvider", return_value=MagicMock()),
            patch.object(
                observability, "MeterProvider", return_value=MagicMock()
            ) as meter_provider_cls,
            patch.object(observability, "OTLPSpanExporter"),
            patch.object(observability, "BatchSpanProcessor"),
            patch.object(observability, "trace"),
            patch.object(observability, "metrics"),
            patch.object(observability, "set_global_textmap"),
            patch.object(observability, "RedisInstrumentor"),
            patch.object(observability, "HTTPXClientInstrumentor"),
        ):
            observability._configure_otel(MagicMock())

        meter_provider_cls.assert_called_once_with(resource=resource, metric_readers=[])
    finally:
        observability.shutdown_observability()
        observability._otel_shutdown = False
        observability._otel_configured = False
        observability._otel_tracer_provider = None
        observability._otel_meter_provider = None


def test_be_core_018_configure_metrics_skips_overriding_existing_sdk_meter_provider(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import settings

    monkeypatch.setattr(settings, "enable_metrics_endpoint", False)
    existing_provider = MeterProvider()
    fake_prom_mod = SimpleNamespace(
        PrometheusMetricReader=MagicMock(return_value=MagicMock())
    )
    app = FastAPI()
    try:
        with (
            patch.dict(
                sys.modules, {"opentelemetry.exporter.prometheus": fake_prom_mod}
            ),
            patch(
                "opentelemetry.metrics.get_meter_provider",
                return_value=existing_provider,
            ),
            patch("opentelemetry.metrics.set_meter_provider") as set_provider,
        ):
            metrics_module.configure_metrics(app)

        set_provider.assert_not_called()
        fake_prom_mod.PrometheusMetricReader.assert_not_called()
        assert app.state._metrics_configured is True
    finally:
        existing_provider.shutdown()


def test_be_core_018_periodic_task_metrics_never_caches_custom_registry() -> None:
    task_name = "custom_registry_isolation_probe"
    metric_key = observability._sanitize_metric_name(task_name)
    observability._periodic_task_metrics.pop(metric_key, None)
    try:
        custom_registry = CollectorRegistry()
        custom_metrics = observability.get_periodic_task_metrics(
            task_name, registry=custom_registry
        )
        assert metric_key not in observability._periodic_task_metrics

        default_registry_metrics = observability.get_periodic_task_metrics(task_name)
        assert default_registry_metrics is not custom_metrics
        assert observability._periodic_task_metrics[metric_key] is (
            default_registry_metrics
        )
        assert (
            observability.get_periodic_task_metrics(task_name)
            is default_registry_metrics
        )
    finally:
        cached = observability._periodic_task_metrics.pop(metric_key, None)
        if cached is not None and observability.REGISTRY is not None:
            for collector in (
                cached.runs_total,
                cached.errors_total,
                cached.deleted_total,
                cached.duration_seconds,
            ):
                if collector in observability.REGISTRY._collector_to_names:
                    observability.REGISTRY.unregister(collector)


def test_be_core_031_unused_logging_configured_global_removed() -> None:
    assert not hasattr(observability, "_logging_configured")


@pytest.mark.asyncio
async def test_be_core_013_014_worker_attaches_dishka_container_and_handles_signals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import nats_broker

    container = MagicMock()
    container.close = AsyncMock()
    monkeypatch.setattr(worker, "create_dishka_container", lambda: container)

    observed_container: list[object] = []
    started = asyncio.Event()
    registered_handlers: dict[signal.Signals, object] = {}
    removed_signals: list[signal.Signals] = []

    async def fake_run_worker() -> None:
        observed_container.append(
            getattr(getattr(nats_broker._app, "state", None), "dishka_container", None)
        )
        started.set()
        await asyncio.sleep(60)

    broker_close = AsyncMock()
    monkeypatch.setattr(worker.broker, "run_worker", fake_run_worker)
    monkeypatch.setattr(worker.broker, "close", broker_close)

    loop = asyncio.get_running_loop()

    def fake_add_signal_handler(sig: signal.Signals, callback: object) -> None:
        registered_handlers[sig] = callback

    def fake_remove_signal_handler(sig: signal.Signals) -> bool:
        removed_signals.append(sig)
        return True

    monkeypatch.setattr(loop, "add_signal_handler", fake_add_signal_handler)
    monkeypatch.setattr(loop, "remove_signal_handler", fake_remove_signal_handler)

    with captured_log_events(worker) as events:
        main_task = asyncio.create_task(worker.main())
        await started.wait()
        assert observed_container == [container]
        assert set(registered_handlers) == {signal.SIGTERM, signal.SIGINT}

        # Invoke the SIGTERM handler and verify graceful shutdown.
        callback = registered_handlers[signal.SIGTERM]
        assert callable(callback)
        callback()
        await main_task

    assert events == [
        {"event": "NATS Task Worker entrypoint initialized.", "log_level": "info"},
        {
            "event": "NATS Task Worker shutdown requested; stopping cleanly.",
            "log_level": "info",
        },
    ]
    assert set(removed_signals) == {signal.SIGTERM, signal.SIGINT}
    assert nats_broker._app is None
    broker_close.assert_awaited_once_with()
    container.close.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_be_core_014_worker_handles_windows_not_implemented_and_external_cancel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import nats_broker

    container = MagicMock()
    container.close = AsyncMock()
    monkeypatch.setattr(worker, "create_dishka_container", lambda: container)

    started = asyncio.Event()

    async def blocking_worker() -> None:
        started.set()
        await asyncio.sleep(60)

    broker_close = AsyncMock()
    monkeypatch.setattr(worker.broker, "run_worker", blocking_worker)
    monkeypatch.setattr(worker.broker, "close", broker_close)

    loop = asyncio.get_running_loop()
    monkeypatch.setattr(
        loop,
        "add_signal_handler",
        MagicMock(side_effect=NotImplementedError("Windows ProactorEventLoop")),
    )

    main_task = asyncio.create_task(worker.main())
    await started.wait()
    main_task.cancel()
    await main_task

    assert nats_broker._app is None
    broker_close.assert_awaited_once_with()
    container.close.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_be_core_014_worker_cancels_pending_task_if_signal_registration_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import nats_broker

    container = MagicMock()
    container.close = AsyncMock()
    monkeypatch.setattr(worker, "create_dishka_container", lambda: container)

    async def blocking_worker() -> None:
        await asyncio.sleep(60)

    broker_close = AsyncMock()
    monkeypatch.setattr(worker.broker, "run_worker", blocking_worker)
    monkeypatch.setattr(worker.broker, "close", broker_close)

    loop = asyncio.get_running_loop()
    monkeypatch.setattr(
        loop,
        "add_signal_handler",
        MagicMock(side_effect=RuntimeError("signal handlers require main thread")),
    )

    with pytest.raises(RuntimeError, match="main thread"):
        await worker.main()

    # The consumer is stopped before the connections it uses are closed.
    assert not [
        task
        for task in asyncio.all_tasks()
        if task.get_coro().__name__ == "blocking_worker" and not task.done()
    ]
    assert nats_broker._app is None
    broker_close.assert_awaited_once_with()
    container.close.assert_awaited_once_with()


def test_both_stop_signals_are_registered_with_the_shutdown_callback() -> None:
    loop = MagicMock()
    stop = MagicMock()

    installed = worker._install_signal_handlers(loop, stop)

    assert installed == [signal.SIGTERM, signal.SIGINT]
    assert loop.add_signal_handler.call_args_list == [
        call(signal.SIGTERM, stop),
        call(signal.SIGINT, stop),
    ]
