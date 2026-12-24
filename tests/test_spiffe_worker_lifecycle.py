from __future__ import annotations

import asyncio
import importlib
import sys
from collections.abc import Iterator
from types import ModuleType, SimpleNamespace

import pytest

from app.server import internal_mtls

_SERVER_ID = "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway"
_CLIENT_IDS = f"{_SERVER_ID},spiffe://university.ecosystem/worker"
_ALLOWED_CLIENTS = frozenset(_CLIENT_IDS.split(","))
_SOCKET_URL = "unix:///spiffe-workload-api/agent.sock"


@pytest.fixture
def spiffe_worker_module(
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[ModuleType]:
    stubbed = False
    try:
        module = importlib.import_module("app.server.spiffe_worker")
    except ModuleNotFoundError as exc:
        if exc.name != "fcntl":
            raise
        stubbed = True
        sys.modules.pop("app.server.spiffe_worker", None)
        gunicorn_pkg = ModuleType("gunicorn")
        gunicorn_arbiter = ModuleType("gunicorn.arbiter")
        uvicorn_worker_mod = ModuleType("uvicorn_worker")

        class _Arbiter:
            WORKER_BOOT_ERROR = 3

        class _UvicornWorker:
            async def _serve(self) -> None:
                return None

            def _install_sigquit_handler(self) -> None:
                return None

        gunicorn_arbiter.__dict__["Arbiter"] = _Arbiter
        gunicorn_pkg.__dict__["arbiter"] = gunicorn_arbiter
        uvicorn_worker_mod.__dict__["UvicornWorker"] = _UvicornWorker
        monkeypatch.setitem(sys.modules, "gunicorn", gunicorn_pkg)
        monkeypatch.setitem(sys.modules, "gunicorn.arbiter", gunicorn_arbiter)
        monkeypatch.setitem(sys.modules, "uvicorn_worker", uvicorn_worker_mod)
        module = importlib.import_module("app.server.spiffe_worker")
    try:
        yield module
    finally:
        if stubbed:
            sys.modules.pop("app.server.spiffe_worker", None)
            server_pkg = sys.modules.get("app.server")
            if server_pkg is not None:
                server_pkg.__dict__.pop("spiffe_worker", None)


def _enable_mtls(
    monkeypatch: pytest.MonkeyPatch,
    *,
    diagnostic_flag: str | None = None,
) -> None:
    monkeypatch.setenv(internal_mtls.ENABLED_ENV, "true")
    monkeypatch.setenv(internal_mtls.SERVER_ID_ENV, _SERVER_ID)
    monkeypatch.setenv(internal_mtls.CLIENT_IDS_ENV, _CLIENT_IDS)
    monkeypatch.setenv(internal_mtls.SOCKET_ENV, _SOCKET_URL)
    monkeypatch.delenv("AUD373_TLS_DIAGNOSTICS", raising=False)
    if diagnostic_flag is not None:
        monkeypatch.setenv("AUD373_TLS_DIAGNOSTICS", diagnostic_flag)


class _Harness:
    def __init__(
        self,
        worker_module: ModuleType,
        monkeypatch: pytest.MonkeyPatch,
        *,
        started: bool = True,
        fail_stage: str | None = None,
        close_error: RuntimeError | None = None,
    ) -> None:
        self.events: list[str] = []
        self.connect_calls: list[tuple[str, str]] = []
        self.guard_init_calls: list[tuple[object, object, object, bool]] = []
        self.guarded_protocol_calls: list[object] = []
        self.server_configs: list[tuple[object, object]] = []
        self.serve_sockets: list[object] = []
        self.load_snapshot: dict[str, object] = {}
        self.wsgi = object()
        self.sockets = [object()]
        self.stale_app = object()
        self.stale_http = object()
        self.stale_ws = object()
        self.stale_ssl = object()
        self.tls_context = object()
        self.http_protocol = type("GuardedHTTP", (), {})
        self.ws_protocol = type("GuardedWS", (), {})
        self.failure = RuntimeError(f"{fail_stage} failed") if fail_stage else None
        self.source = self._make_source()
        self.guard = self._make_guard(fail_stage, close_error)
        self.config = self._make_config(fail_stage)
        self.worker = object.__new__(worker_module.BackendWorker)
        self.worker.config = self.config
        self.worker.wsgi = self.wsgi
        self.worker.sockets = self.sockets
        monkeypatch.setattr(
            self.worker,
            "_install_sigquit_handler",
            self._install_sigquit_handler,
        )

        harness = self

        def _connect(socket_path: str, server_identity: str) -> object:
            harness.events.append("connect")
            harness.connect_calls.append((socket_path, server_identity))
            return harness.source

        def _make_guard(
            source: object,
            allowed_clients: object,
            loop: object,
            *,
            handshake_diagnostics: bool,
        ) -> object:
            harness.events.append("guard_init")
            harness.guard_init_calls.append(
                (source, allowed_clients, loop, handshake_diagnostics)
            )
            if fail_stage == "guard_init" and harness.failure is not None:
                raise harness.failure
            return harness.guard

        def _guarded_protocols(guard: object) -> tuple[type, type]:
            harness.events.append("guarded_protocols")
            harness.guarded_protocol_calls.append(guard)
            if fail_stage == "guarded_protocols" and harness.failure is not None:
                raise harness.failure
            return (harness.http_protocol, harness.ws_protocol)

        class _RecordingServer:
            def __init__(self, *, config: object) -> None:
                harness.events.append("server_init")
                harness.server_configs.append((config, config.ssl))
                self.started = started

            async def serve(self, *, sockets: object) -> None:
                harness.events.append("serve")
                harness.serve_sockets.append(sockets)
                if fail_stage == "server_serve" and harness.failure is not None:
                    raise harness.failure

        monkeypatch.setattr(worker_module.WorkloadContexts, "connect", _connect)
        monkeypatch.setattr(worker_module, "TransportGuard", _make_guard)
        monkeypatch.setattr(worker_module, "guarded_protocols", _guarded_protocols)
        monkeypatch.setattr(worker_module, "Server", _RecordingServer)

    def _make_source(self) -> object:
        events = self.events

        class _Source:
            def close(self) -> None:
                events.append("source_close")

        return _Source()

    def _make_guard(
        self,
        fail_stage: str | None,
        close_error: RuntimeError | None,
    ) -> object:
        harness = self

        class _Guard:
            def start(self) -> object:
                harness.events.append("guard_start")
                if fail_stage == "guard_start" and harness.failure is not None:
                    raise harness.failure
                return harness.tls_context

            def close(self) -> None:
                harness.events.append("guard_close")
                if close_error is not None:
                    raise close_error

        return _Guard()

    def _make_config(self, fail_stage: str | None) -> SimpleNamespace:
        harness = self
        config = SimpleNamespace(
            app=self.stale_app,
            http=self.stale_http,
            ws=self.stale_ws,
            ssl_keyfile="stale-key.pem",
            ssl_certfile="stale-cert.pem",
            ssl=self.stale_ssl,
        )

        def _load() -> None:
            harness.events.append("load")
            harness.load_snapshot = {
                "app": config.app,
                "http": config.http,
                "ws": config.ws,
                "ssl_keyfile": config.ssl_keyfile,
                "ssl_certfile": config.ssl_certfile,
                "ssl": config.ssl,
            }
            if fail_stage == "config_load" and harness.failure is not None:
                raise harness.failure

        config.load = _load
        return config

    def _install_sigquit_handler(self) -> None:
        self.events.append("install_sigquit")


@pytest.mark.asyncio
async def test_disabled_policy_delegates_to_super_without_opening_workload_source(
    spiffe_worker_module: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(internal_mtls.ENABLED_ENV, "false")
    monkeypatch.delenv("AUD373_TLS_DIAGNOSTICS", raising=False)
    super_calls: list[object] = []
    connect_calls: list[tuple[str, str]] = []

    async def _fake_super_serve(self: object) -> None:
        super_calls.append(self)

    def _fake_connect(socket_path: str, server_identity: str) -> object:
        connect_calls.append((socket_path, server_identity))
        return object()

    monkeypatch.setattr(spiffe_worker_module.UvicornWorker, "_serve", _fake_super_serve)
    monkeypatch.setattr(spiffe_worker_module.WorkloadContexts, "connect", _fake_connect)

    worker = object.__new__(spiffe_worker_module.BackendWorker)
    await worker._serve()

    assert super_calls == [worker]
    assert connect_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("diagnostic_flag", "started"),
    [
        (None, True),
        ("0", True),
        ("true", True),
        ("1 ", True),
        ("1", True),
        ("1", False),
    ],
)
async def test_enabled_policy_wires_guarded_tls_in_order(
    spiffe_worker_module: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    diagnostic_flag: str | None,
    started: bool,
) -> None:
    _enable_mtls(monkeypatch, diagnostic_flag=diagnostic_flag)
    harness = _Harness(spiffe_worker_module, monkeypatch, started=started)
    expected_loop = asyncio.get_running_loop()

    if started:
        await harness.worker._serve()
    else:
        with pytest.raises(SystemExit) as exc_info:
            await harness.worker._serve()
        assert exc_info.value.code == spiffe_worker_module.Arbiter.WORKER_BOOT_ERROR

    assert harness.connect_calls == [(_SOCKET_URL, _SERVER_ID)]
    assert harness.guard_init_calls == [
        (harness.source, _ALLOWED_CLIENTS, expected_loop, diagnostic_flag == "1")
    ]
    assert harness.guarded_protocol_calls == [harness.guard]
    assert harness.load_snapshot == {
        "app": harness.wsgi,
        "http": harness.http_protocol,
        "ws": harness.ws_protocol,
        "ssl_keyfile": None,
        "ssl_certfile": None,
        "ssl": harness.stale_ssl,
    }
    assert harness.server_configs == [(harness.config, harness.tls_context)]
    assert harness.serve_sockets == [harness.sockets]
    assert harness.events == [
        "connect",
        "guard_init",
        "guard_start",
        "guarded_protocols",
        "load",
        "server_init",
        "install_sigquit",
        "serve",
        "guard_close",
        "source_close",
    ]


@pytest.mark.asyncio
async def test_guard_construction_failure_closes_only_source(
    spiffe_worker_module: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _enable_mtls(monkeypatch)
    harness = _Harness(spiffe_worker_module, monkeypatch, fail_stage="guard_init")

    with pytest.raises(RuntimeError) as exc_info:
        await harness.worker._serve()

    assert exc_info.value is harness.failure
    assert harness.events == ["connect", "guard_init", "source_close"]
    assert harness.server_configs == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fail_stage",
    ["guard_start", "guarded_protocols", "config_load", "server_serve"],
)
async def test_stage_failure_closes_guard_then_source(
    spiffe_worker_module: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    fail_stage: str,
) -> None:
    _enable_mtls(monkeypatch)
    harness = _Harness(spiffe_worker_module, monkeypatch, fail_stage=fail_stage)

    with pytest.raises(RuntimeError) as exc_info:
        await harness.worker._serve()

    assert exc_info.value is harness.failure
    assert harness.events[-2:] == ["guard_close", "source_close"]
    assert harness.events.count("guard_close") == 1
    assert harness.events.count("source_close") == 1


@pytest.mark.asyncio
async def test_guard_close_failure_still_closes_source(
    spiffe_worker_module: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _enable_mtls(monkeypatch)
    close_error = RuntimeError("guard close failed")
    harness = _Harness(spiffe_worker_module, monkeypatch, close_error=close_error)

    with pytest.raises(RuntimeError) as exc_info:
        await harness.worker._serve()

    assert exc_info.value is close_error
    assert harness.events[-2:] == ["guard_close", "source_close"]
