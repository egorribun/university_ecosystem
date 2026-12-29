"""Stop quality gate interceptor.

Checks recorded edit results, Python Ruff, frontend TypeScript, and Go vet.
Python type checking and tests are separate checks and are not run here.
A recorded failure is run again on the current sources before it blocks: it is
cleared only by a run that passes now.

A type check that could not run (short memory, another check) is not a defect of
the code. The gate says so once, then lets the agent finish: it never loops on
it, and it never records or reports it as a success. While errors of an earlier
run are open, it does not let the agent finish: only a passing run clears them.

Returns:
- {"decision": "continue", "reason": "<diagnostics>"} if any checks fail, if
  type errors are still open, and once when a type check did not run.
- {"decision": "allow", "reason": "All quality gates passed."} if all checks pass.
- {"decision": "allow", "reason": "[Quality Gate: NOT CHECKED, ...]"} when only
  the type check did not run and the agent has already been told.
"""

from __future__ import annotations

import concurrent.futures
import os
import sys
from concurrent.futures import FIRST_COMPLETED, Future, wait
from functools import partial
from pathlib import Path
from time import monotonic
from typing import Any

current_dir = Path(__file__).resolve().parent
if str(current_dir) not in sys.path:
    sys.path.insert(0, str(current_dir))

try:
    from .common import (
        TypeCheckNotStarted,
        find_executable,
        find_repo_root,
        gate_state_lock,
        get_gate_state_path,
        load_gate_state,
        run_process,
        type_check_slot,
    )
    from .post_tool_linter import (
        TYPE_CHECK_NOT_RUN_PREFIXES,
        ensure_gate_state_initialization_marker,
        has_gate_state_initialization_marker,
        record_cleared_failures,
        reports_type_errors,
    )
except (ImportError, ValueError):
    from common import (
        TypeCheckNotStarted,
        find_executable,
        find_repo_root,
        gate_state_lock,
        get_gate_state_path,
        load_gate_state,
        run_process,
        type_check_slot,
    )
    from post_tool_linter import (
        TYPE_CHECK_NOT_RUN_PREFIXES,
        ensure_gate_state_initialization_marker,
        has_gate_state_initialization_marker,
        record_cleared_failures,
        reports_type_errors,
    )


# Go's package analyzer compiles a substantial dependency graph for every
# workspace module.  Running all modules at once can make those independent
# processes contend for the same compiler/cache resources and hit the
# per-module timeout even though each module is healthy when run on its own.
# Keep bounded parallelism so the stop gate remains both fast and deterministic
# on developer workstations and CI runners.
GO_VET_MAX_WORKERS = 2
GO_VET_TOTAL_BUDGET_SECONDS = 95
GO_VET_MODULE_TIMEOUT_SECONDS = 90
GO_VET_MIN_START_BUDGET_SECONDS = 1

# .agents/hooks.json stops the Stop hook after 120 seconds. The rest is for git
# status, the state lock, the clean-up of a timed-out command and the answer.
STOP_GATE_DEADLINE_SECONDS = 100
RECHECKABLE_LINTERS = ("tsc", "ruff/py_compile", "gofmt/govet")
# The type check of the gate is obligatory, so it waits for the slot, but only
# so long that the compiler still has its time before the deadline.
TYPE_CHECK_WAIT_SECONDS = 25
TYPE_CHECK_TIMEOUT_SECONDS = 90
RUFF_TIMEOUT_SECONDS = 90
# A message that starts with this reports a type check that did not run.
NOT_CHECKED_PREFIX = "NOT CHECKED: "
# How many conversations the gate remembers as told that nothing was checked.
TOLD_CONVERSATIONS_KEPT = 20


def check_python_subsystem(
    repo_root: Path, *, not_after: float | None = None
) -> tuple[bool, str]:
    """Run Ruff across the Python app codebase.

    ``not_after`` is the deadline of a gate that has already spent time.
    """
    app_dir = repo_root / "app"
    if not app_dir.is_dir():
        return False, "Python app directory is missing or is not a directory."
    if next(app_dir.rglob("*.py"), None) is None:
        return False, "Python app directory contains no Python source files."

    timeout = RUFF_TIMEOUT_SECONDS
    if not_after is not None:
        timeout = min(timeout, int(not_after - monotonic()))
        if timeout < 1:
            return False, "Python Ruff did not run: the gate's time budget is used up."
    ruff_cmd = ["uv", "run", "ruff"] if find_executable("uv") else ["ruff"]
    code, stdout, stderr = run_process(
        [*ruff_cmd, "check", "app/"],
        cwd=repo_root,
        timeout=timeout,
    )
    if code != 0:
        err_msg = stdout.strip() or stderr.strip()
        return False, f"Python Ruff Lint Failures:\n{err_msg}"

    return True, ""


def check_frontend_subsystem(
    repo_root: Path, *, not_after: float | None = None
) -> tuple[bool, str]:
    """Run TypeScript compiler check across frontend.

    A check that did not start or did not finish is never reported as passed.
    ``not_after`` is the deadline of the gate that asks.
    """
    frontend_dir = repo_root / "frontend"
    if not frontend_dir.is_dir():
        return False, "Frontend directory is missing or is not a directory."
    if not (frontend_dir / "tsconfig.json").is_file():
        return False, "Frontend TypeScript configuration is missing."

    node_tsc = frontend_dir / "node_modules" / "typescript" / "bin" / "tsc"
    if node_tsc.exists() and find_executable("node"):
        cmd = ["node", "node_modules/typescript/bin/tsc", "--noEmit", "--skipLibCheck"]
    else:
        npx_bin = "npx.cmd" if os.name == "nt" else "npx"
        cmd = [npx_bin, "tsc", "--noEmit", "--skipLibCheck"]

    if not_after is None:
        not_after = monotonic() + STOP_GATE_DEADLINE_SECONDS
    wait_seconds = max(0.0, min(TYPE_CHECK_WAIT_SECONDS, not_after - monotonic()))
    did_not_run = (
        NOT_CHECKED_PREFIX + "the frontend TypeScript check did NOT run, so nothing "
        "is known about the frontend: {}."
    )
    try:
        with type_check_slot(wait_seconds) as slot:
            timeout = min(TYPE_CHECK_TIMEOUT_SECONDS, int(not_after - monotonic()))
            if timeout < 1:
                return False, did_not_run.format("the gate's time budget is used up")
            code, stdout, stderr = run_process(
                cmd, cwd=frontend_dir, timeout=timeout, slot=slot
            )
    except TypeCheckNotStarted as exc:
        return False, did_not_run.format(exc)
    if code == -1 and timeout < TYPE_CHECK_TIMEOUT_SECONDS:
        # The gate cut it short, so this says nothing about the code either.
        return False, did_not_run.format(f"the gate had only {timeout} seconds for it")
    if code == -1:
        return False, f"Frontend TypeScript check did NOT finish: {stderr.strip()}"
    if code != 0:
        err_msg = stdout.strip() or stderr.strip()
        # Truncate long error output if needed
        if len(err_msg) > 2000:
            err_msg = err_msg[:2000] + "\n... [truncated]"
        return False, f"Frontend TypeScript Compilation Failures:\n{err_msg}"

    return True, ""


def _go_vet_env(mod_dir: Path, repo_root: Path) -> dict[str, str] | None:
    """Return the environment that lets go vet see a module outside go.work."""
    go_work_path = repo_root / "go.work"
    if go_work_path.is_file():
        rel_path = mod_dir.relative_to(repo_root).as_posix()
        if f"./{rel_path}" not in go_work_path.read_text(encoding="utf-8"):
            return {"GOWORK": "off"}
    return None


def _check_single_go_module(
    mod_dir: Path, repo_root: Path, *, deadline: float | None = None
) -> str | None:
    """Run go vet for a single Go module directory."""
    rel_path = mod_dir.relative_to(repo_root).as_posix()
    timeout = GO_VET_MODULE_TIMEOUT_SECONDS
    if deadline is not None:
        remaining = deadline - monotonic()
        if remaining < GO_VET_MIN_START_BUDGET_SECONDS:
            return (
                f"Go Vet Not Run for '{rel_path}': shared stop-gate deadline "
                "expired before this module could start."
            )
        timeout = min(timeout, int(remaining))

    code, stdout, stderr = run_process(
        ["go", "vet", "./..."],
        cwd=mod_dir,
        timeout=timeout,
        env=_go_vet_env(mod_dir, repo_root),
    )
    if deadline is not None and monotonic() >= deadline:
        return (
            f"Go Vet Deadline Exceeded in '{rel_path}': result was not available "
            "within the shared stop-gate budget."
        )
    if code != 0:
        err_msg = stderr.strip() or stdout.strip()
        return f"Go Vet Failure in '{rel_path}':\n{err_msg}"
    return None


def check_services_subsystem(
    repo_root: Path, *, not_after: float | None = None
) -> tuple[bool, str]:
    """Run go vet across all Go microservices in services/ concurrently.

    ``not_after`` shortens the budget when the gate has already spent time.
    """
    services_dir = repo_root / "services"
    if not services_dir.is_dir():
        return False, "Services directory is missing or is not a directory."

    if not find_executable("go"):
        return False, "Go toolchain is required for the services quality gate."

    # Discover every module, including newly added packages.  A partially
    # populated legacy allowlist must never silently omit a valid module.
    go_mod_dirs = sorted(
        (go_mod.parent for go_mod in services_dir.rglob("go.mod")),
        key=lambda path: path.relative_to(repo_root).as_posix(),
    )

    if not go_mod_dirs:
        return False, "Services directory contains no Go modules for go vet."

    errors: list[tuple[str, str]] = []
    deadline = monotonic() + GO_VET_TOTAL_BUDGET_SECONDS
    if not_after is not None:
        deadline = min(deadline, not_after)
    max_workers = min(len(go_mod_dirs), GO_VET_MAX_WORKERS)
    next_module = 0
    pending: dict[Future[str | None], Path] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
        while next_module < len(go_mod_dirs) or pending:
            while next_module < len(go_mod_dirs) and len(pending) < max_workers:
                if deadline - monotonic() < GO_VET_MIN_START_BUDGET_SECONDS:
                    break
                mod_dir = go_mod_dirs[next_module]
                next_module += 1
                future = executor.submit(
                    _check_single_go_module,
                    mod_dir,
                    repo_root,
                    deadline=deadline,
                )
                pending[future] = mod_dir

            if not pending:
                break

            remaining = max(0.0, deadline - monotonic())
            completed, _ = wait(
                pending,
                timeout=remaining,
                return_when=FIRST_COMPLETED,
            )
            if not completed:
                break

            for future in completed:
                mod_dir = pending.pop(future)
                rel_path = mod_dir.relative_to(repo_root).as_posix()
                try:
                    err = future.result()
                except Exception as exc:
                    err = (
                        f"Go Vet Failure in '{rel_path}': execution raised "
                        f"{type(exc).__name__}."
                    )
                if err:
                    errors.append((rel_path, err))

        # Any in-flight command was given no more than the shared deadline's
        # remaining time.  Collect its bounded result before returning.
        for future, mod_dir in pending.items():
            rel_path = mod_dir.relative_to(repo_root).as_posix()
            try:
                err = future.result()
            except Exception as exc:
                err = (
                    f"Go Vet Failure in '{rel_path}': execution raised "
                    f"{type(exc).__name__}."
                )
            if err:
                errors.append((rel_path, err))

    for mod_dir in go_mod_dirs[next_module:]:
        rel_path = mod_dir.relative_to(repo_root).as_posix()
        errors.append(
            (
                rel_path,
                f"Go Vet Not Run for '{rel_path}': shared stop-gate deadline "
                "expired before this module could start.",
            )
        )

    if errors:
        return False, "\n".join(message for _, message in sorted(errors))

    return True, ""


def check_gate_state_errors() -> tuple[bool, str]:
    """Check recent failures recorded in .gate_state.json."""
    state_path = get_gate_state_path()
    try:
        with gate_state_lock(state_path):
            try:
                state = load_gate_state(
                    state_path,
                    acquire_lock=False,
                    require_existing=True,
                )
            except FileNotFoundError:
                previously_initialized = has_gate_state_initialization_marker(
                    state_path
                )
                if previously_initialized:
                    return (
                        False,
                        "Automated quality gate state is missing after initialization. "
                        "Restore the persisted state; PostToolUse cannot recreate it "
                        "without discarding prior quality results.",
                    )
                return (
                    False,
                    "Automated quality gate state is missing. Run a supported PostToolUse "
                    "quality check on a source file to initialize it; do not create an "
                    "empty state file manually.",
                )
            ensure_gate_state_initialization_marker(state_path)
    except (OSError, RuntimeError, UnicodeError, RecursionError):
        return False, "Automated quality gate state is unreadable or malformed."

    if not isinstance(state, dict):
        return False, "Automated quality gate state is unreadable or malformed."
    latest_by_file = state.get("latest_by_file")
    if not isinstance(latest_by_file, dict):
        return False, "Automated quality gate state is unreadable or malformed."

    # Reported errors come before checks that only did not run.
    failed_paths = sorted(
        (name for name, entry in latest_by_file.items() if not entry["passed"]),
        key=lambda name: (
            latest_by_file[name]["output"].startswith(TYPE_CHECK_NOT_RUN_PREFIXES),
            name,
        ),
    )
    if failed_paths:
        failed = latest_by_file[failed_paths[0]]
        return (
            False,
            f"Recent unresolved edit error in '{failed_paths[0]}':\n{failed['output']}",
        )

    return True, ""


def _recorded_failures() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Return the gate history and every entry that is recorded as failed.

    An unusable state yields nothing: check_gate_state_errors reports it.
    """
    try:
        state = load_gate_state(get_gate_state_path(), require_existing=True)
    except (OSError, RuntimeError, UnicodeError, RecursionError):
        return [], []
    failures = [
        entry
        for _, entry in sorted(state["latest_by_file"].items())
        if not entry["passed"]
    ]
    return state["history"], failures


def _can_run_again(entry: dict[str, Any], root: Path) -> bool:
    """Return whether the gate knows how to repeat the check of this entry."""
    path = Path(entry["file"])
    return (
        entry["linter"] in RECHECKABLE_LINTERS
        and path.is_absolute()
        and path.resolve().is_relative_to(root)
    )


def _run_checks(
    commands: list[list[str]],
    *,
    cwd: Path,
    deadline: float,
    env: dict[str, str] | None = None,
) -> tuple[bool, str]:
    """Run commands in order until one fails or the gate's time is used up."""
    for command in commands:
        remaining = int(deadline - monotonic())
        if remaining < 1:
            return False, "Not run: the stop gate's time budget is used up."
        code, stdout, stderr = run_process(
            command, cwd=cwd, timeout=min(90, remaining), env=env
        )
        # gofmt -l exits 0 and names the files it would change.
        if code != 0 or (command[0] == "gofmt" and stdout.strip()):
            return False, stdout.strip() or stderr.strip()
    return True, ""


def _existing_directory(path: Path) -> Path:
    """Return the nearest directory above a path that still exists."""
    return next(parent for parent in path.parents if parent.is_dir())


def _recheck_python(path: Path, repo_root: Path, deadline: float) -> tuple[bool, str]:
    """Repeat the edit check of one Python file without rewriting it."""
    ruff_cmd = ["uv", "run", "ruff"] if find_executable("uv") else ["ruff"]
    if path.is_file():
        commands = [
            [sys.executable, "-m", "py_compile", str(path)],
            [*ruff_cmd, "check", str(path)],
            [*ruff_cmd, "format", "--check", str(path)],
        ]
    else:
        # Deleted or renamed: lint what is left in the place where it was.
        commands = [[*ruff_cmd, "check", str(_existing_directory(path))]]
    return _run_checks(commands, cwd=repo_root, deadline=deadline)


def _recheck_go(path: Path, repo_root: Path, deadline: float) -> tuple[bool, str]:
    """Repeat the edit check of one Go file without rewriting it."""
    directory = _existing_directory(path)
    found = next(
        (
            candidate
            for candidate in (directory, *directory.parents)
            if (candidate / "go.mod").is_file()
        ),
        None,
    )
    if found is None and not path.is_file():
        # The whole module is gone: only the modules that are left can be vetted.
        return check_services_subsystem(repo_root, not_after=deadline)
    module_dir = found or repo_root
    env = _go_vet_env(module_dir, repo_root)
    if path.is_file():
        commands = [["gofmt", "-l", str(path)], ["go", "vet", "."]]
        return _run_checks(commands, cwd=path.parent, deadline=deadline, env=env)
    # Deleted or renamed: vet the whole module that held it.
    return _run_checks(
        [["go", "vet", "./..."]], cwd=module_dir, deadline=deadline, env=env
    )


def _did_not_run(type_check: tuple[bool, str] | None) -> bool:
    """Return whether the type check of this stop could not run."""
    return type_check is not None and type_check[1].startswith(NOT_CHECKED_PREFIX)


def recheck_recorded_failures(
    repo_root: Path, deadline: float
) -> tuple[tuple[bool, str] | None, str]:
    """Run the checks of recorded failures again on the current sources.

    A recorded failure says what one edit looked like. The same check can pass
    later: tsc and go vet see the whole project, and a file can be repaired,
    renamed or deleted without an edit hook. Only a run that passes now clears an
    entry; everything else stays recorded as failed.

    Returns what the frontend type check said, None when no entry asked for it,
    and what the runs that did not pass said.
    """
    history, failures = _recorded_failures()
    root = repo_root.resolve()
    type_check: tuple[bool, str] | None = None
    cleared: list[dict[str, Any]] = []
    problems: list[str] = []
    for entry in failures:
        if not _can_run_again(entry, root):
            continue
        path = Path(entry["file"]).resolve()
        if entry["linter"] == "tsc":
            # One project-wide run answers for every file.
            if type_check is None:
                type_check = check_frontend_subsystem(repo_root, not_after=deadline)
                if not type_check[0] and not _did_not_run(type_check):
                    problems.append(type_check[1])
            passed = type_check[0]
        else:
            recheck = (
                _recheck_go if entry["linter"] == "gofmt/govet" else _recheck_python
            )
            passed, output = recheck(path, repo_root, deadline)
            if not passed:
                problems.append(f"'{entry['file']}':\n{output[:1000]}")
        if passed:
            cleared.append({**entry, "passed": True, "output": ""})

    if cleared:
        record_cleared_failures(get_gate_state_path(), history, cleared)
    return type_check, "\n\n".join(problems)


def _only_type_checks_are_open() -> bool:
    """Return whether every recorded failure is one of the type check."""
    failures = _recorded_failures()[1]
    return bool(failures) and all(entry["linter"] == "tsc" for entry in failures)


def _last_type_errors() -> str:
    """Return the errors of a compiler run that no later run has cleared."""
    for entry in _recorded_failures()[1]:
        if reports_type_errors(entry):
            return (
                "The last type check that did run reported errors after the edit of "
                f"'{entry['file']}'. Repair them if you have not yet:\n"
                f"{entry['output']}"
            )
    return ""


def _already_told(payload: dict[str, Any]) -> bool:
    """Return whether this run of stops was told that nothing was checked.

    Antigravity sets ``continuationActive`` when a stop hook made the agent go
    on; a new run of stops is told again. Several conversations of one clone are
    remembered, so that none of them makes the gate forget another. Also True
    when this cannot be written down: the gate must never loop.
    """
    state_path = get_gate_state_path()
    marker = state_path.with_name(f".{state_path.name}.unchecked")
    conversation = str(payload.get("conversationId", "")) or "-"
    try:
        told = marker.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError):
        told = []
    if payload.get("continuationActive") is not False and conversation in told:
        return True
    others = [name for name in told if name != conversation]
    kept = [*others, conversation][-TOLD_CONVERSATIONS_KEPT:]
    try:
        marker.write_text("\n".join(kept), encoding="utf-8")
    except (OSError, UnicodeError):
        return True
    return False


def _not_checked_note(messages: list[str]) -> str:
    """Say what did not run and what the agent may and may not do about it."""
    errors = _last_type_errors()
    return "\n\n".join(
        [
            *messages,
            *([errors] if errors else []),
            "That it did not run says nothing about the code: do not work around "
            "it with changes to code, hook state or limits. The check stays open. "
            "To run it "
            "by the same rules: python .agents/hooks/run_in_type_check_slot.py -- "
            "npm --prefix frontend run typecheck",
        ]
    )


def _blocked(defects: str, unchecked: list[str]) -> dict[str, Any]:
    """Keep the agent working on defects, apart from what could not be checked."""
    reason = f"[Quality Gate Block] Unresolved defects detected:\n\n{defects}\n\nPlease fix the above errors before completing the session."
    if unchecked:
        reason += f"\n\nApart from these:\n\n{_not_checked_note(unchecked)}"
    return {"decision": "continue", "reason": reason}


def _not_checked_decision(
    payload: dict[str, Any], messages: list[str]
) -> dict[str, Any]:
    """Tell the agent once that nothing was checked, then let it finish.

    Not while a run has reported errors that no later run has cleared: then
    something is known to be wrong, and every stop is refused until a check
    passes.
    """
    note = _not_checked_note(messages)
    if _last_type_errors():
        return {
            "decision": "continue",
            "reason": (
                f"[Quality Gate Block] Type errors are still open:\n\n{note}\n\n"
                "Only a check that passes clears them: repair them, then finish again."
            ),
        }
    if _already_told(payload):
        return {
            "decision": "allow",
            "reason": f"[Quality Gate: NOT CHECKED, not a success]\n\n{note}",
        }
    return {
        "decision": "continue",
        "reason": (
            f"[Quality Gate: NOT CHECKED]\n\n{note}\n\nThere is nothing to wait "
            "for: finish now and say in your answer that the frontend type check "
            "has not run."
        ),
    }


NON_BLOCKING_TERMINATION_REASONS = frozenset(
    {
        "USER_CANCELED",
        "ERROR",
        "MAX_INVOCATIONS",
        "MAX_FORCED_INVOCATIONS",
        "MAX_TOKEN_BUDGET_EXCEEDED",
        "TERMINAL_CUSTOM_HOOK",
    }
)


def _select_dirty_subsystem_checks(
    repo_root: Path,
) -> list[Any] | None:
    """Return only checks whose source subsystem has dirty files in git, or None on fallback."""
    if not (repo_root / ".git").exists():
        return None
    code, stdout, _ = run_process(
        ["git", "-C", str(repo_root), "status", "--porcelain"],
        cwd=repo_root,
        timeout=5,
    )
    if code != 0:
        return None

    changed_paths: list[str] = []
    for raw_line in stdout.splitlines():
        if len(raw_line) < 4:
            continue
        path_part = raw_line[3:].strip()
        if " -> " in path_part:
            path_part = path_part.rsplit(" -> ", 1)[1].strip()
        changed_paths.append(path_part.strip('"').replace("\\", "/"))

    selected: list[Any] = []
    if any(p.startswith("app/") and p.endswith(".py") for p in changed_paths):
        selected.append(check_python_subsystem)
    if any(
        p.startswith("frontend/")
        and p.endswith((".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"))
        for p in changed_paths
    ):
        selected.append(check_frontend_subsystem)
    if any(
        p.startswith("services/")
        and (
            p.endswith(".go")
            or p.endswith("/go.mod")
            or p.endswith("/go.sum")
            or p in {"services/go.mod", "services/go.sum"}
        )
        for p in changed_paths
    ):
        selected.append(check_services_subsystem)
    return selected


def evaluate_stop(payload: dict[str, Any]) -> dict[str, Any]:
    """Main evaluation entry point for Stop events."""
    repo_root = find_repo_root()
    termination_reason = (
        payload.get("terminationReason") if isinstance(payload, dict) else None
    )
    if (
        isinstance(termination_reason, str)
        and termination_reason in NON_BLOCKING_TERMINATION_REASONS
    ):
        return {
            "decision": "allow",
            "reason": f"Stop gate skipped for termination reason '{termination_reason}'.",
        }

    # 1. Fail-Fast: Check recent gate state errors first (<1ms). A recorded
    # failure is run again before it blocks.
    deadline = monotonic() + STOP_GATE_DEADLINE_SECONDS
    type_check: tuple[bool, str] | None = None
    rechecked = False
    unchecked: list[str] = []
    state_ok, state_err = check_gate_state_errors()
    if not state_ok:
        rechecked = True
        type_check, problems = recheck_recorded_failures(repo_root, deadline)
        state_ok, state_err = check_gate_state_errors()
        if type_check is not None and _did_not_run(type_check):
            unchecked.append(type_check[1])
            # Nothing is left that could be confirmed now; the other checks of
            # this stop still run.
            state_ok = state_ok or _only_type_checks_are_open()
        if not state_ok and problems:
            state_err += f"\n\nChecked again now:\n\n{problems}"
    if not state_ok:
        return _blocked(state_err, unchecked)

    # 2. Scope subsystem checks to dirty code when invoked by live Antigravity Stop hook.
    # Direct test/harness invocations without hookEventName == "Stop" evaluate all subsystems.
    check_functions: list[Any] = [
        check_python_subsystem,
        check_frontend_subsystem,
        check_services_subsystem,
    ]
    if isinstance(payload, dict) and payload.get("hookEventName") == "Stop":
        scoped = _select_dirty_subsystem_checks(repo_root)
        if scoped is not None:
            if not scoped and not unchecked:
                return {
                    "decision": "allow",
                    "reason": "No modified Python/frontend/Go source files; stop checks skipped.",
                }
            check_functions = scoped

    if rechecked:
        # The re-runs have used time, and may have answered for the frontend.
        if type_check is not None and (type_check[0] or unchecked):
            check_functions = [
                fn for fn in check_functions if fn is not check_frontend_subsystem
            ]
        check_functions = [partial(fn, not_after=deadline) for fn in check_functions]

    # 3. Parallel evaluation of selected subsystems
    failures: list[str] = []

    with concurrent.futures.ThreadPoolExecutor(
        max_workers=max(1, len(check_functions))
    ) as executor:
        future_to_fn = {executor.submit(fn, repo_root): fn for fn in check_functions}
        for future in concurrent.futures.as_completed(future_to_fn):
            ok, err_msg = future.result()
            if not ok and err_msg:
                if err_msg.startswith(NOT_CHECKED_PREFIX):
                    unchecked.append(err_msg)
                else:
                    failures.append(err_msg)

    if failures:
        return _blocked("\n\n".join(failures), unchecked)
    if unchecked:
        return _not_checked_decision(
            payload if isinstance(payload, dict) else {}, unchecked
        )

    return {
        "decision": "allow",
        "reason": "All configured stop checks passed (Python Ruff, frontend TypeScript, and Go vet for every workspace module).",
    }
