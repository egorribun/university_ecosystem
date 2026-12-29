from __future__ import annotations

import json
import re
import secrets
import shlex
from dataclasses import replace
from pathlib import Path

import pytest

from scripts import owned_nats_broker_control as broker
from scripts import owned_nats_docker as docker
from scripts import owned_nats_http_adapter as http
from scripts import owned_nats_process as process
from scripts import owned_nats_sql_adapter as sql
from scripts import owned_nats_transport_port as transport_port
from scripts.owned_nats_coordinator import OwnerEvidence, RuntimeEvidence
from scripts.owned_nats_outage import (
    ContainerSnapshot,
    Deadline,
    WorkerPolicy,
)
from scripts.owned_nats_owner_adapter import OwnerFilePins, SignedOwnerLeasePort
from scripts.owned_nats_runtime_adapter import OwnedCoreRuntimePort

_NOW = 0.0
_OWNER = OwnerEvidence(
    repository=r"C:\private\repo",
    worktree=r"C:\private\repo",
    project_name="private-live-project",
    published_ports=(("backend", 12345),),
    schema_version=11,
    daemon_fingerprint="a" * 64,
    compose_resource_fingerprint="b" * 64,
    resume_compose_resource_fingerprint=None,
    resume_compose_resource_schema_version=None,
    source_sha="c" * 40,
    stack="core",
    service_roots=("backend", "frontend"),
    selected_services=("outbox-worker", "nats", "postgres", "backend"),
)
_WORKER = ContainerSnapshot(
    container_id="d" * 64,
    service="outbox-worker",
    identity="e" * 64,
    running=True,
    status="running",
    health=None,
    restart_count=0,
    exit_code=0,
    oom_killed=False,
)


def _deadline() -> Deadline:
    return Deadline.after(20.0, clock=lambda: _NOW)


def _port() -> transport_port.OwnedNatsTransportPort:
    owner_pins = OwnerFilePins(
        repository=r"C:\private\repo",
        state_root=r"C:\private\repo",
        source_sha="c" * 40,
        owner_uid=1000,
    )
    docker_pins = docker.DockerReadPins(
        executable=r"C:\private\docker.exe",
        endpoint="npipe:////./pipe/private-docker",
        config_directory=r"C:\private\docker-config",
        cwd=r"C:\private\repo",
        environment=(("PATH", r"C:\private\bin"),),
        daemon_fingerprint="a" * 64,
    )
    compose_pins = docker.ComposeConfigPins(
        project_directory=r"C:\private\repo",
        env_file=r"C:\private\repo\.env.private",
        compose_files=(
            r"C:\private\repo\docker-compose.full.yml",
            r"C:\private\repo\docker-compose.live.yml",
        ),
    )
    return transport_port.OwnedNatsTransportPort(
        owner_pins,
        docker_pins,
        compose_pins,
        sleep=lambda _seconds: None,
    )


def _successful_process(stdout: bytes) -> process.PrivateProcessResult:
    return process.PrivateProcessResult(
        outcome=process.ProcessOutcome.EXITED,
        returncode=0,
        stdout=stdout,
        stderr=b"",
        local_cleanup=process.LocalCleanup.CONFIRMED,
    )


def _inspect_lines(
    *,
    env: tuple[str, ...] = (),
    project: str = _OWNER.project_name,
    service: str = "outbox-worker",
    oneoff: str = "False",
    running: bool = True,
    status: str = "running",
    command_matches: bool = True,
    entrypoint_matches: bool = True,
) -> bytes:
    header = {
        "id": _WORKER.container_id,
        "project": project,
        "service": service,
        "oneoff": oneoff,
        "running": running,
        "status": status,
        "command_matches": command_matches,
        "entrypoint_matches": entrypoint_matches,
    }
    rows = [json.dumps(header, separators=(",", ":"))]
    rows.extend(json.dumps(value, separators=(",", ":")) for value in env)
    return ("\n".join(rows) + "\n").encode("utf-8")


def test_composite_wires_one_owner_lease_runtime_and_all_adapters() -> None:
    port = _port()

    assert type(port._owner_port) is SignedOwnerLeasePort
    assert type(port._runtime) is OwnedCoreRuntimePort
    assert port._runtime._owner_port is port._owner_port
    assert port._sql._owner_port is port._owner_port
    assert port._http._owner_port is port._owner_port
    assert port._broker._runtime is port._runtime
    assert port._sql._docker_pins == port._broker._pins == port._runtime._docker_pins
    assert (
        port._sql._compose_pins == port._broker._compose == port._runtime._compose_pins
    )
    assert repr(port) == "<OwnedNatsTransportPort>"


def test_coordinator_callbacks_delegate_once_with_same_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    port = _port()
    deadline = _deadline()
    owner = _OWNER
    worker = _WORKER
    postgres = replace(worker, service="postgres", container_id="f" * 64)
    sentinel = object()
    calls: list[tuple[str, tuple[object, ...], object]] = []

    def make(name: str, result: object) -> object:
        def operation(self: object, *args: object, deadline: object) -> object:
            calls.append((name, args, deadline))
            return result

        return operation

    delegation = (
        (broker.OwnedNatsBrokerControlPort, "acquire_lock", sentinel),
        (broker.OwnedNatsBrokerControlPort, "release_lock", None),
        (broker.OwnedNatsBrokerControlPort, "read_signed_owner", owner),
        (
            broker.OwnedNatsBrokerControlPort,
            "observe_runtime",
            RuntimeEvidence("a" * 64, "b" * 64, (worker,)),
        ),
        (broker.OwnedNatsBrokerControlPort, "inspect_container", worker),
        (sql.OwnedNatsSqlAdapter, "read_admission", sentinel),
        (sql.OwnedNatsSqlAdapter, "read_dm", sentinel),
        (sql.OwnedNatsSqlAdapter, "pending_count", 0),
        (sql.OwnedNatsSqlAdapter, "read_correlation", sentinel),
        (sql.OwnedNatsSqlAdapter, "outbox_state", sentinel),
        (http.OwnedNatsHttpPort, "login_admin", sentinel),
        (http.OwnedNatsHttpPort, "create_dm_once", sentinel),
        (http.OwnedNatsHttpPort, "send_message_once", sentinel),
        (broker.OwnedNatsBrokerControlPort, "stop_container", sentinel),
        (broker.OwnedNatsBrokerControlPort, "start_container", sentinel),
        (broker.OwnedNatsBrokerControlPort, "broker_last_message", sentinel),
    )
    for adapter, method, result in delegation:
        monkeypatch.setattr(adapter, method, make(method, result))

    cases = (
        ("acquire_lock", (), sentinel),
        ("release_lock", (sentinel,), None),
        ("read_signed_owner", (), owner),
        (
            "observe_runtime",
            (owner, "a" * 64),
            RuntimeEvidence("a" * 64, "b" * 64, (worker,)),
        ),
        ("inspect_container", (worker.container_id, "a" * 64), worker),
        ("read_admission", (owner, postgres), sentinel),
        ("read_dm", (owner, postgres, "chat-id"), sentinel),
        ("pending_count", (owner, postgres), 0),
        ("read_correlation", (owner, postgres, "message-id"), sentinel),
        ("outbox_state", (owner, postgres, "event-id"), sentinel),
        ("login_admin", (owner, "admin-id"), sentinel),
        ("create_dm_once", ("peer-id",), sentinel),
        ("send_message_once", ("chat-id", "private message"), sentinel),
        ("stop_container", (worker.container_id, "a" * 64), sentinel),
        ("start_container", (worker.container_id, "a" * 64), sentinel),
        ("broker_last_message", (owner, worker, "messages.created"), sentinel),
    )
    for method, args, result in cases:
        assert getattr(port, method)(*args, deadline=deadline) == result

    assert [name for name, _, _ in calls] == [method for method, _, _ in cases]
    assert all(seen_deadline is deadline for _, _, seen_deadline in calls)
    assert [args for _, args, _ in calls] == [args for _, args, _ in cases]


def test_write_failure_is_closed_and_never_retried(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    port = _port()
    attempts = 0

    def ambiguous(*_args: object, **_kwargs: object) -> object:
        nonlocal attempts
        attempts += 1
        raise RuntimeError("private credential-shaped value")

    monkeypatch.setattr(http.OwnedNatsHttpPort, "send_message_once", ambiguous)
    with pytest.raises(transport_port.TransportPortNotReady) as raised:
        port.send_message_once("chat-id", "private content", deadline=_deadline())

    assert attempts == 1
    assert str(raised.value) == "NATS transport is not ready"
    assert "private credential-shaped value" not in repr(raised.value)


def test_close_attempts_http_and_broker_with_same_deadline_after_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    port = _port()
    deadline = _deadline()
    seen: list[tuple[str, object]] = []

    def close_http(self: object, *, deadline: object) -> None:
        seen.append(("http", deadline))
        raise RuntimeError("private http detail")

    def close_broker(self: object, *, deadline: object) -> None:
        seen.append(("broker", deadline))

    monkeypatch.setattr(http.OwnedNatsHttpPort, "close_clients", close_http)
    monkeypatch.setattr(
        broker.OwnedNatsBrokerControlPort, "close_clients", close_broker
    )

    with pytest.raises(transport_port.TransportPortNotReady):
        port.close_clients(deadline=deadline)

    assert seen == [("http", deadline), ("broker", deadline)]


def test_policy_decoder_accepts_only_exact_inspected_worker_metadata() -> None:
    decoded = transport_port._decode_worker_policy_inspect(
        _inspect_lines(
            env=(
                "OUTBOX_POLL_INTERVAL_SECONDS=2.5",
                "outbox_batch_size=4",
                "OUTBOX_MAX_RETRIES=5",
            )
        ),
        owner=_OWNER,
        worker=_WORKER,
    )

    assert decoded == WorkerPolicy(2.5, 4, 5)


@pytest.mark.parametrize(
    "mutations",
    (
        {"project": "foreign-project"},
        {"service": "backend"},
        {"oneoff": "True"},
        {"oneoff": "malformed"},
        {"running": False, "status": "exited"},
        {"status": "restarting"},
        {"command_matches": False},
        {"entrypoint_matches": False},
    ),
)
def test_policy_decoder_rejects_unbound_or_nonrunning_worker(
    mutations: dict[str, object],
) -> None:
    decoded = transport_port._decode_worker_policy_inspect(
        _inspect_lines(**mutations), owner=_OWNER, worker=_WORKER
    )

    assert decoded is None


@pytest.mark.parametrize(
    "env",
    (
        ("OUTBOX_POLL_INTERVAL_SECONDS=2", "outbox_poll_interval_seconds=3"),
        ("OUTBOX_POLL_INTERVAL_SECONDS=nan",),
        ("OUTBOX_BATCH_SIZE=1",),
        ("OUTBOX_MAX_RETRIES=4",),
        ("OUTBOX_POLL_INTERVAL_SECONDS=",),
        ("ENV_FILE_PATH=/private/config.env",),
    ),
)
def test_policy_decoder_rejects_duplicate_invalid_and_alternate_file_settings(
    env: tuple[str, ...],
) -> None:
    decoded = transport_port._decode_worker_policy_inspect(
        _inspect_lines(env=env), owner=_OWNER, worker=_WORKER
    )

    assert decoded is None


def test_missing_policy_environment_uses_source_bound_settings_defaults() -> None:
    decoded = transport_port._decode_worker_policy_inspect(
        _inspect_lines(), owner=_OWNER, worker=_WORKER
    )

    assert decoded == WorkerPolicy(5.0, 20, 5)


def test_policy_inspection_uses_only_pinned_daemon_captured_worker_and_closed_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    port = _port()
    deadline = _deadline()
    baseline = RuntimeEvidence("a" * 64, "b" * 64, (_WORKER,))
    port._broker._owner = _OWNER
    port._broker._baseline = baseline
    port._broker._by_service = {"outbox-worker": _WORKER}
    port._broker._by_id = {_WORKER.container_id: _WORKER}
    deadlines: list[object] = []

    def read_owner(self: object, *, deadline: Deadline) -> OwnerEvidence:
        deadlines.append(deadline)
        return _OWNER

    monkeypatch.setattr(broker.OwnedNatsBrokerControlPort, "_active", lambda *_: True)
    monkeypatch.setattr(
        broker.OwnedNatsBrokerControlPort, "read_signed_owner", read_owner
    )

    def observe(
        pins: docker.DockerReadPins, *, deadline: Deadline
    ) -> docker.DaemonMetadataResult:
        deadlines.append(deadline)
        return docker.DaemonMetadataResult(
            docker.DaemonMetadataStatus.MATCHED_METADATA, "a" * 64
        )

    monkeypatch.setattr(
        docker,
        "observe_daemon_metadata",
        observe,
    )
    seen: list[process.PrivateProcessRequest] = []

    def prepare(
        pins: docker.DockerReadPins, *, deadline: Deadline
    ) -> process.PrivateProcessRequest:
        deadlines.append(deadline)
        return process.PrivateProcessRequest(
            argv=(
                pins.executable,
                "--config",
                pins.config_directory,
                "--host",
                pins.endpoint,
                "info",
            ),
            cwd=pins.cwd,
            env=dict(pins.environment),
            stdin=b"",
            stdout_limit=256,
            stderr_limit=1024,
            input_limit=0,
        )

    def run(
        request: process.PrivateProcessRequest, *, deadline: Deadline
    ) -> process.PrivateProcessResult:
        deadlines.append(deadline)
        seen.append(request)
        return _successful_process(_inspect_lines())

    monkeypatch.setattr(docker, "prepare_daemon_read", prepare)
    monkeypatch.setattr(process, "run_private_process", run)

    result = port.read_policy(_OWNER, _WORKER, deadline=deadline)

    assert result == WorkerPolicy(5.0, 20, 5)
    assert len(seen) == 1
    assert seen[0].argv[:5] == (
        r"C:\private\docker.exe",
        "--config",
        r"C:\private\docker-config",
        "--host",
        "npipe:////./pipe/private-docker",
    )
    assert seen[0].argv[-1] == _WORKER.container_id
    assert seen[0].stdout_limit <= 8192
    assert seen[0].stderr_limit <= 1024
    assert seen[0].stdin == b""
    assert "DATABASE_URL" not in seen[0].argv[-2]
    assert "private" not in repr(result)
    assert len(deadlines) == 6
    assert all(seen_deadline is deadline for seen_deadline in deadlines)


@pytest.mark.parametrize("drift", ("owner", "daemon"))
def test_policy_rejects_owner_or_daemon_drift_after_inspect(
    monkeypatch: pytest.MonkeyPatch, drift: str
) -> None:
    port = _port()
    deadline = _deadline()
    port._broker._owner = _OWNER
    port._broker._baseline = RuntimeEvidence("a" * 64, "b" * 64, (_WORKER,))
    port._broker._by_service = {"outbox-worker": _WORKER}
    port._broker._by_id = {_WORKER.container_id: _WORKER}
    monkeypatch.setattr(broker.OwnedNatsBrokerControlPort, "_active", lambda *_: True)
    owner_calls = 0

    def read_owner(self: object, *, deadline: Deadline) -> OwnerEvidence:
        nonlocal owner_calls
        owner_calls += 1
        if drift == "owner" and owner_calls == 2:
            return replace(_OWNER, source_sha="f" * 40)
        return _OWNER

    daemon_calls = 0

    def observe(
        pins: docker.DockerReadPins, *, deadline: Deadline
    ) -> docker.DaemonMetadataResult:
        nonlocal daemon_calls
        daemon_calls += 1
        if drift == "daemon" and daemon_calls == 2:
            return docker.DaemonMetadataResult(
                docker.DaemonMetadataStatus.MATCHED_METADATA, "f" * 64
            )
        return docker.DaemonMetadataResult(
            docker.DaemonMetadataStatus.MATCHED_METADATA, "a" * 64
        )

    monkeypatch.setattr(
        broker.OwnedNatsBrokerControlPort, "read_signed_owner", read_owner
    )
    monkeypatch.setattr(docker, "observe_daemon_metadata", observe)
    monkeypatch.setattr(
        docker,
        "prepare_daemon_read",
        lambda pins, *, deadline: process.PrivateProcessRequest(
            argv=(
                pins.executable,
                "--config",
                pins.config_directory,
                "--host",
                pins.endpoint,
                "info",
            ),
            cwd=pins.cwd,
            env=dict(pins.environment),
            stdin=b"",
        ),
    )
    inspected = 0

    def run(
        request: process.PrivateProcessRequest, *, deadline: Deadline
    ) -> process.PrivateProcessResult:
        nonlocal inspected
        inspected += 1
        return _successful_process(_inspect_lines())

    monkeypatch.setattr(process, "run_private_process", run)

    with pytest.raises(transport_port.TransportPortNotReady):
        port.read_policy(_OWNER, _WORKER, deadline=deadline)

    assert inspected == 1
    assert owner_calls == 2
    assert daemon_calls == 2


def test_policy_stops_followup_checks_when_inspect_exhausts_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    port = _port()
    now = {"value": 0.0}
    deadline = Deadline.after(20.0, clock=lambda: now["value"])
    port._broker._owner = _OWNER
    port._broker._baseline = RuntimeEvidence("a" * 64, "b" * 64, (_WORKER,))
    port._broker._by_service = {"outbox-worker": _WORKER}
    port._broker._by_id = {_WORKER.container_id: _WORKER}
    monkeypatch.setattr(broker.OwnedNatsBrokerControlPort, "_active", lambda *_: True)
    owner_calls = 0
    daemon_calls = 0

    def read_owner(self: object, *, deadline: Deadline) -> OwnerEvidence:
        nonlocal owner_calls
        owner_calls += 1
        return _OWNER

    def observe(
        pins: docker.DockerReadPins, *, deadline: Deadline
    ) -> docker.DaemonMetadataResult:
        nonlocal daemon_calls
        daemon_calls += 1
        return docker.DaemonMetadataResult(
            docker.DaemonMetadataStatus.MATCHED_METADATA, "a" * 64
        )

    monkeypatch.setattr(
        broker.OwnedNatsBrokerControlPort, "read_signed_owner", read_owner
    )
    monkeypatch.setattr(docker, "observe_daemon_metadata", observe)
    monkeypatch.setattr(
        docker,
        "prepare_daemon_read",
        lambda pins, *, deadline: process.PrivateProcessRequest(
            argv=(
                pins.executable,
                "--config",
                pins.config_directory,
                "--host",
                pins.endpoint,
                "info",
            ),
            cwd=pins.cwd,
            env=dict(pins.environment),
            stdin=b"",
        ),
    )

    def run(
        request: process.PrivateProcessRequest, *, deadline: Deadline
    ) -> process.PrivateProcessResult:
        now["value"] = 21.0
        return _successful_process(_inspect_lines())

    monkeypatch.setattr(process, "run_private_process", run)

    with pytest.raises(transport_port.TransportPortNotReady):
        port.read_policy(_OWNER, _WORKER, deadline=deadline)

    assert owner_calls == 1
    assert daemon_calls == 1


def test_policy_does_not_read_owner_after_post_inspect_daemon_check_expires(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    port = _port()
    now = {"value": 0.0}
    deadline = Deadline.after(20.0, clock=lambda: now["value"])
    port._broker._owner = _OWNER
    port._broker._baseline = RuntimeEvidence("a" * 64, "b" * 64, (_WORKER,))
    port._broker._by_service = {"outbox-worker": _WORKER}
    port._broker._by_id = {_WORKER.container_id: _WORKER}
    monkeypatch.setattr(broker.OwnedNatsBrokerControlPort, "_active", lambda *_: True)
    owner_calls = 0
    daemon_calls = 0

    def read_owner(self: object, *, deadline: Deadline) -> OwnerEvidence:
        nonlocal owner_calls
        owner_calls += 1
        return _OWNER

    def observe(
        pins: docker.DockerReadPins, *, deadline: Deadline
    ) -> docker.DaemonMetadataResult:
        nonlocal daemon_calls
        daemon_calls += 1
        if daemon_calls == 2:
            now["value"] = 21.0
            return docker.DaemonMetadataResult(docker.DaemonMetadataStatus.NOT_READY)
        return docker.DaemonMetadataResult(
            docker.DaemonMetadataStatus.MATCHED_METADATA, "a" * 64
        )

    monkeypatch.setattr(
        broker.OwnedNatsBrokerControlPort, "read_signed_owner", read_owner
    )
    monkeypatch.setattr(docker, "observe_daemon_metadata", observe)
    monkeypatch.setattr(
        docker,
        "prepare_daemon_read",
        lambda pins, *, deadline: process.PrivateProcessRequest(
            argv=(
                pins.executable,
                "--config",
                pins.config_directory,
                "--host",
                pins.endpoint,
                "info",
            ),
            cwd=pins.cwd,
            env=dict(pins.environment),
            stdin=b"",
        ),
    )
    monkeypatch.setattr(
        process,
        "run_private_process",
        lambda request, *, deadline: _successful_process(_inspect_lines()),
    )

    with pytest.raises(transport_port.TransportPortNotReady):
        port.read_policy(_OWNER, _WORKER, deadline=deadline)

    assert daemon_calls == 2
    assert owner_calls == 1


def test_policy_rejects_caller_worker_before_inspect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    port = _port()
    port._broker._owner = _OWNER
    port._broker._baseline = RuntimeEvidence("a" * 64, "b" * 64, (_WORKER,))
    port._broker._by_service = {"outbox-worker": _WORKER}
    monkeypatch.setattr(broker.OwnedNatsBrokerControlPort, "_active", lambda *_: True)
    monkeypatch.setattr(
        broker.OwnedNatsBrokerControlPort,
        "read_signed_owner",
        lambda *_args, **_kwargs: _OWNER,
    )
    called = False

    def should_not_run(
        *_args: object, **_kwargs: object
    ) -> process.PrivateProcessResult:
        nonlocal called
        called = True
        return _successful_process(b"{}\n")

    monkeypatch.setattr(process, "run_private_process", should_not_run)
    foreign_worker = replace(_WORKER, container_id="1" * 64)

    with pytest.raises(transport_port.TransportPortNotReady):
        port.read_policy(_OWNER, foreign_worker, deadline=_deadline())

    assert not called


def test_policy_output_and_errors_do_not_include_unrelated_environment_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    port = _port()
    port._broker._owner = _OWNER
    port._broker._baseline = RuntimeEvidence("a" * 64, "b" * 64, (_WORKER,))
    port._broker._by_service = {"outbox-worker": _WORKER}
    port._broker._by_id = {_WORKER.container_id: _WORKER}
    monkeypatch.setattr(broker.OwnedNatsBrokerControlPort, "_active", lambda *_: True)
    monkeypatch.setattr(
        broker.OwnedNatsBrokerControlPort,
        "read_signed_owner",
        lambda *_args, **_kwargs: _OWNER,
    )
    monkeypatch.setattr(
        docker,
        "observe_daemon_metadata",
        lambda *_args, **_kwargs: docker.DaemonMetadataResult(
            docker.DaemonMetadataStatus.MATCHED_METADATA, "a" * 64
        ),
    )
    monkeypatch.setattr(
        docker,
        "prepare_daemon_read",
        lambda *_args, **_kwargs: process.PrivateProcessRequest(
            argv=("docker", "--config", "pin", "--host", "endpoint", "info"),
            cwd="C:\\private\\repo",
            env={},
            stdin=b"",
        ),
    )
    secret = secrets.token_urlsafe(24)
    monkeypatch.setattr(
        process,
        "run_private_process",
        lambda *_args, **_kwargs: _successful_process(
            _inspect_lines(env=(f"OUTBOX_BATCH_SIZE={secret}",))
        ),
    )

    with pytest.raises(transport_port.TransportPortNotReady) as raised:
        port.read_policy(_OWNER, _WORKER, deadline=_deadline())

    assert secret not in str(raised.value)
    assert secret not in repr(raised.value)
    assert secret not in repr(port)


def test_policy_template_projects_only_public_worker_fields() -> None:
    template = transport_port._POLICY_INSPECT_FORMAT

    assert "DATABASE_URL" not in template
    assert "NATS_URL" not in template
    assert 'split . "="' in template
    assert "outbox_poll_interval_seconds" in template
    assert "outbox_batch_size" in template
    assert "outbox_max_retries" in template
    assert ".Config.Env" in template
    assert "{{range .Config.Env}}" in template
    assert "{{println}}{{json .}}" in template
    assert "{{println}}{{range .Config.Env}}" not in template
    assert "{{println (json .)}}" not in template


def _dockerfile_copy_sources(dockerfile: str) -> list[list[str]]:
    active = [
        line
        for line in dockerfile.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    folded = re.sub(r"\\\s*\n\s*", " ", "\n".join(active))
    instructions: list[list[str]] = []
    for raw in folded.splitlines():
        parts = raw.strip().split(None, 1)
        if len(parts) < 2 or parts[0].upper() not in {"COPY", "ADD"}:
            continue
        rest = parts[1].strip()
        while rest.startswith("--"):
            flag_split = rest.split(None, 1)
            rest = flag_split[1].strip() if len(flag_split) == 2 else ""
        if rest.startswith("["):
            parsed = json.loads(rest)
            assert isinstance(parsed, list)
            tokens = [str(item) for item in parsed]
        else:
            tokens = shlex.split(rest)
        if len(tokens) >= 2:
            instructions.append(tokens[:-1])
    return instructions


def test_policy_static_defaults_remain_bound_to_effective_worker_sources() -> None:
    repo = Path(__file__).parents[1]
    notifications = (repo / "app/core/config/notifications.py").read_text(
        encoding="utf-8"
    )
    infrastructure = (repo / "app/core/di/infrastructure.py").read_text(
        encoding="utf-8"
    )
    worker = (repo / "app/workers/outbox.py").read_text(encoding="utf-8")
    full = (repo / "docker-compose.full.yml").read_text(encoding="utf-8")
    live = (repo / "docker-compose.live.yml").read_text(encoding="utf-8")
    dockerfile = (repo / "backend.Dockerfile").read_text(encoding="utf-8")
    config_base = (repo / "app/core/config/base.py").read_text(encoding="utf-8")

    assert "outbox_poll_interval_seconds: float = 5.0" in notifications
    assert "outbox_batch_size: int = 20" in notifications
    assert "outbox_max_retries: int = 5" in notifications
    assert "poll_interval=settings.outbox_poll_interval_seconds" in infrastructure
    assert "batch_size=settings.outbox_batch_size" in infrastructure
    assert "max_retries=settings.outbox_max_retries" in infrastructure
    assert "settings.outbox_poll_interval_seconds" in worker
    assert "settings.outbox_batch_size" in worker
    assert "settings.outbox_max_retries" in worker
    assert "command: python -m app.workers.outbox" in full
    assert "outbox-worker:\n    environment: *live-delivery" in live
    assert "COPY --chown=app:app app ./app" in dockerfile
    copy_sources = _dockerfile_copy_sources(dockerfile)
    assert copy_sources
    for sources in copy_sources:
        for source in sources:
            basename = source.rstrip("/").rsplit("/", 1)[-1]
            assert not basename.startswith(".env"), f"Dockerfile copies {source!r}"
    dockerignore_lines = [
        line.strip()
        for line in (repo / ".dockerignore").read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    assert ".env" in dockerignore_lines
    assert ".env.*" in dockerignore_lines
    settings_sources = (repo / "app/core/settings_sources.py").read_text(
        encoding="utf-8"
    )
    assert "from app.core.settings_sources import (" in config_base
    assert "    resolve_env_file," in config_base
    assert "return resolve_env_file(base_dir, logger=_logger)" in config_base
    assert "_ENV_FILE = _resolve_env_file(_PROJECT_ROOT)" in config_base
    assert 'env_override = os.environ.get("ENV_FILE_PATH")' in settings_sources
    assert "case_sensitive=False" in config_base


def test_transport_forwards_only_exact_runtime_diagnostic(monkeypatch):
    from scripts.owned_nats_coordinator import RuntimeObservationPhase

    port = _port()
    for supplied, expected in (
        (RuntimeObservationPhase.DAEMON, RuntimeObservationPhase.DAEMON),
        ("daemon", None),
        (None, None),
    ):
        monkeypatch.setattr(
            OwnedCoreRuntimePort,
            "runtime_diagnostic",
            property(lambda _self, value=supplied: value),
            raising=False,
        )
        assert port.runtime_diagnostic is expected


@pytest.mark.parametrize(
    ("overrides", "expected"),
    (
        ((), WorkerPolicy(5.0, 20, 5)),
        (
            (
                "OUTBOX_POLL_INTERVAL_SECONDS=2.5",
                "OUTBOX_BATCH_SIZE=4",
                "OUTBOX_MAX_RETRIES=5",
            ),
            WorkerPolicy(2.5, 4, 5),
        ),
    ),
)
def test_policy_projection_through_real_docker_cli(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    overrides: tuple[str, ...],
    expected: WorkerPolicy,
) -> None:
    import http.server
    import os
    import shutil
    import sys
    import threading
    import time
    from urllib.parse import urlsplit

    if not process._process_tree_containment_available():
        assert os.environ.get("GITHUB_ACTIONS") != "true", (
            "required hosted formatter lane must support process containment"
        )
        spawn_attempts: list[bool] = []

        def forbid_spawn(*_args: object, **_kwargs: object) -> None:
            spawn_attempts.append(True)
            raise AssertionError("unsupported containment must not spawn a child")

        monkeypatch.setattr(process.subprocess, "Popen", forbid_spawn)
        refused = process.run_private_process(
            process.PrivateProcessRequest(
                argv=(sys.executable, "-c", "pass"),
                cwd=str(tmp_path),
                env={},
                stdin=b"",
                stdout_limit=4096,
                stderr_limit=1024,
                input_limit=0,
            ),
            deadline=Deadline.after(15.0, clock=time.monotonic),
        )
        assert refused.outcome is process.ProcessOutcome.CONTAINMENT_UNAVAILABLE
        assert refused.local_cleanup is process.LocalCleanup.NOT_STARTED
        assert refused.stdout == refused.stderr == b""
        assert spawn_attempts == []
        return

    docker_cli = shutil.which("docker")
    assert docker_cli is not None, (
        "Docker CLI is required for this formatter regression"
    )

    api_version = "1.44"
    worker_id = _WORKER.container_id
    inspect_path = f"/v{api_version}/containers/{worker_id}/json"
    ping_paths = {"/_ping", f"/v{api_version}/_ping"}
    version_paths = {"/version", f"/v{api_version}/version"}
    private_marker = "synthetic-unrelated-environment-value"
    inspect_json = json.dumps(
        {
            "Id": worker_id,
            "Name": "/synthetic-outbox-worker",
            "Config": {
                "Labels": {
                    "com.docker.compose.project": _OWNER.project_name,
                    "com.docker.compose.service": "outbox-worker",
                    "com.docker.compose.oneoff": "False",
                },
                "Cmd": ["python", "-m", "app.workers.outbox"],
                "Entrypoint": ["/usr/bin/tini", "--"],
                "Env": [
                    f"DATABASE_URL={private_marker}",
                    f"NATS_URL={private_marker}",
                    *overrides,
                ],
            },
            "State": {"Running": True, "Status": "running"},
        },
        separators=(",", ":"),
    ).encode("utf-8")
    version_json = json.dumps(
        {"ApiVersion": api_version, "MinAPIVersion": "1.24"},
        separators=(",", ":"),
    ).encode("ascii")
    requests: list[tuple[str, str]] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def setup(self) -> None:
            super().setup()
            self.connection.settimeout(2)

        def log_message(self, _format: str, *_args: object) -> None:
            return

        def do_GET(self) -> None:
            self._respond()

        def do_HEAD(self) -> None:
            self._respond()

        def _respond(self) -> None:
            path = urlsplit(self.path).path
            requests.append((self.command, path))
            if path in ping_paths:
                status, body, content_type = 200, b"OK", "text/plain"
            elif path in version_paths:
                status, body, content_type = 200, version_json, "application/json"
            elif path == inspect_path and self.command == "GET":
                status, body, content_type = 200, inspect_json, "application/json"
            else:
                status, body, content_type = 404, b"", "text/plain"
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Api-Version", api_version)
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD" and body:
                self.wfile.write(body)
            self.close_connection = True

    config_dir = tmp_path / "empty-docker-config"
    config_dir.mkdir()
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = False
    server.block_on_close = True
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    host = f"tcp://127.0.0.1:{server.server_address[1]}"
    try:
        result = process.run_private_process(
            process.PrivateProcessRequest(
                argv=(
                    docker_cli,
                    "--config",
                    str(config_dir),
                    "--host",
                    host,
                    "inspect",
                    "--type",
                    "container",
                    "--format",
                    transport_port._POLICY_INSPECT_FORMAT,
                    worker_id,
                ),
                cwd=str(tmp_path),
                env={
                    "HOME": str(tmp_path),
                    "PATH": os.environ.get("PATH", os.defpath),
                    "DOCKER_CONFIG": str(config_dir),
                    "DOCKER_HOST": host,
                    "DOCKER_API_VERSION": api_version,
                    "NO_PROXY": "127.0.0.1,localhost",
                    "no_proxy": "127.0.0.1,localhost",
                },
                stdin=b"",
                stdout_limit=4096,
                stderr_limit=1024,
                input_limit=0,
            ),
            deadline=Deadline.after(15.0, clock=time.monotonic),
        )
    finally:
        server.shutdown()
        thread.join(timeout=2)
        server.server_close()
        assert not thread.is_alive(), "synthetic Docker API thread did not stop"

    assert result.outcome is process.ProcessOutcome.EXITED, result.outcome.value
    assert result.returncode == 0, f"docker inspect exited {result.returncode}"
    assert result.local_cleanup is process.LocalCleanup.CONFIRMED
    assert result.stderr == b""
    assert ("GET", inspect_path) in requests
    assert {path for _method, path in requests} <= (
        ping_paths | version_paths | {inspect_path}
    )
    assert private_marker.encode("ascii") not in result.stdout
    assert b"DATABASE_URL" not in result.stdout
    assert b"NATS_URL" not in result.stdout
    assert result.stdout.endswith(b"\n")
    assert not result.stdout.endswith(b"\n\n"), (
        "template must leave only Docker CLI's final newline"
    )
    assert (
        transport_port._decode_worker_policy_inspect(
            result.stdout, owner=_OWNER, worker=_WORKER
        )
        == expected
    )


@pytest.mark.parametrize(
    "failure",
    [None, TimeoutError("synthetic-private"), RuntimeError("synthetic-private")],
)
def test_http500_diagnostic_preserves_single_post_and_original_failure(
    monkeypatch, failure
) -> None:
    from uuid import uuid4

    from scripts.owned_nats_coordinator import (
        BackendFailureCategory,
        BackendFailureDiagnostic,
        BackendFailureKind,
        MessagePostEvidence,
    )

    port = _port()
    request_id = str(uuid4())
    calls = []

    def send(self, *args, **kwargs):
        calls.append("post")
        self._send_request_id = request_id
        return MessagePostEvidence(500, None)

    monkeypatch.setattr(http.OwnedNatsHttpPort, "send_message_once", send)
    monkeypatch.setattr(
        SignedOwnerLeasePort, "read_signed_owner", lambda *args, **kwargs: _OWNER
    )
    projected = BackendFailureDiagnostic(
        BackendFailureCategory.DATABASE, BackendFailureKind.PROGRAMMING, "42501"
    )

    def capture(*args, deadline, **kwargs):
        calls.append("capture")
        assert args[3] == request_id
        assert deadline.expires_at <= 5.0
        if failure is not None:
            raise failure
        return projected

    monkeypatch.setattr(transport_port, "capture_backend_failure", capture)
    response = port.send_message_once("chat", "content", deadline=_deadline())
    assert response.status_code == 500
    assert response.phase is None
    if failure is None:
        assert response.backend_diagnostic == projected
    else:
        from scripts.owned_nats_coordinator import BackendCaptureStage

        assert response.backend_diagnostic is not None
        assert response.backend_diagnostic.category is BackendFailureCategory.UNKNOWN
        assert (
            response.backend_diagnostic.capture_stage
            is BackendCaptureStage.OWNER_BEFORE
        )
    assert calls == ["post", "capture"]
    assert port._http._send_request_id is None
    assert request_id not in repr(response)
    assert "synthetic-private" not in repr(response)


def test_no_diagnostic_read_without_primary_deadline_reserve(monkeypatch) -> None:
    from uuid import uuid4

    from scripts.owned_nats_coordinator import MessagePostEvidence

    port = _port()

    def send(self, *args, **kwargs):
        self._send_request_id = str(uuid4())
        return MessagePostEvidence(500, None)

    monkeypatch.setattr(http.OwnedNatsHttpPort, "send_message_once", send)

    def forbidden(*args, **kwargs):
        pytest.fail("diagnostic read cannot consume restoration budget")

    monkeypatch.setattr(transport_port, "capture_backend_failure", forbidden)
    response = port.send_message_once(
        "chat", "content", deadline=Deadline.after(0.5, clock=lambda: _NOW)
    )
    assert response.status_code == 500
    from scripts.owned_nats_coordinator import BackendCaptureStage

    assert response.backend_diagnostic is not None
    assert (
        response.backend_diagnostic.capture_stage
        is BackendCaptureStage.DEADLINE_RESERVE
    )
    assert port._http._send_request_id is None


def test_read_admission_preserves_two_argument_cast_and_delegation(monkeypatch) -> None:
    from scripts.owned_nats_coordinator import AdmissionEvidence

    port = _port()
    deadline = _deadline()
    postgres = replace(_WORKER, service="postgres")
    sentinel = object.__new__(AdmissionEvidence)
    calls = []

    def read(self, owner, target, *, deadline):
        calls.append((self, owner, target, deadline))
        return sentinel

    monkeypatch.setattr(sql.OwnedNatsSqlAdapter, "read_admission", read)
    assert port.read_admission(_OWNER, postgres, deadline=deadline) is sentinel
    assert calls == [(port._sql, _OWNER, postgres, deadline)]


@pytest.mark.parametrize(
    "mode, expected_stage, expected_owner_reads, expected_captures",
    [
        ("missing_request_id", "request_id", 0, 0),
        ("owner_before_raises", "owner_before", 1, 0),
        ("owner_after_changed", "owner_after", 2, 1),
        ("owner_after_raises", "owner_after", 2, 1),
        ("unmatched_owner_equal", "projection_unmatched", 2, 1),
        ("unmatched_owner_raises", "owner_after", 2, 1),
        ("unmatched_owner_changed", "owner_after", 2, 1),
    ],
)
def test_capture_owner_boundaries_and_failure_precedence(
    monkeypatch, mode, expected_stage, expected_owner_reads, expected_captures
):
    from uuid import uuid4

    from scripts.owned_nats_coordinator import (
        BackendCaptureStage,
        BackendFailureCategory,
        BackendFailureDiagnostic,
        BackendFailureKind,
        MessagePostEvidence,
    )

    port = _port()
    request_id = str(uuid4())
    calls = []
    owners = []
    original_deadline = _deadline()
    correlated = BackendFailureDiagnostic(
        BackendFailureCategory.DATABASE, BackendFailureKind.PROGRAMMING, "42501"
    )

    def send(self, *args, deadline):
        calls.append("post")
        assert deadline is original_deadline
        self._send_request_id = None if mode == "missing_request_id" else request_id
        return MessagePostEvidence(500, None)

    def owner_read(self, *, deadline):
        calls.append("owner")
        owners.append(deadline)
        assert deadline.expires_at == 5.0
        if len(owners) == 1 and mode == "owner_before_raises":
            raise RuntimeError("synthetic-private-owner-before")
        if len(owners) == 2:
            if mode in {"owner_after_raises", "unmatched_owner_raises"}:
                raise RuntimeError("synthetic-private-owner-after")
            if mode in {"owner_after_changed", "unmatched_owner_changed"}:
                return replace(_OWNER, source_sha="e" * 40)
        return _OWNER

    def capture(*args, deadline, recorder):
        calls.append("capture")
        assert deadline is owners[0]
        assert args[3] == request_id
        if mode.startswith("unmatched_"):
            recorder.record(BackendCaptureStage.PROJECTION_UNMATCHED)
            return None
        return correlated

    monkeypatch.setattr(http.OwnedNatsHttpPort, "send_message_once", send)
    monkeypatch.setattr(SignedOwnerLeasePort, "read_signed_owner", owner_read)
    monkeypatch.setattr(transport_port, "capture_backend_failure", capture)
    response = port.send_message_once("chat", "content", deadline=original_deadline)

    assert response.status_code == 500
    assert response.phase is None
    assert response.backend_diagnostic is not None
    assert response.backend_diagnostic.category is BackendFailureCategory.UNKNOWN
    assert response.backend_diagnostic.kind is BackendFailureKind.UNKNOWN
    assert response.backend_diagnostic.sqlstate == "UNKNOWN"
    assert response.backend_diagnostic.capture_stage.value == expected_stage
    assert response.backend_diagnostic != correlated
    assert calls.count("post") == 1
    assert calls.count("owner") == expected_owner_reads
    assert calls.count("capture") == expected_captures
    assert all(deadline is owners[0] for deadline in owners)
    assert port._http._send_request_id is None
    assert request_id not in repr(response)
    assert "synthetic-private" not in repr(response)
