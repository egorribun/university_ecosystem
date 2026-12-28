"""Internal mTLS configuration and the readiness probe."""

from __future__ import annotations

import os
import select
import threading
from collections.abc import Mapping
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives.serialization import Encoding

from app.core.config.cache import CacheSettings
from app.server import internal_mtls as mtls
from app.server.internal_mtls import InternalHTTPMTLSConfigError
from tests.test_spiffe_identity import IDENTITY, NOW, leaf


def _valid_env() -> dict[str, str]:
    return {
        mtls.ENABLED_ENV: "true",
        mtls.SERVER_ID_ENV: IDENTITY,
        mtls.CLIENT_IDS_ENV: f"{IDENTITY},spiffe://university.ecosystem/worker",
        mtls.SOCKET_ENV: "unix:///spiffe-workload-api/agent.sock",
    }


class _RecordingHttpConnection:
    def __init__(
        self,
        records: list[tuple[str, tuple[object, ...], dict[str, object]]],
        *,
        status: int = 200,
        request_error: Exception | None = None,
        sock: object = None,
    ) -> None:
        self._records = records
        self._status = status
        self._request_error = request_error
        self.sock = sock
        self.closed = False

    def connect(self) -> None:
        self._records.append(("connect", (), {}))

    def request(self, *args: object, **kwargs: object) -> None:
        self._records.append(("request", args, dict(kwargs)))
        if self._request_error is not None:
            raise self._request_error

    def getresponse(self) -> SimpleNamespace:
        return SimpleNamespace(status=self._status)

    def close(self) -> None:
        self.closed = True


class _RecordingTlsSocket:
    def __init__(self, der: bytes) -> None:
        self._der = der
        self.peercert_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []

    def getpeercert(self, *args: object, **kwargs: object) -> bytes:
        self.peercert_calls.append((args, dict(kwargs)))
        return self._der

    def get_verified_chain(self) -> list[bytes]:
        return [self._der]


class _RecordingSource:
    def __init__(self, context: object) -> None:
        self._context = context
        self.closed = False

    def current(self) -> SimpleNamespace:
        return SimpleNamespace(context=self._context)

    def close(self) -> None:
        self.closed = True


class _RecordingClock:
    def __init__(self, fixed: datetime) -> None:
        self._fixed = fixed
        self.tz_args: list[object] = []

    def now(self, tz: object = None) -> datetime:
        self.tz_args.append(tz)
        return self._fixed


def test_load_config_strips_spaces_without_treating_space_as_control() -> None:
    env = _valid_env()
    env[mtls.SERVER_ID_ENV] = f" {IDENTITY} "
    env[mtls.CLIENT_IDS_ENV] = f" {IDENTITY} , spiffe://university.ecosystem/worker "

    config = mtls.load_internal_http_mtls(env)

    assert config is not None
    assert config.server_identity == IDENTITY
    assert config.allowed_clients == frozenset(
        {IDENTITY, "spiffe://university.ecosystem/worker"}
    )


def test_load_config_missing_server_id_defaults_to_empty_string() -> None:
    env = _valid_env()
    del env[mtls.SERVER_ID_ENV]

    with pytest.raises(InternalHTTPMTLSConfigError) as caught:
        mtls.load_internal_http_mtls(env)

    assert str(caught.value) == "invalid SPIFFE identity configuration"
    causes, cause = [], caught.value.__cause__
    while cause is not None:
        causes.append(str(cause))
        cause = cause.__cause__
    assert any("cannot be empty" in text for text in causes)


def test_load_config_missing_client_ids_reports_nonempty_error() -> None:
    env = _valid_env()
    del env[mtls.CLIENT_IDS_ENV]

    with pytest.raises(InternalHTTPMTLSConfigError) as caught:
        mtls.load_internal_http_mtls(env)

    assert str(caught.value) == "client identities must be nonempty and unique"


def test_load_config_missing_socket_reports_endpoint_error() -> None:
    env = _valid_env()
    del env[mtls.SOCKET_ENV]

    with pytest.raises(InternalHTTPMTLSConfigError) as caught:
        mtls.load_internal_http_mtls(env)

    assert str(caught.value) == "an absolute Unix Workload API endpoint is required"


@pytest.mark.parametrize(
    ("overrides", "expected_message"),
    [
        (
            {mtls.ENABLED_ENV: "enabled"},
            "INTERNAL_HTTP_MTLS_ENABLED must be 'true' or 'false'",
        ),
        (
            {mtls.SERVER_ID_ENV: IDENTITY + "\x7f"},
            "identity configuration contains controls",
        ),
        (
            {mtls.SOCKET_ENV: "tcp://agent:8081"},
            "an absolute Unix Workload API endpoint is required",
        ),
        (
            {mtls.CLIENT_IDS_ENV: f"{IDENTITY},{IDENTITY}"},
            "client identities must be nonempty and unique",
        ),
        (
            {mtls.SERVER_ID_ENV: "not-a-spiffe-id"},
            "invalid SPIFFE identity configuration",
        ),
        (
            {mtls.CLIENT_IDS_ENV: f"{IDENTITY},spiffe://other.domain/worker"},
            "client identities must use the local trust domain",
        ),
        (
            {mtls.CLIENT_IDS_ENV: "spiffe://university.ecosystem/other"},
            "the local probe identity must be explicitly allowed",
        ),
    ],
)
def test_load_config_exact_error_messages(
    overrides: Mapping[str, str], expected_message: str
) -> None:
    env = _valid_env()
    env.update(overrides)

    with pytest.raises(InternalHTTPMTLSConfigError) as caught:
        mtls.load_internal_http_mtls(env)

    assert str(caught.value) == expected_message


def test_probe_invalid_target_exact_message() -> None:
    with pytest.raises(InternalHTTPMTLSConfigError) as caught:
        mtls.probe("/arbitrary", 8000, _valid_env())

    assert str(caught.value) == "invalid health probe target"


@pytest.mark.parametrize(
    ("path", "port"),
    [("/health/live", 1), ("/health/ready", 65535)],
)
def test_plaintext_probe_port_boundaries_and_request_arguments(
    monkeypatch: pytest.MonkeyPatch, path: str, port: int
) -> None:
    records: list[tuple[str, tuple[object, ...], dict[str, object]]] = []
    created: list[_RecordingHttpConnection] = []

    def _factory(*args: object, **kwargs: object) -> _RecordingHttpConnection:
        records.append(("init", args, dict(kwargs)))
        conn = _RecordingHttpConnection(records, status=200)
        created.append(conn)
        return conn

    monkeypatch.setattr(mtls.http.client, "HTTPConnection", _factory)

    assert mtls.probe(path, port, {}) is True
    assert records == [
        ("init", ("127.0.0.1", port), {"timeout": 3}),
        ("request", ("GET", path), {}),
    ]
    assert len(created) == 1
    assert created[0].closed is True


def test_plaintext_probe_non_ok_reports_plain_http_response_step(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    records: list[tuple[str, tuple[object, ...], dict[str, object]]] = []
    conn = _RecordingHttpConnection(records, status=503)
    monkeypatch.setattr(
        mtls.http.client, "HTTPConnection", lambda *_args, **_kwargs: conn
    )

    assert mtls.probe("/health/live", 8000, {}) is False
    assert capsys.readouterr().err == (
        "internal_mtls_probe_failed step=plain_http_response status=503\n"
    )
    assert conn.closed is True


def test_secure_probe_records_connection_context_binary_cert_utc_clock_and_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    context_sentinel = object()
    source = _RecordingSource(context_sentinel)
    der = leaf((IDENTITY,)).public_bytes(Encoding.DER)
    tls_sock = _RecordingTlsSocket(der)
    records: list[tuple[str, tuple[object, ...], dict[str, object]]] = []
    conn = _RecordingHttpConnection(records, status=200, sock=tls_sock)
    clock = _RecordingClock(NOW)

    def _https_factory(*args: object, **kwargs: object) -> _RecordingHttpConnection:
        records.append(("init", args, dict(kwargs)))
        return conn

    monkeypatch.setattr(mtls.WorkloadContexts, "connect", lambda *_a, **_kw: source)
    monkeypatch.setattr(mtls.http.client, "HTTPSConnection", _https_factory)
    monkeypatch.setattr(mtls, "datetime", clock)

    assert mtls.probe("/health/live", 8443, _valid_env()) is True
    assert records == [
        ("init", ("127.0.0.1", 8443), {"timeout": 3, "context": context_sentinel}),
        ("connect", (), {}),
        ("request", ("GET", "/health/live"), {}),
    ]
    assert [(*args, *kwargs.values()) for args, kwargs in tls_sock.peercert_calls] == [
        (True,)
    ]
    assert len(clock.tz_args) == 1
    assert clock.tz_args[0] is UTC
    assert conn.closed is True
    assert source.closed is True


def test_secure_probe_request_error_reports_http_request_step(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _RecordingSource(object())
    der = leaf((IDENTITY,)).public_bytes(Encoding.DER)
    tls_sock = _RecordingTlsSocket(der)
    records: list[tuple[str, tuple[object, ...], dict[str, object]]] = []
    conn = _RecordingHttpConnection(
        records, request_error=OSError("broken pipe"), sock=tls_sock
    )
    clock = _RecordingClock(NOW)

    monkeypatch.setattr(mtls.WorkloadContexts, "connect", lambda *_a, **_kw: source)
    monkeypatch.setattr(mtls.http.client, "HTTPSConnection", lambda *_a, **_kw: conn)
    monkeypatch.setattr(mtls, "datetime", clock)

    assert mtls.probe("/health/ready", 8000, _valid_env()) is False
    assert capsys.readouterr().err == (
        "internal_mtls_probe_failed step=http_request error=OSError: broken pipe\n"
    )
    assert conn.closed is True
    assert source.closed is True


class _SlowHealth(BaseHTTPRequestHandler):
    """A health route held up for as long as a hanging Redis holds the limiter."""

    delay = CacheSettings.model_fields["shared_redis_socket_timeout_seconds"].default

    def do_GET(self) -> None:
        # Hold the answer while watching the caller. The request has no body, so
        # the socket turns readable only when the probe gives up and closes it.
        gave_up, _, _ = select.select([self.connection], [], [], self.delay + 0.5)
        if gave_up:
            return
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, format: str, *args: object) -> None:
        del format, args


def test_probe_waits_out_a_health_route_held_by_a_hanging_redis() -> None:
    with ThreadingHTTPServer(("127.0.0.1", 0), _SlowHealth) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            assert mtls.probe("/health/live", server.server_address[1], {}) is True
        finally:
            server.shutdown()
            thread.join(timeout=5)


def test_main_help_shows_canonical_program_name(
    capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(SystemExit) as caught:
        mtls.main(["--help"])

    assert caught.value.code == 0
    assert "usage: python -m app.server.internal_mtls" in capsys.readouterr().out


def test_main_requires_command_subparser(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as caught:
        mtls.main([])

    assert caught.value.code == 2
    assert (
        "error: the following arguments are required: command"
        in capsys.readouterr().err
    )


def test_main_rejects_disallowed_probe_path(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as caught:
        mtls.main(["probe", "/arbitrary"])

    assert caught.value.code == 2
    assert "invalid choice" in capsys.readouterr().err


def test_main_passes_default_port_and_typed_explicit_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, object, Mapping[str, str]]] = []

    def _fake_probe(path: str, port: object, environ: Mapping[str, str]) -> bool:
        calls.append((path, port, environ))
        return True

    monkeypatch.setattr(mtls, "probe", _fake_probe)

    assert mtls.main(["probe", "/health/ready"]) == 0
    assert mtls.main(["probe", "/health/live", "--port", "9090"]) == 0
    assert len(calls) == 2
    assert calls[0][0] == "/health/ready"
    assert calls[0][1] == 8000
    assert type(calls[0][1]) is int
    assert calls[0][2] is os.environ
    assert calls[1][0] == "/health/live"
    assert calls[1][1] == 9090
    assert type(calls[1][1]) is int
    assert calls[1][2] is os.environ
