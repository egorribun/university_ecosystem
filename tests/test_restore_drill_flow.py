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
    "provision_object_bucket",
    "restore_snapshot",
    "bootstrap_roles",
    "usable_probe",
    "start_application",
]


_STANDARD_RELATIONS = (
    "public.users",
    "public.data_access_logs",
    "public.stored_events",
    "public.audit_chain_heads",
    "public.tenants",
    "public.alembic_version",
    "public.groups",
    "public.restore_drill_writes",
)


def _load_default_role_state() -> tuple[
    list[tuple[Any, ...]], list[tuple[Any, ...]], list[tuple[Any, ...]]
]:
    roles_dir = drill.REPO_ROOT / "infrastructure" / "postgres-roles"
    rules = checks.parse_bootstrap_rules(
        (roles_dir / "bootstrap-app-roles.sql").read_text(encoding="utf-8"),
        (roles_dir / "bootstrap-narrow-grants.sql").read_text(encoding="utf-8"),
    )
    attributes = [
        (
            name,
            attrs.login,
            attrs.superuser,
            attrs.createdb,
            attrs.createrole,
            attrs.replication,
            attrs.bypassrls,
        )
        for name, attrs in sorted(rules.role_attributes.items())
    ]
    memberships = sorted(
        (m.role, m.member, m.admin_option, m.inherit_option, m.set_option)
        for m in rules.memberships
    )
    grants: list[tuple[Any, ...]] = []
    for role in ("ue_app", "ue_worker"):
        for relation in _STANDARD_RELATIONS:
            privs = rules.expected_table_privileges(role, relation)
            grants.append(
                (
                    role,
                    relation,
                    "SELECT" in privs,
                    "INSERT" in privs,
                    "UPDATE" in privs,
                    "DELETE" in privs,
                    "TRUNCATE" in privs,
                )
            )
    return attributes, memberships, grants


def _write_process_stream(stream: Any, text: str) -> None:
    if not text or stream is None or not callable(getattr(stream, "write", None)):
        return
    try:
        stream.write(text)
    except TypeError:
        stream.write(text.encode("utf-8"))
    if callable(getattr(stream, "flush", None)):
        stream.flush()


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
        self.fault = ""
        self.restore_error: Exception | None = None
        self.fail_puts_after: int | None = None
        self.writer_failed = False
        self.restored_head: str | None = None
        self.seeded_tenants: list[tuple[Any, ...]] = []
        self.seeded_groups: list[tuple[Any, ...]] = []
        self.restored_tenants: list[tuple[Any, ...]] = []
        self.restored_groups: list[tuple[Any, ...]] = []
        self.rls_leak = False
        self.role_attributes: list[tuple[Any, ...]] | None = None
        self.role_memberships: list[tuple[Any, ...]] | None = None
        self.role_grants: list[tuple[Any, ...]] | None = None
        self.app_ready_status = 200
        self.app_ready_body = b'{"status": "ready"}'
        self.app_exit_code: int | None = None
        self.app_log_text = ""
        self.interrupt_on_ready = False
        self.connected_users: list[tuple[str, str]] = []
        self.started_processes: list[SimProcess] = []
        self.popen_calls: list[tuple[list[str], dict[str, Any]]] = []
        self.app_db_url_contents: list[str] = []

    def ensure_role_state(
        self,
    ) -> tuple[list[tuple[Any, ...]], list[tuple[Any, ...]], list[tuple[Any, ...]]]:
        if (
            self.role_attributes is None
            or self.role_memberships is None
            or self.role_grants is None
        ):
            attrs, memberships, grants = _load_default_role_state()
            if self.role_attributes is None:
                self.role_attributes = attrs
            if self.role_memberships is None:
                self.role_memberships = memberships
            if self.role_grants is None:
                self.role_grants = grants
        return self.role_attributes, self.role_memberships, self.role_grants

    def role_by_port(self) -> dict[int, str]:
        return {
            container["port"]: name.split("-", 4)[4]
            for name, container in self.docker.containers.items()
        }


class SimConnection:
    def __init__(self, world: SimWorld, role: str, user: str = "") -> None:
        self.world, self.role, self.user = world, role, user
        self.current_tenant = ""

    def __enter__(self) -> SimConnection:
        return self

    def __exit__(self, *_exc: object) -> None:
        return None

    def close(self) -> None:
        return None

    def commit(self) -> None:
        return None

    def rollback(self) -> None:
        self.current_tenant = ""

    def execute(self, statement: str, parameters: Any = None) -> SimResult:
        world, fault = self.world, self.world.fault
        restored = self.role == "tgt-db"
        rows = world.restored_rows if restored else world.src_rows
        tenants = world.restored_tenants if restored else world.seeded_tenants
        groups = world.restored_groups if restored else world.seeded_groups
        if statement == drill_io.INSERT_SQL:
            with world.cond:
                world.src_rows.append(tuple(parameters))
                world.cond.notify_all()
            return SimResult([])
        seed_tenant_sql = getattr(drill_io, "SEED_TENANT_SQL", None)
        if seed_tenant_sql is not None and statement == seed_tenant_sql:
            tenants.append(tuple(parameters or ()))
            return SimResult([])
        seed_group_sql = getattr(drill_io, "SEED_GROUP_SQL", None)
        if seed_group_sql is not None and statement == seed_group_sql:
            groups.append(tuple(parameters or ()))
            return SimResult([])
        set_tenant_sql = getattr(drill_io, "SET_TENANT_SQL", None)
        if set_tenant_sql is not None and statement == set_tenant_sql:
            self.current_tenant = str(parameters[0]) if parameters else ""
            return SimResult([])
        clear_tenant_sql = getattr(drill_io, "CLEAR_TENANT_SQL", None)
        if clear_tenant_sql is not None and statement == clear_tenant_sql:
            self.current_tenant = ""
            return SimResult([])
        read_tenant_group_sql = getattr(drill_io, "READ_TENANT_GROUP_SQL", None)
        if read_tenant_group_sql is not None and statement == read_tenant_group_sql:
            target_group = parameters[0] if parameters else None
            leak = world.rls_leak or (restored and fault == "rls_leak")
            matched = [
                (str(group[0]),)
                for group in groups
                if (target_group is None or str(group[0]) == str(target_group))
                and (
                    leak
                    or (
                        self.current_tenant != ""
                        and str(group[2]) == self.current_tenant
                    )
                )
            ]
            return SimResult(matched)
        head = world.restored_head if restored and world.restored_head else world.head
        id_type = "integer" if restored and fault == "schema_drift" else "bigint"
        responses: dict[str, list[tuple[Any, ...]]] = {
            "SELECT 1": [(1,)],
            drill_io.CREATE_TABLE_SQL: [],
            drill_io.ROWS_SQL: rows,
            drill_io.ALEMBIC_SQL: [(head,)],
            drill_io.COUNTS_SQL: [
                ("users", 1 if restored and fault == "table_drift" else 0),
                ("alembic_version", 1),
                ("restore_drill_writes", len(rows)),
                ("tenants", len(tenants)),
                ("groups", len(groups)),
            ],
            drill_io.COLUMNS_SQL: [("users", "id", id_type, "NO")],
            drill_io.INDEXES_SQL: [("users", "ix_users", "CREATE INDEX")],
            drill_io.CONSTRAINTS_SQL: [("users", "pk", "PRIMARY KEY (id)")],
            drill_io.USABLE_PROBE_SQL: [(len(rows), rows[-1][0] if rows else 0)],
            drill_io.NEWEST_ROW_SQL: [(rows[-1][2], rows[-1][4])] if rows else [],
        }
        find_group_sql = getattr(drill_io, "FIND_RLS_PROBE_GROUP_SQL", None)
        if find_group_sql is not None:
            responses[find_group_sql] = [(g[0], g[2]) for g in groups[:1]]
        role_attrs_sql = getattr(drill_io, "ROLE_ATTRIBUTES_SQL", None)
        if role_attrs_sql is not None and statement == role_attrs_sql:
            attrs, _memberships, _grants = world.ensure_role_state()
            if restored and fault == "role_drift":
                attrs = [
                    (*row[:6], True) if row[0] == "ue_app" else row for row in attrs
                ]
            return SimResult(list(attrs))
        role_members_sql = getattr(drill_io, "ROLE_MEMBERSHIPS_SQL", None)
        if role_members_sql is not None and statement == role_members_sql:
            _attrs, memberships, _grants = world.ensure_role_state()
            return SimResult(list(memberships))
        role_grants_sql = getattr(drill_io, "ROLE_GRANTS_SQL", None)
        if role_grants_sql is not None and statement == role_grants_sql:
            _attrs, _memberships, grants = world.ensure_role_state()
            grants = list(grants)
            if restored and fault == "grant_drift":
                grants = [
                    (*row[:6], True)
                    if row[0] == "ue_app" and row[1] == "public.alembic_version"
                    else row
                    for row in grants
                ]
            return SimResult(grants)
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


class SimSubprocess:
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


class SimProcess:
    """Stands in for a spawned application child process."""

    def __init__(self, returncode: int | None = None) -> None:
        self.returncode = returncode
        self.terminated = False
        self.killed = False

    def poll(self) -> int | None:
        return self.returncode

    def terminate(self) -> None:
        self.terminated = True
        if self.returncode is None:
            self.returncode = -15

    def kill(self) -> None:
        self.killed = True
        if self.returncode is None:
            self.returncode = -9

    def wait(self, timeout: float | None = None) -> int:
        if self.returncode is None:
            self.returncode = 0
        return self.returncode


class SimAppHttp:
    def __init__(
        self, host: str, port: int, timeout: float, *, world: SimWorld | None = None
    ) -> None:
        self.host = host
        self.port = port
        self._world = world
        self._path = ""

    def request(self, method: str, path: str) -> None:
        self._path = path
        if (
            self._world is not None
            and self._world.interrupt_on_ready
            and path == "/health/ready"
        ):
            raise KeyboardInterrupt

    def getresponse(self) -> Any:
        if self._path == "/health/ready":
            status = self._world.app_ready_status if self._world is not None else 200
            body = (
                self._world.app_ready_body
                if self._world is not None
                else json.dumps({"status": "ready"}).encode("utf-8")
            )
            return SimpleNamespace(status=status, read=lambda _n=-1: body)
        return SimpleNamespace(status=200, read=lambda _n=-1: b"")

    def close(self) -> None:
        return None


class SimHttp(SimAppHttp):
    pass


def install(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    interval_hours: float = 1.0,
    environ: dict[str, str] | None = None,
) -> tuple[drill.RunContext, SimWorld, FakeDocker, SimSubprocess]:
    docker, process = FakeDocker(), SimSubprocess()
    world = SimWorld(docker)
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("BACKUP_S3_ALLOW_HTTP_FOR_LOCAL_DEV", raising=False)
    monkeypatch.setattr(targets, "find_docker", lambda *_a, **_k: "docker")
    monkeypatch.setattr(targets, "require_free_disk", lambda *_a, **_k: 20 * 1024**3)
    monkeypatch.setattr(
        http.client,
        "HTTPConnection",
        lambda host, port, timeout=3.0: SimHttp(host, port, timeout, world=world),
    )

    def connect(url: str, **_kwargs: Any) -> SimConnection:
        parsed = urlsplit(url)
        role = world.role_by_port().get(parsed.port or 0)
        if role is None:
            raise OSError("connection refused")
        user = parsed.username or ""
        world.connected_users.append((role, user))
        return SimConnection(world, role, user=user)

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
            tenants = list(world.seeded_tenants)
            groups = list(world.seeded_groups)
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
            world.manifests[key] = {
                "rows": snapshot,
                "objects": copied,
                "tenants": tenants,
                "groups": groups,
            }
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
        world.restored_tenants = list(saved["tenants"])
        world.restored_groups = list(saved["groups"])
        port = urlsplit(target_settings.endpoint_url or "").port or 0
        bucket = world.buckets.setdefault((port, target_bucket), {})
        for key, body in saved["objects"].items():
            if world.fault == "drop_object" and key.endswith("0000000007.bin"):
                continue
            bucket[f"{target_prefix}/{key}"] = body
        return SimpleNamespace(objects=tuple(saved["objects"]))

    def fake_popen(command: list[str], **kwargs: Any) -> SimProcess:
        world.popen_calls.append((list(command), dict(kwargs)))
        env = kwargs.get("env") or {}
        db_url_file = env.get("DATABASE_URL_FILE")
        if db_url_file and Path(db_url_file).is_file():
            world.app_db_url_contents.append(
                Path(db_url_file).read_text(encoding="utf-8")
            )
        if world.app_log_text:
            _write_process_stream(kwargs.get("stdout"), world.app_log_text)
            _write_process_stream(kwargs.get("stderr"), world.app_log_text)
        proc = SimProcess(returncode=world.app_exit_code)
        world.started_processes.append(proc)
        return proc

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
        popen_runner=fake_popen,
        port_allocator=lambda: 45123,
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
        ctx.app_secret_key,
    ]
    values.extend(ctx.role_passwords.values())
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
    ctx, world, docker, process = install(monkeypatch, tmp_path)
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
    check_map = {c["name"]: c["passed"] for c in report["checks"]}
    for required in (
        "roles_match_bootstrap",
        "grants_match_bootstrap",
        "application_health_ready",
        "row_level_security_enforced_for_ue_app",
    ):
        assert check_map.get(required) is True
    assert report["rpo"]["last_present_seq"] >= SEED_ROWS
    assert report["rpo"]["lost_writes"] >= 3
    assert report["rpo"]["observed_seconds"] >= 0
    assert report["profile"]["writes_made"] == ctx.ledger.acknowledged
    assert "operator_quiesced" in report["profile"]["snapshot_consistency_note"]
    assert report["source_revision"] == "c" * 40
    assert report["host"]["other_running_containers_at_start"] == 2

    # Everything the drill created is gone, and so are its state and secret files.
    run_dir = state_file(ctx).parent
    assert docker.containers == {} and docker.volumes == {}
    assert not state_file(ctx).exists()
    assert not list(run_dir.glob("app-*.secret"))
    assert not (run_dir / "app-jwt-rs256.pem").exists()
    assert report["cleanup"]["leftovers"] == []
    assert len(report["cleanup"]["removed_at_disaster"]) == 4
    assert writer_stopped(ctx)
    assert world.started_processes and world.started_processes[-1].terminated is True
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
    # Roles are reconciled through the repository bootstrap SQL via psql, not createuser.
    psql_cmds = [c for c in docker.commands if c[0] == "exec" and "psql" in c]
    assert any(
        c[i] == "-f" and c[i + 1].endswith("/entry.sql")
        for c in psql_cmds
        for i in range(len(c) - 1)
    )
    assert not any(
        c[0] == "exec" and "createuser" in c and "ue_rls_bypass" in c
        for c in docker.commands
    )
    cp_cmds = [" ".join(c) for c in docker.commands if c[0] == "cp"]
    assert any("bootstrap-app-roles.sql" in cmd for cmd in cp_cmds)
    assert any("bootstrap-narrow-grants.sql" in cmd for cmd in cp_cmds)
    assert any(c[0] == "exec" and "rm" in c and "-rf" in c for c in docker.commands)
    # Role passwords travel via environment only, never argv, report or console.
    docker_argv = " ".join(token for c in docker.commands for token in c)
    docker_env_values = {v for env in docker.environments for v in env.values()}
    assert ctx.role_passwords
    for password in ctx.role_passwords.values():
        assert password not in docker_argv
        assert password not in json.dumps(report)
        assert password in docker_env_values
    # Application launched with uvicorn and a DATABASE_URL_FILE holding ue_app.
    app_call = next(
        (
            call
            for call in world.popen_calls
            if "uvicorn" in call[0] and "app.main:app" in call[0]
        ),
        None,
    )
    assert app_call is not None
    assert app_call[1]["env"]["DATABASE_URL_FILE"]
    assert world.app_db_url_contents
    assert urlsplit(world.app_db_url_contents[-1]).username == "ue_app"
    # Usable probe and RLS probe connect to the restored server as ue_app.
    assert ("tgt-db", "ue_app") in world.connected_users
    # Alembic ran against the drill's own database with a scrubbed environment.
    migration = next(call for call in process.calls if "alembic" in call[0])
    assert migration[1]["env"]["DATABASE_URL"].startswith("postgresql+asyncpg://")
    assert migration[1]["env"]["ENV_FILE_PATH"] == ""


def test_no_secret_reaches_a_docker_argument_the_report_or_the_console(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ctx, world, docker, _process = install(monkeypatch, tmp_path)
    report = drill.run_drill(ctx)
    drill._emit(ctx.vault, checks.render_summary(report))
    text = json.dumps(report) + capsys.readouterr().out
    arguments = " ".join(token for command in docker.commands for token in command)
    popen_arguments = " ".join(
        token for command, _kwargs in world.popen_calls for token in command
    )
    assert world.popen_calls
    for value in secret_values(ctx):
        assert value not in text
        assert value not in arguments
        assert value not in popen_arguments
    pem_markers = (
        " ".join(("BEGIN", "PRIVATE", "KEY")),
        " ".join(("BEGIN", "RSA", "PRIVATE", "KEY")),
    )
    for marker in pem_markers:
        assert marker not in text
        assert marker not in arguments
        assert marker not in popen_arguments
    ctx.vault.assert_clean(text)
    ctx.vault.assert_clean(arguments)
    ctx.vault.assert_clean(popen_arguments)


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


@pytest.mark.parametrize(
    ("fault", "failing"),
    [
        ("role_drift", "roles_match_bootstrap"),
        ("grant_drift", "grants_match_bootstrap"),
        ("rls_leak", "row_level_security_enforced_for_ue_app"),
    ],
)
def test_role_grant_and_rls_faults_fail_the_drill_and_clean_up_app(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fault: str, failing: str
) -> None:
    ctx, world, docker, _process = install(monkeypatch, tmp_path)
    world.fault = fault
    if fault == "rls_leak":
        world.rls_leak = True

    report = drill.run_drill(ctx)

    names = {check["name"] for check in report["checks"] if not check["passed"]}
    assert failing in names
    assert report["verdict"]["integrity"] == "fail"
    assert checks.exit_code(report) == 1
    assert world.started_processes and world.started_processes[-1].terminated is True
    run_dir = state_file(ctx).parent
    assert not list(run_dir.glob("app-*.secret"))
    assert not (run_dir / "app-jwt-rs256.pem").exists()
    assert docker.containers == {} and docker.volumes == {}


def test_an_app_that_exits_early_fails_without_rto_and_records_redacted_diagnostics(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, world, docker, _process = install(monkeypatch, tmp_path)
    world.app_exit_code = 1
    world.app_log_text = f"uvicorn startup failed with {ctx.app_secret_key}\n"

    report = drill.run_drill(ctx)

    assert report["failure"] is not None
    assert report["rto"] is None
    assert report["verdict"]["integrity"] == "fail"
    assert checks.exit_code(report) == 1
    assert "app" in report["diagnostics"]
    assert "uvicorn startup failed" in report["diagnostics"]["app"]
    assert ctx.app_secret_key not in report["diagnostics"]["app"]
    run_dir = state_file(ctx).parent
    assert not list(run_dir.glob("app-*.secret"))
    assert not (run_dir / "app-jwt-rs256.pem").exists()
    assert docker.containers == {} and docker.volumes == {}


def test_an_interrupt_during_start_application_stops_app_and_cleans_secrets(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, world, docker, _process = install(monkeypatch, tmp_path)
    world.interrupt_on_ready = True

    report = drill.run_drill(ctx)

    assert ctx.interrupted
    assert report["failure"] == "interrupted by the operator"
    assert report["verdict"]["integrity"] == "fail"
    assert report["cleanup"]["leftovers"] == []
    assert world.started_processes and world.started_processes[-1].terminated is True
    run_dir = state_file(ctx).parent
    assert not list(run_dir.glob("app-*.secret"))
    assert not (run_dir / "app-jwt-rs256.pem").exists()
    assert docker.containers == {} and docker.volumes == {}
    assert not state_file(ctx).exists()


def test_cleanup_deletes_leftover_app_secret_files_and_log(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    drill.step_preflight(ctx)
    name = ctx.identity.resource_name("src-db")
    ctx.registry.plan(targets.OwnedResource("container", name, "src-db"))
    run_dir = state_file(ctx).parent
    leftovers = [
        run_dir / "app-database-url.secret",
        run_dir / "app-secret-key.secret",
        run_dir / "app-jwt-rs256.pem",
        run_dir / "app.log",
    ]
    for path in leftovers:
        path.write_text("synthetic", encoding="utf-8")

    code = drill.main(
        ["cleanup", "--run-id", ctx.identity.run_id, "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker),
    )

    assert code == 0
    for path in leftovers:
        assert not path.exists()
    assert not state_file(ctx).exists()


def test_cleanup_deletes_leftover_app_secret_files_even_when_docker_left_behind(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    drill.step_preflight(ctx)
    name = ctx.identity.resource_name("src-db")
    ctx.registry.plan(targets.OwnedResource("container", name, "src-db"))
    docker.labelled(name, {"owner": "someone else"})
    run_dir = state_file(ctx).parent
    leftovers = [run_dir / filename for filename in drill._APP_ARTIFACTS]
    for path in leftovers:
        path.write_text("synthetic", encoding="utf-8")

    code = drill.main(
        ["cleanup", "--run-id", ctx.identity.run_id, "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker),
    )

    assert code == 4
    assert name in docker.containers
    assert state_file(ctx).is_file()
    for path in leftovers:
        assert not path.exists()


def test_cleanup_records_leftover_and_keeps_state_when_app_artifact_unlink_fails(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ctx, _world, docker, _process = install(monkeypatch, tmp_path)
    drill.step_preflight(ctx)
    name = ctx.identity.resource_name("src-db")
    ctx.registry.plan(targets.OwnedResource("container", name, "src-db"))
    run_dir = state_file(ctx).parent
    for filename in drill._APP_ARTIFACTS:
        (run_dir / filename).write_text("synthetic", encoding="utf-8")
    original_unlink = Path.unlink

    def locked_unlink(self: Path, missing_ok: bool = False) -> None:
        if self.name == "app-secret-key.secret":
            raise PermissionError("file in use")
        original_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", locked_unlink)

    code = drill.main(
        ["cleanup", "--run-id", ctx.identity.run_id, "--state-dir", str(tmp_path)],
        runners=drill.Runners(docker=docker),
    )

    output = capsys.readouterr().out
    assert code == 4
    assert state_file(ctx).is_file()
    assert (run_dir / "app-secret-key.secret").is_file()
    for filename in drill._APP_ARTIFACTS:
        if filename != "app-secret-key.secret":
            assert not (run_dir / filename).exists()
    assert "LEFT BEHIND: file app-secret-key.secret" in output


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


def test_collect_source_facts_omits_unused_cluster_role_query(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ctx, _world, _docker, _process = install(monkeypatch, tmp_path)
    ctx.src_db = targets.DatabaseEndpoint(
        role="src-db",
        container="ue-restore-drill-test-src-db",
        port=45199,
        user="drill_admin",
        password=ctx.source_password,
        database=ctx.identity.source_database,
    )
    ctx.guard.register_endpoint("127.0.0.1", 45199, "src-db")
    executed: list[str] = []
    responses: dict[str, list[tuple[Any, ...]]] = {
        drill_io.ALEMBIC_SQL: [("head",)],
        drill_io.COUNTS_SQL: [("users", 1)],
        drill_io.COLUMNS_SQL: [("users", "id", "bigint", "NO")],
        drill_io.INDEXES_SQL: [("users", "ix_users", "CREATE INDEX")],
        drill_io.CONSTRAINTS_SQL: [("users", "pk_users", "PRIMARY KEY (id)")],
    }

    class RecordingConnection:
        def __enter__(self) -> RecordingConnection:
            return self

        def __exit__(self, *_exc: object) -> None:
            return None

        def execute(self, statement: str, parameters: Any = None) -> SimResult:
            executed.append(statement)
            return SimResult(responses[statement])

    monkeypatch.setattr(
        psycopg, "connect", lambda _url, **_kwargs: RecordingConnection()
    )

    facts = drill._collect_source_facts(ctx)

    assert all("pg_roles" not in stmt for stmt in executed)
    assert not hasattr(facts, "roles")
    assert not hasattr(drill, "BOOTSTRAP_ROLES_DIR")
    assert not hasattr(drill_io, "read_cluster_roles")
