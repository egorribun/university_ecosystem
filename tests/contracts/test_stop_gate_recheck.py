"""The stop gate runs a recorded failure again before it blocks on it."""

from __future__ import annotations

import importlib
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest

HOOKS_DIR = Path(__file__).resolve().parents[2] / ".agents" / "hooks"
if str(HOOKS_DIR) not in sys.path:
    sys.path.insert(0, str(HOOKS_DIR))

common = importlib.import_module("common")
post_tool = importlib.import_module("post_tool_linter")
stop_gate = importlib.import_module("stop_quality_gate")


@dataclass
class Tools:
    """Answer every command of the gate and remember it."""

    failing: str = ""
    answer: tuple[int, str, str] = (2, "error: still wrong", "")
    during: Any = None
    calls: list[tuple[list[str], Path, dict[str, str] | None]] = field(
        default_factory=list
    )

    def run(
        self,
        command: list[str],
        *,
        cwd: Path,
        timeout: int,
        env: dict[str, str] | None = None,
        slot: Any = None,
    ) -> tuple[int, str, str]:
        self.calls.append((command, cwd, env))
        if self.during is not None:
            self.during(command)
        if self.failing and self.failing in " ".join(command):
            return self.answer
        return 0, "", ""

    def commands(self, word: str) -> list[list[str]]:
        return [command for command, _, _ in self.calls if word in " ".join(command)]


@dataclass
class Repository:
    root: Path
    state_path: Path

    def record(self, name: str, linter: str, passed: bool, output: str = "") -> str:
        recorded = str((self.root / name).resolve())
        post_tool.update_gate_state(recorded, linter, passed, output)
        return recorded

    def latest(self, recorded: str) -> dict[str, Any]:
        state = common.load_gate_state(self.state_path, require_existing=True)
        return state["latest_by_file"][recorded]


@pytest.fixture
def repository(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Repository:
    """A small repository on which every configured stop check can run."""
    (tmp_path / "app").mkdir()
    (tmp_path / "app" / "example.py").write_text("value = 1\n", encoding="utf-8")
    (tmp_path / "frontend").mkdir()
    (tmp_path / "frontend" / "tsconfig.json").write_text("{}", encoding="utf-8")
    service = tmp_path / "services" / "example"
    service.mkdir(parents=True)
    (service / "go.mod").write_text("module example.invalid\n", encoding="utf-8")
    (service / "main.go").write_text("package main\n", encoding="utf-8")
    (tmp_path / "go.work").write_text("go 1.27\n\nuse .\n", encoding="utf-8")
    state_path = tmp_path / ".gate_state.json"
    monkeypatch.setattr(stop_gate, "find_repo_root", lambda: tmp_path)
    monkeypatch.setattr(stop_gate, "find_executable", lambda _: True)
    monkeypatch.setattr(stop_gate, "get_gate_state_path", lambda: state_path)
    monkeypatch.setattr(post_tool, "get_gate_state_path", lambda: state_path)
    return Repository(tmp_path, state_path)


def _stop(monkeypatch: pytest.MonkeyPatch, tools: Tools) -> dict[str, Any]:
    monkeypatch.setattr(stop_gate, "run_process", tools.run)
    return stop_gate.evaluate_stop({})


def test_type_failure_of_one_file_is_cleared_by_a_passing_project_check(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The reported defect: a later edit repaired the project, the entry stayed."""
    first = repository.record("frontend/a.ts", "tsc", False, "error TS2305")
    repository.record("frontend/b.ts", "tsc", True)
    tools = Tools()

    result = _stop(monkeypatch, tools)

    assert result["decision"] == "allow", result["reason"]
    assert repository.latest(first)["passed"] is True
    assert len(tools.commands("tsc")) == 1


def test_project_check_that_still_fails_keeps_the_gate_closed(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    repository.record("frontend/a.ts", "tsc", False, "error TS2305")
    before = repository.state_path.read_bytes()

    result = _stop(monkeypatch, Tools(failing="tsc"))

    assert result["decision"] == "continue"
    assert "error TS2305" in result["reason"]
    assert "error: still wrong" in result["reason"]
    assert repository.state_path.read_bytes() == before


def test_python_recheck_does_not_rewrite_the_file(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    recorded = repository.record("app/example.py", "ruff/py_compile", False, "F401")
    tools = Tools()

    result = _stop(monkeypatch, tools)

    assert result["decision"] == "allow", result["reason"]
    assert repository.latest(recorded)["passed"] is True
    ruff = ["uv", "run", "ruff"]
    assert [*ruff, "check", recorded] in tools.commands("ruff")
    assert [*ruff, "format", "--check", recorded] in tools.commands("ruff")
    assert not tools.commands("--fix")


def test_deleted_python_file_is_checked_where_it_was(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    recorded = repository.record("app/gone/old.py", "ruff/py_compile", False, "F821")
    tools = Tools()

    result = _stop(monkeypatch, tools)

    assert result["decision"] == "allow", result["reason"]
    assert repository.latest(recorded)["passed"] is True
    where_it_was = str((repository.root / "app").resolve())
    assert ["uv", "run", "ruff", "check", where_it_was] in tools.commands("ruff")


def test_go_recheck_names_unformatted_files_and_leaves_the_workspace(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    recorded = repository.record(
        "services/example/main.go", "gofmt/govet", False, "go vet failed"
    )
    unformatted = Tools(failing="gofmt", answer=(0, "main.go\n", ""))

    refused = _stop(monkeypatch, unformatted)

    assert refused["decision"] == "continue"
    assert repository.latest(recorded)["passed"] is False

    tools = Tools()
    allowed = _stop(monkeypatch, tools)

    assert allowed["decision"] == "allow", allowed["reason"]
    assert repository.latest(recorded)["passed"] is True
    assert (
        ["go", "vet", "."],
        (repository.root / "services" / "example").resolve(),
        {"GOWORK": "off"},
    ) in tools.calls


def test_deleted_go_file_vets_the_module_that_held_it(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    recorded = repository.record(
        "services/example/gone/old.go", "gofmt/govet", False, "go vet failed"
    )
    tools = Tools()

    result = _stop(monkeypatch, tools)

    assert result["decision"] == "allow", result["reason"]
    assert repository.latest(recorded)["passed"] is True
    assert not tools.commands("gofmt")


def test_removed_go_module_is_answered_by_the_modules_that_are_left(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Vetting the repository root finds no package and would refuse for ever."""
    recorded = repository.record(
        "services/gone/main.go", "gofmt/govet", False, "go vet failed"
    )
    tools = Tools(failing="go vet", answer=(1, "", "no packages to vet"))
    at_root = repository.root.resolve()

    def answer(command: list[str], **options: Any) -> tuple[int, str, str]:
        if options["cwd"].resolve() == at_root:
            return tools.run(command, **options)
        return Tools().run(command, **options)

    monkeypatch.setattr(stop_gate, "run_process", answer)

    result = stop_gate.evaluate_stop({})

    assert result["decision"] == "allow", result["reason"]
    assert repository.latest(recorded)["passed"] is True


@pytest.mark.parametrize(
    ("recorded", "linter"),
    (
        ("app/broken.py", "ruff/py_compile"),
        ("{outside}/broken.py", "ruff/py_compile"),
        ("{root}/app/example.py", "unknown-linter"),
    ),
    ids=("relative path", "outside the repository", "unknown check"),
)
def test_failure_that_cannot_be_run_again_stays_recorded(
    repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path_factory: pytest.TempPathFactory,
    recorded: str,
    linter: str,
) -> None:
    name = recorded.format(
        root=repository.root.resolve(),
        outside=tmp_path_factory.mktemp("elsewhere").resolve(),
    )
    post_tool.update_gate_state(name, linter, False, "original failure")
    before = repository.state_path.read_bytes()
    tools = Tools()

    result = _stop(monkeypatch, tools)

    assert result["decision"] == "continue"
    assert "original failure" in result["reason"]
    assert not tools.commands("ruff")
    assert repository.state_path.read_bytes() == before


def test_result_recorded_during_the_rerun_is_not_overwritten(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    recorded = repository.record("frontend/a.ts", "tsc", False, "old failure")

    def edit_meanwhile(command: list[str]) -> None:
        if "tsc" in " ".join(command):
            repository.record("frontend/a.ts", "tsc", False, "newer failure")

    result = _stop(monkeypatch, Tools(during=edit_meanwhile))

    assert result["decision"] == "continue"
    assert repository.latest(recorded)["output"] == "newer failure"


def test_rerun_and_go_vet_share_the_time_of_one_hook(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Go vet must not start when the rerun has used the hook's time."""
    repository.record("frontend/a.ts", "tsc", False, "old failure")
    clock = [0.0]
    monkeypatch.setattr(stop_gate, "monotonic", lambda: clock[0])

    def slow(command: list[str]) -> None:
        if "tsc" in " ".join(command):
            clock[0] += stop_gate.STOP_GATE_DEADLINE_SECONDS

    tools = Tools(during=slow)

    result = _stop(monkeypatch, tools)

    assert result["decision"] == "continue"
    assert "Go Vet Not Run" in result["reason"]
    assert not tools.commands("go vet")
