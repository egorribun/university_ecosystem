"""One type check at a time on the computer, and only with enough free memory."""

from __future__ import annotations

import asyncio
import importlib
import os
import signal
import sys
from pathlib import Path
from typing import Any

import pytest

HOOKS_DIR = Path(__file__).resolve().parents[2] / ".agents" / "hooks"
if str(HOOKS_DIR) not in sys.path:
    sys.path.insert(0, str(HOOKS_DIR))

common = importlib.import_module("common")
post_tool = importlib.import_module("post_tool_linter")
stop_gate = importlib.import_module("stop_quality_gate")

# The real reader, taken before the conftest fixture replaces it for each test.
read_used_memory = common.used_memory_percent

LIMIT = common.TYPE_CHECK_MAX_USED_MEMORY_PERCENT


class Compiler:
    """Stand in for tsc and remember how often it was started."""

    def __init__(self, code: int = 0, output: str = "") -> None:
        self.code = code
        self.output = output
        self.timeouts: list[int] = []

    def run(
        self,
        command: list[str],
        *,
        cwd: Path,
        timeout: int,
        env: dict[str, str] | None = None,
    ) -> tuple[int, str, str]:
        assert "tsc" in " ".join(command)
        self.timeouts.append(timeout)
        return self.code, self.output, ""


@pytest.fixture
def site(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A repository whose only stop check is the frontend type check."""
    (tmp_path / "frontend" / "src").mkdir(parents=True)
    (tmp_path / "frontend" / "tsconfig.json").write_text("{}", encoding="utf-8")
    state_path = tmp_path / ".gate_state.json"
    for module in (stop_gate, post_tool):
        monkeypatch.setattr(module, "find_repo_root", lambda: tmp_path)
        monkeypatch.setattr(module, "find_executable", lambda _: True)
        monkeypatch.setattr(module, "get_gate_state_path", lambda: state_path)
    monkeypatch.setattr(stop_gate, "check_python_subsystem", lambda _: (True, ""))
    monkeypatch.setattr(
        stop_gate, "check_services_subsystem", lambda _, **__: (True, "")
    )
    return tmp_path


def _compiler(monkeypatch: pytest.MonkeyPatch, compiler: Compiler) -> Compiler:
    monkeypatch.setattr(stop_gate, "run_process", compiler.run)
    monkeypatch.setattr(post_tool, "run_process", compiler.run)
    return compiler


def _used_memory(monkeypatch: pytest.MonkeyPatch, percent: float | None) -> None:
    monkeypatch.setattr(common, "used_memory_percent", lambda: percent)


def _edit(site: Path, name: str = "a.ts") -> None:
    target = site / "frontend" / "src" / name
    target.write_text("export {};\n", encoding="utf-8")
    post_tool.evaluate_post_tool({"toolCall": {"args": {"TargetFile": str(target)}}})


def _recorded(site: Path) -> dict[str, Any]:
    state = common.load_gate_state(site / ".gate_state.json", require_existing=True)
    return state["last_status"]


def test_only_one_type_check_holds_the_slot() -> None:
    with common.type_check_slot():
        with pytest.raises(common.TypeCheckNotStarted, match="another type check"):
            with common.type_check_slot():
                pytest.fail("a second type check must not start")
    with common.type_check_slot():
        pass


def test_slot_is_free_after_its_process_was_killed() -> None:
    holder = f"""
import os, pathlib, sys
sys.path.insert(0, {str(HOOKS_DIR)!r})
import common
common.get_type_check_slot_path = lambda: pathlib.Path(
    {str(common.get_type_check_slot_path())!r}
)
common.used_memory_percent = lambda: None
with common.type_check_slot():
    print(os.getpid(), flush=True)
    sys.stdin.read(1)
"""

    async def kill_the_holder() -> None:
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-c",
            holder,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            assert process.stdout is not None
            line = await asyncio.wait_for(process.stdout.readline(), timeout=30)
            with pytest.raises(common.TypeCheckNotStarted, match="another type"):
                with common.type_check_slot():
                    pytest.fail("the slot of a running process was taken")
            # The interpreter itself, not a virtual environment launcher.
            os.kill(int(line), getattr(signal, "SIGKILL", signal.SIGTERM))
            await asyncio.wait_for(process.wait(), timeout=30)
            with common.type_check_slot(30):
                pass
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()

    asyncio.run(kill_the_holder())


@pytest.mark.parametrize("percent", (LIMIT + 0.5, 99.0))
def test_short_memory_refuses_the_check_and_frees_the_slot(
    monkeypatch: pytest.MonkeyPatch, percent: float
) -> None:
    _used_memory(monkeypatch, percent)

    with pytest.raises(common.TypeCheckNotStarted, match="memory is short"):
        with common.type_check_slot():
            pytest.fail("a type check must not start on a full computer")

    _used_memory(monkeypatch, LIMIT)
    with common.type_check_slot():
        pass


def test_unknown_memory_does_not_block_the_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _used_memory(monkeypatch, None)

    with common.type_check_slot():
        pass


def test_unreadable_memory_is_unknown_and_not_an_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(*_: Any) -> float:
        raise OSError("no memory information on this system")

    for reader in (
        "_windows_used_memory_percent",
        "_linux_used_memory_percent",
        "_macos_used_memory_percent",
    ):
        monkeypatch.setattr(common, reader, fail)

    assert read_used_memory() is None


def test_memory_of_this_computer_is_read() -> None:
    percent = read_used_memory()

    assert percent is not None
    assert 0 < percent < 100


def test_linux_and_macos_memory_reports_are_understood() -> None:
    meminfo = (
        "MemTotal:       32000000 kB\n"
        "MemFree:         1000000 kB\n"
        "MemAvailable:    8000000 kB\n"
    )
    vm_stat = (
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
        "Pages free:                               100000.\n"
        "Pages active:                             500000.\n"
        "Pages inactive:                           300000.\n"
        "Pages speculative:                         20000.\n"
    )

    assert common._linux_used_memory_percent(meminfo) == pytest.approx(75.0)
    assert common._macos_used_memory_percent(
        vm_stat, 1_600_000 * 16384
    ) == pytest.approx(75.0)


def test_bounded_wait_starts_once_memory_is_free_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    readings = iter((99.0, 99.0, 10.0))
    monkeypatch.setattr(common, "used_memory_percent", lambda: next(readings))
    monkeypatch.setattr(common, "TYPE_CHECK_SLOT_POLL_SECONDS", 0.01)

    with common.type_check_slot(30):
        pass

    assert next(readings, None) is None


@pytest.mark.parametrize("code", (0, 2), ids=("clean", "type error"))
def test_check_after_an_edit_runs_when_it_may(
    site: Path, monkeypatch: pytest.MonkeyPatch, code: int
) -> None:
    compiler = _compiler(monkeypatch, Compiler(code, "error TS1005"))

    _edit(site)

    assert compiler.timeouts == [90]
    assert _recorded(site)["passed"] is (code == 0)
    with common.type_check_slot():
        pass


def test_slot_file_that_cannot_be_opened_is_not_a_check(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    occupied = tmp_path / "a-file"
    occupied.write_text("", encoding="utf-8")
    monkeypatch.setattr(
        common, "get_type_check_slot_path", lambda: occupied / "type-check.lock"
    )

    with pytest.raises(common.TypeCheckNotStarted, match="cannot be opened"):
        with common.type_check_slot():
            pytest.fail("a check without the slot must not start")


def test_one_run_answers_for_all_postponed_edits(
    site: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    compiler = _compiler(monkeypatch, Compiler())
    with common.type_check_slot():
        _edit(site, "a.ts")
        _edit(site, "b.ts")

    result = stop_gate.evaluate_stop({})

    assert result["decision"] == "allow", result["reason"]
    assert len(compiler.timeouts) == 1


@pytest.mark.parametrize("why", ("slot taken", "memory short"))
def test_check_postponed_after_an_edit_runs_at_the_end(
    site: Path, monkeypatch: pytest.MonkeyPatch, why: str
) -> None:
    compiler = _compiler(monkeypatch, Compiler())
    if why == "slot taken":
        with common.type_check_slot():
            _edit(site)
    else:
        _used_memory(monkeypatch, 99.0)
        _edit(site)
        _used_memory(monkeypatch, 10.0)

    assert compiler.timeouts == []
    assert _recorded(site)["passed"] is False
    assert "postponed" in _recorded(site)["output"]

    result = stop_gate.evaluate_stop({})

    assert result["decision"] == "allow", result["reason"]
    assert len(compiler.timeouts) == 1
    assert _recorded(site)["passed"] is True


@pytest.mark.parametrize("postponed", (False, True), ids=("clean", "postponed"))
def test_bounded_wait_ends_without_a_pass(
    site: Path, monkeypatch: pytest.MonkeyPatch, postponed: bool
) -> None:
    compiler = _compiler(monkeypatch, Compiler())
    post_tool.update_gate_state(str(site / "other.py"), "ruff/py_compile", True, "")
    monkeypatch.setattr(stop_gate, "TYPE_CHECK_WAIT_SECONDS", 0.2)
    monkeypatch.setattr(common, "TYPE_CHECK_SLOT_POLL_SECONDS", 0.01)

    with common.type_check_slot():
        if postponed:
            _edit(site)
        result = stop_gate.evaluate_stop({})

    assert result["decision"] == "continue"
    assert "did NOT run" in result["reason"]
    assert "another type check is running" in result["reason"]
    assert "passed" not in result["reason"]
    assert compiler.timeouts == []
    if postponed:
        assert _recorded(site)["passed"] is False


def test_type_check_that_runs_out_of_time_is_not_a_pass(
    site: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _compiler(monkeypatch, Compiler(code=-1))

    passed, message = stop_gate.check_frontend_subsystem(site)

    assert not passed
    assert "did NOT finish" in message


def test_wait_and_run_stay_inside_the_time_of_the_gate(
    site: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    compiler = _compiler(monkeypatch, Compiler())
    monkeypatch.setattr(stop_gate, "monotonic", lambda: 100.0)

    assert stop_gate.check_frontend_subsystem(site, not_after=140.0) == (True, "")
    passed, message = stop_gate.check_frontend_subsystem(site, not_after=100.0)

    assert compiler.timeouts == [40]
    assert not passed
    assert "did NOT run" in message
