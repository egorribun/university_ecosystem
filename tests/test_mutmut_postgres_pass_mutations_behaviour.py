"""Behavioral mutation tests for the mutmut PostgreSQL pass."""

from __future__ import annotations

import json
import secrets
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from scripts import mutmut_postgres_pass as pg

_PASSWORD = secrets.token_hex(8)
_SERVER = f"postgresql://test:{_PASSWORD}@127.0.0.1:55432/postgres"
_COVERED = "app.services.covered"
_FUNCTION = f"{_COVERED}.x_take"
_TEST = "tests/integration/test_covered_postgres.py::test_lock"
_KILLED_NAME = f"{_COVERED}.x_take__mutmut_1"
_SURVIVOR_NAME = f"{_COVERED}.x_take__mutmut_2"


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


def _setup_pass(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    data: _Data,
    *,
    write_report: bool = True,
    killed_name: str | None = _KILLED_NAME,
    rounds: dict[str, dict[str, float]] | None = None,
) -> tuple[Any, Path]:
    monkeypatch.chdir(tmp_path)
    mutants_dir = tmp_path / "mutants"
    mutants_dir.mkdir()
    stats_path = mutants_dir / "mutmut-stats.json"
    stats_path.write_bytes(b"original full map")

    class _Server:
        def __enter__(self) -> str:
            return _SERVER

        def __exit__(self, *_error: object) -> None:
            return None

    def run_in_child(run: Any, _environment: dict[str, str]) -> None:
        run()

    def confirm(_names: list[str], _seconds: int, pg_report: Path) -> None:
        if killed_name is not None:
            data.exit_code_by_key[killed_name] = 1
        if write_report:
            pg_report.write_text(json.dumps({"rounds": rounds or {}}), encoding="utf-8")

    monkeypatch.setattr(pg, "server", _Server)
    monkeypatch.setattr(pg, "prepare_databases", lambda _url: {"A": "b"})
    monkeypatch.setattr(pg, "_run_in_child", run_in_child)
    return confirm, stats_path


def test_run_postgres_pass_propagates_drop_error_when_pass_succeeded(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    data = _Data([_KILLED_NAME])
    confirm, _ = _setup_pass(monkeypatch, tmp_path, data)

    def fail_drop(_url: str, _env: dict[str, str]) -> None:
        raise OSError("drop failed")

    monkeypatch.setattr(pg, "drop_databases", fail_drop)

    with pytest.raises(OSError, match="drop failed"):
        pg.run_postgres_pass(
            [_KILLED_NAME],
            cli=_Cli(data),
            confirm=confirm,
            box_seconds=600,
            report_path=tmp_path / "confirmation.json",
        )


def test_prepare_databases_drops_template_when_parent_create_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    executed: list[str] = []

    def execute(_url: str, sql: str) -> None:
        executed.append(sql)
        if " TEMPLATE " in sql:
            raise RuntimeError("boom")

    monkeypatch.setattr(pg, "_execute", execute)
    monkeypatch.setattr(pg, "_run_in_child", lambda _run, _env: None)

    with pytest.raises(RuntimeError, match="boom"):
        pg.prepare_databases(_SERVER)

    assert len(executed) == 3
    template = executed[0].split('"')[1]
    assert executed[2] == f'DROP DATABASE IF EXISTS "{template}" WITH (FORCE)'


def test_server_cleans_up_client_and_container_on_run_and_reload_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events: list[Any] = []

    def failing_run(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("run failed")

    run_client = SimpleNamespace(
        containers=SimpleNamespace(run=failing_run),
        close=lambda: events.append("run-close"),
    )
    monkeypatch.setitem(
        sys.modules, "docker", SimpleNamespace(from_env=lambda: run_client)
    )
    with pytest.raises(RuntimeError, match="run failed"), pg.server():
        pytest.fail("server should not yield when container run fails")
    assert events == ["run-close"]

    events.clear()

    class _Container:
        def __init__(self) -> None:
            self.ports: dict[str, list[dict[str, str]]] = {}

        def reload(self) -> None:
            events.append("reload")
            raise RuntimeError("reload failed")

        def remove(self, **options: bool) -> None:
            events.append(("remove", options))

    reload_client = SimpleNamespace(
        containers=SimpleNamespace(run=lambda *_a, **_k: _Container()),
        close=lambda: events.append("reload-close"),
    )
    monkeypatch.setitem(
        sys.modules, "docker", SimpleNamespace(from_env=lambda: reload_client)
    )
    with pytest.raises(RuntimeError, match="reload failed"), pg.server():
        pytest.fail("server should not yield when container reload fails")
    assert events == [
        "reload",
        ("remove", {"force": True, "v": True}),
        "reload-close",
    ]


def test_unrun_clamps_negative_seconds_to_zero(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    data = _Data([_SURVIVOR_NAME])
    rounds = {
        _SURVIVOR_NAME: {
            "mapped_tests": 3,
            "mapped_seconds": 2.0,
            "run_tests": 1,
            "run_seconds": 5.0,
        }
    }
    confirm, _ = _setup_pass(
        monkeypatch, tmp_path, data, killed_name=None, rounds=rounds
    )
    monkeypatch.setattr(pg, "drop_databases", lambda _url, _env: None)
    report = tmp_path / "confirmation.json"

    pg.run_postgres_pass(
        [_SURVIVOR_NAME],
        cli=_Cli(data),
        confirm=confirm,
        box_seconds=600,
        report_path=report,
    )

    outcomes = json.loads(
        report.with_name("postgres-pass.json").read_text(encoding="utf-8")
    )
    assert outcomes["unrun"] == {_SURVIVOR_NAME: {"tests": 2, "seconds": 0.0}}


def test_run_postgres_pass_restores_stats_when_pg_report_missing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    data = _Data([_KILLED_NAME])
    confirm, stats_path = _setup_pass(monkeypatch, tmp_path, data, write_report=False)
    monkeypatch.setattr(pg, "drop_databases", lambda _url, _env: None)

    with pytest.raises(FileNotFoundError):
        pg.run_postgres_pass(
            [_KILLED_NAME],
            cli=_Cli(data),
            confirm=confirm,
            box_seconds=600,
            report_path=tmp_path / "confirmation.json",
        )

    assert stats_path.read_bytes() == b"original full map"


@pytest.mark.parametrize("port", [0, 65536])
def test_server_rejects_out_of_range_ports(
    monkeypatch: pytest.MonkeyPatch, port: int
) -> None:
    url = f"postgresql://test:{_PASSWORD}@127.0.0.1:{port}/postgres"
    monkeypatch.setenv(pg.SERVER_URL_ENV, url)
    monkeypatch.setattr(
        pg, "_wait_for_server", lambda _url: pytest.fail("should not wait")
    )

    with pytest.raises(ValueError, match="MUTMUT_POSTGRES_SERVER_URL"), pg.server():
        pytest.fail("invalid server URL must not yield")
