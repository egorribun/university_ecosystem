"""The restore drill's ``restore-dump`` command, against simulated Docker and PostgreSQL.

The dump comes from the Compose ``db-backup`` service: a custom-format archive and
a ``.sha256`` file beside it. Nothing here starts a container: ``FakeDocker`` models
the daemon, and a small stand-in answers the restored database's catalog queries.
The drill's own orchestration, guards, stage timing, checks, report and cleanup run
for real.
"""

from __future__ import annotations

import hashlib
import http.client
import json
from collections.abc import Callable, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import urlsplit

import psycopg
import pytest

from scripts import restore_drill as drill
from scripts import restore_drill_checks as checks
from scripts import restore_drill_dump as dump_flow
from scripts import restore_drill_io as drill_io
from scripts import restore_drill_targets as targets
from tests.helpers.restore_drill_fakes import FakeDocker, completed

KNOWN = drill.known_revisions(drill.REPO_ROOT)
HEADS = drill.repository_heads(drill.REPO_ROOT)
DUMP_NAME = "university-20261220T020000Z.dump"
DUMP_BYTES = b"PGDMP stand-in archive"
TABLES = {"users": 12, "courses": 3, "empty_table": 0, "alembic_version": 1}
DUMP_TABLES = {**TABLES, "tenants": 0, "groups": 0}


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


def write_dump(directory: Path, *, sidecar: str | None = "") -> Path:
    """Write the dump and, unless ``sidecar`` is None, its checksum file.

    An empty ``sidecar`` means the correct ``sha256sum`` line.
    """
    dump = directory / DUMP_NAME
    dump.write_bytes(DUMP_BYTES)
    if sidecar is not None:
        line = sidecar or f"{hashlib.sha256(DUMP_BYTES).hexdigest()}  {DUMP_NAME}\n"
        (directory / f"{DUMP_NAME}.sha256").write_text(line, encoding="utf-8")
    return dump


class SimResult:
    def __init__(self, rows: list[tuple[Any, ...]]) -> None:
        self._rows = rows

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._rows)

    def fetchone(self) -> tuple[Any, ...] | None:
        return self._rows[0] if self._rows else None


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
        self, host: str, port: int, timeout: float, *, setup: Setup | None = None
    ) -> None:
        self.host = host
        self.port = port
        self._setup = setup
        self._path = ""

    def request(self, method: str, path: str) -> None:
        self._path = path

    def getresponse(self) -> Any:
        if self._path == "/health/ready":
            status = self._setup.app_ready_status if self._setup is not None else 200
            body = (
                self._setup.app_ready_body
                if self._setup is not None
                else json.dumps({"status": "ready"}).encode("utf-8")
            )
            return SimpleNamespace(status=status, read=lambda _n=-1: body)
        return SimpleNamespace(status=200, read=lambda _n=-1: b"")

    def close(self) -> None:
        return None


class SimConnection:
    """The restored database: Alembic, counts, roles, grants and RLS probe."""

    def __init__(self, setup: Setup, user: str = "") -> None:
        self.setup = setup
        self.user = user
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
        setup = self.setup
        seed_tenant_sql = getattr(drill_io, "SEED_TENANT_SQL", None)
        if seed_tenant_sql is not None and statement == seed_tenant_sql:
            if "tenants" not in setup.counts:
                raise psycopg.errors.UndefinedTable('relation "tenants" does not exist')
            setup.seeded_tenants.append(tuple(parameters or ()))
            setup.counts["tenants"] = setup.counts.get("tenants", 0) + 1
            return SimResult([])
        seed_group_sql = getattr(drill_io, "SEED_GROUP_SQL", None)
        if seed_group_sql is not None and statement == seed_group_sql:
            if "groups" not in setup.counts:
                raise psycopg.errors.UndefinedTable('relation "groups" does not exist')
            setup.seeded_groups.append(tuple(parameters or ()))
            setup.counts["groups"] = setup.counts.get("groups", 0) + 1
            return SimResult([])
        find_group_sql = getattr(drill_io, "FIND_RLS_PROBE_GROUP_SQL", None)
        if find_group_sql is not None and statement == find_group_sql:
            if "groups" not in setup.counts:
                raise psycopg.errors.UndefinedTable('relation "groups" does not exist')
            return SimResult([(g[0], g[2]) for g in setup.seeded_groups[:1]])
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
            if "groups" not in setup.counts:
                raise psycopg.errors.UndefinedTable('relation "groups" does not exist')
            target_group = parameters[0] if parameters else None
            matched = [
                (str(group[0]),)
                for group in setup.seeded_groups
                if (target_group is None or str(group[0]) == str(target_group))
                and (
                    setup.rls_leak
                    or (
                        self.current_tenant != ""
                        and str(group[2]) == self.current_tenant
                    )
                )
            ]
            return SimResult(matched)
        role_attrs_sql = getattr(drill_io, "ROLE_ATTRIBUTES_SQL", None)
        if role_attrs_sql is not None and statement == role_attrs_sql:
            attrs, _memberships, _grants = setup.ensure_role_state()
            return SimResult(list(attrs))
        role_members_sql = getattr(drill_io, "ROLE_MEMBERSHIPS_SQL", None)
        if role_members_sql is not None and statement == role_members_sql:
            _attrs, memberships, _grants = setup.ensure_role_state()
            return SimResult(list(memberships))
        role_grants_sql = getattr(drill_io, "ROLE_GRANTS_SQL", None)
        if role_grants_sql is not None and statement == role_grants_sql:
            _attrs, _memberships, grants = setup.ensure_role_state()
            return SimResult(list(grants))
        responses = {
            "SELECT 1": [(1,)],
            drill_io.ALEMBIC_SQL: [(revision,) for revision in setup.revisions],
            drill_io.COUNTS_SQL: sorted(setup.counts.items()),
        }
        return SimResult(responses[statement])


class EveryName(set[str]):
    """A removal blocklist that holds every name."""

    def __contains__(self, item: object) -> bool:
        return True


class Setup:
    """One drill host: the fake daemon, the restored database and the exec log."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.tmp_path = tmp_path
        self.docker = FakeDocker()
        self.revisions: Sequence[str] = HEADS
        self.counts: dict[str, int] = dict(DUMP_TABLES)
        self.tool_failures: dict[str, str] = {}
        self.seeded_tenants: list[tuple[Any, ...]] = []
        self.seeded_groups: list[tuple[Any, ...]] = []
        self.role_attributes: list[tuple[Any, ...]] | None = None
        self.role_memberships: list[tuple[Any, ...]] | None = None
        self.role_grants: list[tuple[Any, ...]] | None = None
        self.rls_leak = False
        self.app_ready_status = 200
        self.app_ready_body = b'{"status": "ready"}'
        self.app_exit_code: int | None = None
        self.app_log_text = ""
        self.connected_users: list[str] = []
        self.started_processes: list[SimProcess] = []
        self.popen_calls: list[tuple[list[str], dict[str, Any]]] = []
        self.app_db_url_contents: list[str] = []
        self.docker.exec_handler = self._exec
        monkeypatch.delenv("DOCKER_HOST", raising=False)
        monkeypatch.setattr(targets, "find_docker", lambda *_a, **_k: "docker")
        monkeypatch.setattr(
            targets, "require_free_disk", lambda *_a, **_k: 20 * 1024**3
        )
        monkeypatch.setattr(
            targets, "allocate_loopback_port", lambda: 45124, raising=False
        )
        monkeypatch.setattr(
            http.client,
            "HTTPConnection",
            lambda host, port, timeout=3.0: SimAppHttp(host, port, timeout, setup=self),
        )

        def connect(url: str, **_kwargs: Any) -> SimConnection:
            user = urlsplit(url).username or ""
            self.connected_users.append(user)
            return SimConnection(self, user=user)

        monkeypatch.setattr(psycopg, "connect", connect)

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

    def popen(self, command: list[str], **kwargs: Any) -> SimProcess:
        self.popen_calls.append((list(command), dict(kwargs)))
        env = kwargs.get("env") or {}
        db_url_file = env.get("DATABASE_URL_FILE")
        if db_url_file and Path(db_url_file).is_file():
            self.app_db_url_contents.append(
                Path(db_url_file).read_text(encoding="utf-8")
            )
        if self.app_log_text:
            _write_process_stream(kwargs.get("stdout"), self.app_log_text)
            _write_process_stream(kwargs.get("stderr"), self.app_log_text)
        proc = SimProcess(returncode=self.app_exit_code)
        self.started_processes.append(proc)
        return proc

    def _exec(self, arguments: list[str]) -> Any:
        for tool, message in self.tool_failures.items():
            if tool in arguments:
                return completed(1, stderr=message)
        return completed()

    def process(self, command: list[str], **_kwargs: Any) -> Any:
        if command[0] == "git":
            return completed(0, stdout="" if command[1] == "status" else "d" * 40)
        raise AssertionError("restore-dump must not start another process")

    def run(self, *arguments: str) -> tuple[int, dict[str, Any] | None]:
        report = self.tmp_path / "report.json"
        code = drill.main(
            [
                "restore-dump",
                "--state-dir",
                str(self.tmp_path / "state"),
                "--report",
                str(report),
                *arguments,
            ],
            runners=drill.Runners(
                docker=self.docker, process=self.process, popen=self.popen
            ),
        )
        loaded = (
            json.loads(report.read_text(encoding="utf-8")) if report.exists() else None
        )
        return code, loaded

    def exec_tools(self) -> list[list[str]]:
        """The PostgreSQL client commands run inside the disposable server."""
        return [
            command
            for command in self.docker.commands
            if command[0] == "exec"
            and any(
                tool in command for tool in ("pg_restore", "createdb", "createuser")
            )
        ]

    def started(self) -> list[list[str]]:
        return [command for command in self.docker.commands if command[0] == "run"]


@pytest.fixture
def setup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Setup:
    return Setup(tmp_path, monkeypatch)


# ---------------------------------------------------------------- the command


def test_a_dump_with_its_checksum_restores_and_passes_every_check(
    setup: Setup, capsys: pytest.CaptureFixture[str]
) -> None:
    dump = write_dump(setup.tmp_path)

    code, report = setup.run("--dump", str(dump))

    assert report is not None and report["failure"] is None, report
    assert code == 0
    assert report["verdict"] == {
        "integrity": "pass",
        "rpo_target": "not_measured",
        "rto_target": "met",
    }
    assert report["rpo"] is None
    assert [stage["name"] for stage in report["rto"]["stages"]] == [
        "provision_database",
        "restore_dump",
        "bootstrap_roles",
        "usable_probe",
        "start_application",
    ]
    assert {c["name"] for c in report["checks"]} == {
        "dump_file_readable",
        "dump_checksum_matches",
        "alembic_revision_known",
        "schema_present",
        "rows_present",
        "roles_match_bootstrap",
        "grants_match_bootstrap",
        "application_health_ready",
        "row_level_security_enforced_for_ue_app",
    }
    assert all(c["passed"] for c in report["checks"])
    assert report["profile"]["name"] == "restore-dump"
    assert report["profile"]["dump_file"] == DUMP_NAME
    assert report["profile"]["table_row_counts"] == dict(sorted(DUMP_TABLES.items()))
    assert report["scope"] == dump_flow.SCOPE
    assert report["not_measured"] == list(dump_flow.NOT_MEASURED)
    assert any(item.startswith("RPO:") for item in report["not_measured"])
    assert not any(
        "application runtime roles and grants" in item
        for item in report["not_measured"]
    )
    assert set(report["images"]) == {"postgres"}
    # The disposable server is the only thing started, and it is removed again.
    assert len(setup.started()) == 1
    assert setup.started_processes and setup.started_processes[-1].terminated is True
    assert not list((setup.tmp_path / "state").rglob("app-*.secret"))
    assert not list((setup.tmp_path / "state").rglob("app-jwt-rs256.pem"))
    assert setup.docker.containers == {} and setup.docker.volumes == {}
    assert report["cleanup"]["leftovers"] == []
    output = capsys.readouterr().out
    assert "RTO (time to a working application, /health/ready 200)" in output
    assert "rpo_target=not_measured" in output
    assert "RPO (data loss)" not in output


def test_the_restore_uses_the_flags_of_the_backup_cli_inside_the_server(
    setup: Setup,
) -> None:
    dump = write_dump(setup.tmp_path)

    setup.run("--dump", str(dump))

    tools = [
        next(
            token
            for token in command
            if token in {"pg_restore", "createdb", "createuser"}
        )
        for command in setup.exec_tools()
    ]
    assert tools == ["pg_restore", "createdb", "createuser", "pg_restore"]
    listing, creation, role, restore = setup.exec_tools()
    assert listing[listing.index("pg_restore") + 1] == "--list"
    assert creation[-1].startswith("restore_drill_")
    # The restoring role exists before the restore and may create extensions.
    assert role[role.index("createuser") :] == [
        "createuser",
        "--no-password",
        "--no-login",
        "--superuser",
        "ue_migrator",
    ]
    restore_arguments = restore[restore.index("pg_restore") :]
    assert restore_arguments[1:5] == [
        "--exit-on-error",
        "--no-owner",
        "--no-privileges",
        "--dbname",
    ]
    assert restore_arguments[5] == creation[-1]
    # The objects are owned by the migration role, as in production.
    assert restore_arguments[6] == "--role=ue_migrator"
    # The dump is copied into the server first; the host path never reaches pg_restore.
    copies = [c for c in setup.docker.commands if c[0] == "cp"]
    assert copies and str(dump) in copies[0]
    assert str(dump) not in " ".join(restore)


def test_restore_dump_runs_psql_bootstrap_after_restore(setup: Setup) -> None:
    dump = write_dump(setup.tmp_path)

    code, report = setup.run("--dump", str(dump))

    assert code == 0 and report is not None
    restore_indexes = [
        i
        for i, command in enumerate(setup.docker.commands)
        if command[0] == "exec" and "pg_restore" in command
    ]
    psql_indexes = [
        i
        for i, command in enumerate(setup.docker.commands)
        if command[0] == "exec"
        and "psql" in command
        and any(
            command[j] == "-f" and command[j + 1].endswith("/entry.sql")
            for j in range(len(command) - 1)
        )
    ]
    assert restore_indexes and psql_indexes
    assert psql_indexes[0] > restore_indexes[-1]
    cp_cmds = [" ".join(c) for c in setup.docker.commands if c[0] == "cp"]
    assert any("bootstrap-app-roles.sql" in cmd for cmd in cp_cmds)
    assert any("bootstrap-narrow-grants.sql" in cmd for cmd in cp_cmds)
    assert any(
        c[0] == "exec" and "rm" in c and "-rf" in c for c in setup.docker.commands
    )


def test_restore_dump_seeds_probe_row_after_table_row_counts_when_absent(
    setup: Setup,
) -> None:
    setup.counts = {**TABLES, "tenants": 0, "groups": 0}
    setup.seeded_tenants = []
    setup.seeded_groups = []

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 0 and report is not None
    assert report["profile"]["table_row_counts"] == dict(
        sorted({**TABLES, "tenants": 0, "groups": 0}.items())
    )
    assert setup.seeded_tenants and setup.seeded_groups
    assert "ue_app" in setup.connected_users
    rls_check = next(
        c
        for c in report["checks"]
        if c["name"] == "row_level_security_enforced_for_ue_app"
    )
    assert rls_check["passed"] is True


def test_restore_dump_reuses_existing_probe_row_without_seeding(
    setup: Setup,
) -> None:
    tenant_id = "00000000-0000-4000-8000-000000000001"
    group_id = "00000000-0000-4000-8000-000000000002"
    setup.counts = {**TABLES, "tenants": 1, "groups": 1}
    setup.seeded_tenants = [(tenant_id, "existing", "existing")]
    setup.seeded_groups = [(group_id, "existing", tenant_id)]

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 0 and report is not None
    assert setup.seeded_tenants == [(tenant_id, "existing", "existing")]
    assert setup.seeded_groups == [(group_id, "existing", tenant_id)]
    assert "ue_app" in setup.connected_users
    rls_check = next(
        c
        for c in report["checks"]
        if c["name"] == "row_level_security_enforced_for_ue_app"
    )
    assert rls_check["passed"] is True
    assert f"probe={group_id}" in rls_check["detail"]


def test_restore_dump_when_groups_empty_and_tenants_absent_fails_rls_and_cleans_up(
    setup: Setup,
) -> None:
    setup.counts = {**TABLES, "groups": 0}
    setup.seeded_tenants = []
    setup.seeded_groups = []

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 1 and report is not None
    failed = {c["name"] for c in report["checks"] if not c["passed"]}
    assert "row_level_security_enforced_for_ue_app" in failed
    assert setup.seeded_tenants == [] and setup.seeded_groups == []
    assert setup.started_processes and setup.started_processes[-1].terminated is True
    assert not list((setup.tmp_path / "state").rglob("app-*.secret"))
    assert not list((setup.tmp_path / "state").rglob("app-jwt-rs256.pem"))
    assert setup.docker.containers == {} and setup.docker.volumes == {}


def test_restore_dump_when_groups_table_is_absent_fails_rls_and_cleans_up(
    setup: Setup,
) -> None:
    setup.counts = dict(TABLES)

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 1 and report is not None
    failed = {c["name"] for c in report["checks"] if not c["passed"]}
    assert "row_level_security_enforced_for_ue_app" in failed
    assert setup.started_processes and setup.started_processes[-1].terminated is True
    assert not list((setup.tmp_path / "state").rglob("app-*.secret"))
    assert not list((setup.tmp_path / "state").rglob("app-jwt-rs256.pem"))
    assert setup.docker.containers == {} and setup.docker.volumes == {}


def test_restore_dump_when_psql_bootstrap_fails_fails_without_rto_and_cleans_up(
    setup: Setup,
) -> None:
    setup.tool_failures = {"psql": "psql: error: bootstrap failed"}

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 1 and report is not None
    assert report["failure"] is not None
    assert "bootstrap" in report["failure"].lower()
    assert report["rto"] is None
    assert report["verdict"]["integrity"] == "fail"
    assert setup.docker.containers == {} and setup.docker.volumes == {}
    assert report["cleanup"]["leftovers"] == []


def test_restore_dump_when_app_exits_early_fails_without_rto_and_cleans_up(
    setup: Setup,
) -> None:
    setup.app_exit_code = 1
    setup.app_log_text = "uvicorn startup crashed\n"

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 1 and report is not None
    assert report["failure"] is not None
    assert report["rto"] is None
    assert report["verdict"]["integrity"] == "fail"
    assert "app" in report["diagnostics"]
    assert "uvicorn startup crashed" in report["diagnostics"]["app"]
    assert not list((setup.tmp_path / "state").rglob("app-*.secret"))
    assert not list((setup.tmp_path / "state").rglob("app-jwt-rs256.pem"))
    assert setup.docker.containers == {} and setup.docker.volumes == {}
    assert report["cleanup"]["leftovers"] == []


def test_a_restore_of_an_older_revision_passes_and_says_the_migrations_follow(
    setup: Setup,
) -> None:
    older = next(revision for revision in KNOWN if revision not in HEADS)
    setup.revisions = [older]

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 0 and report is not None
    revision = next(
        c for c in report["checks"] if c["name"] == "alembic_revision_known"
    )
    assert revision["passed"] and "behind the repository head" in revision["detail"]


@pytest.mark.parametrize(
    ("sidecar", "message"),
    [
        (None, "no readable"),
        ("not a checksum line\n", "is not a `sha256sum` line"),
        (f"{'0' * 64}  {DUMP_NAME}\n", "differs from"),
        (
            f"{hashlib.sha256(DUMP_BYTES).hexdigest()}  other.dump\n",
            "describes other.dump",
        ),
    ],
    ids=["missing", "malformed", "mismatch", "other-file"],
)
def test_a_dump_that_fails_its_checksum_is_never_restored(
    setup: Setup, sidecar: str | None, message: str
) -> None:
    dump = write_dump(setup.tmp_path, sidecar=sidecar)

    code, report = setup.run("--dump", str(dump))

    assert code == 1 and report is not None
    assert "failed its checks; it was not restored" in report["failure"]
    failed = [c for c in report["checks"] if not c["passed"]]
    assert [c["name"] for c in failed] == ["dump_checksum_matches"]
    assert message in failed[0]["detail"]
    assert setup.started() == []
    assert report["rto"] is None


def test_the_checksum_of_a_binary_mode_line_is_accepted(setup: Setup) -> None:
    digest = hashlib.sha256(DUMP_BYTES).hexdigest()
    dump = write_dump(setup.tmp_path, sidecar=f"{digest} *{DUMP_NAME}\n")

    code, _report = setup.run("--dump", str(dump))

    assert code == 0


@pytest.mark.parametrize("tool", ["pg_restore", "createdb", "createuser"])
def test_a_failing_restore_tool_fails_the_drill_and_cleans_up(
    setup: Setup, tool: str
) -> None:
    setup.tool_failures = {tool: "pg_restore: error: stand-in failure"}
    dump = write_dump(setup.tmp_path)

    code, report = setup.run("--dump", str(dump))

    assert code == 1 and report is not None
    assert "restore failed" in report["failure"]
    assert "stand-in failure" in report["failure"]
    assert report["rto"] is None
    assert report["verdict"]["integrity"] == "fail"
    assert setup.docker.containers == {}
    assert report["cleanup"]["leftovers"] == []


def test_a_restored_database_without_rows_is_not_a_usable_service(
    setup: Setup,
) -> None:
    setup.counts = {"alembic_version": 1, "users": 0}

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 1 and report is not None
    assert "holds no rows" in report["failure"]
    assert report["rto"] is None


@pytest.mark.parametrize("revisions", [["20000101000000"], []], ids=["unknown", "none"])
def test_a_dump_of_another_application_fails_the_revision_check(
    setup: Setup, revisions: list[str]
) -> None:
    setup.revisions = revisions

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 1 and report is not None
    assert report["failure"] is None
    failed = [c["name"] for c in report["checks"] if not c["passed"]]
    assert failed == ["alembic_revision_known"]


def test_a_missed_restore_time_target_exits_with_code_three(
    setup: Setup, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = checks.compute_rto
    monkeypatch.setattr(
        checks, "compute_rto", lambda recorder: original(recorder, target_seconds=-1.0)
    )

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 3 and report is not None
    assert report["verdict"] == {
        "integrity": "pass",
        "rpo_target": "not_measured",
        "rto_target": "not_met",
    }


def test_a_resource_the_cleanup_cannot_remove_exits_with_code_four(
    setup: Setup,
) -> None:
    setup.docker.fail_removal_of = EveryName()

    code, report = setup.run("--dump", str(write_dump(setup.tmp_path)))

    assert code == 4 and report is not None
    assert report["cleanup"]["leftovers"]


def test_a_missing_dump_file_is_a_usage_error_before_any_container(
    setup: Setup, capsys: pytest.CaptureFixture[str]
) -> None:
    code, report = setup.run("--dump", str(setup.tmp_path / "missing.dump"))

    assert code == 2 and report is None
    assert "--dump must name an existing file" in capsys.readouterr().err
    assert setup.docker.commands == []


@pytest.mark.parametrize(
    "arguments",
    [
        ["restore-dump"],
        ["restore-dump", "--dump", "x.dump", "--database-url", "postgresql://h/db"],
    ],
    ids=["no-dump", "external-target"],
)
def test_the_dump_option_is_required_and_other_targets_are_not_accepted(
    arguments: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    assert drill.main(arguments) == 2
    assert "refused" in capsys.readouterr().err


# ------------------------------------------------------------------- helpers


def test_exit_code_ignores_the_rpo_only_when_the_run_cannot_measure_it() -> None:
    report = {
        "cleanup": {"leftovers": []},
        "verdict": {
            "integrity": "pass",
            "rpo_target": "not_measured",
            "rto_target": "met",
        },
    }
    assert checks.exit_code(report) == 3
    assert checks.exit_code(report, rpo_required=False) == 0
    slow = {**report, "verdict": {**report["verdict"], "rto_target": "not_met"}}
    assert checks.exit_code(slow, rpo_required=False) == 3
    broken = {**report, "verdict": {**report["verdict"], "integrity": "fail"}}
    assert checks.exit_code(broken, rpo_required=False) == 1
    left = {**report, "cleanup": {"leftovers": ["container x"]}}
    assert checks.exit_code(left, rpo_required=False) == 4


def test_known_revisions_cover_the_whole_history_and_include_the_head() -> None:
    assert set(HEADS) <= set(KNOWN)
    assert len(KNOWN) > len(HEADS)
    assert KNOWN == sorted(KNOWN)


def _os_reason(path: Path, access: Callable[[Path], object]) -> str:
    """The platform's own text for the failure of the same call the check makes."""
    with pytest.raises(OSError) as raised:
        access(path)
    return str(raised.value.strerror)


def test_an_unreadable_dump_file_fails_the_readable_check(tmp_path: Path) -> None:
    missing = tmp_path / "missing" / "x.dump"

    results = dump_flow.check_dump_file(missing)

    assert [(r.name, r.passed) for r in results] == [("dump_file_readable", False)]
    # The reason is kept (and the path is not): the operator can tell a typo from
    # a permission problem. The text is the platform's, so take it from the error.
    assert (
        results[0].detail == f"cannot read the file: {_os_reason(missing, Path.stat)}"
    )
    assert "missing" not in results[0].detail


def test_a_missing_checksum_file_names_the_reason_it_could_not_be_read(
    tmp_path: Path,
) -> None:
    dump = write_dump(tmp_path, sidecar=None)

    *_, checksum = dump_flow.check_dump_file(dump)

    assert not checksum.passed
    sidecar = dump.with_name(f"{dump.name}.sha256")
    assert f"({_os_reason(sidecar, Path.read_text)})" in checksum.detail


def test_an_empty_dump_file_fails_the_readable_check(tmp_path: Path) -> None:
    dump = tmp_path / DUMP_NAME
    dump.write_bytes(b"")
    (tmp_path / f"{DUMP_NAME}.sha256").write_text(
        f"{hashlib.sha256(b'').hexdigest()}  {DUMP_NAME}\n", encoding="utf-8"
    )

    results = dump_flow.check_dump_file(dump)

    assert [(r.name, r.passed) for r in results] == [
        ("dump_file_readable", False),
        ("dump_checksum_matches", True),
    ]


def test_the_restored_checks_name_what_is_missing() -> None:
    at_head = dump_flow.RestoredFacts(HEADS, TABLES)
    results = dump_flow.check_restored(at_head, known=KNOWN, heads=HEADS)
    assert [r.passed for r in results] == [True, True, True]
    assert "at the repository head" in results[0].detail
    assert "3 application tables" in results[1].detail
    assert "2 tables hold 15 rows; largest: users=12, courses=3" in results[2].detail

    empty = dump_flow.RestoredFacts([], {"alembic_version": 1})
    revision, schema, rows = dump_flow.check_restored(empty, known=KNOWN, heads=HEADS)
    assert not revision.passed and "no Alembic revision" in revision.detail
    assert not schema.passed and "0 application tables" in schema.detail
    assert not rows.passed and "0 tables hold 0 rows" in rows.detail

    foreign = dump_flow.RestoredFacts(["19990101000000"], TABLES)
    (unknown, *_rest) = dump_flow.check_restored(foreign, known=KNOWN, heads=HEADS)
    assert not unknown.passed and "another version" in unknown.detail


@pytest.mark.parametrize("failing", ["--list", "createdb", "role", "restore"])
def test_restore_dump_runs_four_steps_and_names_the_one_that_failed(
    tmp_path: Path, failing: str
) -> None:
    calls: list[list[str]] = []
    position = {"--list": 1, "createdb": 2, "role": 3, "restore": 4}[failing]

    def runner(command: list[str], **_kwargs: Any) -> Any:
        calls.append(command)
        return SimpleNamespace(returncode=1 if len(calls) == position else 0)

    with pytest.raises(targets.DrillError) as caught:
        dump_flow.restore_dump(runner, "restore_drill_x", tmp_path / "x.dump")

    expected = {
        "--list": "not a readable pg_dump archive",
        "createdb": "could not be created",
        "role": "migration role could not be created",
        "restore": "pg_restore failed",
    }[failing]
    assert expected in str(caught.value)
    assert len(calls) == position
