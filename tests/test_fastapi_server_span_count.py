"""One request yields one server span: FastAPIInstrumentor is the only source.

FastAPI 0.142 ships native tracing and metrics middleware. The application keeps
``FastAPIInstrumentor`` for request spans, so the native middleware must not add a
second server span for the same request.
"""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind

from app.main import app as api_app


@pytest.fixture
def telemetry() -> Iterator[tuple[TracerProvider, InMemorySpanExporter]]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    yield provider, exporter
    provider.shutdown()


def _server_spans(
    provider: TracerProvider,
    exporter: InMemorySpanExporter,
    config: dict[str, Any],
    *,
    instrument: bool,
) -> list[ReadableSpan]:
    application = FastAPI(telemetry={**config, "tracer_provider": provider})

    @application.get("/ping")
    def ping() -> dict[str, bool]:
        return {"ok": True}

    if instrument:
        FastAPIInstrumentor.instrument_app(application, tracer_provider=provider)
    try:
        with TestClient(application) as client:
            assert client.get("/ping").status_code == 200
    finally:
        if instrument:
            FastAPIInstrumentor.uninstrument_app(application)
    return [
        span for span in exporter.get_finished_spans() if span.kind is SpanKind.SERVER
    ]


def test_the_applications_telemetry_config_leaves_one_server_span(
    telemetry: tuple[TracerProvider, InMemorySpanExporter],
) -> None:
    provider, exporter = telemetry

    spans = _server_spans(provider, exporter, api_app._telemetry, instrument=True)

    assert [span.name for span in spans] == ["GET /ping"]


def test_fastapi_defaults_still_leave_one_server_span_next_to_the_instrumentor(
    telemetry: tuple[TracerProvider, InMemorySpanExporter],
) -> None:
    """FastAPI detects the instrumentor's middleware; pin that behaviour."""
    provider, exporter = telemetry

    spans = _server_spans(
        provider, exporter, {"auto_configure": False}, instrument=True
    )

    assert len(spans) == 1


def test_native_tracing_alone_would_emit_a_server_span(
    telemetry: tuple[TracerProvider, InMemorySpanExporter],
) -> None:
    """Control: without the instrumentor FastAPI's own middleware is a source."""
    provider, exporter = telemetry

    spans = _server_spans(
        provider, exporter, {"auto_configure": False}, instrument=False
    )

    assert len(spans) == 1


def test_the_applications_config_turns_the_native_middleware_off(
    telemetry: tuple[TracerProvider, InMemorySpanExporter],
) -> None:
    provider, exporter = telemetry

    spans = _server_spans(provider, exporter, api_app._telemetry, instrument=False)

    assert spans == []
    assert api_app._native_telemetry.enabled() is False
    assert {
        key: api_app._telemetry[key]
        for key in ("tracing", "metrics", "logs", "operation_spans", "auto_configure")
    } == dict.fromkeys(
        ("tracing", "metrics", "logs", "operation_spans", "auto_configure"), False
    )
