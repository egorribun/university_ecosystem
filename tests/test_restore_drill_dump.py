"""The restore drill's ``restore-dump`` command, against simulated Docker and PostgreSQL.

The dump comes from the Compose ``db-backup`` service: a custom-format archive and
a ``.sha256`` file beside it. Nothing here starts a container: ``FakeDocker`` models
the daemon, and a small stand-in answers the restored database's catalog queries.
The drill's own orchestration, guards, stage timing, checks, report and cleanup run
for real.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any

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


class SimConnection:
    """The restored database: its Alembic table and its tables' exact counts."""

    def __init__(self, revisions: Sequence[str], counts: dict[str, int]) -> None:
        self.responses = {
            "SELECT 1": [(1,)],
            drill_io.ALEMBIC_SQL: [(revision,) for revision in revisions],
            drill_io.COUNTS_SQL: sorted(counts.items()),
        }

    def __enter__(self) -> SimConnection:
        return self

    def __exit__(self, *_exc: object) -> None:
        return None

    def execute(self, statement: str, parameters: Any = None) -> SimResult:
        return SimResult(self.responses[statement])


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
        self.counts: dict[str, int] = dict(TABLES)
        self.tool_failures: dict[str, str] = {}
        self.docker.exec_handler = self._exec
        monkeypatch.delenv("DOCKER_HOST", raising=False)
        monkeypatch.setattr(targets, "find_docker", lambda *_a, **_k: "docker")
        monkeypatch.setattr(
            targets, "require_free_disk", lambda *_a, **_k: 20 * 1024**3
        )
        monkeypatch.setattr(
            psycopg,
            "connect",
            lambda *_a, **_k: SimConnection(self.revisions, self.counts),
        )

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
            runners=drill.Runners(docker=self.docker, process=self.process),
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
        "usable_probe",
    ]
    assert [(c["name"], c["passed"]) for c in report["checks"]] == [
        ("dump_file_readable", True),
        ("dump_checksum_matches", True),
        ("alembic_revision_known", True),
        ("schema_present", True),
        ("rows_present", True),
    ]
    assert report["profile"]["name"] == "restore-dump"
    assert report["profile"]["dump_file"] == DUMP_NAME
    assert report["profile"]["table_row_counts"] == dict(sorted(TABLES.items()))
    assert report["scope"] == dump_flow.SCOPE
    assert report["not_measured"] == list(dump_flow.NOT_MEASURED)
    assert any(item.startswith("RPO:") for item in report["not_measured"])
    assert set(report["images"]) == {"postgres"}
    # The disposable server is the only thing started, and it is removed again.
    assert len(setup.started()) == 1
    assert setup.docker.containers == {} and setup.docker.volumes == {}
    assert report["cleanup"]["leftovers"] == []
    output = capsys.readouterr().out
    assert "RTO (time to a usable restored service)" in output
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
