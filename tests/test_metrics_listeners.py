"""Tests for dedicated Prometheus metrics listeners."""

from __future__ import annotations

import asyncio
import signal
import socket
import sys
from contextlib import contextmanager, suppress
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.telemetry._runtime import _configure_from_environment
from opentelemetry.exporter.otlp.proto.http import metric_exporter, trace_exporter
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.trace import TracerProvider
from prometheus_client import Gauge
from starlette.responses import Response

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator
    from pathlib import Path

_OTEL_ENDPOINT = "http://tempo.invalid:4317"


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def _occupied_loopback_port() -> Iterator[int]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", 0))
        sock.listen(1)
        yield int(sock.getsockname()[1])
    finally:
        sock.close()


def _spy_exporter(
    monkeypatch: pytest.MonkeyPatch, module: object, name: str
) -> list[object]:
    real: Callable[..., Any] = getattr(module, name)
    endpoints: list[object] = []

    def spy(*args: Any, **kwargs: Any) -> Any:
        endpoints.append(kwargs.get("endpoint"))
        return real(*args, **kwargs)

    monkeypatch.setattr(module, name, spy)
    return endpoints


def _patch_lifespan_dependencies(
    monkeypatch: pytest.MonkeyPatch,
    fake_settings: Any,
) -> None:
    from app.auth import security as security_mod
    from app.core import lifespan as lifespan_mod
    from app.core import nats_broker as nats_broker_mod
    from app.core import ratelimit as ratelimit_mod
    from app.core import spicedb as spicedb_mod

    monkeypatch.setattr(lifespan_mod, "settings", fake_settings)
    monkeypatch.setattr(lifespan_mod, "validate_api_smtp_configuration", MagicMock())
    monkeypatch.setattr(lifespan_mod, "_prewarm_jwt_public_key_cache", AsyncMock())
    monkeypatch.setattr(lifespan_mod, "_startup_database_and_di", AsyncMock())
    monkeypatch.setattr(lifespan_mod, "_validate_di_container", AsyncMock())
    monkeypatch.setattr(lifespan_mod, "_verify_database_readiness", AsyncMock())
    monkeypatch.setattr(lifespan_mod, "_handle_schema_and_extensions", AsyncMock())
    monkeypatch.setattr(lifespan_mod, "_LISTENERS_REGISTERED", True)
    monkeypatch.setattr(lifespan_mod, "_startup_background_workers", AsyncMock())
    monkeypatch.setattr(lifespan_mod, "shutdown_observability", MagicMock())
    monkeypatch.setattr(lifespan_mod, "shutdown_cache", AsyncMock())
    monkeypatch.setattr(lifespan_mod, "webpush", SimpleNamespace(cleanup=MagicMock()))
    monkeypatch.setattr(ratelimit_mod, "start_memory_cleanup_task", MagicMock())
    monkeypatch.setattr(ratelimit_mod, "stop_memory_cleanup_task", AsyncMock())
    monkeypatch.setattr(nats_broker_mod, "set_app", MagicMock())
    monkeypatch.setattr(nats_broker_mod, "broker", SimpleNamespace(close=AsyncMock()))
    monkeypatch.setattr(security_mod, "close_hibp_client", AsyncMock())
    monkeypatch.setattr(spicedb_mod, "close_global_spicedb_channel", AsyncMock())


def _patch_outbox_runtime_dependencies(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    fake_settings: Any,
    fake_broker: Any,
) -> None:
    from app.core import config as config_mod
    from app.core import database as database_mod
    from app.core import events as events_mod
    from app.core import nats_broker as nats_broker_mod
    from app.services import event_handlers as event_handlers_mod
    from app.workers import outbox as outbox_mod

    monkeypatch.setenv("OUTBOX_WORKER_RUNTIME_DIR", str(tmp_path))
    monkeypatch.setattr(outbox_mod, "configure_logging", MagicMock())
    monkeypatch.setattr(config_mod, "settings", fake_settings)
    monkeypatch.setattr(database_mod, "init_database", MagicMock())
    monkeypatch.setattr(database_mod, "wait_db", AsyncMock())
    monkeypatch.setattr(events_mod, "register_event_listeners", AsyncMock())
    monkeypatch.setattr(event_handlers_mod, "configure_event_handlers", MagicMock())
    monkeypatch.setattr(nats_broker_mod, "broker", fake_broker)


def _otel_settings(
    *, enable_metrics_endpoint: bool, backend_metrics_port: Any
) -> SimpleNamespace:
    return SimpleNamespace(
        enable_otel=True,
        enable_otel_metrics=False,
        enable_otel_logs=False,
        otel_exporter_otlp_endpoint="",
        otel_exporter_otlp_headers="",
        otel_trace_sampler_ratio=0.5,
        otel_service_name="test-service",
        environment="testing",
        service_version="",
        enable_metrics_endpoint=enable_metrics_endpoint,
        backend_metrics_port=backend_metrics_port,
    )


def test_settings_metrics_listener_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import Settings

    for var in (
        "BACKEND_METRICS_HOST",
        "BACKEND_METRICS_PORT",
        "OUTBOX_WORKER_METRICS_HOST",
        "OUTBOX_WORKER_METRICS_PORT",
    ):
        monkeypatch.delenv(var, raising=False)

    fresh = Settings(_allow_missing=True, _env_file=None)
    assert fresh.backend_metrics_host == "127.0.0.1"
    assert fresh.backend_metrics_port == 0
    assert fresh.outbox_worker_metrics_host == "127.0.0.1"
    assert fresh.outbox_worker_metrics_port == 0


@pytest.mark.asyncio
async def test_create_metrics_app_exposes_registry_samples_and_headers() -> None:
    from app.core import observability

    gauge = Gauge(
        "sample_listener_gauge", "Sample gauge", registry=observability.REGISTRY
    )
    try:
        gauge.set(7.5)

        app = observability.create_metrics_app(title="sample metrics")
        assert app.title == "sample metrics"
        assert app.docs_url is None
        assert app.redoc_url is None
        assert app.openapi_url is None

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            response = await client.get("/metrics")

        assert response.status_code == 200
        assert response.headers["content-type"] == observability.CONTENT_TYPE_LATEST
        assert response.headers["Cache-Control"] == "no-store"
        assert response.headers["Pragma"] == "no-cache"
        assert "sample_listener_gauge 7.5" in response.text
    finally:
        observability.REGISTRY.unregister(gauge)


def test_create_metrics_app_disables_fastapi_telemetry_auto_configure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import observability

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
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", _OTEL_ENDPOINT)

    spans = _spy_exporter(monkeypatch, trace_exporter, "OTLPSpanExporter")
    metrics = _spy_exporter(monkeypatch, metric_exporter, "OTLPMetricExporter")

    metrics_app = observability.create_metrics_app(title="isolated metrics")
    assert metrics_app._telemetry["auto_configure"] is False
    assert metrics_app._telemetry["tracing"] is False
    assert metrics_app._telemetry["metrics"] is False
    assert metrics_app._telemetry["logs"] is False
    assert metrics_app._telemetry["operation_spans"] is False

    tracer_provider = TracerProvider()
    meter_provider = MeterProvider()
    config = {
        **metrics_app._telemetry,
        "tracer_provider": tracer_provider,
        "meter_provider": meter_provider,
        "logs": False,
        "tracing": True,
        "metrics": True,
    }
    try:
        _configure_from_environment(config)
    finally:
        tracer_provider.shutdown()
        meter_provider.shutdown()

    assert spans == []
    assert metrics == []

    worker_app = observability.create_worker_monitoring_app(
        worker_name="existing-default",
        metrics=observability.create_worker_metrics("existing_default"),
    )
    assert worker_app._telemetry["auto_configure"] is True


@pytest.mark.asyncio
async def test_create_metrics_app_awaits_before_scrape_on_each_request() -> None:
    from app.core import observability

    gauge = Gauge(
        "dynamic_scrape_value", "Updated on scrape", registry=observability.REGISTRY
    )
    calls = 0

    async def before_scrape() -> None:
        nonlocal calls
        calls += 1
        gauge.set(calls * 10)

    try:
        app = observability.create_metrics_app(
            title="hooked metrics",
            before_scrape=before_scrape,
        )
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            first = await client.get("/metrics")
            second = await client.get("/metrics")

        assert calls == 2
        assert first.status_code == 200
        assert "dynamic_scrape_value 10.0" in first.text
        assert second.status_code == 200
        assert "dynamic_scrape_value 20.0" in second.text
    finally:
        observability.REGISTRY.unregister(gauge)


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_serves_and_stops_cleanly() -> None:
    from app.core import observability

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/metrics")
    async def metrics_route() -> Response:
        return Response(
            "live_listener_metric 1.0\n", media_type="text/plain; charset=utf-8"
        )

    port = _free_loopback_port()
    stop = await observability.start_worker_monitoring_server(
        app, host="127.0.0.1", port=port
    )
    async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
        try:
            response = await client.get(f"http://127.0.0.1:{port}/metrics")
            assert response.status_code == 200
            assert "live_listener_metric 1.0" in response.text
        finally:
            await stop()

        with pytest.raises((httpx.ConnectError, OSError)):
            await client.get(f"http://127.0.0.1:{port}/metrics")


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_raises_when_port_is_occupied() -> None:
    from app.core import observability

    with _occupied_loopback_port() as port:
        with pytest.raises(RuntimeError, match=rf"127\.0\.0\.1:{port}"):
            await observability.start_worker_monitoring_server(
                FastAPI(), host="127.0.0.1", port=port
            )


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_raises_when_serve_exits_before_starting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import observability

    class FakeServer:
        def __init__(self, _config: object) -> None:
            self.should_exit = False
            self.started = False

        async def serve(self) -> None:
            return None

    monkeypatch.setattr(observability.uvicorn, "Server", FakeServer)
    with pytest.raises(RuntimeError, match=r"127\.0\.0\.1:9123"):
        await observability.start_worker_monitoring_server(
            FastAPI(), host="127.0.0.1", port=9123
        )


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_times_out_after_ten_seconds_and_cancels(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import observability

    sleep_delays: list[float] = []
    created_servers: list[FakeServer] = []
    cancelled_event = asyncio.Event()
    real_create_task = asyncio.create_task
    real_sleep = asyncio.sleep
    created_tasks: list[asyncio.Task[Any]] = []

    class FakeServer:
        def __init__(self, _config: object) -> None:
            self.should_exit = False
            self.started = False
            self.cancelled = False
            created_servers.append(self)

        async def serve(self) -> None:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.cancelled = True
                cancelled_event.set()
                raise

    def tracking_create_task(coro: Any, *args: Any, **kwargs: Any) -> asyncio.Task[Any]:
        task = real_create_task(coro, *args, **kwargs)
        created_tasks.append(task)
        return task

    async def fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)
        await real_sleep(0)

    monkeypatch.setattr(observability.uvicorn, "Server", FakeServer)
    monkeypatch.setattr(observability.asyncio, "sleep", fake_sleep)
    monkeypatch.setattr(observability.asyncio, "create_task", tracking_create_task)

    try:
        with pytest.raises(RuntimeError, match=r"127\.0\.0\.1:9125"):
            await observability.start_worker_monitoring_server(
                FastAPI(), host="127.0.0.1", port=9125
            )
        assert sum(sleep_delays) == pytest.approx(10.0)
        assert len(created_servers) == 1
        assert len(created_tasks) == 1
        if not created_tasks[0].done():
            await asyncio.wait_for(cancelled_event.wait(), timeout=2.0)
        assert created_servers[0].cancelled is True
    finally:
        for task in created_tasks:
            if not task.done():
                task.cancel()
        if created_tasks:
            await asyncio.gather(*created_tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_notifications_worker_receives_sigterm_while_metrics_listener_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.workers import notifications as notifications_mod

    port = _free_loopback_port()
    monkeypatch.setattr(
        notifications_mod.settings, "notifications_worker_metrics_host", "127.0.0.1"
    )
    monkeypatch.setattr(
        notifications_mod.settings, "notifications_worker_metrics_port", port
    )

    ready = asyncio.Event()
    webpush_cleanup = MagicMock()

    async def fake_scheduler_run_forever(_self: Any) -> None:
        ready.set()
        await asyncio.Event().wait()

    async def fake_audit_run_forever(_self: Any) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(
        notifications_mod, "configure_worker_observability", MagicMock()
    )
    monkeypatch.setattr(notifications_mod, "wait_db", AsyncMock())
    monkeypatch.setattr(
        notifications_mod, "webpush", SimpleNamespace(cleanup=webpush_cleanup)
    )
    monkeypatch.setattr(
        notifications_mod.NotificationsScheduler,
        "run_forever",
        fake_scheduler_run_forever,
    )
    monkeypatch.setattr(
        notifications_mod.AuditChainCheck, "run_forever", fake_audit_run_forever
    )

    loop = asyncio.get_running_loop()
    prev_sigint = signal.getsignal(signal.SIGINT)
    prev_sigterm = signal.getsignal(signal.SIGTERM)

    def _sentinel(*_args: object) -> None:
        return None

    signal.signal(signal.SIGTERM, _sentinel)
    worker_task = asyncio.create_task(notifications_mod.run_worker())
    try:
        await asyncio.wait_for(ready.wait(), timeout=5.0)

        # Wait until _wait_for_signals installs the SIGTERM handler before raising it.
        async def _wait_for_sigterm_handler() -> None:
            while signal.getsignal(signal.SIGTERM) is _sentinel:
                await asyncio.sleep(0)

        await asyncio.wait_for(_wait_for_sigterm_handler(), timeout=5.0)
        async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
            response = await client.get(f"http://127.0.0.1:{port}/metrics")
        assert response.status_code == 200

        signal.raise_signal(signal.SIGTERM)
        await asyncio.wait_for(worker_task, timeout=5.0)
    finally:
        if not worker_task.done():
            worker_task.cancel()
        await asyncio.gather(worker_task, return_exceptions=True)
        for sig, prev in (
            (signal.SIGINT, prev_sigint),
            (signal.SIGTERM, prev_sigterm),
        ):
            with suppress(NotImplementedError):
                loop.remove_signal_handler(sig)
            signal.signal(sig, prev)

    webpush_cleanup.assert_called_once_with()
    async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
        with pytest.raises((httpx.ConnectError, OSError)):
            await client.get(f"http://127.0.0.1:{port}/metrics")


@pytest.mark.asyncio
async def test_outbox_worker_receives_sigterm_while_metrics_listener_runs(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from app.workers import outbox as outbox_mod

    port = _free_loopback_port()
    fake_settings = SimpleNamespace(
        outbox_poll_interval_seconds=60.0,
        outbox_batch_size=5,
        outbox_max_retries=3,
        outbox_worker_metrics_host="127.0.0.1",
        outbox_worker_metrics_port=port,
    )
    fake_broker = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())
    _patch_outbox_runtime_dependencies(
        monkeypatch, tmp_path, fake_settings, fake_broker
    )

    ready = asyncio.Event()

    async def fake_run_forever(self: Any) -> None:
        self._is_running = True
        ready.set()
        while self._is_running:
            await self._wakeup_event.wait()

    monkeypatch.setattr(outbox_mod.OutboxWorker, "run_forever", fake_run_forever)

    loop = asyncio.get_running_loop()
    prev_sigint = signal.getsignal(signal.SIGINT)
    prev_sigterm = signal.getsignal(signal.SIGTERM)

    def _sentinel(*_args: object) -> None:
        return None

    signal.signal(signal.SIGTERM, _sentinel)
    main_task = asyncio.create_task(outbox_mod.main())
    try:
        await asyncio.wait_for(ready.wait(), timeout=5.0)

        # Wait until _wait_for_signals installs the SIGTERM handler before raising it.
        async def _wait_for_sigterm_handler() -> None:
            while signal.getsignal(signal.SIGTERM) is _sentinel:
                await asyncio.sleep(0)

        await asyncio.wait_for(_wait_for_sigterm_handler(), timeout=5.0)
        async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
            response = await client.get(f"http://127.0.0.1:{port}/metrics")
        assert response.status_code == 200

        signal.raise_signal(signal.SIGTERM)
        await asyncio.wait_for(main_task, timeout=5.0)
    finally:
        if not main_task.done():
            main_task.cancel()
        await asyncio.gather(main_task, return_exceptions=True)
        for sig, prev in (
            (signal.SIGINT, prev_sigint),
            (signal.SIGTERM, prev_sigterm),
        ):
            with suppress(NotImplementedError):
                loop.remove_signal_handler(sig)
            signal.signal(sig, prev)

    fake_broker.close.assert_awaited_once()
    async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
        with pytest.raises((httpx.ConnectError, OSError)):
            await client.get(f"http://127.0.0.1:{port}/metrics")


@pytest.mark.asyncio
async def test_outbox_main_exposes_metrics_on_dedicated_listener_and_stops_cleanly(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from app.workers import outbox as outbox_mod

    previous_pending = outbox_mod.OUTBOX_PENDING_EVENTS._value.get()
    port = _free_loopback_port()
    fake_settings = SimpleNamespace(
        outbox_poll_interval_seconds=60.0,
        outbox_batch_size=5,
        outbox_max_retries=3,
        outbox_worker_metrics_host="127.0.0.1",
        outbox_worker_metrics_port=port,
    )
    fake_broker = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())
    _patch_outbox_runtime_dependencies(
        monkeypatch, tmp_path, fake_settings, fake_broker
    )

    worker_started = asyncio.Event()
    release_stop = asyncio.Event()

    async def fake_process_batch(_self: Any) -> int:
        outbox_mod.OUTBOX_PENDING_EVENTS.set(142)
        worker_started.set()
        return 0

    async def fake_wait_for_signals(stop_event: asyncio.Event) -> None:
        await release_stop.wait()
        stop_event.set()

    monkeypatch.setattr(outbox_mod.OutboxWorker, "_listen_loop", AsyncMock())
    monkeypatch.setattr(outbox_mod.OutboxWorker, "_push_loop", AsyncMock())
    monkeypatch.setattr(outbox_mod.OutboxWorker, "process_batch", fake_process_batch)
    monkeypatch.setattr(outbox_mod, "_wait_for_signals", fake_wait_for_signals)

    main_task = asyncio.create_task(outbox_mod.main())
    try:
        await asyncio.wait_for(worker_started.wait(), timeout=5.0)
        async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
            response = await client.get(f"http://127.0.0.1:{port}/metrics")
        assert response.status_code == 200
        assert "outbox_pending_events_total 142.0" in response.text
    finally:
        release_stop.set()
        await asyncio.wait_for(main_task, timeout=10.0)
        outbox_mod.OUTBOX_PENDING_EVENTS.set(previous_pending)

    fake_broker.close.assert_awaited_once()
    async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
        with pytest.raises((httpx.ConnectError, OSError)):
            await client.get(f"http://127.0.0.1:{port}/metrics")


@pytest.mark.asyncio
async def test_outbox_main_starts_no_listener_when_port_is_zero(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from app.core import observability
    from app.workers import outbox as outbox_mod

    fake_settings = SimpleNamespace(
        outbox_poll_interval_seconds=60.0,
        outbox_batch_size=5,
        outbox_max_retries=3,
        outbox_worker_metrics_host="127.0.0.1",
        outbox_worker_metrics_port=0,
    )
    fake_broker = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())
    _patch_outbox_runtime_dependencies(
        monkeypatch, tmp_path, fake_settings, fake_broker
    )

    start_server_spy = AsyncMock()
    monkeypatch.setattr(
        observability, "start_worker_monitoring_server", start_server_spy
    )

    async def stop_immediately(stop_event: asyncio.Event) -> None:
        stop_event.set()

    monkeypatch.setattr(outbox_mod.OutboxWorker, "_listen_loop", AsyncMock())
    monkeypatch.setattr(outbox_mod.OutboxWorker, "_push_loop", AsyncMock())
    monkeypatch.setattr(
        outbox_mod.OutboxWorker, "process_batch", AsyncMock(return_value=0)
    )
    monkeypatch.setattr(outbox_mod, "_wait_for_signals", stop_immediately)

    await asyncio.wait_for(outbox_mod.main(), timeout=5.0)

    start_server_spy.assert_not_awaited()
    fake_broker.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_outbox_main_raises_when_port_is_occupied_and_closes_broker(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from app.workers import outbox as outbox_mod

    with _occupied_loopback_port() as port:
        fake_settings = SimpleNamespace(
            outbox_poll_interval_seconds=60.0,
            outbox_batch_size=5,
            outbox_max_retries=3,
            outbox_worker_metrics_host="127.0.0.1",
            outbox_worker_metrics_port=port,
        )
        fake_broker = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())
        _patch_outbox_runtime_dependencies(
            monkeypatch, tmp_path, fake_settings, fake_broker
        )

        async def stop_immediately(stop_event: asyncio.Event) -> None:
            stop_event.set()

        monkeypatch.setattr(outbox_mod.OutboxWorker, "_listen_loop", AsyncMock())
        monkeypatch.setattr(outbox_mod.OutboxWorker, "_push_loop", AsyncMock())
        monkeypatch.setattr(
            outbox_mod.OutboxWorker, "process_batch", AsyncMock(return_value=0)
        )
        monkeypatch.setattr(outbox_mod, "_wait_for_signals", stop_immediately)

        with pytest.raises(RuntimeError, match=rf"127\.0\.0\.1:{port}"):
            await outbox_mod.main()

        fake_broker.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_lifespan_starts_dedicated_metrics_listener_and_keeps_public_404(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import health as health_mod
    from app.core import lifespan as lifespan_mod
    from app.core import metrics as metrics_mod

    port = _free_loopback_port()
    fake_settings = SimpleNamespace(
        environment="testing",
        smtp_host="",
        smtp_port=0,
        enable_metrics_endpoint=False,
        backend_metrics_host="127.0.0.1",
        backend_metrics_port=port,
        metrics_basic_auth_username="",
        metrics_basic_auth_password="",
        metrics_allowlist="",
    )

    class FakePool:
        def size(self) -> int:
            return 10

        def checkedout(self) -> int:
            return 9

        def overflow(self) -> int:
            return 1

    class FakeConn:
        async def execute(self, _stmt: Any) -> None:
            return None

    class FakeConnectCtx:
        async def __aenter__(self) -> FakeConn:
            return FakeConn()

        async def __aexit__(self, *_exc: object) -> bool:
            return False

    fake_engine = SimpleNamespace(
        sync_engine=SimpleNamespace(pool=FakePool()),
        connect=lambda: FakeConnectCtx(),
    )

    _patch_lifespan_dependencies(monkeypatch, fake_settings)
    monkeypatch.setattr(metrics_mod, "settings", fake_settings)
    monkeypatch.setattr(metrics_mod, "engine", fake_engine)

    app = FastAPI(lifespan=lifespan_mod.lifespan)
    metrics_mod.configure_metrics(app)

    try:
        async with lifespan_mod.lifespan(app):
            async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
                dedicated = await client.get(f"http://127.0.0.1:{port}/metrics")
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://test"
            ) as public_client:
                public = await public_client.get("/metrics")

            assert dedicated.status_code == 200
            assert "db_pool_size 10.0" in dedicated.text
            assert "db_pool_checkedout 9.0" in dedicated.text
            assert "db_pool_overflow 1.0" in dedicated.text
            assert public.status_code == 404

        assert not hasattr(app.state, "metrics_listener_stopper")
        async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
            with pytest.raises((httpx.ConnectError, OSError)):
                await client.get(f"http://127.0.0.1:{port}/metrics")
    finally:
        health_mod.reset_shutdown_flag()


@pytest.mark.asyncio
async def test_lifespan_port_in_use_raises_and_runs_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import health as health_mod
    from app.core import lifespan as lifespan_mod

    with _occupied_loopback_port() as port:
        fake_settings = SimpleNamespace(
            environment="testing",
            smtp_host="",
            smtp_port=0,
            enable_metrics_endpoint=False,
            backend_metrics_host="127.0.0.1",
            backend_metrics_port=port,
        )
        _patch_lifespan_dependencies(monkeypatch, fake_settings)
        real_shutdown = lifespan_mod._shutdown_subsystems
        shutdown_spy = AsyncMock(side_effect=real_shutdown)
        monkeypatch.setattr(lifespan_mod, "_shutdown_subsystems", shutdown_spy)

        app = FastAPI(lifespan=lifespan_mod.lifespan)
        try:
            with pytest.raises(RuntimeError, match=rf"127\.0\.0\.1:{port}"):
                async with lifespan_mod.lifespan(app):
                    pass
        finally:
            health_mod.reset_shutdown_flag()

        shutdown_spy.assert_awaited_once_with(app)
        assert not hasattr(app.state, "metrics_listener_stopper")


@pytest.mark.asyncio
async def test_lifespan_starts_no_listener_when_port_is_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import health as health_mod
    from app.core import lifespan as lifespan_mod
    from app.core import observability

    fake_settings = SimpleNamespace(
        environment="testing",
        smtp_host="",
        smtp_port=0,
        enable_metrics_endpoint=False,
        backend_metrics_host="127.0.0.1",
        backend_metrics_port=0,
    )
    _patch_lifespan_dependencies(monkeypatch, fake_settings)
    start_server_spy = AsyncMock()
    monkeypatch.setattr(
        observability, "start_worker_monitoring_server", start_server_spy
    )

    app = FastAPI(lifespan=lifespan_mod.lifespan)
    try:
        async with lifespan_mod.lifespan(app):
            assert not hasattr(app.state, "metrics_listener_stopper")
    finally:
        health_mod.reset_shutdown_flag()

    start_server_spy.assert_not_awaited()


@pytest.mark.parametrize(
    ("enable_metrics_endpoint", "backend_metrics_port", "expected_attached"),
    [
        pytest.param(False, 9102, True, id="dedicated-port-only"),
        pytest.param(False, 0, False, id="both-disabled"),
        pytest.param(True, 0, True, id="public-endpoint-only"),
    ],
)
def test_configure_otel_attaches_prometheus_reader_for_metrics_listener(
    monkeypatch: pytest.MonkeyPatch,
    enable_metrics_endpoint: bool,
    backend_metrics_port: Any,
    expected_attached: bool,
) -> None:
    from app.core import observability

    saved_state = (
        observability._otel_shutdown,
        observability._otel_configured,
        observability._otel_tracer_provider,
        observability._otel_meter_provider,
        observability._otel_logger_provider,
        observability._otel_logging_handler,
        observability._sqlalchemy_instrumented,
    )
    observability._otel_shutdown = False
    observability._otel_configured = False
    observability._otel_tracer_provider = None
    observability._otel_meter_provider = None
    observability._otel_logger_provider = None
    observability._otel_logging_handler = None
    observability._sqlalchemy_instrumented = False

    fake_reader = object()
    prometheus_reader_factory = MagicMock(return_value=fake_reader)
    meter_provider_factory = MagicMock()
    monkeypatch.delenv("OTEL_SDK_DISABLED", raising=False)
    monkeypatch.setitem(
        sys.modules,
        "opentelemetry.exporter.prometheus",
        SimpleNamespace(PrometheusMetricReader=prometheus_reader_factory),
    )
    monkeypatch.setattr(
        observability,
        "settings",
        _otel_settings(
            enable_metrics_endpoint=enable_metrics_endpoint,
            backend_metrics_port=backend_metrics_port,
        ),
    )
    monkeypatch.setattr(observability, "TracerProvider", MagicMock())
    monkeypatch.setattr(observability, "MeterProvider", meter_provider_factory)
    monkeypatch.setattr(observability, "OTLPSpanExporter", MagicMock())
    monkeypatch.setattr(observability, "trace", MagicMock())
    monkeypatch.setattr(observability, "metrics", MagicMock())
    monkeypatch.setattr(observability, "set_global_textmap", MagicMock())
    monkeypatch.setattr(observability, "SQLAlchemyInstrumentor", MagicMock())
    monkeypatch.setattr(observability, "RedisInstrumentor", MagicMock())
    monkeypatch.setattr(observability, "HTTPXClientInstrumentor", MagicMock())

    try:
        observability._configure_otel(MagicMock())
    finally:
        (
            observability._otel_shutdown,
            observability._otel_configured,
            observability._otel_tracer_provider,
            observability._otel_meter_provider,
            observability._otel_logger_provider,
            observability._otel_logging_handler,
            observability._sqlalchemy_instrumented,
        ) = saved_state

    readers = meter_provider_factory.call_args.kwargs["metric_readers"]
    if expected_attached:
        prometheus_reader_factory.assert_called_once_with()
        assert readers == [fake_reader]
    else:
        prometheus_reader_factory.assert_not_called()
        assert readers == []


@pytest.mark.asyncio
async def test_scrape_returns_pool_metrics_during_database_outage_and_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import metrics as metrics_mod
    from app.core import observability
    from app.deps import cache as cache_mod

    class FakePool:
        def size(self) -> int:
            return 10

        def checkedout(self) -> int:
            return 9

        def overflow(self) -> int:
            return 1

    class FakeConn:
        async def execute(self, _stmt: Any) -> None:
            return None

    class FakeConnectCtx:
        async def __aenter__(self) -> FakeConn:
            return FakeConn()

        async def __aexit__(self, *_exc: object) -> bool:
            return False

    def raise_connect_error() -> Any:
        raise OSError("db down")

    fake_client = SimpleNamespace(
        ping=AsyncMock(return_value=True),
        info=AsyncMock(return_value={"used_memory": 12}),
        dbsize=AsyncMock(return_value=4),
    )

    class FakeRedisCache(cache_mod.RedisCache):
        def __init__(self) -> None:
            pass

        async def _get_client(self) -> Any:
            return fake_client

    tracked_gauges = (
        metrics_mod._DB_POOL_SIZE,
        metrics_mod._DB_POOL_CHECKEDOUT,
        metrics_mod._DB_POOL_OVERFLOW,
        metrics_mod._DB_HEALTH,
        metrics_mod._REDIS_HEALTH,
    )
    previous_values = [
        (gauge, gauge._value.get()) for gauge in tracked_gauges if gauge is not None
    ]

    app = observability.create_metrics_app(
        title="backend metrics",
        before_scrape=metrics_mod.refresh_runtime_metrics,
    )
    transport = httpx.ASGITransport(app=app)

    try:
        # Subcase A: DB outage still serves pool metrics and marks db_health=0.
        monkeypatch.setattr(
            metrics_mod,
            "engine",
            SimpleNamespace(
                sync_engine=SimpleNamespace(pool=FakePool()),
                connect=raise_connect_error,
            ),
        )
        monkeypatch.setattr(cache_mod, "get_cache", object)
        if metrics_mod._DB_HEALTH is not None:
            metrics_mod._DB_HEALTH.set(1)

        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            outage = await client.get("/metrics")

        assert outage.status_code == 200
        assert "db_pool_size 10.0" in outage.text
        assert "db_pool_checkedout 9.0" in outage.text
        assert "db_pool_overflow 1.0" in outage.text
        assert "db_health 0.0" in outage.text

        # Subcase B: DB probe timeout uses _SCRAPE_PROBE_TIMEOUT_SECONDS and returns pool metrics.
        expected_timeout = metrics_mod._SCRAPE_PROBE_TIMEOUT_SECONDS
        timeouts: list[float | None] = []

        async def fake_wait_for(awaitable: Any, timeout: float | None = None) -> Any:
            assert timeout == expected_timeout
            timeouts.append(timeout)
            close = getattr(awaitable, "close", None)
            if close is not None:
                close()
            raise TimeoutError("probe timed out")

        monkeypatch.setattr(
            metrics_mod,
            "engine",
            SimpleNamespace(
                sync_engine=SimpleNamespace(pool=FakePool()),
                connect=lambda: FakeConnectCtx(),
            ),
        )
        monkeypatch.setattr(metrics_mod.asyncio, "wait_for", fake_wait_for)
        if metrics_mod._DB_HEALTH is not None:
            metrics_mod._DB_HEALTH.set(1)

        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            db_timeout = await client.get("/metrics")

        assert db_timeout.status_code == 200
        assert "db_pool_size 10.0" in db_timeout.text
        assert "db_pool_checkedout 9.0" in db_timeout.text
        assert "db_pool_overflow 1.0" in db_timeout.text
        assert "db_health 0.0" in db_timeout.text
        assert timeouts == [expected_timeout]

        # Subcase C: Redis probe timeout sets redis_health=0 while serving pool metrics.
        timeouts.clear()
        monkeypatch.setattr(cache_mod, "get_cache", lambda: FakeRedisCache())
        if metrics_mod._REDIS_HEALTH is not None:
            metrics_mod._REDIS_HEALTH.set(1)

        async with httpx.AsyncClient(
            transport=transport, base_url="http://test"
        ) as client:
            redis_timeout = await client.get("/metrics")

        assert redis_timeout.status_code == 200
        assert "redis_health 0.0" in redis_timeout.text
        assert "db_pool_size 10.0" in redis_timeout.text
        assert timeouts == [expected_timeout, expected_timeout]
    finally:
        for gauge, value in previous_values:
            gauge.set(value)


@pytest.mark.asyncio
async def test_create_metrics_app_still_serves_metrics_when_before_scrape_raises() -> (
    None
):
    from app.core import observability

    async def failing_hook() -> None:
        raise RuntimeError("probe failed")

    app = observability.create_metrics_app(
        title="faulty probe",
        before_scrape=failing_hook,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/metrics")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    assert "# " in response.text
