"""Disposable-target guards of the restore drill, exercised without Docker."""

from __future__ import annotations

import http.client
import json
import secrets
import subprocess
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import psycopg
import pytest

from scripts import backup_db
from scripts import restore_drill_targets as targets
from tests.helpers.restore_drill_fakes import FakeDocker, completed

ROOT = Path(__file__).resolve().parents[1]


def _digest() -> str:
    return "sha256:" + secrets.token_hex(32)


def _compose(postgres: str, minio: str) -> str:
    return (
        "services:\n"
        "  postgres:\n"
        f"    image: {postgres}\n"
        "    ports:\n"
        '      - "127.0.0.1:55432:5432"\n'
        "  redis:\n"
        "    image: redis:8.10.2-alpine\n"
        "  minio:\n"
        f"    image: {minio}\n"
    )


def _cli(fake: FakeDocker, secret_values: tuple[str, ...] = ()) -> targets.DockerCli:
    def redact(text: str) -> str:
        for value in secret_values:
            text = text.replace(value, "***")
        return text

    return targets.DockerCli(
        "docker", runner=fake, environ={"PATH": "x"}, redact=redact
    )


def _registry(tmp_path: Path) -> targets.ResourceRegistry:
    identity = targets.RunIdentity.new()
    return targets.ResourceRegistry(
        identity, tmp_path / f"run-{identity.run_id}" / "state.json"
    )


# ------------------------------------------------------------- images


def test_images_are_read_from_the_pinned_sandbox_compose_file() -> None:
    images = targets.parse_sandbox_images(
        (ROOT / "docker-compose.sandbox.yml").read_text(encoding="utf-8")
    )
    assert set(images) == {"postgres", "object_store"}
    assert all("@sha256:" in reference for reference in images.values())
    assert images["postgres"].startswith("pgvector/pgvector:pg17@")


def test_images_without_an_immutable_digest_are_refused() -> None:
    good = f"pgvector/pgvector:pg17@{_digest()}"
    for bad in ("pgvector/pgvector:latest", "pgvector/pgvector:pg17", "x@sha256:abc"):
        with pytest.raises(targets.DrillError, match="digest-pinned"):
            targets.parse_sandbox_images(_compose(bad, good))
        with pytest.raises(targets.DrillError, match="digest-pinned"):
            targets.parse_sandbox_images(_compose(good, bad))


def test_a_missing_service_is_refused() -> None:
    with pytest.raises(targets.DrillError, match="postgres"):
        targets.parse_sandbox_images("services:\n  minio:\n    image: a/b@" + _digest())


# ---------------------------------------------------------- identity


def test_names_and_labels_belong_to_one_run() -> None:
    identity = targets.RunIdentity.new()
    assert identity.resource_name("src-db").startswith(targets.NAME_PREFIX)
    assert identity.run_id in identity.resource_name("src-db")
    assert identity.restore_database.startswith("restore_")
    assert identity.token not in json.dumps(identity.labels)
    assert identity.token not in repr(identity)
    with pytest.raises(targets.RefusedTargetError):
        targets.RunIdentity(run_id="../etc", token=secrets.token_hex(16))
    with pytest.raises(targets.RefusedTargetError):
        identity.resource_name("Bad Role")


# --------------------------------------------------------- guard


def _guard_with_endpoint() -> tuple[targets.DisposableGuard, targets.RunIdentity, int]:
    identity = targets.RunIdentity.new()
    guard = targets.DisposableGuard(identity)
    guard.register_endpoint("127.0.0.1", 41234, "src-db")
    return guard, identity, 41234


def _is_accepted(check: Callable[..., None], *arguments: str) -> bool:
    """True when the guard lets the target through, False when it refuses it."""
    try:
        check(*arguments)
    except targets.RefusedTargetError:
        return False
    return True


def test_guard_accepts_only_registered_loopback_endpoints() -> None:
    guard, identity, port = _guard_with_endpoint()
    source_url = (
        f"postgresql://u:{secrets.token_hex(4)}@127.0.0.1:{port}"
        f"/{identity.source_database}"
    )
    maintenance_url = f"postgresql://u@127.0.0.1:{port}/postgres"
    store_url = f"http://127.0.0.1:{port}"

    assert _is_accepted(guard.require_database_url, source_url)
    assert _is_accepted(guard.require_database_url, maintenance_url)
    assert _is_accepted(guard.require_object_store, store_url, identity.backup_bucket)


@pytest.mark.parametrize(
    "url",
    [
        "postgresql://u@db.example.test:41234/{db}",
        "postgresql://u@10.0.0.5:41234/{db}",
        "postgresql://u@localhost:41234/{db}",
        "postgresql://u@[::1]:41234/{db}",
        "postgresql://u@127.0.0.1:5432/{db}",
        "postgresql://u@127.0.0.1/{db}",
        "postgresql://u@127.0.0.1:41234/university",
        "postgresql://u@127.0.0.1:41234/postgres_other",
        "postgresql://u@127.0.0.1:notaport/{db}",
    ],
)
def test_guard_refuses_foreign_database_targets(url: str) -> None:
    guard, identity, _ = _guard_with_endpoint()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_database_url(url.format(db=identity.source_database))


@pytest.mark.parametrize(
    ("endpoint", "bucket"),
    [
        ("https://127.0.0.1:41234", "{b}"),
        ("http://s3.example.test:41234", "{b}"),
        ("http://127.0.0.1:9000", "{b}"),
        ("http://127.0.0.1:41234", "uploads"),
        ("http://127.0.0.1:41234", "{b}-other"),
        ("http://127.0.0.1:bad", "{b}"),
    ],
)
def test_guard_refuses_foreign_object_store_targets(endpoint: str, bucket: str) -> None:
    guard, identity, _ = _guard_with_endpoint()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_object_store(endpoint, bucket.format(b=identity.source_bucket))


def test_guard_refuses_registration_outside_loopback_and_forgets_endpoints() -> None:
    guard, _identity, port = _guard_with_endpoint()
    for host, number in (("192.0.2.7", 41235), ("127.0.0.1", 80), ("10.0.0.1", 41236)):
        with pytest.raises(targets.RefusedTargetError):
            guard.register_endpoint(host, number, "x")
    guard.forget_endpoint("src-db")
    with pytest.raises(targets.RefusedTargetError):
        guard.require_database_url(f"postgresql://u@127.0.0.1:{port}/postgres")


# ------------------------------------------------------ environment


def test_remote_docker_daemons_are_refused() -> None:
    fake = FakeDocker()
    targets.require_local_docker(_cli(fake), {})
    targets.require_local_docker(
        _cli(fake), {"DOCKER_HOST": "npipe:////./pipe/docker_engine"}
    )
    with pytest.raises(targets.RefusedTargetError, match="DOCKER_HOST"):
        targets.require_local_docker(
            _cli(fake), {"DOCKER_HOST": "tcp://203.0.113.9:2375"}
        )
    fake.context_host = "ssh://ops@build.example.test"
    with pytest.raises(targets.RefusedTargetError, match="context"):
        targets.require_local_docker(_cli(fake), {})


def test_missing_images_stop_the_drill_and_nothing_is_pulled() -> None:
    fake = FakeDocker()
    fake.images_present = False
    with pytest.raises(targets.DrillError, match="does not pull"):
        targets.require_images_present(_cli(fake), {"postgres": "p@sha256:" + "0" * 64})
    assert not any(command[0] == "pull" for command in fake.commands)


def test_low_disk_space_is_refused() -> None:
    low = SimpleNamespace(free=targets.MIN_FREE_DISK_BYTES - 1)
    enough = SimpleNamespace(free=targets.MIN_FREE_DISK_BYTES)
    with pytest.raises(targets.DrillError, match="MiB free"):
        targets.require_free_disk(Path("."), usage=lambda _path: low)
    assert targets.require_free_disk(Path("."), usage=lambda _path: enough) > 0


def test_docker_cli_reports_failures_without_secrets_and_never_reads_stdin() -> None:
    secret = secrets.token_hex(12)
    seen: dict[str, Any] = {}

    def runner(command: list[str], **kwargs: Any) -> Any:
        seen.update(kwargs)
        return completed(1, stderr=f"denied for {secret}")

    cli = targets.DockerCli(
        "docker", runner=runner, environ={}, redact=lambda t: t.replace(secret, "***")
    )
    with pytest.raises(targets.DrillError) as caught:
        cli.run(["run", "x"])
    assert secret not in str(caught.value)
    assert seen["stdin"] is subprocess.DEVNULL
    assert seen["check"] is False


def test_docker_cli_turns_timeouts_and_missing_executables_into_drill_errors() -> None:
    def timeout(command: list[str], **kwargs: Any) -> Any:
        raise subprocess.TimeoutExpired(command, 1)

    def missing(command: list[str], **kwargs: Any) -> Any:
        raise FileNotFoundError

    with pytest.raises(targets.DrillError, match="timed out"):
        targets.DockerCli("docker", runner=timeout, environ={}).run(["ps"])
    with pytest.raises(targets.DrillError, match="could not be started"):
        targets.DockerCli("docker", runner=missing, environ={}).run(["ps"])
    with pytest.raises(targets.DrillError, match="not on PATH"):
        targets.find_docker(lambda _name: None)
    assert targets.find_docker(lambda _name: "C:/docker.exe") == "C:/docker.exe"


def test_wait_until_is_bounded() -> None:
    now = [0.0]

    def clock() -> float:
        return now[0]

    def pause(seconds: float) -> None:
        now[0] += seconds

    calls: list[int] = []

    def never_ready() -> bool:
        calls.append(1)
        return False

    with pytest.raises(targets.DrillError, match="not ready within 3 s"):
        targets.wait_until(
            never_ready,
            what="thing",
            timeout_seconds=3,
            interval_seconds=1,
            monotonic=clock,
            pause=pause,
        )
    assert len(calls) == 4
    outcomes: Iterator[bool | None] = iter([None, False, True])

    def flaky() -> bool:
        value = next(outcomes)
        if value is None:
            raise OSError("refused")
        return value

    targets.wait_until(
        flaky,
        what="thing",
        timeout_seconds=10,
        interval_seconds=1,
        monotonic=clock,
        pause=pause,
    )


# ------------------------------------------------------- provisioning


def _start_database(
    fake: FakeDocker,
    registry: targets.ResourceRegistry,
    guard: targets.DisposableGuard,
    password: str,
) -> targets.DatabaseEndpoint:
    return targets.start_database(
        _cli(fake),
        registry,
        guard,
        role="src-db",
        image="pgvector/pgvector:pg17@sha256:" + "1" * 64,
        database=registry.identity.source_database,
        user="drill_admin",
        password=password,
    )


def test_database_container_is_labelled_limited_loopback_only_and_secret_free_in_argv(
    tmp_path: Path,
) -> None:
    fake = FakeDocker()
    registry = _registry(tmp_path)
    guard = targets.DisposableGuard(registry.identity)
    password = secrets.token_hex(16)

    endpoint = _start_database(fake, registry, guard, password)

    run = next(command for command in fake.commands if command[0] == "run")
    assert password not in " ".join(
        token for command in fake.commands for token in command
    )
    assert run[run.index("--pull") + 1] == "never"
    assert run[run.index("--publish") + 1] == "127.0.0.1::5432"
    assert run[run.index("--restart") + 1] == "no"
    assert "--memory" in run and "--memory-swap" in run and "--cpus" in run
    for forbidden in ("--privileged", "--network", "--pid", "--cap-add", "--user"):
        assert forbidden not in run
    mounts = [run[i + 1] for i, item in enumerate(run) if item == "--volume"]
    assert len(mounts) == 1 and mounts[0].startswith(
        registry.identity.resource_name("src-db")
    )
    assert f"{targets.RUN_LABEL}={registry.identity.run_id}" in run
    assert fake.environments[fake.commands.index(run)]["POSTGRES_PASSWORD"] == password
    assert endpoint.port == 40001
    assert password not in repr(endpoint)
    guard.require_database_url(endpoint.url())
    saved = json.loads(
        (tmp_path / f"run-{registry.identity.run_id}" / "state.json").read_text()
    )
    assert password not in json.dumps(saved)
    assert {item["kind"] for item in saved["resources"]} == {"container", "volume"}


def test_resources_are_recorded_before_docker_creates_them(tmp_path: Path) -> None:
    fake = FakeDocker()
    registry = _registry(tmp_path)
    state = tmp_path / f"run-{registry.identity.run_id}" / "state.json"
    recorded_before_create: list[bool] = []
    original = fake.__call__

    def watching(command: list[str], **kwargs: Any) -> Any:
        if command[1:3] == ["volume", "create"]:
            recorded_before_create.append(state.is_file())
        return original(command, **kwargs)

    cli = targets.DockerCli("docker", runner=watching, environ={})
    targets.start_database(
        cli,
        registry,
        targets.DisposableGuard(registry.identity),
        role="src-db",
        image="i@sha256:" + "2" * 64,
        database=registry.identity.source_database,
        user="drill_admin",
        password=secrets.token_hex(8),
    )
    assert recorded_before_create == [True]


def test_a_published_port_outside_loopback_is_refused(tmp_path: Path) -> None:
    fake = FakeDocker()
    fake.published_host = "192.0.2.7"
    registry = _registry(tmp_path)
    with pytest.raises(targets.RefusedTargetError, match="loopback"):
        _start_database(
            fake, registry, targets.DisposableGuard(registry.identity), "pw-123456"
        )


def test_object_store_waits_for_its_status_endpoint_on_loopback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    requested: list[tuple[str, int, str]] = []

    class FakeConnection:
        def __init__(self, host: str, port: int, timeout: float) -> None:
            self.host, self.port = host, port

        def request(self, method: str, path: str) -> None:
            requested.append((self.host, self.port, path))

        def getresponse(self) -> Any:
            return SimpleNamespace(status=200)

        def close(self) -> None:
            return None

    monkeypatch.setattr(http.client, "HTTPConnection", FakeConnection)
    fake = FakeDocker()
    registry = _registry(tmp_path)
    guard = targets.DisposableGuard(registry.identity)
    access, secret = f"drill{secrets.token_hex(4)}", secrets.token_hex(16)

    endpoint = targets.start_object_store(
        _cli(fake),
        registry,
        guard,
        role="src-s3",
        image="s@sha256:" + "3" * 64,
        bucket=registry.identity.source_bucket,
        access_key=access,
        secret_key=secret,
    )

    assert requested == [("127.0.0.1", 40001, "/status")]
    assert secret not in " ".join(
        token for command in fake.commands for token in command
    )
    guard.require_object_store(endpoint.endpoint_url, registry.identity.source_bucket)
    assert secret not in repr(endpoint)


# ---------------------------------------------------------- ownership


def _provisioned(tmp_path: Path) -> tuple[FakeDocker, targets.ResourceRegistry]:
    fake = FakeDocker()
    registry = _registry(tmp_path)
    _start_database(
        fake, registry, targets.DisposableGuard(registry.identity), "pw-abcdef"
    )
    return fake, registry


def test_cleanup_removes_containers_before_volumes_and_verifies_absence(
    tmp_path: Path,
) -> None:
    fake, registry = _provisioned(tmp_path)
    outcome = targets.cleanup_resources(_cli(fake), registry)
    assert outcome["leftovers"] == []
    assert [item.split()[0] for item in outcome["removed"]] == ["container", "volume"]
    assert not fake.containers and not fake.volumes
    removals = [c for c in fake.commands if c[0] == "rm" or c[:2] == ["volume", "rm"]]
    assert [c[0] for c in removals] == ["rm", "volume"]
    assert targets.cleanup_resources(_cli(fake), registry) == {
        "removed": [],
        "leftovers": [],
    }


def test_cleanup_can_be_limited_to_some_roles(tmp_path: Path) -> None:
    fake, registry = _provisioned(tmp_path)
    outcome = targets.cleanup_resources(_cli(fake), registry, roles=("other",))
    assert outcome == {"removed": [], "leftovers": []}
    assert fake.containers


def test_a_container_without_this_runs_labels_is_never_removed(tmp_path: Path) -> None:
    fake, registry = _provisioned(tmp_path)
    name = registry.identity.resource_name("src-db")
    other = targets.RunIdentity.new()
    for labels in ({}, other.labels, {targets.RUN_LABEL: registry.identity.run_id}):
        fake.containers[name]["Config"]["Labels"] = labels
        outcome = targets.cleanup_resources(_cli(fake), registry)
        assert any("ownership labels" in item for item in outcome["leftovers"])
    assert name in fake.containers
    assert not any(command[0] == "rm" for command in fake.commands)


def test_a_foreign_image_or_name_is_refused(tmp_path: Path) -> None:
    fake, registry = _provisioned(tmp_path)
    resource = next(item for item in registry.resources if item.kind == "container")
    fake.containers[resource.name]["Config"]["Image"] = "someone/else:1"
    with pytest.raises(targets.RefusedTargetError, match="image mismatch"):
        targets.require_owned(_cli(fake), registry.identity, resource)
    fake.containers[resource.name]["Config"]["Image"] = resource.image
    fake.containers[resource.name]["Name"] = "/renamed"
    with pytest.raises(targets.RefusedTargetError, match="name mismatch"):
        targets.require_owned(_cli(fake), registry.identity, resource)


def test_a_volume_with_foreign_labels_is_left_alone(tmp_path: Path) -> None:
    fake, registry = _provisioned(tmp_path)
    volume = next(item for item in registry.resources if item.kind == "volume")
    fake.volumes[volume.name]["Labels"] = {"owner": "someone else"}
    outcome = targets.cleanup_resources(_cli(fake), registry)
    assert any(
        "volume" in item and "ownership labels" in item for item in outcome["leftovers"]
    )
    assert volume.name in fake.volumes


def test_removal_failures_are_reported_as_leftovers_not_raised(tmp_path: Path) -> None:
    fake, registry = _provisioned(tmp_path)
    fake.fail_removal_of = {registry.identity.resource_name("src-db")}
    outcome = targets.cleanup_resources(_cli(fake), registry)
    assert len(outcome["leftovers"]) == 2
    assert outcome["removed"] == []


def test_an_existing_resource_with_the_planned_name_is_refused(tmp_path: Path) -> None:
    fake = FakeDocker()
    identity = targets.RunIdentity.new()
    targets.require_names_unused(_cli(fake), identity, ("src-db", "tgt-db"))
    fake.labelled(identity.resource_name("tgt-db"), {})
    with pytest.raises(targets.RefusedTargetError, match="already exists"):
        targets.require_names_unused(_cli(fake), identity, ("src-db", "tgt-db"))


def test_unreadable_inspect_output_is_an_error_not_an_absence() -> None:
    identity = targets.RunIdentity.new()
    resource = targets.OwnedResource(
        "container", identity.resource_name("src-db"), "src-db"
    )

    def broken(command: list[str], **kwargs: Any) -> Any:
        return completed(1, stderr="daemon unavailable")

    def garbled(command: list[str], **kwargs: Any) -> Any:
        return completed(0, stdout="not json")

    def wrong_shape(command: list[str], **kwargs: Any) -> Any:
        return completed(0, stdout="[1, 2]")

    for runner, message in (
        (broken, "cannot inspect"),
        (garbled, "unreadable"),
        (wrong_shape, "unexpected"),
    ):
        cli = targets.DockerCli("docker", runner=runner, environ={})
        with pytest.raises(targets.DrillError, match=message):
            targets.require_owned(cli, identity, resource)


# ------------------------------------------------------------- state


def test_state_round_trips_and_forgets(tmp_path: Path) -> None:
    _fake, registry = _provisioned(tmp_path)
    state = tmp_path / f"run-{registry.identity.run_id}" / "state.json"
    loaded = targets.ResourceRegistry.load(state, registry.identity.run_id)
    assert loaded.resources == registry.resources
    assert loaded.identity.owner_fingerprint == registry.identity.owner_fingerprint
    registry.forget_state()
    assert not state.exists()
    with pytest.raises(targets.RefusedTargetError, match="ownership cannot be proved"):
        targets.ResourceRegistry.load(state, registry.identity.run_id)


def test_forget_state_reports_success_and_catches_os_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fake, registry = _provisioned(tmp_path)
    state = tmp_path / f"run-{registry.identity.run_id}" / "state.json"
    real_unlink = Path.unlink

    def failing_unlink(path: Path, missing_ok: bool = False) -> None:
        if path == state:
            raise OSError("permission denied")
        real_unlink(path, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", failing_unlink)
    assert registry.forget_state() is False
    assert state.is_file()

    monkeypatch.setattr(Path, "unlink", real_unlink)
    assert registry.forget_state() is True
    assert not state.exists()
    assert registry.forget_state() is True


def test_state_that_does_not_describe_the_run_is_refused(tmp_path: Path) -> None:
    _, registry = _provisioned(tmp_path)
    state = tmp_path / f"run-{registry.identity.run_id}" / "state.json"
    good = json.loads(state.read_text())

    def attempt(payload: Any, run_id: str | None = None) -> None:
        state.write_text(json.dumps(payload), encoding="utf-8")
        targets.ResourceRegistry.load(state, run_id or registry.identity.run_id)

    other_run = targets.RunIdentity.new().run_id
    with pytest.raises(targets.RefusedTargetError):
        attempt(good, other_run)
    with pytest.raises(targets.RefusedTargetError):
        attempt([])
    with pytest.raises(targets.RefusedTargetError):
        attempt({**good, "schema": 99})
    with pytest.raises(targets.RefusedTargetError):
        attempt({**good, "resources": ["x"]})
    with pytest.raises(targets.RefusedTargetError, match="foreign"):
        attempt({**good, "resources": [{**good["resources"][0], "name": "postgres"}]})
    with pytest.raises(targets.RefusedTargetError, match="foreign"):
        attempt({**good, "resources": [{**good["resources"][0], "kind": "network"}]})
    state.write_text("{", encoding="utf-8")
    with pytest.raises(targets.RefusedTargetError):
        targets.ResourceRegistry.load(state, registry.identity.run_id)


def test_registry_refuses_names_of_other_runs_and_duplicates(tmp_path: Path) -> None:
    registry = _registry(tmp_path)
    foreign = targets.OwnedResource(
        "container", "ue-restore-drill-000000000000-src-db", "src-db"
    )
    with pytest.raises(targets.RefusedTargetError, match="does not belong"):
        registry.plan(foreign)
    own = targets.OwnedResource(
        "container", registry.identity.resource_name("src-db"), "src-db"
    )
    registry.plan(own)
    with pytest.raises(targets.RefusedTargetError, match="already planned"):
        registry.plan(own)
    with pytest.raises(targets.RefusedTargetError, match="unsupported"):
        registry.plan(targets.OwnedResource("network", own.name, "src-db"))


# ------------------------------------------------------ pg tool runner


def _runner(fake: FakeDocker, secret: str = "") -> targets.ContainerPgRunner:
    return targets.ContainerPgRunner(
        _cli(fake, (secret,) if secret else ()),
        "ue-restore-drill-aaaaaaaaaaaa-src-db",
        user="drill_admin",
        redact=lambda text: text.replace(secret, "***") if secret else text,
    )


def test_pg_dump_runs_in_the_container_and_is_copied_out_without_a_password() -> None:
    fake = FakeDocker()
    password = secrets.token_hex(12)
    result = _runner(fake)(
        [
            "pg_dump",
            "--format=custom",
            "--no-owner",
            "--no-privileges",
            "--file",
            "C:/work/database.dump",
        ],
        env={
            "PGHOST": "127.0.0.1",
            "PGPORT": "49000",
            "PGPASSWORD": password,
            "PGDATABASE": "drill_x_src",
        },
    )
    assert result.returncode == 0
    flat = " ".join(token for command in fake.commands for token in command)
    assert password not in flat
    execution = next(c for c in fake.commands if c[0] == "exec" and "pg_dump" in c)
    scratch = execution[execution.index("--file") + 1]
    assert scratch.startswith(f"{targets.CONTAINER_SCRATCH_DIR}/drill-")
    assert "tmp" not in scratch
    assert [
        "cp",
        f"ue-restore-drill-aaaaaaaaaaaa-src-db:{scratch}",
        "C:/work/database.dump",
    ] in fake.commands
    assert fake.commands[-1][:4] == [
        "exec",
        "ue-restore-drill-aaaaaaaaaaaa-src-db",
        "rm",
        "-f",
    ]
    index = fake.commands.index(execution)
    assert fake.environments[index]["PGDATABASE"] == "drill_x_src"
    assert fake.environments[index]["PGUSER"] == "drill_admin"
    assert password not in fake.environments[index].values()
    assert execution[1:5] == ["--env", "PGUSER", "--env", "PGDATABASE"]


def test_pg_restore_copies_the_archive_in_and_removes_it() -> None:
    fake = FakeDocker()
    runner = _runner(fake)
    runner(["pg_restore", "--list", "C:/work/database.dump"], env={})
    runner(
        [
            "pg_restore",
            "--exit-on-error",
            "--no-owner",
            "--no-privileges",
            "--dbname",
            "restore_drill_x",
            "C:/work/database.dump",
        ],
        env={"PGDATABASE": "restore_drill_x"},
    )
    copies = [c for c in fake.commands if c[0] == "cp"]
    assert len(copies) == 2 and all(c[1] == "C:/work/database.dump" for c in copies)
    restore = next(c for c in fake.commands if c[0] == "exec" and "--dbname" in c)
    assert restore[-1] == copies[1][2].split(":", 1)[1]
    assert sum(1 for c in fake.commands if c[2:4] == ["rm", "-f"]) == 2


def test_a_failing_tool_keeps_a_redacted_error_tail() -> None:
    secret = secrets.token_hex(8)
    fake = FakeDocker()
    fake.exec_handler = lambda argv: completed(2, stderr=f"fatal: bad value {secret}")
    runner = _runner(fake, secret)
    result = runner(
        ["createdb", "--no-password", "--maintenance-db", "postgres", "restore_x"],
        env={},
    )
    assert result.returncode == 2
    assert secret not in runner.last_error and "***" in runner.last_error
    assert not any(c[0] == "cp" for c in fake.commands)


@pytest.mark.parametrize(
    "command",
    [
        ["psql", "-c", "DROP DATABASE university"],
        ["bash", "-c", "id"],
        [],
        ["pg_dump", "--format=custom"],
        ["createuser", "--no-login", "bad name; DROP"],
        ["createuser", "--no-login", "Mixed"],
    ],
)
def test_the_container_runner_refuses_anything_but_the_four_tools(
    command: list[str],
) -> None:
    fake = FakeDocker()
    with pytest.raises(targets.RefusedTargetError):
        _runner(fake)(command, env={})
    # Nothing ran except, at most, the removal of an unused scratch file.
    assert all(c[0] == "exec" and c[2:4] == ["rm", "-f"] for c in fake.commands)


def test_roles_are_created_without_login() -> None:
    fake = FakeDocker()
    _runner(fake)(
        ["createuser", "--no-password", "--no-login", "ue_rls_bypass"],
        env={"PGDATABASE": "postgres"},
    )
    execution = next(c for c in fake.commands if c[0] == "exec")
    assert execution[-4:] == [
        "createuser",
        "--no-password",
        "--no-login",
        "ue_rls_bypass",
    ]


class _AbsentDatabase:
    """The admin connection the backup CLI opens to check the target is absent."""

    def __enter__(self) -> _AbsentDatabase:
        return self

    def __exit__(self, *_exception: object) -> None:
        return None

    def execute(self, *_query: object) -> _AbsentDatabase:
        return self

    def fetchone(self) -> None:
        return None


def test_the_real_backup_cli_argv_runs_through_the_container_runner(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Feed the backup CLI's own dump and restore argv to the container runner."""
    fake = FakeDocker()
    runner = _runner(fake)
    source_url = "postgresql://drill_admin@127.0.0.1:49000/drill_x_src"
    admin_url = "postgresql://drill_admin@127.0.0.1:49001/postgres"
    archive = tmp_path / "database.dump"
    # The fake daemon copies nothing out, so the file the container would hold
    # already exists for the CLI's own "non-empty archive" check.
    archive.write_bytes(b"PGDMP synthetic archive")

    backup_db.dump_database(source_url, archive, command_runner=runner)

    dump = next(c for c in fake.commands if c[0] == "exec" and "pg_dump" in c)
    assert dump[dump.index("pg_dump") :][:4] == [
        "pg_dump",
        "--format=custom",
        "--no-owner",
        "--no-privileges",
    ]
    assert dump[dump.index("--file") + 1].startswith(targets.CONTAINER_SCRATCH_DIR)
    assert fake.environments[fake.commands.index(dump)]["PGDATABASE"] == "drill_x_src"
    assert any(c[0] == "cp" and c[-1] == str(archive) for c in fake.commands)

    manifest = backup_db.create_manifest(
        archive,
        source_database="drill_x_src",
        source_revision=("synthetic_revision",),
        artifact_key="database/backup.dump",
        created_at=datetime(2026, 12, 20, tzinfo=UTC),
    )
    monkeypatch.setattr(psycopg, "connect", lambda *_a, **_k: _AbsentDatabase())
    fake.commands.clear()
    fake.environments.clear()

    backup_db.restore_archive(
        archive, manifest, admin_url, "restore_drill_x", command_runner=runner
    )

    started = [
        token
        for command in fake.commands
        if command[0] == "exec"
        for token in command[1:]
        if token in targets.ContainerPgRunner.ALLOWED
    ]
    assert started == ["pg_restore", "createdb", "pg_restore"]
    restore = next(c for c in fake.commands if "--exit-on-error" in c)
    assert restore[restore.index("--dbname") + 1] == "restore_drill_x"
    copies_in = [c for c in fake.commands if c[0] == "cp" and c[1] == str(archive)]
    assert len(copies_in) == 2
    tool_environments = [
        env
        for command, env in zip(fake.commands, fake.environments, strict=True)
        if command[0] == "exec" and "--env" in command
    ]
    assert len(tool_environments) == 3
    assert all(
        env["PGUSER"] == "drill_admin" and "PGPASSWORD" not in env
        for env in tool_environments
    )
