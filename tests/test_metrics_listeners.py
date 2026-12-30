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
    from collections.abc import Callable, Coroutine, Iterator
    from pathlib import Path

_POOL_LINES = ("db_pool_size 10.0", "db_pool_checkedout 9.0", "db_pool_overflow 1.0")
_FAKE_POOL = SimpleNamespace(size=lambda: 10, checkedout=lambda: 9, overflow=lambda: 1)


class _FakeConnectCtx:
    async def __aenter__(self) -> SimpleNamespace:
        return SimpleNamespace(execute=AsyncMock())

    async def __aexit__(self, *_exc: object) -> bool:
        return False


def _fake_engine(connect: Callable[[], Any] = _FakeConnectCtx) -> SimpleNamespace:
    return SimpleNamespace(
        sync_engine=SimpleNamespace(pool=_FAKE_POOL), connect=connect
    )


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def _occupied_loopback_port() -> Iterator[int]:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        sock.listen(1)
        yield int(sock.getsockname()[1])


async def _get_metrics(app: FastAPI) -> httpx.Response:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.get("/metrics")


async def _assert_port_closed(port: int) -> None:
    async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
        with pytest.raises((httpx.ConnectError, OSError)):
            await client.get(f"http://127.0.0.1:{port}/metrics")


async def _run_until_sigterm(
    coro: Coroutine[Any, Any, None],
    ready: asyncio.Event,
    port: int,
    *,
    expected_text: str | None = None,
) -> None:
    loop = asyncio.get_running_loop()
    prev = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}

    def _sentinel(*_args: object) -> None:
        return None

    signal.signal(signal.SIGTERM, _sentinel)
    task = asyncio.create_task(coro)
    try:
        await asyncio.wait_for(ready.wait(), timeout=5.0)
        # Yield loop turns until _wait_for_signals installs the real handler.
        while signal.getsignal(signal.SIGTERM) is _sentinel:
            await asyncio.sleep(0)
        async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
            response = await client.get(f"http://127.0.0.1:{port}/metrics")
        assert response.status_code == 200
        if expected_text is not None:
            assert expected_text in response.text
        signal.raise_signal(signal.SIGTERM)
        await asyncio.wait_for(task, timeout=5.0)
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        for sig, handler in prev.items():
            with suppress(NotImplementedError):
                loop.remove_signal_handler(sig)
            signal.signal(sig, handler)


def _outbox_settings(port: int) -> SimpleNamespace:
    return SimpleNamespace(
        outbox_poll_interval_seconds=60.0,
        outbox_batch_size=5,
        outbox_max_retries=3,
        outbox_worker_metrics_host="127.0.0.1",
        outbox_worker_metrics_port=port,
    )


def _patch_lifespan_deps(
    monkeypatch: pytest.MonkeyPatch, fake_settings: Any
) -> SimpleNamespace:
    from app.api import health as health_mod
    from app.auth import security as security_mod
    from app.core import database as database_mod
    from app.core import lifespan as lifespan_mod
    from app.core import nats_broker as nats_broker_mod
    from app.core import ratelimit as ratelimit_mod
    from app.core import spicedb as spicedb_mod
    from app.core.ratelimit.strategies import base as ratelimit_base_mod

    spies = SimpleNamespace(
        set_shutdown_flag=MagicMock(),
        dispose_database=AsyncMock(),
        close_shared_clients=AsyncMock(),
        set_app=MagicMock(),
        broker_close=AsyncMock(),
        close_hibp_client=AsyncMock(),
        shutdown_observability=MagicMock(),
        close_global_spicedb_channel=AsyncMock(),
        stop_memory_cleanup_task=AsyncMock(),
        shutdown_cache=AsyncMock(),
        webpush_cleanup=MagicMock(),
    )
    for mod, attr, val in (
        (lifespan_mod, "settings", fake_settings),
        (lifespan_mod, "validate_api_smtp_configuration", MagicMock()),
        (lifespan_mod, "_prewarm_jwt_public_key_cache", AsyncMock()),
        (lifespan_mod, "_startup_database_and_di", AsyncMock()),
        (lifespan_mod, "_validate_di_container", AsyncMock()),
        (lifespan_mod, "_verify_database_readiness", AsyncMock()),
        (lifespan_mod, "_handle_schema_and_extensions", AsyncMock()),
        (lifespan_mod, "_LISTENERS_REGISTERED", True),
        (lifespan_mod, "_startup_background_workers", AsyncMock()),
        (lifespan_mod, "warm_cache", AsyncMock()),
        (lifespan_mod, "shutdown_observability", spies.shutdown_observability),
        (lifespan_mod, "shutdown_cache", spies.shutdown_cache),
        (lifespan_mod, "webpush", SimpleNamespace(cleanup=spies.webpush_cleanup)),
        (health_mod, "set_shutdown_flag", spies.set_shutdown_flag),
        (database_mod, "dispose_database", spies.dispose_database),
        (ratelimit_base_mod, "close_shared_clients", spies.close_shared_clients),
        (ratelimit_mod, "start_memory_cleanup_task", MagicMock()),
        (ratelimit_mod, "stop_memory_cleanup_task", spies.stop_memory_cleanup_task),
        (nats_broker_mod, "set_app", spies.set_app),
        (nats_broker_mod, "broker", SimpleNamespace(close=spies.broker_close)),
        (security_mod, "close_hibp_client", spies.close_hibp_client),
        (
            spicedb_mod,
            "close_global_spicedb_channel",
            spies.close_global_spicedb_channel,
        ),
    ):
        monkeypatch.setattr(mod, attr, val)
    return spies


def _patch_outbox_deps(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, port: int
) -> SimpleNamespace:
    from app.core import config as config_mod
    from app.core import database as database_mod
    from app.core import events as events_mod
    from app.core import nats_broker as nats_broker_mod
    from app.services import event_handlers as event_handlers_mod
    from app.workers import outbox as outbox_mod

    fake_broker = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())
    monkeypatch.setenv("OUTBOX_WORKER_RUNTIME_DIR", str(tmp_path))
    for mod, attr, val in (
        (outbox_mod, "configure_logging", MagicMock()),
        (config_mod, "settings", _outbox_settings(port)),
        (database_mod, "init_database", MagicMock()),
        (database_mod, "wait_db", AsyncMock()),
        (events_mod, "register_event_listeners", AsyncMock()),
        (event_handlers_mod, "configure_event_handlers", MagicMock()),
        (nats_broker_mod, "broker", fake_broker),
    ):
        monkeypatch.setattr(mod, attr, val)
    return fake_broker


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


def test_settings_metrics_listener_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.core.config import Settings

    for var in (
        "BACKEND_METRICS_HOST",
        "BACKEND_METRICS_PORT",
        "OUTBOX_WORKER_METRICS_HOST",
        "OUTBOX_WORKER_METRICS_PORT",
    ):
        monkeypatch.delenv(var, raising=False)
    fresh = Settings(_allow_missing=True, _env_file=None)
    assert (fresh.backend_metrics_host, fresh.backend_metrics_port) == ("127.0.0.1", 0)
    assert (fresh.outbox_worker_metrics_host, fresh.outbox_worker_metrics_port) == (
        "127.0.0.1",
        0,
    )


@pytest.mark.asyncio
async def test_create_metrics_app_exposes_registry_headers_and_hooks() -> None:
    from app.core import observability

    gauge = Gauge("sample_listener_gauge", "Sample", registry=observability.REGISTRY)
    calls = 0

    async def before_scrape() -> None:
        nonlocal calls
        calls += 1
        gauge.set(calls * 10)

    async def failing_hook() -> None:
        raise RuntimeError("probe failed")

    try:
        gauge.set(7.5)
        app = observability.create_metrics_app(title="sample metrics")
        assert (app.title, app.docs_url, app.redoc_url, app.openapi_url) == (
            "sample metrics",
            None,
            None,
            None,
        )
        plain = await _get_metrics(app)
        assert plain.status_code == 200
        assert plain.headers["content-type"] == observability.CONTENT_TYPE_LATEST
        assert (plain.headers["Cache-Control"], plain.headers["Pragma"]) == (
            "no-store",
            "no-cache",
        )
        assert "sample_listener_gauge 7.5" in plain.text

        hooked = observability.create_metrics_app(
            title="hooked metrics", before_scrape=before_scrape
        )
        first, second = await _get_metrics(hooked), await _get_metrics(hooked)
        assert calls == 2
        assert first.status_code == 200 and "sample_listener_gauge 10.0" in first.text
        assert second.status_code == 200 and "sample_listener_gauge 20.0" in second.text

        faulty = observability.create_metrics_app(
            title="faulty probe", before_scrape=failing_hook
        )
        degraded = await _get_metrics(faulty)
        assert degraded.status_code == 200
        assert degraded.headers["content-type"].startswith("text/plain")
        assert "sample_listener_gauge 20.0" in degraded.text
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
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://tempo.invalid:4317")
    spans = _spy_exporter(monkeypatch, trace_exporter, "OTLPSpanExporter")
    metrics = _spy_exporter(monkeypatch, metric_exporter, "OTLPMetricExporter")

    metrics_app = observability.create_metrics_app(title="isolated metrics")
    flags = ("auto_configure", "tracing", "metrics", "logs", "operation_spans")
    assert all(metrics_app._telemetry[k] is False for k in flags)

    tracer_provider, meter_provider = TracerProvider(), MeterProvider()
    try:
        _configure_from_environment(
            {
                **metrics_app._telemetry,
                "tracer_provider": tracer_provider,
                "meter_provider": meter_provider,
                "logs": False,
                "tracing": True,
                "metrics": True,
            }
        )
    finally:
        tracer_provider.shutdown()
        meter_provider.shutdown()

    assert spans == [] and metrics == []
    worker_app = observability.create_worker_monitoring_app(
        worker_name="existing-default",
        metrics=observability.create_worker_metrics("existing_default"),
    )
    assert worker_app._telemetry["auto_configure"] is True


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_serves_stops_and_rejects_occupied_port() -> (
    None
):
    from app.core import observability

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/metrics")
    async def metrics_route() -> Response:
        return Response("live_listener_metric 1.0\n", media_type="text/plain")

    port = _free_loopback_port()
    stop = await observability.start_worker_monitoring_server(
        app, host="127.0.0.1", port=port
    )
    try:
        async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
            response = await client.get(f"http://127.0.0.1:{port}/metrics")
        assert response.status_code == 200
        assert "live_listener_metric 1.0" in response.text
    finally:
        await stop()
    await _assert_port_closed(port)

    with _occupied_loopback_port() as occupied:
        with pytest.raises(RuntimeError, match=rf"127\.0\.0\.1:{occupied}"):
            await observability.start_worker_monitoring_server(
                FastAPI(), host="127.0.0.1", port=occupied
            )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure", "expected"),
    [
        pytest.param(OSError("boom"), "boom", id="early-exception"),
        pytest.param(None, "exited before starting", id="early-exit"),
    ],
)
async def test_start_worker_monitoring_server_reports_early_exception_and_exit(
    monkeypatch: pytest.MonkeyPatch,
    failure: Exception | None,
    expected: str,
) -> None:
    from app.core import observability

    real_sleep = asyncio.sleep

    class FakeServer:
        def __init__(self, _config: object) -> None:
            self.started = False
            self.should_exit = False

        async def serve(self) -> None:
            if failure is not None:
                raise failure

    async def yield_once(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(observability.uvicorn, "Server", FakeServer)
    monkeypatch.setattr(observability.asyncio, "sleep", yield_once)
    with pytest.raises(RuntimeError, match=rf"127\.0\.0\.1:9123.*{expected}"):
        await observability.start_worker_monitoring_server(
            FastAPI(), host="127.0.0.1", port=9123
        )


@pytest.mark.asyncio
async def test_notifications_worker_receives_sigterm_while_metrics_listener_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.workers import notifications as notifications_mod

    port = _free_loopback_port()
    ready = asyncio.Event()
    cleanup = MagicMock()

    async def fake_scheduler(_self: Any) -> None:
        ready.set()
        await asyncio.Event().wait()

    async def fake_audit(_self: Any) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(
        notifications_mod.settings, "notifications_worker_metrics_host", "127.0.0.1"
    )
    monkeypatch.setattr(
        notifications_mod.settings, "notifications_worker_metrics_port", port
    )
    monkeypatch.setattr(
        notifications_mod, "configure_worker_observability", MagicMock()
    )
    monkeypatch.setattr(notifications_mod, "wait_db", AsyncMock())
    monkeypatch.setattr(notifications_mod, "webpush", SimpleNamespace(cleanup=cleanup))
    monkeypatch.setattr(
        notifications_mod.NotificationsScheduler, "run_forever", fake_scheduler
    )
    monkeypatch.setattr(notifications_mod.AuditChainCheck, "run_forever", fake_audit)

    await _run_until_sigterm(notifications_mod.run_worker(), ready, port)
    cleanup.assert_called_once_with()
    await _assert_port_closed(port)


@pytest.mark.asyncio
async def test_outbox_worker_metrics_listener_lifecycle_and_sigterm(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from app.workers import outbox as outbox_mod

    previous_pending = outbox_mod.OUTBOX_PENDING_EVENTS._value.get()
    port = _free_loopback_port()
    fake_broker = _patch_outbox_deps(monkeypatch, tmp_path, port)
    ready = asyncio.Event()

    async def fake_run_forever(self: Any) -> None:
        self._is_running = True
        outbox_mod.OUTBOX_PENDING_EVENTS.set(142)
        ready.set()
        while self._is_running:
            await self._wakeup_event.wait()

    monkeypatch.setattr(outbox_mod.OutboxWorker, "run_forever", fake_run_forever)
    try:
        await _run_until_sigterm(
            outbox_mod.main(),
            ready,
            port,
            expected_text="outbox_pending_events_total 142.0",
        )
    finally:
        outbox_mod.OUTBOX_PENDING_EVENTS.set(previous_pending)
    fake_broker.close.assert_awaited_once()
    await _assert_port_closed(port)


@pytest.mark.asyncio
async def test_outbox_main_raises_when_port_is_occupied_and_closes_broker(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from app.workers import outbox as outbox_mod

    with _occupied_loopback_port() as port:
        fake_broker = _patch_outbox_deps(monkeypatch, tmp_path, port)
        with pytest.raises(RuntimeError, match=rf"127\.0\.0\.1:{port}"):
            await outbox_mod.main()
        fake_broker.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_outbox_main_with_port_zero_runs_without_listener(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from app.core import observability
    from app.workers import outbox as outbox_mod

    fake_broker = _patch_outbox_deps(monkeypatch, tmp_path, 0)
    start_server = AsyncMock()

    async def idle_run_forever(self: Any) -> None:
        if self._stop_requested:
            return
        self._is_running = True
        while self._is_running:
            await self._wakeup_event.wait()

    async def stop_now(stop_event: asyncio.Event) -> None:
        stop_event.set()

    monkeypatch.setattr(observability, "start_worker_monitoring_server", start_server)
    monkeypatch.setattr(outbox_mod.OutboxWorker, "run_forever", idle_run_forever)
    monkeypatch.setattr(outbox_mod, "_wait_for_signals", stop_now)

    await asyncio.wait_for(outbox_mod.main(), timeout=5.0)
    start_server.assert_not_awaited()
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
    _patch_lifespan_deps(monkeypatch, fake_settings)
    monkeypatch.setattr(metrics_mod, "settings", fake_settings)
    monkeypatch.setattr(metrics_mod, "engine", _fake_engine())

    app = FastAPI(lifespan=lifespan_mod.lifespan)
    metrics_mod.configure_metrics(app)
    try:
        async with lifespan_mod.lifespan(app):
            async with httpx.AsyncClient(trust_env=False, timeout=5.0) as client:
                dedicated = await client.get(f"http://127.0.0.1:{port}/metrics")
            public = await _get_metrics(app)
            assert dedicated.status_code == 200
            assert all(line in dedicated.text for line in _POOL_LINES)
            assert public.status_code == 404
        assert not hasattr(app.state, "metrics_listener_stopper")
        await _assert_port_closed(port)
    finally:
        health_mod.reset_shutdown_flag()


@pytest.mark.asyncio
async def test_lifespan_failed_metrics_bind_cleans_up_all_resources(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api import health as health_mod
    from app.core import lifespan as lifespan_mod

    with _occupied_loopback_port() as port:
        fake_settings = SimpleNamespace(
            environment="production",
            smtp_host="relay.invalid",
            smtp_port=587,
            enable_metrics_endpoint=False,
            backend_metrics_host="127.0.0.1",
            backend_metrics_port=port,
        )
        spies = _patch_lifespan_deps(monkeypatch, fake_settings)

        async def mark_db_initialized(target_app: FastAPI) -> None:
            target_app.state._lifespan_db_initialized = True

        monkeypatch.setattr(
            lifespan_mod, "_startup_database_and_di", mark_db_initialized
        )
        app = FastAPI(lifespan=lifespan_mod.lifespan)
        container = SimpleNamespace(close=AsyncMock())
        partition_stopper = AsyncMock()
        bg_task = asyncio.create_task(asyncio.Event().wait())
        app.state.dishka_container = container
        app.state.partition_stopper = partition_stopper
        app.state.background_tasks = {bg_task}

        try:
            with pytest.raises(RuntimeError, match=rf"127\.0\.0\.1:{port}"):
                async with lifespan_mod.lifespan(app):
                    pass
        finally:
            if not bg_task.done():
                bg_task.cancel()
            await asyncio.gather(bg_task, return_exceptions=True)
            health_mod.reset_shutdown_flag()

        assert bg_task.cancelled() and app.state.background_tasks == set()
        assert not hasattr(app.state, "metrics_listener_stopper")
        container.close.assert_awaited_once_with()
        partition_stopper.assert_awaited_once_with()
        spies.broker_close.assert_awaited_once_with()
        spies.set_app.assert_called_once_with(None)
        spies.shutdown_cache.assert_awaited_once_with()
        spies.stop_memory_cleanup_task.assert_awaited_once_with()
        spies.close_global_spicedb_channel.assert_awaited_once_with()
        spies.close_hibp_client.assert_awaited_once_with()
        spies.close_shared_clients.assert_awaited_once_with()
        spies.dispose_database.assert_awaited_once_with()
        spies.shutdown_observability.assert_called_once_with()
        spies.webpush_cleanup.assert_called_once_with()
        spies.set_shutdown_flag.assert_called_once_with()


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
    backend_metrics_port: int,
    expected_attached: bool,
) -> None:
    from app.core import observability

    for attr, val in (
        ("_otel_shutdown", False),
        ("_otel_configured", False),
        ("_otel_tracer_provider", None),
        ("_otel_meter_provider", None),
        ("_otel_logger_provider", None),
        ("_otel_logging_handler", None),
        ("_sqlalchemy_instrumented", False),
    ):
        monkeypatch.setattr(observability, attr, val)

    fake_reader = object()
    prom_factory, meter_factory = MagicMock(return_value=fake_reader), MagicMock()
    monkeypatch.delenv("OTEL_SDK_DISABLED", raising=False)
    monkeypatch.setitem(
        sys.modules,
        "opentelemetry.exporter.prometheus",
        SimpleNamespace(PrometheusMetricReader=prom_factory),
    )
    monkeypatch.setattr(
        observability,
        "settings",
        SimpleNamespace(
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
        ),
    )
    for attr in (
        "TracerProvider",
        "OTLPSpanExporter",
        "trace",
        "metrics",
        "set_global_textmap",
        "SQLAlchemyInstrumentor",
        "RedisInstrumentor",
        "HTTPXClientInstrumentor",
    ):
        monkeypatch.setattr(observability, attr, MagicMock())
    monkeypatch.setattr(observability, "MeterProvider", meter_factory)

    observability._configure_otel(MagicMock())
    readers = meter_factory.call_args.kwargs["metric_readers"]
    if expected_attached:
        prom_factory.assert_called_once_with()
        assert readers == [fake_reader]
    else:
        prom_factory.assert_not_called()
        assert readers == []


@pytest.mark.asyncio
async def test_scrape_returns_pool_metrics_during_database_outage_and_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import metrics as metrics_mod
    from app.core import observability
    from app.deps import cache as cache_mod

    class _FakeRedisCache(cache_mod.RedisCache):
        def __init__(self) -> None:
            pass

        async def _get_client(self) -> Any:
            return SimpleNamespace(
                ping=AsyncMock(return_value=True),
                info=AsyncMock(return_value={"used_memory": 12}),
                dbsize=AsyncMock(return_value=4),
            )

    def raise_connect() -> Any:
        raise OSError("db down")

    tracked = (
        metrics_mod._DB_POOL_SIZE,
        metrics_mod._DB_POOL_CHECKEDOUT,
        metrics_mod._DB_POOL_OVERFLOW,
        metrics_mod._DB_HEALTH,
        metrics_mod._REDIS_HEALTH,
    )
    previous = [(g, g._value.get()) for g in tracked if g is not None]
    app = observability.create_metrics_app(
        title="backend metrics", before_scrape=metrics_mod.refresh_runtime_metrics
    )
    try:
        monkeypatch.setattr(metrics_mod, "engine", _fake_engine(raise_connect))
        monkeypatch.setattr(cache_mod, "get_cache", object)
        if metrics_mod._DB_HEALTH is not None:
            metrics_mod._DB_HEALTH.set(1)
        outage = await _get_metrics(app)
        assert outage.status_code == 200
        assert all(line in outage.text for line in (*_POOL_LINES, "db_health 0.0"))

        expected = metrics_mod._SCRAPE_PROBE_TIMEOUT_SECONDS
        timeouts: list[float | None] = []

        async def fake_wait_for(awaitable: Any, timeout: float | None = None) -> Any:
            assert timeout == expected
            timeouts.append(timeout)
            close = getattr(awaitable, "close", None)
            if close is not None:
                close()
            raise TimeoutError("probe timed out")

        monkeypatch.setattr(metrics_mod, "engine", _fake_engine())
        monkeypatch.setattr(metrics_mod.asyncio, "wait_for", fake_wait_for)
        if metrics_mod._DB_HEALTH is not None:
            metrics_mod._DB_HEALTH.set(1)
        db_timeout = await _get_metrics(app)
        assert db_timeout.status_code == 200
        assert all(line in db_timeout.text for line in (*_POOL_LINES, "db_health 0.0"))
        assert timeouts == [expected]

        timeouts.clear()
        monkeypatch.setattr(cache_mod, "get_cache", _FakeRedisCache)
        if metrics_mod._REDIS_HEALTH is not None:
            metrics_mod._REDIS_HEALTH.set(1)
        redis_timeout = await _get_metrics(app)
        assert redis_timeout.status_code == 200
        assert "redis_health 0.0" in redis_timeout.text
        assert "db_pool_size 10.0" in redis_timeout.text
        assert timeouts == [expected, expected]
    finally:
        for gauge, value in previous:
            gauge.set(value)
