"""One type check at a time on the computer, and only with enough free memory."""

from __future__ import annotations

import asyncio
import importlib
import os
import shutil
import signal
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

HOOKS_DIR = Path(__file__).resolve().parents[2] / ".agents" / "hooks"
if str(HOOKS_DIR) not in sys.path:
    sys.path.insert(0, str(HOOKS_DIR))

common = importlib.import_module("common")
post_tool = importlib.import_module("post_tool_linter")
stop_gate = importlib.import_module("stop_quality_gate")
git_hook = importlib.import_module("run_in_type_check_slot")

# The real functions, taken before a fixture replaces them.
read_used_memory = common.used_memory_percent
run_python_check = stop_gate.check_python_subsystem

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
        slot: Any = None,
    ) -> tuple[int, str, str]:
        assert "tsc" in " ".join(command)
        assert slot is not None, "a compiler must be tied to the slot it holds"
        self.timeouts.append(timeout)
        return self.code, self.output, ""


class Clock:
    """Time that passes only when a hook sleeps or a stand-in tool takes long."""

    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    fake = Clock()
    monkeypatch.setattr(common, "time", fake)
    monkeypatch.setattr(stop_gate, "monotonic", fake.monotonic)
    return fake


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
    monkeypatch.setattr(stop_gate, "check_python_subsystem", lambda _, **__: (True, ""))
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

    entered = False
    with common.type_check_slot():
        entered = True

    assert entered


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
    monkeypatch: pytest.MonkeyPatch, clock: Clock
) -> None:
    readings = iter((99.0, 99.0, 10.0))
    monkeypatch.setattr(common, "used_memory_percent", lambda: next(readings))
    heard: list[str] = []

    with common.type_check_slot(30, on_wait=heard.append):
        pass

    assert next(readings, None) is None
    assert len(heard) == 1
    assert "memory is short" in heard[0]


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
    site: Path, monkeypatch: pytest.MonkeyPatch, clock: Clock, postponed: bool
) -> None:
    compiler = _compiler(monkeypatch, Compiler())
    post_tool.update_gate_state(str(site / "other.py"), "ruff/py_compile", True, "")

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


def test_type_check_cut_short_by_the_gate_is_not_a_defect(
    site: Path, monkeypatch: pytest.MonkeyPatch, clock: Clock
) -> None:
    _compiler(monkeypatch, Compiler(code=-1))

    passed, message = stop_gate.check_frontend_subsystem(site, not_after=clock.now + 20)

    assert not passed
    assert message.startswith("NOT CHECKED")
    assert "only 20 seconds" in message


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


class SlowTools:
    """Each re-run command on the broken file takes 25 seconds of the clock."""

    def __init__(self, clock: Clock) -> None:
        self.clock = clock
        self.timeouts: dict[str, list[int]] = {"python": [], "tsc": []}

    def run(
        self,
        command: list[str],
        *,
        cwd: Path,
        timeout: int,
        env: dict[str, str] | None = None,
        slot: Any = None,
    ) -> tuple[int, str, str]:
        self.timeouts["tsc" if "tsc" in " ".join(command) else "python"].append(timeout)
        if command[-1].endswith("broken.py"):
            self.clock.now += 25
        return 0, "", ""


@pytest.mark.parametrize(
    "type_check_recorded", (True, False), ids=("in the re-run", "after the re-run")
)
def test_slow_rerun_leaves_the_type_check_only_the_time_that_is_left(
    site: Path,
    monkeypatch: pytest.MonkeyPatch,
    clock: Clock,
    type_check_recorded: bool,
) -> None:
    (site / "app").mkdir()
    broken = site / "app" / "broken.py"
    broken.write_text("value = 1\n", encoding="utf-8")
    post_tool.update_gate_state(str(broken.resolve()), "ruff/py_compile", False, "F401")
    if type_check_recorded:
        source = site / "frontend" / "src" / "a.ts"
        post_tool.update_gate_state(str(source.resolve()), "tsc", False, "TS2322")
    tools = SlowTools(clock)
    monkeypatch.setattr(stop_gate, "run_process", tools.run)
    monkeypatch.setattr(stop_gate, "check_python_subsystem", run_python_check)

    result = stop_gate.evaluate_stop({})

    assert result["decision"] == "allow", result["reason"]
    # Three Python commands took 75 of the 100 seconds of the gate.
    assert tools.timeouts["tsc"] == [25]
    assert tools.timeouts["python"][-1] == 25


def test_stop_gate_waits_for_memory_to_become_free(
    site: Path, monkeypatch: pytest.MonkeyPatch, clock: Clock
) -> None:
    compiler = _compiler(monkeypatch, Compiler())
    post_tool.update_gate_state(str(site / "other.py"), "ruff/py_compile", True, "")
    readings = iter((99.0, 99.0, 10.0))
    monkeypatch.setattr(common, "used_memory_percent", lambda: next(readings))

    result = stop_gate.evaluate_stop({})

    assert result["decision"] == "allow", result["reason"]
    assert result["reason"].startswith("All configured stop checks passed")
    assert len(compiler.timeouts) == 1


def test_short_memory_is_told_once_and_is_never_a_success(
    site: Path, monkeypatch: pytest.MonkeyPatch, clock: Clock
) -> None:
    compiler = _compiler(monkeypatch, Compiler())
    _used_memory(monkeypatch, 99.0)
    _edit(site)

    told = stop_gate.evaluate_stop({"continuationActive": False})
    finished = stop_gate.evaluate_stop({"continuationActive": True})

    assert told["decision"] == "continue"
    assert finished["decision"] == "allow"
    for result in (told, finished):
        assert "NOT CHECKED" in result["reason"]
        assert "did NOT run" in result["reason"]
        assert "memory is short" in result["reason"]
        assert "fix the above" not in result["reason"]
        assert "passed" not in result["reason"]
    assert compiler.timeouts == []
    assert _recorded(site)["passed"] is False

    # The next run of stops hears it again; free memory runs the check.
    again = stop_gate.evaluate_stop({"continuationActive": False})
    assert again["decision"] == "continue"
    _used_memory(monkeypatch, 10.0)
    checked = stop_gate.evaluate_stop({"continuationActive": True})
    assert checked["reason"].startswith("All configured stop checks passed")
    assert _recorded(site)["passed"] is True


def test_without_the_continuation_field_each_conversation_is_told_once(
    site: Path, monkeypatch: pytest.MonkeyPatch, clock: Clock
) -> None:
    _used_memory(monkeypatch, 99.0)
    _edit(site)

    decisions = [
        stop_gate.evaluate_stop({"conversationId": conversation})["decision"]
        for conversation in ("one", "two", "one", "two", "", "")
    ]

    assert decisions == ["continue", "continue", "allow", "allow", "continue", "allow"]


def test_gate_that_cannot_remember_lets_the_agent_finish(
    site: Path, monkeypatch: pytest.MonkeyPatch, clock: Clock
) -> None:
    _used_memory(monkeypatch, 99.0)
    _edit(site)
    (site / "..gate_state.json.unchecked").mkdir()

    result = stop_gate.evaluate_stop({"continuationActive": False})

    assert result["decision"] == "allow"
    assert "NOT CHECKED" in result["reason"]


def test_errors_elsewhere_keep_blocking_beside_a_check_that_did_not_run(
    site: Path, monkeypatch: pytest.MonkeyPatch, clock: Clock
) -> None:
    monkeypatch.setattr(
        stop_gate, "check_python_subsystem", lambda _, **__: (False, "Ruff: F401")
    )
    post_tool.update_gate_state(str(site / "other.py"), "ruff/py_compile", True, "")
    _used_memory(monkeypatch, 99.0)

    for continued in (False, True):
        result = stop_gate.evaluate_stop({"continuationActive": continued})
        reason = result["reason"]

        assert result["decision"] == "continue"
        assert reason.index("Ruff: F401") < reason.index("Please fix the above")
        assert reason.index("Please fix the above") < reason.index("NOT CHECKED")


def test_other_recorded_failures_keep_blocking_and_are_named_first(
    site: Path, monkeypatch: pytest.MonkeyPatch, clock: Clock
) -> None:
    _used_memory(monkeypatch, 99.0)
    _edit(site)
    # Sorts after the frontend file, whose check only did not run.
    (site / "tools").mkdir()
    broken = site / "tools" / "broken.py"
    broken.write_text("import os\n", encoding="utf-8")
    post_tool.update_gate_state(str(broken.resolve()), "ruff/py_compile", False, "F401")
    monkeypatch.setattr(
        stop_gate, "run_process", lambda *_, **__: (1, "F401 unused import", "")
    )

    for continued in (False, True):
        result = stop_gate.evaluate_stop({"continuationActive": continued})

        assert result["decision"] == "continue"
        named = f"Recent unresolved edit error in '{broken.resolve()}'"
        assert named in result["reason"]
        assert "F401 unused import" in result["reason"]
        assert "NOT CHECKED" in result["reason"]


@pytest.mark.parametrize(
    "edited_again", (False, True), ids=("as recorded", "after a further edit")
)
def test_open_type_errors_keep_every_stop_closed_until_a_check_passes(
    site: Path,
    monkeypatch: pytest.MonkeyPatch,
    clock: Clock,
    edited_again: bool,
) -> None:
    _compiler(monkeypatch, Compiler(2, "error TS2322: wrong type"))
    _edit(site)
    _used_memory(monkeypatch, 99.0)
    if edited_again:
        # The postponed check of this edit must not take the errors back.
        _edit(site)

    for continued in (False, True, True):
        result = stop_gate.evaluate_stop({"continuationActive": continued})

        assert result["decision"] == "continue"
        assert "error TS2322" in result["reason"]
        assert "Type errors are still open" in result["reason"]
        assert "NOT CHECKED" in result["reason"]
    assert _recorded(site)["passed"] is False

    _used_memory(monkeypatch, 10.0)
    _compiler(monkeypatch, Compiler())
    checked = stop_gate.evaluate_stop({"continuationActive": True})
    assert checked["decision"] == "allow", checked["reason"]
    assert _recorded(site)["passed"] is True


def test_postponed_edit_tells_the_agent_that_nothing_was_checked(
    site: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _compiler(monkeypatch, Compiler())
    target = site / "frontend" / "src" / "a.ts"
    target.write_text("export {};\n", encoding="utf-8")
    call = {"toolCall": {"args": {"TargetFile": str(target)}}}
    with_output = {**call, "result": "File written."}

    _used_memory(monkeypatch, 99.0)
    assert post_tool.evaluate_post_tool(call) == {}
    shown = post_tool.evaluate_post_tool(with_output)["overwriteResult"]
    _used_memory(monkeypatch, 10.0)

    assert shown.startswith("File written.")
    assert "NOT CHECKED" in shown
    assert "memory is short" in shown
    assert post_tool.evaluate_post_tool(with_output) == {}


def test_a_run_never_passes_an_edit_made_while_it_was_going(
    site: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = site / "frontend" / "src" / "a.ts"
    target.write_text("export {};\n", encoding="utf-8")
    call = {"toolCall": {"args": {"TargetFile": str(target)}}}

    def second_edit_while_compiling(*_: Any, **__: Any) -> tuple[int, str, str]:
        assert post_tool.evaluate_post_tool(call) == {}
        return 0, "", ""

    monkeypatch.setattr(post_tool, "run_process", second_edit_while_compiling)

    post_tool.evaluate_post_tool(call)

    assert _recorded(site)["passed"] is False
    assert _recorded(site)["output"].startswith("TypeScript check postponed")


def test_clones_of_one_user_share_one_slot(tmp_path: Path) -> None:
    home = tmp_path / "home"
    environment = {**os.environ, "HOME": str(home), "USERPROFILE": str(home)}
    clones = [tmp_path / name / ".agents" / "hooks" for name in ("first", "second")]
    for hooks in clones:
        hooks.mkdir(parents=True)
        (hooks.parent / "hooks.json").write_text("{}", encoding="utf-8")
        shutil.copyfile(HOOKS_DIR / "common.py", hooks / "common.py")

    def program(hooks: Path, body: str) -> str:
        return (
            f"import sys\nsys.path.insert(0, {str(hooks)!r})\nimport common\n"
            f"common.used_memory_percent = lambda: None\n{body}"
        )

    hold = "with common.type_check_slot():\n print(flush=True)\n sys.stdin.read(1)"
    ask = (
        "try:\n with common.type_check_slot():\n  print('started')\n"
        "except common.TypeCheckNotStarted as exc:\n print(exc)"
    )

    async def two_clones() -> str:
        holder = await asyncio.create_subprocess_exec(
            sys.executable,
            "-c",
            program(clones[0], hold),
            cwd=clones[0].parents[1],
            env=environment,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            assert holder.stdout is not None
            assert await asyncio.wait_for(holder.stdout.readline(), timeout=30)
            other = await asyncio.create_subprocess_exec(
                sys.executable,
                "-c",
                program(clones[1], ask),
                cwd=clones[1].parents[1],
                env=environment,
                stdout=asyncio.subprocess.PIPE,
            )
            answer, _ = await asyncio.wait_for(other.communicate(), timeout=30)
            return answer.decode()
        finally:
            await asyncio.wait_for(holder.communicate(b"x"), timeout=30)

    assert "another type check is running" in asyncio.run(two_clones())
    assert (home / ".cache" / "university-ecosystem" / "type-check.lock").is_file()


async def _connection_ended(reader: asyncio.StreamReader) -> bool:
    try:
        return await asyncio.wait_for(reader.read(1), timeout=30) == b""
    except ConnectionError:
        return True


def test_killed_hook_leaves_no_room_for_a_second_compiler() -> None:
    """On Windows the compiler dies with its hook; elsewhere it keeps the slot."""
    compiler = (
        "import socket, sys\n"
        "with socket.create_connection(('127.0.0.1', int(sys.argv[1]))) as link:\n"
        "    link.recv(1)\n"
    )
    # Like npm, the direct child of the hook only starts the compiler and waits.
    starter = (
        "import subprocess, sys\n"
        f"subprocess.run([sys.executable, '-c', {compiler!r}, sys.argv[1]])\n"
    )
    hook = f"""
import os, pathlib, sys
sys.path.insert(0, {str(HOOKS_DIR)!r})
import common
common.get_type_check_slot_path = lambda: pathlib.Path(
    {str(common.get_type_check_slot_path())!r}
)
common.used_memory_percent = lambda: None
with common.type_check_slot() as slot:
    print(os.getpid(), flush=True)
    common.run_process(
        [sys.executable, "-c", {starter!r}, sys.argv[1]], timeout=60, slot=slot
    )
"""

    async def kill_the_hook() -> None:
        connected: asyncio.Future[tuple[asyncio.StreamReader, asyncio.StreamWriter]]
        connected = asyncio.get_running_loop().create_future()
        server = await asyncio.start_server(
            lambda reader, writer: connected.set_result((reader, writer)),
            "127.0.0.1",
            0,
        )
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-c",
            hook,
            str(server.sockets[0].getsockname()[1]),
            stdout=asyncio.subprocess.PIPE,
        )
        writer = None
        try:
            assert process.stdout is not None
            line = await asyncio.wait_for(process.stdout.readline(), timeout=30)
            reader, writer = await asyncio.wait_for(connected, timeout=30)
            os.kill(int(line), getattr(signal, "SIGKILL", signal.SIGTERM))
            await asyncio.wait_for(process.wait(), timeout=30)
            if os.name != "nt":
                with pytest.raises(common.TypeCheckNotStarted, match="another type"):
                    with common.type_check_slot():
                        pytest.fail("a second compiler must not start")
                writer.write(b"x")
                await writer.drain()
            assert await _connection_ended(reader)
            with common.type_check_slot(30):
                pass
        finally:
            if writer is not None:
                writer.close()
            if process.returncode is None:
                process.kill()
                await process.wait()
            server.close()

    asyncio.run(kill_the_hook())


@pytest.fixture
def on_this_computer(monkeypatch: pytest.MonkeyPatch) -> None:
    """The git hooks as a developer runs them, also when the tests run on GitHub."""
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)


@pytest.mark.usefixtures("on_this_computer")
def test_git_hook_returns_what_the_command_said() -> None:
    assert git_hook.main(["--", sys.executable, "-c", "raise SystemExit(3)"]) == 3
    with common.type_check_slot():
        pass


@pytest.mark.usefixtures("on_this_computer")
def test_git_hook_waits_and_then_holds_the_slot(
    monkeypatch: pytest.MonkeyPatch,
    clock: Clock,
    capsys: pytest.CaptureFixture[str],
) -> None:
    ran: list[list[str]] = []

    def command_runs(command: list[str], **_: Any) -> tuple[int, str, str]:
        with pytest.raises(common.TypeCheckNotStarted, match="another type"):
            with common.type_check_slot():
                pytest.fail("the git hook does not hold the slot")
        ran.append(command)
        return 0, "", ""

    monkeypatch.setattr(git_hook, "run_process", command_runs)
    readings = iter((99.0, 99.0))
    monkeypatch.setattr(common, "used_memory_percent", lambda: next(readings, 10.0))

    assert git_hook.main(["--", "stand-in-compiler", "app/a.py"]) == 0

    assert ran == [["stand-in-compiler", "app/a.py"]]
    assert "Waiting up to 10 minutes" in capsys.readouterr().err


@pytest.mark.usefixtures("on_this_computer")
def test_git_hook_stops_with_a_message_instead_of_leaving_the_check_out(
    monkeypatch: pytest.MonkeyPatch,
    clock: Clock,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(
        git_hook, "run_process", lambda *_, **__: pytest.fail("must not run")
    )
    _used_memory(monkeypatch, 99.0)
    started = clock.now

    assert git_hook.main(["--", "stand-in-compiler"]) == 1

    assert clock.now - started >= git_hook.WAIT_SECONDS
    message = capsys.readouterr().err
    assert "did NOT run" in message
    assert "memory is short" in message


def test_github_runs_the_command_directly(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    _used_memory(monkeypatch, 99.0)
    slots: list[Any] = []

    def command_runs(command: list[str], **options: Any) -> tuple[int, str, str]:
        slots.append(options["slot"])
        return 0, "", ""

    monkeypatch.setattr(git_hook, "run_process", command_runs)

    assert git_hook.main(["--", "stand-in-compiler"]) == 0
    assert slots == [None]


@pytest.mark.usefixtures("on_this_computer")
@pytest.mark.parametrize(
    ("arguments", "code"),
    (([], 2), (["--"], 2), (["--", "no-such-compiler-here"], 127)),
)
def test_git_hook_without_a_compiler_is_not_a_success(
    arguments: list[str], code: int
) -> None:
    assert git_hook.main(arguments) == code


def test_git_hooks_run_their_type_checks_in_the_slot() -> None:
    root = HOOKS_DIR.parents[1]
    runner = "run_in_type_check_slot.py --"
    push = (root / ".husky" / "pre-push").read_text(encoding="utf-8")
    config = yaml.safe_load(
        (root / ".pre-commit-config.yaml").read_text(encoding="utf-8")
    )
    entries = [
        hook.get("entry")
        for repository in config["repos"]
        for hook in repository["hooks"]
        if hook["id"] == "mypy"
    ]

    assert f'exec "$python" .agents/hooks/{runner} npm --prefix frontend' in push
    assert entries == [f"python .agents/hooks/{runner} mypy"]


def test_a_pass_is_recorded_when_another_file_was_recorded_meanwhile(
    site: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only a new result of the same file may hold back its pass."""
    target = site / "frontend" / "src" / "a.ts"
    post_tool.update_gate_state(str(target.resolve()), "tsc", False, "a.ts: TS2322")

    def other_edit_while_compiling(*_: Any, **__: Any) -> tuple[int, str, str]:
        _edit(site, "b.ts")
        return 0, "", ""

    monkeypatch.setattr(post_tool, "run_process", other_edit_while_compiling)

    _edit(site)

    state = common.load_gate_state(site / ".gate_state.json", require_existing=True)
    latest = {Path(name).name: entry for name, entry in state["latest_by_file"].items()}
    assert latest["a.ts"]["passed"] is True, latest["a.ts"]["output"]
