"""Disposable-target guards of the restore drill, exercised without Docker."""

from __future__ import annotations

import http.client
import json
import os
import secrets
import subprocess
import sys
from collections.abc import Callable, Iterator
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import psycopg
import pytest

from scripts import backup_db
from scripts import restore_drill_targets as targets
from tests.helpers.restore_drill_fakes import FakeDocker, FakeProcess, completed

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


# --------------------------------------------------- redact and http guard


def test_docker_cli_redact_delegates_to_configured_redactor() -> None:
    secret = secrets.token_hex(8)
    cli = targets.DockerCli(
        "docker",
        runner=FakeDocker(),
        environ={},
        redact=lambda text: text.replace(secret, "***"),
    )
    assert cli.redact(f"value={secret}") == "value=***"
    assert cli.redact("plain text") == "plain text"


def test_guard_accepts_registered_http_endpoint() -> None:
    guard, _identity, port = _guard_with_endpoint()
    assert _is_accepted(guard.require_http_endpoint, f"http://127.0.0.1:{port}")
    assert _is_accepted(
        guard.require_http_endpoint, f"http://127.0.0.1:{port}/health/ready"
    )


@pytest.mark.parametrize(
    "url",
    [
        "https://127.0.0.1:41234/health/ready",
        "http://localhost:41234/health/ready",
        "http://10.0.0.5:41234/health/ready",
        "http://app.example.test:41234/health/ready",
        "http://127.0.0.1:8000/health/ready",
        "http://127.0.0.1/health/ready",
        "http://127.0.0.1:notaport/health/ready",
        "not-a-url",
    ],
)
def test_guard_refuses_invalid_or_foreign_http_endpoints(url: str) -> None:
    guard, _identity, _port = _guard_with_endpoint()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_http_endpoint(url)


def test_allocate_loopback_port_returns_ephemeral_port() -> None:
    port = targets.allocate_loopback_port()
    assert isinstance(port, int)
    assert 1024 <= port <= 65535


# --------------------------------------------------------- role bootstrap


def _target_endpoint() -> targets.DatabaseEndpoint:
    return targets.DatabaseEndpoint(
        role="tgt-db",
        container="ue-restore-drill-bbbbbbbbbbbb-tgt-db",
        port=41235,
        user="drill_admin",
        password=secrets.token_hex(8),
        database="restore_drill_bbbbbbbbbbbb",
    )


def _role_passwords() -> dict[str, str]:
    return {
        "migrator": secrets.token_hex(12),
        "app": secrets.token_hex(12),
        "worker": secrets.token_hex(12),
    }


def test_role_bootstrap_stages_runs_psql_with_env_secrets_and_cleans_up() -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    passwords = _role_passwords()
    bootstrap_dir = ROOT / "infrastructure" / "postgres-roles"
    cli = _cli(fake, tuple(passwords.values()))

    targets.run_role_bootstrap(
        cli,
        endpoint,
        database=endpoint.database,
        bootstrap_dir=bootstrap_dir,
        role_passwords=passwords,
    )

    mkdir_index = next(
        index
        for index, cmd in enumerate(fake.commands)
        if cmd[0] == "exec" and "mkdir" in cmd
    )
    mkdir_cmd = fake.commands[mkdir_index]
    assert mkdir_cmd[:4] == ["exec", endpoint.container, "mkdir", "-p"]
    scratch = mkdir_cmd[4]
    assert scratch.startswith(f"{targets.CONTAINER_SCRATCH_DIR}/")

    cp_indices = [index for index, cmd in enumerate(fake.commands) if cmd[0] == "cp"]
    assert len(cp_indices) == 3
    cp_commands = [fake.commands[index] for index in cp_indices]
    assert {cmd[2] for cmd in cp_commands} == {
        f"{endpoint.container}:{scratch}/entry.sql",
        f"{endpoint.container}:{scratch}/bootstrap-app-roles.sql",
        f"{endpoint.container}:{scratch}/bootstrap-narrow-grants.sql",
    }
    sources = {cmd[1] for cmd in cp_commands}
    assert str(bootstrap_dir / "bootstrap-app-roles.sql") in sources
    assert str(bootstrap_dir / "bootstrap-narrow-grants.sql") in sources

    psql_index = next(
        index
        for index, cmd in enumerate(fake.commands)
        if cmd[0] == "exec" and "psql" in cmd
    )
    psql_cmd = fake.commands[psql_index]
    psql_args = psql_cmd[psql_cmd.index("psql") :]
    assert psql_args == [
        "psql",
        "-X",
        "--no-password",
        "-v",
        "ON_ERROR_STOP=1",
        "-v",
        "ECHO=none",
        "-v",
        "VERBOSITY=sqlstate",
        "-v",
        "SHOW_CONTEXT=never",
        "-f",
        f"{scratch}/entry.sql",
    ]
    psql_env = fake.environments[psql_index]
    assert psql_env["UE_MIGRATOR_DB_PASSWORD"] == passwords["migrator"]
    assert psql_env["UE_APP_DB_PASSWORD"] == passwords["app"]
    assert psql_env["UE_WORKER_DB_PASSWORD"] == passwords["worker"]
    assert psql_env["POSTGRES_DB"] == endpoint.database
    assert psql_env["PGUSER"] == endpoint.user
    assert psql_env["PGDATABASE"] == "postgres"
    assert "log_statement=none" in psql_env["PGOPTIONS"]
    assert "log_min_error_statement=panic" in psql_env["PGOPTIONS"]

    rm_index = len(fake.commands) - 1
    assert fake.commands[rm_index] == [
        "exec",
        endpoint.container,
        "rm",
        "-rf",
        scratch,
    ]
    assert mkdir_index < min(cp_indices) < max(cp_indices) < psql_index < rm_index

    all_argv = " ".join(token for cmd in fake.commands for token in cmd)
    for value in (*passwords.values(), endpoint.password):
        assert value not in all_argv


def test_role_bootstrap_stages_entry_sql_with_lf_line_endings() -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    passwords = _role_passwords()
    captured: list[bytes] = []
    original = fake.__call__

    def capture_cp(command: list[str], **kwargs: Any) -> Any:
        if (
            len(command) >= 4
            and command[1] == "cp"
            and command[3].endswith("/entry.sql")
        ):
            captured.append(Path(command[2]).read_bytes())
        return original(command, **kwargs)

    cli = targets.DockerCli("docker", runner=capture_cp, environ={})
    targets.run_role_bootstrap(
        cli,
        endpoint,
        database=endpoint.database,
        bootstrap_dir=ROOT / "infrastructure" / "postgres-roles",
        role_passwords=passwords,
    )

    assert len(captured) == 1
    assert b"\r" not in captured[0]
    assert b"\\ir bootstrap-app-roles.sql\n" in captured[0]


@pytest.mark.parametrize("database", ["bad;db", "Mixed", "", "1bad", "a b"])
def test_role_bootstrap_refuses_malformed_database_name(database: str) -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    with pytest.raises(targets.RefusedTargetError):
        targets.run_role_bootstrap(
            _cli(fake),
            endpoint,
            database=database,
            bootstrap_dir=ROOT / "infrastructure" / "postgres-roles",
            role_passwords=_role_passwords(),
        )
    assert fake.commands == []


@pytest.mark.parametrize(
    "missing_name",
    ["bootstrap-app-roles.sql", "bootstrap-narrow-grants.sql"],
)
def test_role_bootstrap_refuses_missing_sql_file(
    tmp_path: Path, missing_name: str
) -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    for name in ("bootstrap-app-roles.sql", "bootstrap-narrow-grants.sql"):
        if name != missing_name:
            (tmp_path / name).write_text("-- stub\n", encoding="utf-8")
    with pytest.raises(targets.DrillError):
        targets.run_role_bootstrap(
            _cli(fake),
            endpoint,
            database=endpoint.database,
            bootstrap_dir=tmp_path,
            role_passwords=_role_passwords(),
        )
    assert fake.commands == []


@pytest.mark.parametrize(
    "bad_passwords",
    [
        {"migrator": "a", "app": "b"},
        {"migrator": "a", "app": "b", "worker": "c", "extra": "d"},
        {"migrator": "a", "app": "", "worker": "c"},
    ],
)
def test_role_bootstrap_refuses_bad_password_mapping(
    bad_passwords: dict[str, str],
) -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    with pytest.raises(targets.RefusedTargetError):
        targets.run_role_bootstrap(
            _cli(fake),
            endpoint,
            database=endpoint.database,
            bootstrap_dir=ROOT / "infrastructure" / "postgres-roles",
            role_passwords=bad_passwords,
        )
    assert fake.commands == []


def test_role_bootstrap_cleans_up_and_redacts_when_psql_fails() -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    passwords = _role_passwords()
    secret = passwords["app"]

    def failing_exec(argv: list[str]) -> Any:
        if "psql" in argv:
            return completed(2, stderr=f"ERROR: failed for {secret}")
        return completed(0)

    fake.exec_handler = failing_exec
    cli = _cli(fake, tuple(passwords.values()))

    with pytest.raises(targets.DrillError) as caught:
        targets.run_role_bootstrap(
            cli,
            endpoint,
            database=endpoint.database,
            bootstrap_dir=ROOT / "infrastructure" / "postgres-roles",
            role_passwords=passwords,
        )

    assert secret not in str(caught.value)
    assert "***" in str(caught.value)
    mkdir_cmd = next(c for c in fake.commands if c[0] == "exec" and "mkdir" in c)
    scratch = mkdir_cmd[4]
    assert fake.commands[-1] == ["exec", endpoint.container, "rm", "-rf", scratch]


@pytest.mark.parametrize("has_admin_password", [True, False])
def test_role_bootstrap_scrubs_passwords_without_cli_redactor(
    has_admin_password: bool,
) -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    if not has_admin_password:
        endpoint = replace(endpoint, password="")
    passwords = _role_passwords()
    app_secret = passwords["app"]
    admin_secret = endpoint.password
    detail = (
        f"ERROR: failed for {app_secret} and {admin_secret}"
        if has_admin_password
        else f"ERROR: failed for {app_secret}"
    )

    def failing_exec(argv: list[str]) -> Any:
        if "psql" in argv:
            return completed(2, stderr=detail)
        return completed(0)

    fake.exec_handler = failing_exec
    cli = targets.DockerCli("docker", runner=fake, environ={})

    with pytest.raises(targets.DrillError) as caught:
        targets.run_role_bootstrap(
            cli,
            endpoint,
            database=endpoint.database,
            bootstrap_dir=ROOT / "infrastructure" / "postgres-roles",
            role_passwords=passwords,
        )

    message = str(caught.value)
    assert app_secret not in message
    if has_admin_password:
        assert admin_secret not in message
        assert "***" in message
    else:
        assert "ERROR: failed for ***" in message


def test_role_bootstrap_scrubs_before_cli_redact_strip_and_truncation() -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    short_secret = secrets.token_hex(6)
    suffix = secrets.token_hex(6)
    long_secret = f" {short_secret}-{suffix} "
    passwords = {**_role_passwords(), "app": long_secret}

    def failing_exec(argv: list[str]) -> Any:
        if "psql" in argv:
            return completed(
                2,
                stderr=f"{long_secret}" + ("x" * 420) + f"{long_secret}",
            )
        return completed(0)

    fake.exec_handler = failing_exec
    cli = _cli(fake, (short_secret,))

    with pytest.raises(targets.DrillError) as caught:
        targets.run_role_bootstrap(
            cli,
            endpoint,
            database=endpoint.database,
            bootstrap_dir=ROOT / "infrastructure" / "postgres-roles",
            role_passwords=passwords,
        )

    message = str(caught.value)
    assert suffix not in message
    assert short_secret not in message
    assert long_secret.strip() not in message
    assert "***" in message


def test_role_bootstrap_cleans_up_when_cp_fails() -> None:
    fake = FakeDocker()
    endpoint = _target_endpoint()
    original = fake.__call__

    def failing_cp(command: list[str], **kwargs: Any) -> Any:
        if command[1] == "cp" and command[2].endswith("bootstrap-narrow-grants.sql"):
            fake.commands.append(list(command)[1:])
            fake.environments.append(dict(kwargs.get("env") or {}))
            return completed(1, stderr="copy failed")
        return original(command, **kwargs)

    cli = targets.DockerCli("docker", runner=failing_cp, environ={})

    with pytest.raises(targets.DrillError):
        targets.run_role_bootstrap(
            cli,
            endpoint,
            database=endpoint.database,
            bootstrap_dir=ROOT / "infrastructure" / "postgres-roles",
            role_passwords=_role_passwords(),
        )

    assert not any(c[0] == "exec" and "psql" in c for c in fake.commands)
    mkdir_cmd = next(c for c in fake.commands if c[0] == "exec" and "mkdir" in c)
    scratch = mkdir_cmd[4]
    assert fake.commands[-1] == ["exec", endpoint.container, "rm", "-rf", scratch]


# --------------------------------------------------- application process


def _app_launch_fixture(
    tmp_path: Path,
) -> tuple[
    targets.DisposableGuard,
    targets.RunIdentity,
    int,
    Path,
    Path,
    str,
    str,
    str,
    str,
]:
    guard, identity, db_port = _guard_with_endpoint()
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    password = secrets.token_hex(12)
    database_url = (
        f"postgresql+asyncpg://ue_app:{password}@127.0.0.1:{db_port}"
        f"/{identity.restore_database}"
    )
    secret_key = secrets.token_hex(24)
    jwt_key_text = secrets.token_hex(24)
    return (
        guard,
        identity,
        db_port,
        repo_root,
        run_dir,
        password,
        database_url,
        secret_key,
        jwt_key_text,
    )


def _launch_fake_app(
    tmp_path: Path,
    *,
    process: FakeProcess | None = None,
    port: int = 43210,
) -> tuple[targets.ApplicationProcess, targets.DisposableGuard, Path, FakeProcess]:
    (
        guard,
        _identity,
        _db_port,
        repo_root,
        run_dir,
        _password,
        database_url,
        secret_key,
        jwt_key_text,
    ) = _app_launch_fixture(tmp_path)
    fake_process = process or FakeProcess()
    app = targets.launch_application(
        guard=guard,
        repo_root=repo_root,
        run_dir=run_dir,
        database_url=database_url,
        secret_key=secret_key,
        jwt_private_key_pem=jwt_key_text,
        environ={"PATH": "/usr/bin", "BACKUP_S3_BUCKET": "foreign-bucket"},
        child_env_allowlist=("PATH",),
        popen=lambda _cmd, **_kw: fake_process,
        port_allocator=lambda: port,
    )
    return app, guard, run_dir, fake_process


def test_launch_application_writes_secret_files_and_filters_env(
    tmp_path: Path,
) -> None:
    (
        guard,
        _identity,
        _db_port,
        repo_root,
        run_dir,
        password,
        database_url,
        secret_key,
        jwt_key_text,
    ) = _app_launch_fixture(tmp_path)
    captured: dict[str, Any] = {}
    fake_process = FakeProcess()
    foreign_secret = secrets.token_hex(16)

    def fake_popen(command: list[str], **kwargs: Any) -> FakeProcess:
        captured["command"] = list(command)
        captured.update(kwargs)
        return fake_process

    app = targets.launch_application(
        guard=guard,
        repo_root=repo_root,
        run_dir=run_dir,
        database_url=database_url,
        secret_key=secret_key,
        jwt_private_key_pem=jwt_key_text,
        environ={
            "PATH": "/usr/bin",
            "BACKUP_S3_BUCKET": "foreign-bucket",
            "DATABASE_URL": "postgresql://foreign/db",
            "SECRET_KEY": foreign_secret,
        },
        child_env_allowlist=("PATH",),
        popen=fake_popen,
        port_allocator=lambda: 43210,
    )

    assert (run_dir / "app-database-url.secret").read_text(
        encoding="utf-8"
    ) == database_url
    assert (run_dir / "app-secret-key.secret").read_text(encoding="utf-8") == secret_key
    assert (run_dir / "app-jwt-rs256.pem").read_text(encoding="utf-8") == jwt_key_text

    assert app.ready_url == "http://127.0.0.1:43210/health/ready"
    guard.require_http_endpoint(app.ready_url)
    assert captured["command"] == [
        sys.executable,
        "-m",
        "uvicorn",
        "app.main:app",
        "--host",
        "127.0.0.1",
        "--port",
        "43210",
        "--no-access-log",
    ]
    assert Path(captured["cwd"]) == repo_root
    assert captured["stdin"] is subprocess.DEVNULL

    env = captured["env"]
    assert "DATABASE_URL" not in env
    assert "SECRET_KEY" not in env
    assert "BACKUP_S3_BUCKET" not in env
    assert env["PATH"] == "/usr/bin"
    assert env["DATABASE_URL_FILE"] == str(run_dir / "app-database-url.secret")
    assert env["SECRET_KEY_FILE"] == str(run_dir / "app-secret-key.secret")
    assert env["JWT_PRIVATE_KEY_PATH"] == str(run_dir / "app-jwt-rs256.pem")

    expected_env = {
        "ENV_FILE_PATH": "",
        "ENVIRONMENT": "testing",
        "CACHE_BACKEND": "memory",
        "CACHE_ENABLED": "false",
        "RATE_LIMIT_STORAGE_BACKEND": "memory",
        "EMBEDDED_OUTBOX_WORKER_ENABLED": "false",
        "PARTITION_MANAGEMENT_ENABLED": "false",
        "ENABLE_OTEL": "false",
        "OTEL_SDK_DISABLED": "true",
        "AUTO_CREATE_SCHEMA": "false",
        "ALLOWED_HOSTS": "127.0.0.1,localhost",
        "ALGORITHM": "RS256",
    }
    for key, value in expected_env.items():
        assert env[key] == value

    joined_argv = " ".join(captured["command"])
    joined_env = " ".join(env.values())
    for secret in (password, secret_key, jwt_key_text, foreign_secret):
        assert secret not in joined_argv
        assert secret not in joined_env


def test_launch_application_writes_secret_files_with_lf_line_endings(
    tmp_path: Path,
) -> None:
    (
        guard,
        _identity,
        _db_port,
        repo_root,
        run_dir,
        _password,
        database_url,
        secret_key,
        _jwt_key_text,
    ) = _app_launch_fixture(tmp_path)

    multiline = "\n".join(("line-one", "line-two")) + "\n"
    targets.launch_application(
        guard=guard,
        repo_root=repo_root,
        run_dir=run_dir,
        database_url=database_url,
        secret_key=secret_key,
        jwt_private_key_pem=multiline,
        environ={"PATH": "/usr/bin"},
        child_env_allowlist=("PATH",),
        popen=lambda _cmd, **_kw: FakeProcess(),
        port_allocator=lambda: 43220,
    )

    raw = (run_dir / "app-jwt-rs256.pem").read_bytes()
    assert b"\r" not in raw
    assert raw == multiline.encode("utf-8")


def test_write_private_file_closes_fd_when_fdopen_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    opened: list[tuple[Path, int, int]] = []
    closed: list[int] = []

    def fake_open(path: Path, flags: int, mode: int) -> int:
        opened.append((path, flags, mode))
        return 999

    def failing_fdopen(*_args: Any, **_kwargs: Any) -> Any:
        raise OSError("fdopen failed")

    monkeypatch.setattr(os, "open", fake_open)
    monkeypatch.setattr(os, "fdopen", failing_fdopen)
    monkeypatch.setattr(os, "close", closed.append)

    target = tmp_path / "private.secret"
    with pytest.raises(OSError, match="fdopen failed"):
        targets._write_private_file(target, "value")

    assert len(opened) == 1
    assert closed == [999]


def test_write_private_file_suppresses_ebadf_when_fdopen_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fake_open(_path: Path, _flags: int, _mode: int) -> int:
        return 999

    def failing_fdopen(*_args: Any, **_kwargs: Any) -> Any:
        raise OSError("fdopen failed")

    def failing_close(_fd: int) -> None:
        raise OSError("bad file descriptor")

    monkeypatch.setattr(os, "open", fake_open)
    monkeypatch.setattr(os, "fdopen", failing_fdopen)
    monkeypatch.setattr(os, "close", failing_close)

    with pytest.raises(OSError, match="fdopen failed"):
        targets._write_private_file(tmp_path / "private.txt", "data")


@pytest.mark.parametrize(
    ("login", "port_override", "db_override"),
    [
        ("ue_app", 59999, None),
        ("drill_admin", None, None),
        ("ue_migrator", None, None),
        ("ue_worker", None, None),
        ("ue_app", None, "university"),
    ],
)
def test_launch_application_refuses_wrong_login_or_unregistered_database(
    tmp_path: Path,
    login: str,
    port_override: int | None,
    db_override: str | None,
) -> None:
    (
        guard,
        identity,
        db_port,
        repo_root,
        run_dir,
        password,
        _database_url,
        secret_key,
        jwt_key_text,
    ) = _app_launch_fixture(tmp_path)
    popen_calls: list[list[str]] = []
    bad_url = (
        f"postgresql+asyncpg://{login}:{password}@127.0.0.1:"
        f"{port_override or db_port}/{db_override or identity.restore_database}"
    )

    def fake_popen(command: list[str], **_kwargs: Any) -> FakeProcess:
        popen_calls.append(list(command))
        return FakeProcess()

    with pytest.raises(targets.RefusedTargetError):
        targets.launch_application(
            guard=guard,
            repo_root=repo_root,
            run_dir=run_dir,
            database_url=bad_url,
            secret_key=secret_key,
            jwt_private_key_pem=jwt_key_text,
            environ={"PATH": "/usr/bin"},
            child_env_allowlist=("PATH",),
            popen=fake_popen,
            port_allocator=lambda: 43210,
        )

    assert popen_calls == []
    assert list(run_dir.iterdir()) == []


def test_launch_application_cleans_up_files_and_guard_when_popen_fails(
    tmp_path: Path,
) -> None:
    (
        guard,
        _identity,
        _db_port,
        repo_root,
        run_dir,
        _password,
        database_url,
        secret_key,
        jwt_key_text,
    ) = _app_launch_fixture(tmp_path)

    def failing_popen(_command: list[str], **_kwargs: Any) -> FakeProcess:
        raise OSError("cannot spawn uvicorn")

    with pytest.raises(targets.DrillError):
        targets.launch_application(
            guard=guard,
            repo_root=repo_root,
            run_dir=run_dir,
            database_url=database_url,
            secret_key=secret_key,
            jwt_private_key_pem=jwt_key_text,
            environ={"PATH": "/usr/bin"},
            child_env_allowlist=("PATH",),
            popen=failing_popen,
            port_allocator=lambda: 43211,
        )

    for name in (
        "app-database-url.secret",
        "app-secret-key.secret",
        "app-jwt-rs256.pem",
        "app.log",
    ):
        assert not (run_dir / name).exists()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_http_endpoint("http://127.0.0.1:43211/health/ready")


def test_launch_application_cleans_up_when_allocated_port_is_refused(
    tmp_path: Path,
) -> None:
    (
        guard,
        _identity,
        _db_port,
        repo_root,
        run_dir,
        _password,
        database_url,
        secret_key,
        jwt_key_text,
    ) = _app_launch_fixture(tmp_path)
    guard.register_endpoint("127.0.0.1", 43212, "app")
    popen_calls: list[list[str]] = []

    def fake_popen(command: list[str], **_kwargs: Any) -> FakeProcess:
        popen_calls.append(list(command))
        return FakeProcess()

    with pytest.raises(targets.RefusedTargetError):
        targets.launch_application(
            guard=guard,
            repo_root=repo_root,
            run_dir=run_dir,
            database_url=database_url,
            secret_key=secret_key,
            jwt_private_key_pem=jwt_key_text,
            environ={"PATH": "/usr/bin"},
            child_env_allowlist=("PATH",),
            popen=fake_popen,
            port_allocator=lambda: 80,
        )

    assert popen_calls == []
    for name in (
        "app-database-url.secret",
        "app-secret-key.secret",
        "app-jwt-rs256.pem",
        "app.log",
    ):
        assert not (run_dir / name).exists()
    for port in (80, 43212):
        with pytest.raises(targets.RefusedTargetError):
            guard.require_http_endpoint(f"http://127.0.0.1:{port}/health/ready")


def test_launch_application_cleans_up_files_and_guard_when_popen_interrupted(
    tmp_path: Path,
) -> None:
    (
        guard,
        _identity,
        _db_port,
        repo_root,
        run_dir,
        _password,
        database_url,
        secret_key,
        jwt_key_text,
    ) = _app_launch_fixture(tmp_path)

    def interrupted_popen(_command: list[str], **_kwargs: Any) -> FakeProcess:
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        targets.launch_application(
            guard=guard,
            repo_root=repo_root,
            run_dir=run_dir,
            database_url=database_url,
            secret_key=secret_key,
            jwt_private_key_pem=jwt_key_text,
            environ={"PATH": "/usr/bin"},
            child_env_allowlist=("PATH",),
            popen=interrupted_popen,
            port_allocator=lambda: 43213,
        )

    for name in (
        "app-database-url.secret",
        "app-secret-key.secret",
        "app-jwt-rs256.pem",
        "app.log",
    ):
        assert not (run_dir / name).exists()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_http_endpoint("http://127.0.0.1:43213/health/ready")


def _install_http_responses(
    monkeypatch: pytest.MonkeyPatch,
    outcomes: Iterator[tuple[int, bytes] | OSError],
    requested: list[tuple[str, int, str, str]],
) -> None:
    class FakeConnection:
        def __init__(self, host: str, port: int, timeout: float = 3.0) -> None:
            self.host = host
            self.port = port
            self.timeout = timeout

        def request(self, method: str, path: str) -> None:
            requested.append((self.host, self.port, method, path))

        def getresponse(self) -> Any:
            outcome = next(outcomes)
            if isinstance(outcome, OSError):
                raise outcome
            status, body = outcome
            return SimpleNamespace(status=status, read=lambda _size=-1: body)

        def close(self) -> None:
            return None

    monkeypatch.setattr(http.client, "HTTPConnection", FakeConnection)


def test_wait_for_application_ready_succeeds_on_ready_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, guard, _run_dir, _process = _launch_fake_app(tmp_path)
    requested: list[tuple[str, int, str, str]] = []
    _install_http_responses(
        monkeypatch, iter([(200, b'{"status":"ready"}')]), requested
    )
    now = [0.0]

    targets.wait_for_application_ready(
        app,
        guard,
        timeout_seconds=10,
        interval_seconds=1,
        monotonic=lambda: now[0],
        pause=lambda seconds: now.__setitem__(0, now[0] + seconds),
    )

    assert requested == [("127.0.0.1", 43210, "GET", "/health/ready")]


def test_wait_for_application_ready_retries_transient_responses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, guard, _run_dir, _process = _launch_fake_app(tmp_path)
    requested: list[tuple[str, int, str, str]] = []
    responses: list[tuple[int, bytes] | OSError] = [
        OSError("connection refused"),
        (503, b'{"status":"unavailable"}'),
        (200, b'{"status":"starting"}'),
        (200, b"not json"),
        (200, b'{"status":"ready"}'),
    ]
    _install_http_responses(monkeypatch, iter(responses), requested)
    now = [0.0]

    targets.wait_for_application_ready(
        app,
        guard,
        timeout_seconds=10,
        interval_seconds=1,
        monotonic=lambda: now[0],
        pause=lambda seconds: now.__setitem__(0, now[0] + seconds),
    )

    assert len(requested) == 5
    assert now[0] == 4.0


def test_wait_for_application_ready_fails_immediately_when_process_exits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    secret = secrets.token_hex(8)
    process = FakeProcess(returncode=3)
    app, guard, run_dir, _process = _launch_fake_app(tmp_path, process=process)
    (run_dir / "app.log").write_text(f"startup failed: {secret}\n", encoding="utf-8")
    requested: list[tuple[str, int, str, str]] = []
    _install_http_responses(monkeypatch, iter([]), requested)
    now = [0.0]
    pauses: list[float] = []

    with pytest.raises(targets.DrillError) as caught:
        targets.wait_for_application_ready(
            app,
            guard,
            timeout_seconds=30,
            interval_seconds=1,
            redact=lambda text: text.replace(secret, "***"),
            monotonic=lambda: now[0],
            pause=pauses.append,
        )

    assert secret not in str(caught.value)
    assert "***" in str(caught.value)
    assert "startup failed" in str(caught.value)
    assert pauses == []
    assert requested == []


def test_wait_for_application_ready_refuses_unregistered_endpoint(
    tmp_path: Path,
) -> None:
    app, guard, _run_dir, _process = _launch_fake_app(tmp_path)
    guard.forget_endpoint("app")

    with pytest.raises(targets.RefusedTargetError):
        targets.wait_for_application_ready(app, guard, timeout_seconds=5)


def test_wait_for_application_ready_times_out_when_never_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, guard, _run_dir, _process = _launch_fake_app(tmp_path)
    requested: list[tuple[str, int, str, str]] = []
    _install_http_responses(
        monkeypatch,
        iter((503, b'{"status":"starting"}') for _ in range(10)),
        requested,
    )
    now = [0.0]

    with pytest.raises(targets.DrillError, match="not ready"):
        targets.wait_for_application_ready(
            app,
            guard,
            timeout_seconds=3,
            interval_seconds=1,
            monotonic=lambda: now[0],
            pause=lambda seconds: now.__setitem__(0, now[0] + seconds),
        )

    assert now[0] == 3.0
    assert len(requested) == 4


def test_read_application_log_tail_redacts_and_handles_missing_file(
    tmp_path: Path,
) -> None:
    secret = secrets.token_hex(4)
    app, _guard, run_dir, _process = _launch_fake_app(tmp_path)
    log_path = run_dir / "app.log"
    log_path.write_text(("a" * 50) + f"\nline-{secret}", encoding="utf-8")

    tail = targets.read_application_log_tail(
        app, redact=lambda text: text.replace(secret, "***"), limit=30
    )
    assert secret not in tail
    assert tail.endswith("\nline-***")
    assert len(tail) <= 30

    log_path.unlink()
    assert (
        targets.read_application_log_tail(
            app, redact=lambda text: text.replace(secret, "***"), limit=30
        )
        == ""
    )


def test_stop_application_terminates_removes_files_and_forgets_endpoint(
    tmp_path: Path,
) -> None:
    app, guard, run_dir, process = _launch_fake_app(tmp_path)

    outcome = targets.stop_application(app, guard)

    assert outcome == {"removed": ["process app"], "leftovers": []}
    assert process.terminated is True
    assert process.killed is False
    for name in (
        "app-database-url.secret",
        "app-secret-key.secret",
        "app-jwt-rs256.pem",
        "app.log",
    ):
        assert not (run_dir / name).exists()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_http_endpoint(app.ready_url)


def test_stop_application_escalates_to_kill_when_terminate_times_out(
    tmp_path: Path,
) -> None:
    process = FakeProcess(hang_on_terminate=True, hang_on_kill=False)
    app, guard, run_dir, _process = _launch_fake_app(tmp_path, process=process)

    outcome = targets.stop_application(app, guard)

    assert outcome == {"removed": ["process app"], "leftovers": []}
    assert process.terminated is True
    assert process.killed is True
    for name in (
        "app-database-url.secret",
        "app-secret-key.secret",
        "app-jwt-rs256.pem",
        "app.log",
    ):
        assert not (run_dir / name).exists()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_http_endpoint(app.ready_url)


def test_stop_application_reports_leftover_when_kill_times_out(
    tmp_path: Path,
) -> None:
    process = FakeProcess(hang_on_terminate=True, hang_on_kill=True)
    app, guard, _run_dir, _process = _launch_fake_app(tmp_path, process=process)

    outcome = targets.stop_application(app, guard)

    assert process.terminated is True
    assert process.killed is True
    assert outcome["removed"] == []
    assert len(outcome["leftovers"]) == 1
    assert "process app" in outcome["leftovers"][0]


def test_stop_application_reports_leftover_when_kill_raises_oserror(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    process = FakeProcess(hang_on_terminate=True)

    def failing_kill() -> None:
        process.killed = True
        raise OSError("operation not permitted")

    monkeypatch.setattr(process, "kill", failing_kill)
    app, guard, _run_dir, _process = _launch_fake_app(tmp_path, process=process)

    outcome = targets.stop_application(app, guard)

    assert process.terminated is True
    assert process.killed is True
    assert outcome["removed"] == []
    assert len(outcome["leftovers"]) == 1
    assert "process app" in outcome["leftovers"][0]


def test_stop_application_reports_leftover_when_terminate_raises_oserror(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    process = FakeProcess()

    def failing_terminate() -> None:
        process.terminated = True
        raise OSError("operation not permitted")

    monkeypatch.setattr(process, "terminate", failing_terminate)
    app, guard, run_dir, _process = _launch_fake_app(tmp_path, process=process)

    outcome = targets.stop_application(app, guard)

    assert process.terminated is True
    assert process.killed is False
    assert outcome["removed"] == []
    assert outcome["leftovers"] == ["process app: could not be stopped"]
    for name in (
        "app-database-url.secret",
        "app-secret-key.secret",
        "app-jwt-rs256.pem",
        "app.log",
    ):
        assert not (run_dir / name).exists()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_http_endpoint(app.ready_url)


def test_stop_application_handles_already_exited_process(tmp_path: Path) -> None:
    process = FakeProcess(returncode=0)
    app, guard, run_dir, _process = _launch_fake_app(tmp_path, process=process)

    outcome = targets.stop_application(app, guard)

    assert outcome["leftovers"] == []
    assert process.terminated is False
    assert process.killed is False
    for name in (
        "app-database-url.secret",
        "app-secret-key.secret",
        "app-jwt-rs256.pem",
        "app.log",
    ):
        assert not (run_dir / name).exists()
    with pytest.raises(targets.RefusedTargetError):
        guard.require_http_endpoint(app.ready_url)


def test_stop_application_reports_leftover_when_secret_file_cannot_be_unlinked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, guard, _run_dir, _process = _launch_fake_app(tmp_path)
    original_unlink = Path.unlink

    def guarded_unlink(self: Path, missing_ok: bool = False) -> None:
        if self.name == "app-secret-key.secret":
            raise OSError("file locked")
        original_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", guarded_unlink)

    outcome = targets.stop_application(app, guard)

    assert any("app-secret-key.secret" in item for item in outcome["leftovers"])
