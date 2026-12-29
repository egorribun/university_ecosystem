"""The restore drill end to end against simulated Docker, PostgreSQL and S3.

Nothing here starts a container or opens a network connection. A small in-memory
world stands in for the two PostgreSQL servers and the object stores; the drill's
own orchestration, guards, writer thread, stage timing, checks, report and
cleanup all run for real.
"""

from __future__ import annotations

import asyncio
import http.client
import inspect
import json
import os
import secrets
import threading
from collections.abc import Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import urlsplit

import psycopg
import pytest

from scripts import backup_db
from scripts import restore_drill as drill
from scripts import restore_drill_checks as checks
from scripts import restore_drill_io as drill_io
from scripts import restore_drill_targets as targets
from tests.helpers.restore_drill_fakes import FakeDocker, completed

HEAD = drill.repository_heads(drill.REPO_ROOT)[0]
SEED_ROWS = 40
LEAK_MARKER = "marker" + secrets.token_hex(6)
STAGES = [
    "provision_database",
    "bootstrap_roles",
    "provision_object_bucket",
    "restore_snapshot",
    "usable_probe",
]


def no_runner(*_args: Any, **_kwargs: Any) -> None:
    return None


class SimResult:
    def __init__(self, rows: list[tuple[Any, ...]]) -> None:
        self._rows = rows

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._rows)

    def fetchone(self) -> tuple[Any, ...] | None:
        return self._rows[0] if self._rows else None


class SimWorld:
    """Two PostgreSQL servers and the object stores, in memory."""

    def __init__(self, docker: FakeDocker) -> None:
        self.docker = docker
        self.cond = threading.Condition()
        self.head = HEAD
        self.src_rows: list[tuple[Any, ...]] = []
        self.restored_rows: list[tuple[Any, ...]] = []
        self.buckets: dict[tuple[int, str], dict[str, bytes]] = {}
        self.manifests: dict[str, dict[str, Any]] = {}
        self.roles = ["ue_rls_bypass"]
        self.fault = ""
        self.restore_error: Exception | None = None
        self.fail_puts_after: int | None = None
        self.writer_failed = False
        self.restored_head: str | None = None

    def role_by_port(self) -> dict[int, str]:
        return {
            container["port"]: name.split("-", 4)[4]
            for name, container in self.docker.containers.items()
        }


class SimConnection:
    def __init__(self, world: SimWorld, role: str) -> None:
        self.world, self.role = world, role

    def __enter__(self) -> SimConnection:
        return self

    def __exit__(self, *_exc: object) -> None:
        return None

    def close(self) -> None:
        return None

    def execute(self, statement: str, parameters: Any = None) -> SimResult:
        world, fault = self.world, self.world.fault
        restored = self.role == "tgt-db"
        rows = world.restored_rows if restored else world.src_rows
        if statement == drill_io.INSERT_SQL:
            with world.cond:
                world.src_rows.append(tuple(parameters))
                world.cond.notify_all()
            return SimResult([])
        head = world.restored_head if restored and world.restored_head else world.head
        id_type = "integer" if restored and fault == "schema_drift" else "bigint"
        responses = {
            "SELECT 1": [(1,)],
            drill_io.CREATE_TABLE_SQL: [],
            drill_io.ROWS_SQL: rows,
            drill_io.ALEMBIC_SQL: [(head,)],
            drill_io.ROLES_SQL: [(role,) for role in world.roles],
            drill_io.COUNTS_SQL: [
                ("users", 1 if restored and fault == "table_drift" else 0),
                ("alembic_version", 1),
                ("restore_drill_writes", len(rows)),
            ],
            drill_io.COLUMNS_SQL: [("users", "id", id_type, "NO")],
            drill_io.INDEXES_SQL: [("users", "ix_users", "CREATE INDEX")],
            drill_io.CONSTRAINTS_SQL: [("users", "pk", "PRIMARY KEY (id)")],
            drill_io.USABLE_PROBE_SQL: [(len(rows), rows[-1][0] if rows else 0)],
            drill_io.NEWEST_ROW_SQL: [(rows[-1][2], rows[-1][4])] if rows else [],
        }
        return SimResult(responses[statement])


class SimBody:
    def __init__(self, content: bytes) -> None:
        self.content = content

    def iter_chunks(self, size: int) -> Any:
        yield self.content

    def close(self) -> None:
        return None


class SimS3:
    def __init__(self, world: SimWorld, port: int) -> None:
        self.world, self.port = world, port

    def _bucket(self, name: str) -> dict[str, bytes]:
        return self.world.buckets.setdefault((self.port, name), {})

    def close(self) -> None:
        return None

    def list_buckets(self) -> dict[str, Any]:
        return {}

    def create_bucket(self, **kwargs: Any) -> None:
        self._bucket(kwargs["Bucket"])

    def head_bucket(self, **kwargs: Any) -> None:
        self._bucket(kwargs["Bucket"])

    def put_object(self, **kwargs: Any) -> None:
        world = self.world
        with world.cond:
            bucket = self._bucket(kwargs["Bucket"])
            limit = world.fail_puts_after
            if limit is not None and len(bucket) >= limit:
                world.writer_failed = True
                world.cond.notify_all()
                raise OSError("simulated object store failure")
            if kwargs.get("IfNoneMatch") == "*" and kwargs["Key"] in bucket:
                raise OSError("object exists")
            bucket[kwargs["Key"]] = kwargs["Body"]
            world.cond.notify_all()

    def get_object(self, **kwargs: Any) -> dict[str, Any]:
        return {"Body": SimBody(self._bucket(kwargs["Bucket"])[kwargs["Key"]])}

    def list_objects_v2(self, **kwargs: Any) -> dict[str, Any]:
        bucket = self._bucket(kwargs["Bucket"])
        keys = sorted(key for key in bucket if key.startswith(kwargs["Prefix"]))
        return {"Contents": [{"Key": key} for key in keys], "IsTruncated": False}


class SimProcess:
    """Stands in for git and the Alembic child process."""

    def __init__(self) -> None:
        self.calls: list[tuple[list[str], dict[str, Any]]] = []
        self.alembic_result = completed(0)

    def __call__(self, command: list[str], **kwargs: Any) -> Any:
        self.calls.append((list(command), kwargs))
        if command[0] == "git":
            return completed(
                0, stdout="" if command[1] == "status" else "c" * 40 + "\n"
            )
        return self.alembic_result


class SimHttp:
    def __init__(self, host: str, port: int, timeout: float) -> None:
        self.host = host

    def request(self, method: str, path: str) -> None:
        return None

    def getresponse(self) -> Any:
        return SimpleNamespace(status=200)

    def close(self) -> None:
        return None


def install(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    interval_hours: float = 1.0,
    environ: dict[str, str] | None = None,
) -> tuple[drill.RunContext, SimWorld, FakeDocker, SimProcess]:
    docker, process = FakeDocker(), SimProcess()
    world = SimWorld(docker)
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("BACKUP_S3_ALLOW_HTTP_FOR_LOCAL_DEV", raising=False)
    monkeypatch.setattr(targets, "find_docker", lambda *_a, **_k: "docker")
    monkeypatch.setattr(targets, "require_free_disk", lambda *_a, **_k: 20 * 1024**3)
    monkeypatch.setattr(http.client, "HTTPConnection", SimHttp)

    def connect(url: str, **_kwargs: Any) -> SimConnection:
        role = world.role_by_port().get(urlsplit(url).port or 0)
        if role is None:
            raise OSError("connection refused")
        return SimConnection(world, role)

    monkeypatch.setattr(psycopg, "connect", connect)
    monkeypatch.setattr(
        drill_io,
        "make_s3_client",
        lambda endpoint, _access, _secret, _region="us-east-1": SimS3(
            world, urlsplit(endpoint).port or 0
        ),
    )

    async def fake_backup(
        database_url: str,
        backup_settings: backup_db.S3Settings,
        source_settings: backup_db.S3Settings,
        *,
        confirm_source_quiesced: bool,
    ) -> str:
        assert confirm_source_quiesced is True
        source_port = urlsplit(source_settings.endpoint_url or "").port or 0
        with world.cond:
            snapshot = list(world.src_rows)  # the dump comes first
            before = len(world.src_rows)
            world.cond.wait_for(
                lambda: len(world.src_rows) >= before + 3 or world.writer_failed,
                timeout=30,
            )
            # The object copy comes second, so it can hold newer objects.
            copied = dict(world.buckets[(source_port, source_settings.bucket)])
            key = (
                f"{backup_settings.prefix}/snapshots/{secrets.token_hex(4)}/"
                "database.manifest.json"
            )
            world.manifests[key] = {"rows": snapshot, "objects": copied}
        return key

    async def fake_restore(
        manifest_key: str,
        target_database: str,
        admin_database_url: str,
        backup_settings: backup_db.S3Settings,
        target_settings: backup_db.S3Settings,
        target_bucket: str,
        target_prefix: str,
        *,
        target_public_base_url: str,
    ) -> Any:
        if world.restore_error:
            raise world.restore_error
        saved = world.manifests[manifest_key]
        rows = list(saved["rows"])
        if world.fault == "drop_row":
            rows = [row for row in rows if row[0] != 5]
        if world.fault == "truncate":
            rows = rows[:10]
        if world.fault == "corrupt_cipher":
            rows[3] = (*rows[3][:5], "tampered-" + rows[3][5])
        world.restored_rows = rows
        port = urlsplit(target_settings.endpoint_url or "").port or 0
        bucket = world.buckets.setdefault((port, target_bucket), {})
        for key, body in saved["objects"].items():
            if world.fault == "drop_object" and key.endswith("0000000007.bin"):
                continue
            bucket[f"{target_prefix}/{key}"] = body
        return SimpleNamespace(objects=tuple(saved["objects"]))

    monkeypatch.setattr(backup_db, "backup_paired_snapshot_to_s3", fake_backup)
    monkeypatch.setattr(backup_db, "restore_paired_snapshot_from_s3", fake_restore)
    config = drill.DrillConfig(
        profile=drill.Profile("test", SEED_ROWS, 64),
        writes_per_second=500.0,
        warmup_seconds=0.0,
        disaster_delay_seconds=0.0,
        backup_interval_seconds=interval_hours * 3600,
        state_root=tmp_path,
        report_path=None,
    )
    ctx = drill.new_context(
        config,
        environ=environ if environ is not None else {"PATH": "x"},
        docker_runner=docker,
        process_runner=process,
    )
    ctx.sleep = lambda _seconds: None
    return ctx, world, docker, process


def secret_values(ctx: drill.RunContext) -> list[str]:
    values = [
        ctx.source_password,
        ctx.target_password,
        ctx.valid_fernet.decode(),
        ctx.foreign_fernet.decode(),
        ctx.identity.token,
    ]
    for access, secret in ctx.store_secrets.values():
        values += [access, secret]
    return values


def state_file(ctx: drill.RunContext) -> Path:
    return ctx.config.state_root / f"run-{ctx.identity.run_id}" / "state.json"


def writer_stopped(ctx: drill.RunContext) -> bool:
    return ctx.writer is not None and not ctx.writer.running


# ----------------------------------------------------------- full runs


def test_a_full_drill_on_simulated_targets_passes_measures_and_cleans_up(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, process = install(monkeypatch, tmp_path)
    instrumented = (
        *drill._TIMED_FUNCTIONS,
        drill._DUMP_FUNCTION,
        drill._RESTORE_FUNCTION,
    )
    original_cli = {name: getattr(backup_db, name) for name in instrumented}

    report = drill.run_drill(ctx)

    assert report["failure"] is None, report["failure"]
    assert [c for c in report["checks"] if not c["passed"]] == []
    assert report["verdict"] == {
        "integrity": "pass",
        "rpo_target": "met",
        "rto_target": "met",
    }
    assert checks.exit_code(report) == 0
    assert [stage["name"] for stage in report["rto"]["stages"]] == STAGES
    assert report["rpo"]["last_present_seq"] >= SEED_ROWS
    assert report["rpo"]["lost_writes"] >= 3
    assert report["rpo"]["observed_seconds"] >= 0
    assert report["profile"]["writes_made"] == ctx.ledger.acknowledged
    assert "operator_quiesced" in report["profile"]["snapshot_consistency_note"]
    assert report["source_revision"] == "c" * 40
    assert report["host"]["other_running_containers_at_start"] == 2

    # Everything the drill created is gone, and so is its state file.
    assert docker.containers == {} and docker.volumes == {}
    assert not state_file(ctx).exists()
    assert report["cleanup"]["leftovers"] == []
    assert len(report["cleanup"]["removed_at_disaster"]) == 4
    assert writer_stopped(ctx)
    for name, function in original_cli.items():
        assert getattr(backup_db, name) is function

    # The primary was destroyed before the recovery target was created.
    removals = [
        i for i, c in enumerate(docker.commands) if c[0] == "rm" and "src-db" in c[-1]
    ]
    creations = [
        i
        for i, c in enumerate(docker.commands)
        if c[0] == "run" and any("tgt-db" in token for token in c)
    ]
    assert removals and creations and removals[0] < creations[0]
    # The source's role is recreated on the target before the restore.
    roles = [c for c in docker.commands if c[0] == "exec" and "createuser" in c]
    assert [c[-1] for c in roles] == ["ue_rls_bypass"]
    # Alembic ran against the drill's own database with a scrubbed environment.
    migration = next(call for call in process.calls if "alembic" in call[0])
    assert migration[1]["env"]["DATABASE_URL"].startswith("postgresql+asyncpg://")
    assert migration[1]["env"]["ENV_FILE_PATH"] == ""


def test_no_secret_reaches_a_docker_argument_the_report_or_the_console(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    report = drill.run_drill(ctx)
    drill._emit(ctx.vault, checks.render_summary(report))
    text = json.dumps(report) + capsys.readouterr().out
    arguments = " ".join(token for command in docker.commands for token in command)
    for value in secret_values(ctx):
        assert value not in text
        assert value not in arguments
    ctx.vault.assert_clean(text)


@pytest.mark.parametrize(
    ("fault", "failing"),
    [
        ("drop_row", "rows_contiguous"),
        ("truncate", "acknowledged_before_backup_are_present"),
        ("drop_object", "every_row_has_its_object"),
        ("corrupt_cipher", "encrypted_field_readable_with_valid_fernet"),
        ("schema_drift", "schema_matches_source"),
        ("table_drift", "table_row_counts_match_source"),
    ],
)
def test_each_kind_of_restore_damage_fails_the_drill_and_still_cleans_up(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fault: str, failing: str
) -> None:
    ctx, world, docker, _process = install(monkeypatch, tmp_path)
    world.fault = fault

    report = drill.run_drill(ctx)

    assert report["failure"] is None
    names = {check["name"] for check in report["checks"] if not check["passed"]}
    assert failing in names
    assert report["verdict"]["integrity"] == "fail"
    assert checks.exit_code(report) == 1
    assert docker.containers == {} and docker.volumes == {}


def test_an_alembic_head_that_differs_after_restore_fails_the_drill(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, world, _docker, _process = install(monkeypatch, tmp_path)
    world.restored_head = "000000000000"
    report = drill.run_drill(ctx)
    assert "alembic_head" in {c["name"] for c in report["checks"] if not c["passed"]}
    assert checks.exit_code(report) == 1


def test_a_daily_cadence_reports_a_missed_rpo_target_with_clean_integrity(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, _docker, _process = install(monkeypatch, tmp_path, interval_hours=24.0)
    report = drill.run_drill(ctx)
    assert report["verdict"]["integrity"] == "pass"
    assert report["verdict"]["rpo_target"] == "not_met"
    assert checks.exit_code(report) == 3


def test_a_restore_error_is_reported_without_an_rto_and_resources_are_removed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, world, docker, _process = install(monkeypatch, tmp_path)
    world.restore_error = backup_db.BackupArtifactError(
        "Restore target database already exists"
    )
    report = drill.run_drill(ctx)
    assert "step_recover" in report["failure"]
    assert "restore failed" in report["failure"]
    assert report["rto"] is None
    assert report["verdict"]["integrity"] == "fail"
    assert docker.containers == {} and docker.volumes == {}
    assert "log tail" in report["diagnostics"]["tgt-db"]


def test_a_failed_usable_probe_is_timed_but_never_reports_a_met_rto(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    monkeypatch.setattr(drill_io, "read_newest_row", lambda _connection: None)

    report = drill.run_drill(ctx)

    assert "step_recover" in report["failure"]
    assert "holds no data" in report["failure"]
    probe = next(s for s in ctx.recorder.stages if s.name == "usable_probe")
    assert probe.counted_in_rto and not probe.succeeded
    assert report["rto"] is None
    assert report["verdict"]["rto_target"] == "not_measured"
    assert report["verdict"]["integrity"] == "fail"
    assert checks.exit_code(report) == 1
    assert not checks.compute_rto(ctx.recorder).met
    assert docker.containers == {} and docker.volumes == {}


def test_a_failed_database_dump_keeps_the_tool_error_in_the_failure(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)

    def failing_tool(argv: list[str]) -> Any:
        if "pg_dump" in argv:
            return completed(1, stderr="pg_dump: error: connection refused")
        return completed(0)

    docker.exec_handler = failing_tool

    async def dump_only(database_url: str, *_args: Any, **_kwargs: Any) -> str:
        backup_db.dump_database(database_url, tmp_path / "database.dump")
        return "unreachable"

    monkeypatch.setattr(backup_db, "backup_paired_snapshot_to_s3", dump_only)

    report = drill.run_drill(ctx)

    assert "backup failed: pg_dump failed with exit code 1" in report["failure"]
    assert "connection refused" in report["failure"]
    assert report["rto"] is None
    assert docker.containers == {} and docker.volumes == {}


def test_a_writer_that_fails_during_the_backup_invalidates_the_run(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, world, docker, _process = install(monkeypatch, tmp_path)
    world.fail_puts_after = SEED_ROWS + 2
    report = drill.run_drill(ctx)
    assert "the writer failed" in report["failure"]
    assert "OSError" in report["failure"]
    assert report["rpo"] is None
    assert docker.containers == {}
    assert writer_stopped(ctx)


def test_a_failure_while_seeding_still_stops_everything(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, world, docker, _process = install(monkeypatch, tmp_path)
    world.fail_puts_after = 3
    report = drill.run_drill(ctx)
    assert "step_seed" in report["failure"]
    assert docker.containers == {} and docker.volumes == {}
    assert not state_file(ctx).exists()


def test_a_failed_migration_reports_a_redacted_tail(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, process = install(monkeypatch, tmp_path)
    process.alembic_result = completed(
        1, stderr=f"could not connect with {ctx.source_password}"
    )
    report = drill.run_drill(ctx)
    assert "step_migrate_source" in report["failure"]
    assert ctx.source_password not in report["failure"]
    assert "***" in report["failure"]
    assert docker.containers == {}


# --------------------------------------------------- refusal and cleanup


def test_a_remote_docker_daemon_is_refused_before_anything_is_created(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(
        monkeypatch, tmp_path, environ={"DOCKER_HOST": "tcp://203.0.113.5:2375"}
    )
    report = drill.run_drill(ctx)
    assert ctx.refused and "refused" in report["failure"]
    assert not any(
        c[0] in {"run", "rm"} or c[:2] == ["volume", "create"] for c in docker.commands
    )


def test_missing_images_stop_the_run_before_anything_is_created(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    docker.images_present = False
    report = drill.run_drill(ctx)
    assert "does not pull" in report["failure"]
    assert not ctx.refused
    assert not any(c[0] in {"run", "pull"} for c in docker.commands)


def test_a_foreign_resource_with_a_planned_name_is_refused_and_left_alone(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    foreign = ctx.identity.resource_name("src-db")
    docker.labelled(foreign, {"owner": "someone else"})
    report = drill.run_drill(ctx)
    assert ctx.refused and "already exists" in report["failure"]
    assert foreign in docker.containers
    assert not any(c[0] == "rm" for c in docker.commands)


def test_an_interrupt_still_removes_what_was_created_and_is_reported(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)

    def interrupted(_ctx: drill.RunContext) -> None:
        raise KeyboardInterrupt

    steps = (drill.step_preflight, drill.step_provision_primary, interrupted)
    report = drill.run_drill(ctx, steps)
    assert ctx.interrupted
    assert report["failure"] == "interrupted by the operator"
    assert report["verdict"]["integrity"] == "fail"
    assert report["cleanup"]["leftovers"] == []
    assert docker.containers == {} and docker.volumes == {}
    assert not state_file(ctx).exists()


def test_a_removal_failure_leaves_a_state_file_that_cleanup_can_finish(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    stuck = ctx.identity.resource_name("tgt-db")
    docker.fail_removal_of = {stuck}
    report = drill.run_drill(ctx)
    assert report["cleanup"]["leftovers"] and checks.exit_code(report) == 4
    assert state_file(ctx).is_file()
    assert any(stuck in item for item in report["cleanup"]["leftovers"])

    docker.fail_removal_of = set()
    code = drill.main(
        ["cleanup", "--run-id", ctx.identity.run_id, "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker),
    )
    assert code == 0
    assert "left behind 0" in capsys.readouterr().out
    assert docker.containers == {} and docker.volumes == {}
    assert not state_file(ctx).exists()


def test_finish_records_leftover_when_state_file_cannot_be_removed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    state = state_file(ctx)
    real_unlink = Path.unlink

    def failing_unlink(path: Path, missing_ok: bool = False) -> None:
        if path == state:
            raise OSError("permission denied")
        real_unlink(path, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", failing_unlink)

    report = drill.run_drill(ctx)

    assert report["cleanup"]["leftovers"] == ["file state.json: could not be removed"]
    assert checks.exit_code(report) == 4
    assert state.is_file()
    assert docker.containers == {} and docker.volumes == {}


def test_cleanup_command_returns_4_when_state_file_cannot_be_removed(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    stuck = ctx.identity.resource_name("tgt-db")
    docker.fail_removal_of = {stuck}
    report = drill.run_drill(ctx)
    assert any(stuck in item for item in report["cleanup"]["leftovers"])
    state = state_file(ctx)
    assert state.is_file()

    docker.fail_removal_of = set()
    real_unlink = Path.unlink

    def failing_unlink(path: Path, missing_ok: bool = False) -> None:
        if path == state:
            raise OSError("permission denied")
        real_unlink(path, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", failing_unlink)

    code = drill.main(
        ["cleanup", "--run-id", ctx.identity.run_id, "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker),
    )

    assert code == 4
    printed = capsys.readouterr().out
    assert "left behind 1" in printed
    assert "LEFT BEHIND: file state.json: could not be removed" in printed
    assert state.is_file()
    assert docker.containers == {} and docker.volumes == {}


def test_cleanup_refuses_a_run_it_cannot_prove_and_a_run_with_foreign_labels(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    runners = drill.Runners(docker=docker)
    root = str(tmp_path)
    unknown = targets.RunIdentity.new().run_id
    assert (
        drill.main(
            ["cleanup", "--run-id", unknown, "--state-dir", root], runners=runners
        )
        == 2
    )
    assert (
        drill.main(
            ["cleanup", "--run-id", "not-a-run", "--state-dir", root], runners=runners
        )
        == 2
    )

    drill.step_preflight(ctx)
    name = ctx.identity.resource_name("src-db")
    ctx.registry.plan(targets.OwnedResource("container", name, "src-db"))
    docker.labelled(name, {"owner": "someone else"})
    code = drill.main(
        ["cleanup", "--run-id", ctx.identity.run_id, "--state-dir", root],
        runners=runners,
    )
    assert code == 4
    assert name in docker.containers
    assert not any(c[0] == "rm" for c in docker.commands)


def test_after_the_disaster_the_primary_endpoints_are_refused(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, _docker, _process = install(monkeypatch, tmp_path)
    steps = drill.STEPS[: drill.STEPS.index(drill.step_disaster) + 1]
    report = drill.run_drill(ctx, steps)
    assert report["failure"] is None, report["failure"]
    assert ctx.src_db is not None
    with pytest.raises(targets.RefusedTargetError):
        ctx.database_connection(ctx.src_db)


# ------------------------------------------------- backup CLI integration


def test_the_backup_cli_still_has_what_the_drill_instruments() -> None:
    for name in (
        *drill._TIMED_FUNCTIONS,
        drill._DUMP_FUNCTION,
        drill._RESTORE_FUNCTION,
    ):
        assert callable(getattr(backup_db, name)), name
    asynchronous = (
        "_download_object_to_file",
        "_download_paired_manifest",
        "_upload_file_create_only",
        "_verify_uploaded_file",
        "_require_empty_restore_bucket",
    )
    for name in asynchronous:
        assert inspect.iscoroutinefunction(getattr(backup_db, name)), name
    synchronous = (
        "_require_absent_restore_database",
        "_rebase_restored_storage_references_transaction",
    )
    for name in synchronous:
        assert not inspect.iscoroutinefunction(getattr(backup_db, name)), name
    dump = list(inspect.signature(backup_db.dump_database).parameters)
    assert dump[:2] == ["database_url", "archive_path"] and "command_runner" in dump
    restore = list(inspect.signature(backup_db.restore_archive).parameters)
    assert restore[:4] == [
        "archive_path",
        "manifest",
        "admin_database_url",
        "target_database",
    ]
    assert "command_runner" in restore
    snapshot = inspect.signature(backup_db.backup_paired_snapshot_to_s3)
    quiesced = snapshot.parameters["confirm_source_quiesced"]
    assert quiesced.kind is inspect.Parameter.KEYWORD_ONLY
    paired = list(
        inspect.signature(backup_db.restore_paired_snapshot_from_s3).parameters
    )
    assert paired[:7] == [
        "manifest_object_key",
        "target_database",
        "admin_database_url",
        "backup_settings",
        "target_storage_settings",
        "target_object_bucket",
        "target_object_prefix",
    ]
    assert "target_public_base_url" in paired


def test_instrumentation_times_sub_steps_injects_runners_and_always_restores() -> None:
    clock = [0.0]
    recorder = checks.StageRecorder(monotonic=lambda: clock[0])
    calls: list[tuple[str, Any]] = []

    def dump_database(
        database_url: str, archive_path: Path, command_runner: Any = None
    ) -> None:
        calls.append(("dump", command_runner))
        clock[0] += 2

    async def upload(*_args: Any, **_kwargs: Any) -> str:
        clock[0] += 3
        return "uploaded"

    module = SimpleNamespace(
        dump_database=dump_database, restore_archive=lambda *a, **k: None
    )
    for name in drill._TIMED_FUNCTIONS:
        replacement = upload if name == "_upload_file_create_only" else no_runner
        setattr(module, name, replacement)
    originals = dict(vars(module))

    with recorder.stage("backup", counted_in_rto=False):
        with drill.instrumented_backup_cli(module, recorder, dump_runner=no_runner):
            module.dump_database("url", Path("x"))
            assert asyncio.run(module._upload_file_create_only()) == "uploaded"
            assert module.restore_archive is originals["restore_archive"]
    assert calls == [("dump", no_runner)]
    assert recorder.details["backup"] == {"dump": 2.0, "upload_objects": 3.0}
    assert vars(module) == originals

    with pytest.raises(ValueError, match="boom"):
        with drill.instrumented_backup_cli(module, recorder, dump_runner=no_runner):
            raise ValueError("boom")
    assert vars(module) == originals


def test_instrumentation_aborts_without_patching_when_the_backup_cli_changed() -> None:
    module = SimpleNamespace(dump_database=no_runner)
    originals = dict(vars(module))
    recorder = checks.StageRecorder()
    with pytest.raises(targets.DrillError, match="no longer provides"):
        with drill.instrumented_backup_cli(module, recorder, dump_runner=no_runner):
            pytest.fail("the body must not run")
    assert vars(module) == originals


def test_the_snapshot_is_refused_for_targets_the_drill_did_not_create(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, _docker, _process = install(monkeypatch, tmp_path)
    called: list[bool] = []

    async def must_not_run(*_a: Any, **_k: Any) -> str:
        called.append(True)
        return "never"

    monkeypatch.setattr(backup_db, "backup_paired_snapshot_to_s3", must_not_run)
    ctx.src_db = targets.DatabaseEndpoint(
        role="src-db",
        container="x",
        port=5432,
        user="u",
        password=secrets.token_hex(8),
        database="university",
    )
    store = targets.ObjectStoreEndpoint(
        role="src-s3",
        container="y",
        port=9000,
        access_key=secrets.token_hex(4),
        secret_key=secrets.token_hex(8),
        bucket="uploads",
    )
    ctx.src_store, ctx.backup_store = store, store
    with pytest.raises(targets.RefusedTargetError):
        asyncio.run(drill.take_backup(ctx, no_runner))
    assert called == []


def test_snapshot_and_restore_calls_use_disposable_settings_and_http_only_during_the_call(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, _docker, _process = install(monkeypatch, tmp_path)
    drill.step_preflight(ctx)
    drill.step_provision_primary(ctx)
    seen: dict[str, Any] = {}

    async def capture_backup(
        url: str,
        backup: backup_db.S3Settings,
        source: backup_db.S3Settings,
        *,
        confirm_source_quiesced: bool,
    ) -> str:
        seen["backup"] = (url, backup, source, confirm_source_quiesced)
        seen["env_during"] = os.environ.get("BACKUP_S3_ALLOW_HTTP_FOR_LOCAL_DEV")
        return "database/snapshots/x/database.manifest.json"

    monkeypatch.setattr(backup_db, "backup_paired_snapshot_to_s3", capture_backup)
    key = asyncio.run(drill.take_backup(ctx, no_runner))
    url, backup, source, confirmed = seen["backup"]
    assert key.endswith("database.manifest.json") and confirmed is True
    assert urlsplit(url).path.lstrip("/") == ctx.identity.source_database
    assert backup.bucket == ctx.identity.backup_bucket
    assert source.bucket == ctx.identity.source_bucket
    assert seen["env_during"] == "true"
    assert "BACKUP_S3_ALLOW_HTTP_FOR_LOCAL_DEV" not in os.environ

    assert ctx.src_db is not None
    ctx.tgt_db = targets.DatabaseEndpoint(
        role="tgt-db",
        container="t",
        port=ctx.src_db.port,
        user="drill_admin",
        password=secrets.token_hex(8),
        database="postgres",
    )
    ctx.manifest_key = key

    async def capture_restore(*args: Any, **kwargs: Any) -> Any:
        seen["restore"] = (args, kwargs)
        # The URL the CLI derives itself must equal the one the drill passes.
        seen["derived_base"] = backup_db._s3_storage_public_base_url(args[4])
        return SimpleNamespace(objects=())

    monkeypatch.setattr(backup_db, "restore_paired_snapshot_from_s3", capture_restore)
    asyncio.run(drill.restore_backup(ctx, no_runner))
    args, kwargs = seen["restore"]
    assert args[1] == ctx.identity.restore_database
    assert args[1].startswith("restore_")
    assert args[5] == ctx.identity.restore_bucket
    assert args[6] == drill.RESTORE_OBJECT_PREFIX
    assert kwargs["target_public_base_url"] == seen["derived_base"]
    drill.finish(ctx)


# ------------------------------------------------------ small helpers


def test_the_alembic_child_gets_only_an_allowlisted_environment(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, _docker, process = install(monkeypatch, tmp_path)
    for name, value in {
        "DATABASE_URL": "postgresql://prod.example.test/university",
        "DATABASE_URL_FILE": "/run/secrets/db",
        "BACKUP_S3_BUCKET": "prod-backups",
        "STORAGE_S3_SECRET_ACCESS_KEY": secrets.token_hex(8),
    }.items():
        monkeypatch.setenv(name, value)
    target = (
        f"postgresql+asyncpg://u:{secrets.token_hex(4)}@127.0.0.1:40003/drill_x_src"
    )
    drill.run_alembic_upgrade(ctx, target)
    command, kwargs = process.calls[-1]
    assert command[1:3] == ["-m", "alembic"] and command[-2:] == ["upgrade", "head"]
    assert kwargs["cwd"] == drill.REPO_ROOT
    assert kwargs["env"]["DATABASE_URL"] == target
    assert kwargs["env"]["ENV_FILE_PATH"] == ""
    leaked = {"DATABASE_URL_FILE", "BACKUP_S3_BUCKET", "STORAGE_S3_SECRET_ACCESS_KEY"}
    assert not leaked & set(kwargs["env"])
    assert kwargs["timeout"] == drill.ALEMBIC_TIMEOUT_SECONDS


def test_repository_heads_come_from_the_alembic_directory() -> None:
    heads = drill.repository_heads(drill.REPO_ROOT)
    assert len(heads) == 1
    assert list((drill.REPO_ROOT / "alembic" / "versions").glob(f"{heads[0]}_*.py"))


def test_the_source_revision_marks_uncommitted_changes_and_survives_git_failures() -> (
    None
):
    def runner_for(head: Any, status: Any) -> Any:
        def run(command: list[str], **_kwargs: Any) -> Any:
            return head if command[1] == "rev-parse" else status

        return run

    revision = "d" * 40
    clean = runner_for(completed(0, revision + "\n"), completed(0, ""))
    dirty = runner_for(completed(0, revision + "\n"), completed(0, " M file\n"))
    broken = runner_for(completed(128), completed(0))
    assert drill.source_revision(drill.REPO_ROOT, clean) == revision
    expected = revision + "+uncommitted-changes"
    assert drill.source_revision(drill.REPO_ROOT, dirty) == expected
    assert drill.source_revision(drill.REPO_ROOT, broken) == "unknown"

    def missing(command: list[str], **_kwargs: Any) -> Any:
        raise FileNotFoundError

    assert drill.source_revision(drill.REPO_ROOT, missing) == "unknown"


def test_profiles_and_options_are_bounded() -> None:
    parser = drill.build_parser()
    base = parser.parse_args(["run"])
    assert drill.build_config(base, Path(".")).profile == drill.PROFILES["smoke"]
    assert drill.build_config(base, Path(".")).backup_interval_seconds == 12 * 3600
    big = parser.parse_args(["run", "--profile", "reference", "--seed-rows", "7"])
    assert drill.build_config(big, Path(".")).profile.seed_rows == 7
    for bad in (
        ["--seed-rows", "0"],
        ["--seed-rows", "200001"],
        ["--object-bytes", "0"],
        ["--object-bytes", str(9 * 1024 * 1024)],
        ["--writes-per-second", "0"],
        ["--warmup-seconds", "601"],
        ["--disaster-delay-seconds", "-1"],
        ["--backup-interval-hours", "0"],
    ):
        with pytest.raises(targets.UsageError):
            drill.build_config(parser.parse_args(["run", *bad]), Path("."))


@pytest.mark.parametrize(
    "option",
    [
        ["--seed-rows", "0"],
        ["--object-bytes", str(9 * 1024 * 1024)],
        ["--writes-per-second", "0"],
        ["--warmup-seconds", "601"],
        ["--backup-interval-hours", "0"],
    ],
)
def test_an_out_of_range_option_is_a_usage_error_with_exit_code_two(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    option: list[str],
) -> None:
    _ctx, _world, docker, process = install(monkeypatch, tmp_path)
    result = drill.main(
        ["run", "--state-dir", str(tmp_path), *option],
        runners=drill.Runners(docker=docker, process=process),
    )
    assert result == 2
    assert "must be between" in capsys.readouterr().err
    assert docker.commands == []


def test_an_unwritable_report_location_fails_before_anything_is_created(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _ctx, _world, docker, process = install(monkeypatch, tmp_path)
    blocker = tmp_path / "not-a-directory"
    blocker.write_text("file", encoding="utf-8")
    for destination in (blocker / "report.json", tmp_path):
        result = drill.main(
            ["run", "--state-dir", str(tmp_path), "--report", str(destination)],
            runners=drill.Runners(docker=docker, process=process),
        )
        assert result == 2
        assert "report location cannot be written" in capsys.readouterr().err
    assert docker.commands == []


def test_the_reference_profile_proposal_is_modest() -> None:
    reference = drill.PROFILES["reference"]
    assert 1_000 <= reference.seed_rows <= 200_000
    assert reference.seed_rows * reference.object_bytes < 1024**3


@pytest.mark.parametrize(
    "arguments",
    [
        [],
        ["run", "--database-url", f"postgresql://u:{LEAK_MARKER}@db.example.test/prod"],
        ["run", "--endpoint-url", "https://s3.example.test"],
        ["run", "--bucket", "uploads"],
        ["run", "--target-database", "university"],
        ["run", "--profile", "production"],
        ["preflight", "--confirm-source-quiesced"],
        ["cleanup"],
        ["nonsense"],
    ],
)
def test_the_cli_accepts_no_external_target_and_never_echoes_arguments(
    arguments: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    assert drill.main(arguments) == 2
    output = capsys.readouterr()
    assert LEAK_MARKER not in output.out + output.err
    assert "refused" in output.err


def test_preflight_is_read_only(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _ctx, _world, docker, process = install(monkeypatch, tmp_path)
    code = drill.main(
        ["preflight", "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker, process=process),
    )
    assert code == 0
    assert "No resources were created" in capsys.readouterr().out
    assert not any(
        c[0] in {"run", "rm", "pull"}
        or c[:2] in (["volume", "create"], ["volume", "rm"])
        for c in docker.commands
    )


def test_preflight_fails_when_the_images_are_not_local(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _ctx, _world, docker, process = install(monkeypatch, tmp_path)
    docker.images_present = False
    code = drill.main(
        ["preflight", "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker, process=process),
    )
    assert code == 1
    assert "does not pull" in capsys.readouterr().err


@pytest.mark.parametrize(("fault", "code"), [("", 3), ("drop_row", 1)])
def test_the_run_command_writes_a_report_and_maps_the_verdict_to_an_exit_code(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    fault: str,
    code: int,
) -> None:
    ctx, world, docker, process = install(monkeypatch, tmp_path, interval_hours=24.0)
    world.fault = fault
    monkeypatch.setattr(drill, "new_context", lambda *_a, **_k: ctx)
    destination = tmp_path / "out" / "report.json"
    result = drill.main(
        ["run", "--state-dir", str(tmp_path), "--report", str(destination)],
        runners=drill.Runners(docker=docker, process=process),
    )
    assert result == code
    printed = capsys.readouterr().out
    assert "Verdict:" in printed and str(destination) in printed
    assert f"run {ctx.identity.run_id}" in printed.splitlines()[0]
    written = destination.read_text(encoding="utf-8")
    saved = json.loads(written)
    assert saved["drill_id"] == ctx.identity.run_id
    assert saved["schema"] == checks.REPORT_SCHEMA
    for value in secret_values(ctx):
        assert value not in written
        assert value not in printed


def _interrupt_after_provisioning(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make the real run_drill see Ctrl-C once the primary targets exist."""
    run_steps = drill.execute

    def interrupting_execute(
        context: drill.RunContext, steps: Sequence[drill.Step]
    ) -> None:
        run_steps(context, (drill.step_preflight, drill.step_provision_primary))
        raise KeyboardInterrupt

    monkeypatch.setattr(drill, "execute", interrupting_execute)


def test_an_interrupted_run_command_returns_130_when_cleanup_removed_everything(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ctx, _world, docker, process = install(monkeypatch, tmp_path)
    monkeypatch.setattr(drill, "new_context", lambda *_a, **_k: ctx)
    _interrupt_after_provisioning(monkeypatch)
    destination = tmp_path / "interrupted.json"

    result = drill.main(
        ["run", "--state-dir", str(tmp_path), "--report", str(destination)],
        runners=drill.Runners(docker=docker, process=process),
    )

    assert result == 130
    printed = capsys.readouterr().out
    assert "Interrupted; the drill's resources were removed." in printed
    assert "LEFT BEHIND" not in printed
    saved = json.loads(destination.read_text(encoding="utf-8"))
    assert saved["failure"] == "interrupted by the operator"
    assert saved["cleanup"]["leftovers"] == []
    assert docker.containers == {} and docker.volumes == {}
    assert not state_file(ctx).exists()


def test_an_interrupted_run_command_returns_4_and_names_what_cleanup_left(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ctx, _world, docker, process = install(monkeypatch, tmp_path)
    monkeypatch.setattr(drill, "new_context", lambda *_a, **_k: ctx)
    _interrupt_after_provisioning(monkeypatch)
    stuck = ctx.identity.resource_name("src-db")
    docker.fail_removal_of = {stuck}

    result = drill.main(
        ["run", "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker, process=process),
    )

    assert result == 4
    printed = capsys.readouterr().out
    assert "LEFT BEHIND" in printed and stuck in printed
    assert "the drill's resources were removed" not in printed
    assert state_file(ctx).is_file()
    report = json.loads(
        (state_file(ctx).parent / "report.json").read_text(encoding="utf-8")
    )
    assert any(stuck in item for item in report["cleanup"]["leftovers"])


def test_a_second_interrupt_during_cleanup_points_to_the_cleanup_command(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ctx, _world, docker, process = install(monkeypatch, tmp_path)
    monkeypatch.setattr(drill, "new_context", lambda *_a, **_k: ctx)

    def interrupted_cleanup(_ctx: drill.RunContext) -> Any:
        raise KeyboardInterrupt

    monkeypatch.setattr(drill, "execute", lambda *_args: None)
    monkeypatch.setattr(drill, "finish", interrupted_cleanup)

    result = drill.main(
        ["run", "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker, process=process),
    )

    assert result == 4
    printed = capsys.readouterr().out
    assert f"cleanup --run-id {ctx.identity.run_id} --state-dir {tmp_path}" in printed


def test_a_refused_run_command_exits_with_two(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, process = install(
        monkeypatch, tmp_path, environ={"DOCKER_HOST": "tcp://203.0.113.5:2375"}
    )
    monkeypatch.setattr(drill, "new_context", lambda *_a, **_k: ctx)
    result = drill.main(
        ["run", "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker, process=process),
    )
    assert result == 2
