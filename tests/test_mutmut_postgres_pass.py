"""The PostgreSQL pass over mutation survivors, without Docker or a server."""

from __future__ import annotations

import ast
import contextlib
import json
import math
import multiprocessing
import os
import re
import secrets
import signal
import sys
import tomllib
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import yaml

from scripts import mutmut_postgres_pass as pg
from tests.integration.owned_postgres import _LoopbackMigrationPostgres

PROJECT_ROOT = Path(__file__).resolve().parents[1]
_PASSWORD = secrets.token_hex(8)
_SERVER = f"postgresql://test:{_PASSWORD}@127.0.0.1:55432/postgres"
_COVERED = "app.services.covered"
_FUNCTION = f"{_COVERED}.x_take"
_TEST = "tests/integration/test_covered_postgres.py::test_lock"
_KILLED_NAME = f"{_COVERED}.x_take__mutmut_1"
_SURVIVOR_NAME = f"{_COVERED}.x_take__mutmut_2"
_UNREACHED_NAME = f"{_COVERED}.x_take__mutmut_3"
_OTHER_NAME = "app.services.other.x_run__mutmut_1"


class _Data:
    def __init__(self, names: list[str]) -> None:
        self.exit_code_by_key: dict[str, int | None] = dict.fromkeys(names, 0)
        self.saved = 0

    def save(self) -> None:
        self.saved += 1


class _Cli:
    def __init__(self, data: _Data) -> None:
        self.data = data

    def collect_source_file_mutation_data(self, *, mutant_names: list[str]) -> Any:
        rows = [
            (self.data, name, code) for name, code in self.data.exit_code_by_key.items()
        ]
        return rows, {}


@pytest.fixture(autouse=True)
def _covered_module(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pg, "POSTGRES_TESTS", {_FUNCTION: {_TEST: 1.5}})
    monkeypatch.setattr(pg, "get_mutmut_config", lambda _cli: None)
    monkeypatch.delenv(pg.SERVER_URL_ENV, raising=False)
    monkeypatch.delenv(pg.TEMPLATE_ENV, raising=False)


def _functions(path: Path) -> set[tuple[str, str]]:
    """``(class or "", function)`` of every function of one source file."""
    found = set()
    for node in ast.parse(path.read_text(encoding="utf-8")).body:
        owner = node.name if isinstance(node, ast.ClassDef) else ""
        for item in node.body if isinstance(node, ast.ClassDef) else [node]:
            if isinstance(item, ast.FunctionDef | ast.AsyncFunctionDef):
                found.add((owner, item.name))
    return found


_LISTED_SECONDS = dict(pg._TEST_SECONDS)
_LISTED_FUNCTIONS = dict(pg._FUNCTION_TESTS)
_LISTED_TESTS = dict(pg.POSTGRES_TESTS)


def _is_env_database_url_read(node: ast.AST) -> bool:
    for child in ast.walk(node):
        if (
            isinstance(child, ast.Call)
            and isinstance(child.func, ast.Attribute)
            and child.func.attr in {"getenv", "get"}
            and child.args
            and isinstance(child.args[0], ast.Constant)
            and child.args[0].value == "DATABASE_URL"
        ):
            return True
        if (
            isinstance(child, ast.Subscript)
            and isinstance(child.slice, ast.Constant)
            and child.slice.value == "DATABASE_URL"
        ):
            return True
    return False


def test_every_listed_entry_names_real_code_and_real_tests() -> None:
    """A rename would leave its function without a PostgreSQL opinion."""
    assert _LISTED_SECONDS
    assert _LISTED_FUNCTIONS
    assert _LISTED_TESTS
    assert list(_LISTED_SECONDS) == sorted(_LISTED_SECONDS)
    assert list(_LISTED_FUNCTIONS) == sorted(_LISTED_FUNCTIONS)
    assert set(_LISTED_SECONDS) == {
        test for tests in _LISTED_FUNCTIONS.values() for test in tests
    }
    for test_id, seconds in _LISTED_SECONDS.items():
        assert isinstance(seconds, int | float) and not isinstance(seconds, bool), (
            test_id
        )
        assert math.isfinite(seconds) and seconds > 0, test_id

    pyproject = tomllib.loads(
        (PROJECT_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    )
    ignored_paths = {
        arg.removeprefix("--ignore=")
        for arg in pyproject["tool"]["mutmut"]["pytest_add_cli_args"]
        if arg.startswith("--ignore=")
    }

    for key, tests in _LISTED_FUNCTIONS.items():
        assert tests, key
        assert list(tests) == sorted(tests), key
        assert len(tests) == len(set(tests)), key
        assert key.startswith("app."), key
        assert "__init__." not in key, key
        module, _, mangled = key.rpartition(".")
        assert mangled.startswith(("x_", "x\u01c1")), key
        relative = Path(*module.split("."))
        source = (PROJECT_ROOT / relative).with_suffix(".py")
        if not source.is_file():
            source = PROJECT_ROOT / relative / "__init__.py"
        owner, name = "", mangled.removeprefix("x_")
        if mangled.startswith("x\u01c1"):
            parts = mangled.split("\u01c1")
            assert len(parts) == 3 and all(parts[1:]), key
            _, owner, name = parts
        assert (owner, name) in _functions(source), key
        for node in tests:
            assert "::" in node, node
            file_name, _, rest = node.partition("::")
            assert file_name not in ignored_paths, node
            test_path = PROJECT_ROOT / file_name
            assert test_path.is_file(), node
            if "::" in rest:
                class_name, _, test_name = rest.partition("::")
            else:
                class_name, test_name = "", rest
            assert (class_name, test_name.partition("[")[0]) in _functions(test_path), (
                node
            )


def _collect_in_this_process(tests: list[str], report: str) -> None:
    """Run in a fresh process, without this run's database, worker and mutant."""
    for name in list(os.environ):
        if name.startswith(("PYTEST_", "COV_CORE_", "UNIVERSITY_ECOSYSTEM_")):
            del os.environ[name]
    for name in ("DATABASE_URL", "MUTANT_UNDER_TEST", "USE_TESTCONTAINERS_POSTGRES"):
        os.environ.pop(name, None)
    os.chdir(PROJECT_ROOT)
    options = ["--collect-only", "-q", "-p", "no:cacheprovider", "-p", "no:randomly"]
    with (
        Path(report).open("w", encoding="utf-8") as output,
        contextlib.redirect_stdout(output),
        contextlib.redirect_stderr(output),
    ):
        code = pytest.main([*options, *tests])
    raise SystemExit(int(code))


def _collect_listed_tests(tests: list[str], report: Path) -> tuple[int | None, str]:
    process = multiprocessing.get_context("spawn").Process(
        target=_collect_in_this_process, args=(tests, str(report))
    )
    process.start()
    process.join(timeout=110)
    if process.is_alive():
        process.kill()
        process.join()
    return process.exitcode, report.read_text(encoding="utf-8", errors="replace")


def test_pytest_collects_every_listed_test(tmp_path: Path) -> None:
    """Reading the source cannot tell that a parametrize id is gone; pytest can."""
    exit_code, output = _collect_listed_tests(
        list(_LISTED_SECONDS), tmp_path / "collected.txt"
    )

    assert exit_code == 0, output[-4000:]


def test_listed_tests_do_not_freeze_database_url_at_import_time() -> None:
    """Workers rebind DATABASE_URL after parent import; frozen URLs hit parent DB."""
    offenders: list[tuple[str, str]] = []
    for file_name in sorted({test.partition("::")[0] for test in _LISTED_SECONDS}):
        tree = ast.parse((PROJECT_ROOT / file_name).read_text(encoding="utf-8"))
        frozen_names: set[str] = set()
        for statement in tree.body:
            if isinstance(statement, ast.Assign) and _is_env_database_url_read(
                statement.value
            ):
                for target in statement.targets:
                    if isinstance(target, ast.Name):
                        frozen_names.add(target.id)
            elif (
                isinstance(statement, ast.AnnAssign)
                and statement.value is not None
                and isinstance(statement.target, ast.Name)
                and _is_env_database_url_read(statement.value)
            ):
                frozen_names.add(statement.target.id)
        if not frozen_names:
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            callee = (
                node.func.attr
                if isinstance(node.func, ast.Attribute)
                else node.func.id
                if isinstance(node.func, ast.Name)
                else ""
            )
            if callee not in {"create_async_engine", "create_engine", "urlparse"}:
                continue
            used = {
                child.id
                for arg in (*node.args, *(kw.value for kw in node.keywords))
                for child in ast.walk(arg)
                if isinstance(child, ast.Name) and child.id in frozen_names
            }
            if used:
                offenders.append((file_name, f"{callee}({sorted(used)})"))
    assert offenders == []


def test_postgres_image_matches_compose_pin() -> None:
    compose = yaml.safe_load(
        (PROJECT_ROOT / "docker-compose.test.yml").read_text(encoding="utf-8")
    )
    assert pg.POSTGRES_IMAGE == compose["services"]["postgres"]["image"]


@pytest.mark.parametrize(
    ("name", "key"),
    [
        ("app.core.x_func__mutmut_1", "app.core.x_func"),
        ("app.core.__init__.x_func__mutmut_2", "app.core.x_func"),
        (
            "app.repositories.chat.x\u01c1Repo\u01c1read__mutmut_12",
            "app.repositories.chat.x\u01c1Repo\u01c1read",
        ),
    ],
)
def test_a_mutant_name_gives_its_map_key(name: str, key: str) -> None:
    assert pg.function_key(name) == key


def test_only_mutants_of_listed_functions_are_asked() -> None:
    assert pg.candidates([_OTHER_NAME, _KILLED_NAME]) == [_KILLED_NAME]


def test_the_map_sends_each_mutant_to_the_tests_of_its_function() -> None:
    assert pg.postgres_stats([_KILLED_NAME, _SURVIVOR_NAME]) == {
        "tests_by_mangled_function_name": {_FUNCTION: [_TEST]},
        "duration_by_test": {_TEST: 1.5},
        "stats_time": 0.0,
    }


def test_database_urls_keep_the_credentials_of_the_server() -> None:
    assert (
        pg._database_url(_SERVER, "test_copy", driver="postgresql+asyncpg")
        == f"postgresql+asyncpg://test:{_PASSWORD}@127.0.0.1:55432/test_copy"
    )


def test_statements_run_on_the_maintenance_database(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import psycopg

    seen: list[Any] = []

    class _Connection:
        def __enter__(self) -> _Connection:
            return self

        def __exit__(self, *_error: object) -> None:
            seen.append("closed")

        def execute(self, statement: str) -> None:
            seen.append(statement)

    def connect(url: str, **options: Any) -> _Connection:
        seen.append((url, options["autocommit"]))
        return _Connection()

    monkeypatch.setattr(psycopg, "connect", connect)

    pg._execute(_SERVER.replace("/postgres", "/test"), "SELECT 1")

    assert seen == [(_SERVER, True), "SELECT 1", "closed"]


@pytest.mark.parametrize("failures", [0, 2])
def test_the_server_is_awaited_until_it_answers(
    monkeypatch: pytest.MonkeyPatch, failures: int
) -> None:
    attempts: list[str] = []

    def execute(_url: str, statement: str) -> None:
        attempts.append(statement)
        if len(attempts) <= failures:
            raise OSError("starting")

    monkeypatch.setattr(pg, "_execute", execute)
    monkeypatch.setattr(pg.time, "sleep", lambda _seconds: None)

    pg._wait_for_server(_SERVER)

    assert len(attempts) == failures + 1


def test_a_server_that_never_answers_is_an_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def execute(_url: str, _statement: str) -> None:
        raise OSError("down")

    clock = iter([0.0, 1000.0])
    monkeypatch.setattr(pg, "_execute", execute)
    monkeypatch.setattr(pg.time, "monotonic", lambda: next(clock))

    with pytest.raises(OSError, match="down"):
        pg._wait_for_server(_SERVER)


def test_an_operators_server_is_used_without_docker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    waited: list[str] = []
    monkeypatch.setenv(pg.SERVER_URL_ENV, _SERVER)
    monkeypatch.setattr(pg, "_wait_for_server", waited.append)
    monkeypatch.setitem(sys.modules, "docker", None)

    with pg.server() as url:
        assert url == _SERVER

    assert waited == [_SERVER]


@pytest.mark.parametrize("broken", [False, True])
def test_the_throwaway_container_is_removed_in_every_outcome(
    monkeypatch: pytest.MonkeyPatch, broken: bool
) -> None:
    events: list[Any] = []

    class _Container:
        def __init__(self) -> None:
            binding = {"HostIp": "127.0.0.1", "HostPort": "49200"}
            self.ports = {"5432/tcp": [binding]}

        def reload(self) -> None:
            events.append("reload")

        def remove(self, **options: bool) -> None:
            events.append(("remove", options))

    def run(image: str, command: list[str], **options: Any) -> _Container:
        events.append((image, command, options))
        return _Container()

    client = SimpleNamespace(
        containers=SimpleNamespace(run=run), close=lambda: events.append("close")
    )
    monkeypatch.setitem(sys.modules, "docker", SimpleNamespace(from_env=lambda: client))

    def wait(_url: str) -> None:
        if broken:
            raise OSError("no answer")

    monkeypatch.setattr(pg, "_wait_for_server", wait)

    if broken:
        with pytest.raises(OSError, match="no answer"), pg.server():
            pytest.fail("a server that does not answer is not yielded")
    else:
        with pg.server() as url:
            password = events[0][2]["environment"]["POSTGRES_PASSWORD"]
            assert url == f"postgresql://test:{password}@127.0.0.1:49200/postgres"

    image, command, options = events[0]
    assert image == pg.POSTGRES_IMAGE
    assert options["ports"] == {"5432/tcp": ("127.0.0.1", None)}
    assert options["environment"]["POSTGRES_PASSWORD"] not in command
    assert events[1:] == [
        "reload",
        ("remove", {"force": True, "v": True}),
        "close",
    ]


class _Exit(Exception):
    """Stands for ``os._exit`` in a child that the test does not fork."""


def _fake_fork(monkeypatch: pytest.MonkeyPatch, *, pid: int, status: int) -> list[int]:
    exits: list[int] = []

    def leave(code: int) -> None:
        exits.append(code)
        raise _Exit

    monkeypatch.setattr(pg.os, "fork", lambda: pid, raising=False)
    monkeypatch.setattr(pg.os, "_exit", leave)
    monkeypatch.setattr(pg.os, "waitpid", lambda child, _: (child, status))
    monkeypatch.setattr(pg.os, "waitstatus_to_exitcode", lambda code: code)
    return exits


@pytest.mark.parametrize("error", [None, SystemExit(1)])
def test_a_child_runs_with_its_environment_and_reports_its_outcome(
    monkeypatch: pytest.MonkeyPatch, error: BaseException | None
) -> None:
    exits = _fake_fork(monkeypatch, pid=0, status=0)
    monkeypatch.setattr(pg.os, "environ", {})
    seen: list[str] = []

    def run() -> None:
        seen.append(pg.os.environ["A"])
        if error is not None:
            raise error

    with pytest.raises(_Exit):
        pg._run_in_child(run, {"A": "b"})

    assert seen == ["b"]
    assert exits == [0 if error is None else 1]


@pytest.mark.parametrize(
    ("error", "expected_code"),
    [
        (None, 0),
        (SystemExit(0), 0),
        (SystemExit(None), 0),
        (SystemExit(1), 1),
        (SystemExit("boom"), 1),
        (RuntimeError("boom"), 1),
    ],
)
def test_a_child_clears_ambient_database_overrides_and_handles_system_exit(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    error: BaseException | None,
    expected_code: int,
) -> None:
    exits = _fake_fork(monkeypatch, pid=0, status=0)
    monkeypatch.setattr(
        pg.os,
        "environ",
        {
            "DATABASE_URL_FILE": str(tmp_path / "override.url"),
            "USE_TESTCONTAINERS_POSTGRES": "1",
            "PYTEST_XDIST_WORKER": "gw0",
        },
    )

    class _BrokenStream:
        def flush(self) -> None:
            raise BrokenPipeError("closed")

        def write(self, _text: str) -> int:
            return 0

    monkeypatch.setattr(pg.sys, "stdout", _BrokenStream())
    monkeypatch.setattr(pg.sys, "stderr", _BrokenStream())
    seen: dict[str, str] = {}

    def run() -> None:
        seen.update(pg.os.environ)
        if error is not None:
            raise error

    with pytest.raises(_Exit):
        pg._run_in_child(run, {"A": "b"})

    assert seen == {"A": "b"}
    assert exits == [expected_code]


def test_an_interrupted_parent_terminates_and_reaps_the_child(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    waits = 0
    killed: list[tuple[int, int]] = []

    def waitpid(child: int, _flags: int) -> tuple[int, int]:
        nonlocal waits
        waits += 1
        if waits == 1:
            raise KeyboardInterrupt
        return (child, 0)

    monkeypatch.setattr(pg.os, "fork", lambda: 42, raising=False)
    monkeypatch.setattr(pg.os, "waitpid", waitpid)
    monkeypatch.setattr(
        pg.os, "kill", lambda pid, sig: killed.append((pid, sig)), raising=False
    )

    with pytest.raises(KeyboardInterrupt):
        pg._run_in_child(lambda: pytest.fail("parent"), {})

    assert killed == [(42, signal.SIGTERM)]
    assert waits == 2


def test_operator_server_databases_are_dropped_on_success_and_on_failure(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    executed: list[str] = []
    monkeypatch.setattr(pg, "_execute", lambda _url, sql: executed.append(sql))

    def fail_migrate(_run: Any, _env: dict[str, str]) -> None:
        raise RuntimeError("migration failed")

    monkeypatch.setattr(pg, "_run_in_child", fail_migrate)
    with pytest.raises(RuntimeError, match="migration failed"):
        pg.prepare_databases(_SERVER)
    assert len(executed) == 2
    assert executed[0].startswith('CREATE DATABASE "test_mutmut_')
    template = executed[0].split('"')[1]
    assert executed[1] == f'DROP DATABASE IF EXISTS "{template}" WITH (FORCE)'

    executed.clear()
    pg.drop_databases(
        _SERVER,
        {
            "DATABASE_URL": pg._database_url(
                _SERVER, "test_parent", driver="postgresql+asyncpg"
            ),
            pg.TEMPLATE_ENV: "test_template",
        },
    )
    assert executed == [
        'DROP DATABASE IF EXISTS "test_parent" WITH (FORCE)',
        'DROP DATABASE IF EXISTS "test_template" WITH (FORCE)',
    ]
    executed.clear()
    pg.drop_databases(_SERVER, {})
    assert executed == []

    data = _Data([_KILLED_NAME])
    dropped: list[tuple[str, dict[str, str]]] = []
    confirm, _ = _arrange_pass(monkeypatch, tmp_path, data)
    monkeypatch.setattr(
        pg, "drop_databases", lambda url, env: dropped.append((url, dict(env)))
    )
    pg.run_postgres_pass(
        [_KILLED_NAME],
        cli=_Cli(data),
        confirm=confirm,
        box_seconds=600,
        report_path=tmp_path / "confirmation.json",
    )
    assert dropped == [(_SERVER, {"A": "b"})]

    def fail_drop(_url: str, _env: dict[str, str]) -> None:
        raise OSError("drop failed")

    fail_dir = tmp_path / "fail"
    fail_dir.mkdir()
    fail_confirm, _ = _arrange_pass(
        monkeypatch, fail_dir, data, run_error=RuntimeError("control")
    )
    monkeypatch.setattr(pg, "drop_databases", fail_drop)
    with pytest.raises(RuntimeError, match="control"):
        pg.run_postgres_pass(
            [_KILLED_NAME],
            cli=_Cli(data),
            confirm=fail_confirm,
            box_seconds=600,
            report_path=fail_dir / "confirmation.json",
        )


@pytest.mark.parametrize(
    "bad_url",
    [
        f"postgresql://test:{_PASSWORD}@10.0.0.1:55432/postgres",
        f"postgresql://test:{_PASSWORD}@localhost:55432/postgres",
        f"postgresql://test:{_PASSWORD}@127.0.0.1:5432/postgres",
        f"postgresql://test:{_PASSWORD}@127.0.0.1/postgres",
        f"postgresql://admin:{_PASSWORD}@127.0.0.1:55432/postgres",
        "postgresql://test@127.0.0.1:55432/postgres",
        f"postgresql://test:{_PASSWORD}@127.0.0.1:55432/postgres?sslmode=disable",
    ],
    ids=[
        "other-address",
        "host-name",
        "other-port",
        "no-port",
        "other-user",
        "no-password",
        "query-option",
    ],
)
def test_invalid_operator_server_url_is_rejected_before_waiting(
    monkeypatch: pytest.MonkeyPatch, bad_url: str
) -> None:
    monkeypatch.setenv(pg.SERVER_URL_ENV, bad_url)
    monkeypatch.setattr(
        pg, "_wait_for_server", lambda _url: pytest.fail("should not wait")
    )

    with pytest.raises(ValueError, match="MUTMUT_POSTGRES_SERVER_URL"):
        with pg.server():
            pytest.fail("invalid server URL must not yield")


@pytest.mark.parametrize(
    "ports",
    [
        {},
        {"5432/tcp": []},
        {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "5432"}]},
    ],
)
def test_docker_container_without_usable_port_is_removed(
    monkeypatch: pytest.MonkeyPatch, ports: dict[str, Any]
) -> None:
    events: list[Any] = []

    class _Container:
        def __init__(self) -> None:
            self.ports = ports

        def reload(self) -> None:
            events.append("reload")

        def remove(self, **options: bool) -> None:
            events.append(("remove", options))

    client = SimpleNamespace(
        containers=SimpleNamespace(run=lambda *_a, **_k: _Container()),
        close=lambda: events.append("close"),
    )
    monkeypatch.setitem(sys.modules, "docker", SimpleNamespace(from_env=lambda: client))

    with pytest.raises(RuntimeError, match="no usable loopback port"):
        with pg.server():
            pytest.fail("unusable container port must not yield")

    assert events == ["reload", ("remove", {"force": True, "v": True}), "close"]


@pytest.mark.parametrize("template", ['bad"name', "test_" + "a" * 58])
def test_invalid_or_overlong_template_name_is_refused(
    monkeypatch: pytest.MonkeyPatch, template: str
) -> None:
    monkeypatch.setenv(pg.SERVER_URL_ENV, _SERVER)
    monkeypatch.setenv(pg.TEMPLATE_ENV, template)
    monkeypatch.setattr(pg.os, "getpid", lambda: 77)
    monkeypatch.setattr(pg, "_execute", lambda *_a: pytest.fail("must not execute SQL"))

    with pytest.raises(ValueError, match="database name"):
        pg.worker_database_url()
    with pytest.raises(ValueError, match="database name"):
        pg.drop_worker_database()


@pytest.mark.parametrize("status", [0, 1])
def test_the_parent_refuses_a_child_that_failed(
    monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    _fake_fork(monkeypatch, pid=42, status=status)

    if status:
        with pytest.raises(RuntimeError, match="exit code 1"):
            pg._run_in_child(lambda: pytest.fail("parent"), {})
    else:
        pg._run_in_child(lambda: pytest.fail("parent"), {})


def test_the_migration_upgrades_this_repository_to_head(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import alembic.config

    calls: list[list[str]] = []
    monkeypatch.setattr(alembic.config, "main", lambda argv: calls.append(argv))

    pg._migrate()

    assert calls == [["-c", str(PROJECT_ROOT / "alembic.ini"), "upgrade", "head"]]


def test_the_template_is_migrated_and_the_run_gets_a_copy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    statements: list[str] = []
    migrations: list[tuple[Any, dict[str, str]]] = []
    monkeypatch.setattr(pg, "_execute", lambda _url, sql: statements.append(sql))
    monkeypatch.setattr(
        pg, "_run_in_child", lambda run, env: migrations.append((run, env))
    )

    environment = pg.prepare_databases(_SERVER)

    template = environment[pg.TEMPLATE_ENV]
    parent = environment["DATABASE_URL"].rpartition("/")[2]
    assert re.fullmatch(r"test_[0-9a-f]{20}", parent) is not None
    assert statements == [
        f'CREATE DATABASE "{template}"',
        f'CREATE DATABASE "{parent}" TEMPLATE "{template}"',
    ]
    run, migration_environment = migrations[0]
    assert run is pg._migrate
    assert migration_environment["DATABASE_URL"].endswith(f"/{template}")
    assert migration_environment["ENVIRONMENT"] == "testing"
    assert bool(migration_environment["SECRET_KEY"])
    assert (
        environment["MIGRATION_ROUNDTRIP_DATABASE_URL"] == environment["DATABASE_URL"]
    )
    assert (
        _LoopbackMigrationPostgres(
            environment["MIGRATION_ROUNDTRIP_DATABASE_URL"]
        ).get_connection_url(driver="asyncpg")
        == environment["DATABASE_URL"]
    )
    assert environment["RUN_INTEGRATION_TESTS"] == "1"
    assert environment["PYTEST_ADDOPTS"] == "--timeout-disable-debugger-detection"
    assert environment["UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET"] == "1"
    assert environment[pg.SERVER_URL_ENV] == _SERVER


def test_outside_a_postgres_run_a_worker_gets_no_database(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(pg, "_execute", lambda *_a: pytest.fail("no server"))

    assert pg.worker_database_url() is None
    pg.drop_worker_database()


def test_a_worker_copies_the_template_and_drops_its_copy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    statements: list[str] = []
    monkeypatch.setenv(pg.SERVER_URL_ENV, _SERVER)
    monkeypatch.setenv(pg.TEMPLATE_ENV, "test_template")
    monkeypatch.setattr(pg, "_execute", lambda _url, sql: statements.append(sql))
    monkeypatch.setattr(pg.os, "getpid", lambda: 77)

    url = pg.worker_database_url()
    pg.drop_worker_database()

    assert (
        url == f"postgresql+asyncpg://test:{_PASSWORD}@127.0.0.1:55432/test_template_77"
    )
    drop = 'DROP DATABASE IF EXISTS "test_template_77" WITH (FORCE)'
    assert statements == [
        drop,
        'CREATE DATABASE "test_template_77" TEMPLATE "test_template"',
        drop,
    ]


def _arrange_pass(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    data: _Data,
    *,
    run_error: Exception | None = None,
) -> tuple[Any, list[Any]]:
    """A pass whose run kills one mutant and never reaches another."""
    monkeypatch.chdir(tmp_path)
    (tmp_path / "mutants").mkdir()
    (tmp_path / "mutants" / "mutmut-stats.json").write_bytes(b"full map")
    runs: list[Any] = []

    class _Server:
        def __enter__(self) -> str:
            return _SERVER

        def __exit__(self, *_error: object) -> None:
            return None

    def run_in_child(run: Any, environment: dict[str, str]) -> None:
        assert environment == {"A": "b"}
        run()

    def confirm(names: list[str], seconds: int, pg_report: Path) -> None:
        stats = json.loads(pg._STATS_PATH.read_text(encoding="utf-8"))
        runs.append((names, seconds, stats, pg_report))
        data.exit_code_by_key[_KILLED_NAME] = 1
        data.exit_code_by_key[_UNREACHED_NAME] = None
        survivor = {"mapped_tests": 1, "run_tests": 1}
        survivor |= {"mapped_seconds": 2.0, "run_seconds": 2.0}
        pg_report.write_text(
            json.dumps({"rounds": {_SURVIVOR_NAME: survivor}}), encoding="utf-8"
        )
        if run_error is not None:
            raise run_error

    monkeypatch.setattr(pg, "server", _Server)
    monkeypatch.setattr(pg, "prepare_databases", lambda _url: {"A": "b"})
    monkeypatch.setattr(pg, "_run_in_child", run_in_child)
    return confirm, runs


def _outcomes(report: Path) -> dict[str, Any]:
    return json.loads(
        report.with_name("postgres-pass.json").read_text(encoding="utf-8")
    )


def test_the_pass_keeps_its_kills_and_leaves_the_rest_as_survivors(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    names = [_KILLED_NAME, _SURVIVOR_NAME, _UNREACHED_NAME]
    data = _Data([*names, _OTHER_NAME])
    confirm, runs = _arrange_pass(monkeypatch, tmp_path, data)
    report = tmp_path / "confirmation.json"

    survivors = pg.run_postgres_pass(
        [*names, _OTHER_NAME],
        cli=_Cli(data),
        confirm=confirm,
        box_seconds=2400,
        report_path=report,
    )

    assert survivors == [_SURVIVOR_NAME, _UNREACHED_NAME, _OTHER_NAME]
    assert data.exit_code_by_key == {
        _KILLED_NAME: 1,
        _SURVIVOR_NAME: 0,
        _UNREACHED_NAME: 0,
        _OTHER_NAME: 0,
    }
    assert data.saved == 1
    asked, seconds, stats, pg_report = runs[0]
    assert asked == names
    assert 0 < seconds <= pg.BOX_SHARE_SECONDS
    assert stats == pg.postgres_stats(names)
    assert pg_report == report.with_name("postgres-pass-rounds.json")
    assert not report.exists()
    assert not pg_report.exists()
    assert pg._STATS_PATH.read_bytes() == b"full map"
    assert _outcomes(report) == {
        "schema_version": 1,
        "selected": names,
        "killed": [_KILLED_NAME],
        "survived": [_SURVIVOR_NAME],
        "no_verdict": [_UNREACHED_NAME],
        "unrun": {
            _UNREACHED_NAME: {
                "tests": 1,
                "seconds": sum(pg.POSTGRES_TESTS[_FUNCTION].values()),
            }
        },
    }


@pytest.mark.parametrize("error", [RuntimeError("control"), OSError("server gone")])
def test_a_pass_that_cannot_run_fails_the_shard(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, error: Exception
) -> None:
    """Neither a missing server nor a failed control may look like a verdict."""
    data = _Data([_KILLED_NAME])
    confirm, _ = _arrange_pass(monkeypatch, tmp_path, data, run_error=error)
    report = tmp_path / "confirmation.json"

    with pytest.raises(type(error)):
        pg.run_postgres_pass(
            [_KILLED_NAME],
            cli=_Cli(data),
            confirm=confirm,
            box_seconds=600,
            report_path=report,
        )

    assert pg._STATS_PATH.read_bytes() == b"full map"
    assert not report.exists()
    assert not report.with_name("postgres-pass-rounds.json").exists()
    assert not report.with_name("postgres-pass.json").exists()


@pytest.mark.parametrize("empty", [True, False])
def test_a_failed_or_empty_pass_removes_a_stale_postgres_pass_report(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, empty: bool
) -> None:
    report = tmp_path / "confirmation.json"
    stale = report.with_name("postgres-pass.json")
    stale.write_text(
        json.dumps({"unrun": {_SURVIVOR_NAME: {"tests": 1, "seconds": 2.0}}}),
        encoding="utf-8",
    )
    data = _Data([_KILLED_NAME])
    confirm, _ = _arrange_pass(
        monkeypatch, tmp_path, data, run_error=RuntimeError("boom")
    )

    if empty:
        monkeypatch.setattr(pg, "server", lambda: pytest.fail("no server needed"))
        result = pg.run_postgres_pass(
            [_OTHER_NAME],
            cli=_Cli(data),
            confirm=confirm,
            box_seconds=600,
            report_path=report,
        )
        assert result == [_OTHER_NAME]
    else:
        with pytest.raises(RuntimeError, match="boom"):
            pg.run_postgres_pass(
                [_KILLED_NAME],
                cli=_Cli(data),
                confirm=confirm,
                box_seconds=600,
                report_path=report,
            )

    assert not stale.exists()
    assert not report.exists()
    assert not report.with_name("postgres-pass-rounds.json").exists()


def test_run_postgres_pass_deduplicates_candidates_and_fails_closed_on_missing_verdicts(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    data = _Data([_KILLED_NAME])
    confirm, runs = _arrange_pass(monkeypatch, tmp_path, data)
    report = tmp_path / "confirmation.json"

    survivors = pg.run_postgres_pass(
        [_KILLED_NAME, _KILLED_NAME],
        cli=_Cli(data),
        confirm=confirm,
        box_seconds=600,
        report_path=report,
    )

    assert survivors == []
    assert runs[0][0] == [_KILLED_NAME]
    assert _outcomes(report)["selected"] == [_KILLED_NAME]
    assert _outcomes(report)["killed"] == [_KILLED_NAME]

    missing_data = _Data([])
    missing_dir = tmp_path / "missing"
    missing_dir.mkdir()
    missing_confirm, _ = _arrange_pass(monkeypatch, missing_dir, missing_data)
    with pytest.raises(RuntimeError, match="missing verdicts"):
        pg.run_postgres_pass(
            [_SURVIVOR_NAME],
            cli=_Cli(missing_data),
            confirm=missing_confirm,
            box_seconds=600,
            report_path=missing_dir / "confirmation.json",
        )


def test_restore_survivors_does_not_save_when_all_mutants_are_killed() -> None:
    data = _Data([_KILLED_NAME])
    data.exit_code_by_key[_KILLED_NAME] = 1

    outcomes = pg._restore_survivors(_Cli(data), [_KILLED_NAME])

    assert outcomes == {"killed": [_KILLED_NAME], "survived": [], "no_verdict": []}
    assert data.saved == 0


def test_run_postgres_pass_respects_smaller_box_seconds_and_skips_when_exhausted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    data = _Data([_KILLED_NAME])
    confirm, runs = _arrange_pass(monkeypatch, tmp_path, data)
    clock = iter([100.0, 120.0, 100.0, 900.0])
    monkeypatch.setattr(pg.time, "monotonic", lambda: next(clock))
    report = tmp_path / "confirmation.json"

    pg.run_postgres_pass(
        [_KILLED_NAME],
        cli=_Cli(data),
        confirm=confirm,
        box_seconds=120,
        report_path=report,
    )
    assert runs[0][1] == 100

    exhausted_dir = tmp_path / "exhausted"
    exhausted_dir.mkdir()
    exhausted_data = _Data([_KILLED_NAME])
    exhausted_confirm, exhausted_runs = _arrange_pass(
        monkeypatch, exhausted_dir, exhausted_data
    )
    exhausted_report = exhausted_dir / "confirmation.json"
    survivors = pg.run_postgres_pass(
        [_KILLED_NAME],
        cli=_Cli(exhausted_data),
        confirm=exhausted_confirm,
        box_seconds=120,
        report_path=exhausted_report,
    )

    assert exhausted_runs == []
    assert survivors == [_KILLED_NAME]
    assert exhausted_data.exit_code_by_key == {_KILLED_NAME: 0}
    assert _outcomes(exhausted_report) == {
        "schema_version": 1,
        "selected": [_KILLED_NAME],
        "killed": [],
        "survived": [],
        "no_verdict": [_KILLED_NAME],
        "unrun": {
            _KILLED_NAME: {
                "tests": 1,
                "seconds": sum(pg.POSTGRES_TESTS[_FUNCTION].values()),
            }
        },
    }


def test_unjudged_postgres_verdict_is_restored_as_no_verdict_and_unrun(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    data = _Data([_KILLED_NAME])
    monkeypatch.chdir(tmp_path)
    (tmp_path / "mutants").mkdir()
    (tmp_path / "mutants" / "mutmut-stats.json").write_bytes(b"full map")

    class _Server:
        def __enter__(self) -> str:
            return _SERVER

        def __exit__(self, *_error: object) -> None:
            return None

    def confirm(_names: list[str], _seconds: int, pg_report: Path) -> None:
        data.exit_code_by_key[_KILLED_NAME] = 35
        pg_report.write_text(json.dumps({"rounds": {}}), encoding="utf-8")

    monkeypatch.setattr(pg, "server", _Server)
    monkeypatch.setattr(pg, "prepare_databases", lambda _url: {"A": "b"})
    monkeypatch.setattr(pg, "_run_in_child", lambda run, _env: run())
    report = tmp_path / "confirmation.json"

    survivors = pg.run_postgres_pass(
        [_KILLED_NAME],
        cli=_Cli(data),
        confirm=confirm,
        box_seconds=600,
        report_path=report,
    )

    assert survivors == [_KILLED_NAME]
    assert data.exit_code_by_key == {_KILLED_NAME: 0}
    assert data.saved == 1
    assert _outcomes(report)["killed"] == []
    assert _outcomes(report)["no_verdict"] == [_KILLED_NAME]
    assert _outcomes(report)["unrun"] == {
        _KILLED_NAME: {
            "tests": 1,
            "seconds": sum(pg.POSTGRES_TESTS[_FUNCTION].values()),
        }
    }


def test_apply_unrun_does_not_mutate_input_rounds_and_is_idempotent_across_calls() -> (
    None
):
    rounds = {
        _SURVIVOR_NAME: {
            "mapped_tests": 5,
            "run_tests": 5,
            "mapped_seconds": 9.0,
            "run_seconds": 9.0,
        }
    }
    unrun = {
        _SURVIVOR_NAME: {"tests": 2, "seconds": 4.0},
        _UNREACHED_NAME: {"tests": 1, "seconds": 1.0},
    }

    first = pg.apply_unrun(rounds, unrun)
    second = pg.apply_unrun(rounds, unrun)

    expected = {
        _SURVIVOR_NAME: {
            "mapped_tests": 7,
            "run_tests": 5,
            "mapped_seconds": 13.0,
            "run_seconds": 9.0,
        }
    }
    assert first == expected
    assert second == expected
    assert rounds[_SURVIVOR_NAME]["mapped_tests"] == 5
    assert rounds[_SURVIVOR_NAME]["mapped_seconds"] == 9.0


def test_load_unrun_returns_empty_without_pass_file_and_reads_present_file(
    tmp_path: Path,
) -> None:
    report = tmp_path / "confirmation.json"
    assert pg.load_unrun(report) == {}
    unrun = {_SURVIVOR_NAME: {"tests": 2, "seconds": 4.0}}
    report.with_name("postgres-pass.json").write_text(
        json.dumps({"unrun": unrun}), encoding="utf-8"
    )
    assert pg.load_unrun(report) == unrun


def test_a_survivor_of_a_cut_postgres_round_is_unrun(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(pg, "POSTGRES_TESTS", {_FUNCTION: {"a": 1.0, "b": 3.0}})
    cut = {"mapped_tests": 2, "run_tests": 1}
    cut |= {"mapped_seconds": 4.0, "run_seconds": 1.0}
    outcomes = {"survived": [_SURVIVOR_NAME], "no_verdict": []}

    assert pg._unrun(outcomes, {_SURVIVOR_NAME: cut}) == {
        _SURVIVOR_NAME: {"tests": 1, "seconds": 3.0}
    }


def test_mark_unrun_is_removed() -> None:
    assert not hasattr(pg, "mark_unrun")


def test_run_postgres_pass_prints_one_line_when_no_survivor_has_a_postgres_test(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    data = _Data([_KILLED_NAME])
    confirm, _ = _arrange_pass(monkeypatch, tmp_path, data)
    monkeypatch.setattr(pg, "server", lambda: pytest.fail("no server needed"))

    result = pg.run_postgres_pass(
        [_OTHER_NAME],
        cli=_Cli(data),
        confirm=confirm,
        box_seconds=600,
        report_path=tmp_path / "confirmation.json",
    )

    assert result == [_OTHER_NAME]
    assert capsys.readouterr().out.splitlines() == [
        "    PostgreSQL tests: no survivor has a PostgreSQL test"
    ]


def test_no_parametrize_id_carries_the_random_password() -> None:
    """Each xdist worker draws its own password, and all must collect the same ids."""

    unnamed = [
        mark.args[1]
        for test in list(globals().values())
        for mark in getattr(test, "pytestmark", [])
        if mark.name == "parametrize" and not mark.kwargs.get("ids")
    ]

    assert unnamed
    assert _PASSWORD not in repr(unnamed)
