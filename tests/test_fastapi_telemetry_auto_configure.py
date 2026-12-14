"""FastAPI must not add a second, HTTP-protocol OTLP pipeline next to the app's own.

FastAPI's native telemetry adds an HTTP/protobuf exporter per signal from
``OTEL_EXPORTER_OTLP_ENDPOINT`` when its application starts. The API and the
notifications worker's monitoring app both run it, so each process would send
traces (and the logs and metrics that settings switch off) to the gRPC port a
second time and log export errors for it.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.telemetry import TelemetryConfig
from fastapi.telemetry._runtime import _configure_from_environment
from opentelemetry.exporter.otlp.proto.http import metric_exporter, trace_exporter
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.trace import TracerProvider

from app.core.observability import create_worker_metrics, create_worker_monitoring_app
from app.main import app as api_app

_ENDPOINT = "http://tempo.invalid:4317"
# What docker-compose.prod.yml sets for the notifications worker.
_WORKER_ENVIRONMENT = {
    "OTEL_TRACES_EXPORTER": "none",
    "OTEL_METRICS_EXPORTER": "none",
    "OTEL_LOGS_EXPORTER": "none",
}


def _worker_app() -> FastAPI:
    return create_worker_monitoring_app(
        worker_name="telemetry-contract", metrics=create_worker_metrics("telemetry")
    )


def _spy(monkeypatch: pytest.MonkeyPatch, module: object, name: str) -> list[object]:
    """Record the endpoint of every exporter FastAPI builds from the environment."""
    real: Callable[..., Any] = getattr(module, name)
    endpoints: list[object] = []

    def spy(*args: Any, **kwargs: Any) -> Any:
        endpoints.append(kwargs.get("endpoint"))
        return real(*args, **kwargs)

    monkeypatch.setattr(module, name, spy)
    return endpoints


def _exporters_built(
    monkeypatch: pytest.MonkeyPatch,
    application: FastAPI,
    *,
    environment: dict[str, str] | None = None,
    overrides: TelemetryConfig | None = None,
) -> tuple[list[object], list[object]]:
    """Run FastAPI's startup hook with the application's own telemetry settings.

    ``overrides`` replaces individual settings of the application's configuration.
    """
    for name in (
        "OTEL_SDK_DISABLED",
        "OTEL_TRACES_EXPORTER",
        "OTEL_METRICS_EXPORTER",
        "OTEL_LOGS_EXPORTER",
        "OTEL_EXPORTER_OTLP_PROTOCOL",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", _ENDPOINT)
    for name, value in (environment or {}).items():
        monkeypatch.setenv(name, value)
    spans = _spy(monkeypatch, trace_exporter, "OTLPSpanExporter")
    metrics = _spy(monkeypatch, metric_exporter, "OTLPMetricExporter")
    tracer_provider = TracerProvider()
    meter_provider = MeterProvider()
    # The real application configuration, with private providers so that the
    # process-wide OpenTelemetry globals stay untouched.
    config: TelemetryConfig = {
        **application._telemetry,
        "tracer_provider": tracer_provider,
        "meter_provider": meter_provider,
        "logs": False,
    }
    config.update(overrides or {})
    try:
        _configure_from_environment(config)
    finally:
        tracer_provider.shutdown()
        meter_provider.shutdown()
    return spans, metrics


def test_the_api_leaves_otlp_export_to_its_own_grpc_setup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Even with the native signals switched back on, auto-configuration stays off.
    spans, metrics = _exporters_built(
        monkeypatch, api_app, overrides={"tracing": True, "metrics": True}
    )

    assert api_app._telemetry["auto_configure"] is False
    assert spans == []
    assert metrics == []


def test_negative_control_framework_default_would_add_http_exporters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With auto-configuration on, the same environment builds HTTP exporters."""
    spans, metrics = _exporters_built(
        monkeypatch,
        api_app,
        overrides={"tracing": True, "metrics": True, "auto_configure": True},
    )

    assert spans == [f"{_ENDPOINT}/v1/traces"]
    assert metrics == [f"{_ENDPOINT}/v1/metrics"]


def test_the_worker_monitor_adds_no_exporter_when_the_signals_are_set_to_none(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spans, metrics = _exporters_built(
        monkeypatch, _worker_app(), environment=_WORKER_ENVIRONMENT
    )

    assert spans == []
    assert metrics == []


def test_negative_control_worker_monitor_adds_http_exporters_without_the_variables(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The monitoring app keeps FastAPI's default, so the environment must opt out."""
    worker = _worker_app()

    spans, metrics = _exporters_built(monkeypatch, worker)

    assert worker._telemetry["auto_configure"] is True
    assert spans == [f"{_ENDPOINT}/v1/traces"]
    assert metrics == [f"{_ENDPOINT}/v1/metrics"]
