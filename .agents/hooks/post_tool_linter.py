"""PostToolUse automated linter and in-place formatter.

Executes language-specific linters and formatters immediately after file edits:
- Python (.py): uv run ruff check --fix & uv run ruff format
- TypeScript (.ts/.tsx): npx tsc --noEmit in frontend/, one at a time on the
  computer; postponed to the stop gate when busy or short of memory
- Go (.go): gofmt -w & go vet in services/

Returns an empty dict `{}` on stdout per Antigravity contract. Only a postponed
type check adds `overwriteResult`: the tool's own output and a note that nothing
was checked.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path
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
        get_field,
        get_gate_state_path,
        load_gate_state,
        run_process,
        type_check_slot,
    )
except (ImportError, ValueError):
    from common import (
        TypeCheckNotStarted,
        find_executable,
        find_repo_root,
        gate_state_lock,
        get_field,
        get_gate_state_path,
        load_gate_state,
        run_process,
        type_check_slot,
    )

GATE_STATE_HISTORY_LIMIT = 50
# How the recorded output of a type check that reported nothing begins. The stop
# gate tells these apart from the errors of a compiler that did run.
TYPE_CHECK_POSTPONED_PREFIX = "TypeScript check postponed after this edit:"
TYPE_CHECK_TIMED_OUT_PREFIX = "TypeScript check timed out in PostToolUse;"
# A recorded type check entry whose output starts like this reports no errors.
TYPE_CHECK_NOT_RUN_PREFIXES = (TYPE_CHECK_POSTPONED_PREFIX, TYPE_CHECK_TIMED_OUT_PREFIX)
GATE_STATE_INITIALIZED_MARKER_CONTENT = b"hook-gate-state-initialized-v1\n"


def _gate_state_initialization_marker_path(state_path: Path) -> Path:
    """Return the local first-initialization witness paired with gate state."""
    return state_path.with_name(f".{state_path.name}.initialized")


def has_gate_state_initialization_marker(state_path: Path) -> bool:
    """Return whether a valid initialization witness exists; reject corruption."""
    marker_path = _gate_state_initialization_marker_path(state_path)
    try:
        marker_contents = marker_path.read_bytes()
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise RuntimeError(
            "Could not read hook gate state initialization witness."
        ) from exc
    if marker_contents != GATE_STATE_INITIALIZED_MARKER_CONTENT:
        raise RuntimeError("Malformed hook gate state initialization witness.")
    return True


def _write_gate_state_initialization_marker_atomically(state_path: Path) -> None:
    """Write the witness atomically while protecting only against state loss.

    The protection applies when the state file is lost while this witness remains
    readable. Removing or replacing both files is outside the guarantee. The file
    is synced before replacement, but its parent directory is not, so power-loss
    durability is not promised on Windows or other platforms.
    """
    marker_path = _gate_state_initialization_marker_path(state_path)
    temporary_path: Path | None = None
    try:
        descriptor, temporary_name = tempfile.mkstemp(
            prefix=f".{state_path.name}.initialized.",
            suffix=".tmp",
            dir=state_path.parent,
        )
        temporary_path = Path(temporary_name)
        with os.fdopen(descriptor, "wb") as marker_file:
            marker_file.write(GATE_STATE_INITIALIZED_MARKER_CONTENT)
            marker_file.flush()
            os.fsync(marker_file.fileno())
        os.replace(temporary_path, marker_path)
        temporary_path = None
    except (OSError, TypeError, ValueError) as exc:
        raise RuntimeError(
            "Could not persist hook gate state initialization witness."
        ) from exc
    finally:
        if temporary_path is not None:
            try:
                temporary_path.unlink(missing_ok=True)
            except OSError:
                pass


def ensure_gate_state_initialization_marker(state_path: Path) -> None:
    """Mark a readable existing state as initialized while its lock is held."""
    if not has_gate_state_initialization_marker(state_path):
        _write_gate_state_initialization_marker_atomically(state_path)


def _write_gate_state_atomically(state_path: Path, state: dict[str, Any]) -> None:
    """Write a complete JSON snapshot and replace the old file atomically."""
    temporary_path: Path | None = None
    try:
        descriptor, temporary_name = tempfile.mkstemp(
            prefix=f".{state_path.name}.", suffix=".tmp", dir=state_path.parent
        )
        temporary_path = Path(temporary_name)
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as state_file:
            json.dump(state, state_file, ensure_ascii=False, indent=2)
            state_file.write("\n")
            state_file.flush()
            os.fsync(state_file.fileno())
        os.replace(temporary_path, state_path)
        temporary_path = None
    except (OSError, TypeError, ValueError) as exc:
        raise RuntimeError("Could not persist hook gate state.") from exc
    finally:
        if temporary_path is not None:
            try:
                temporary_path.unlink(missing_ok=True)
            except OSError:
                pass


def _append_result(state: dict[str, Any], result: dict[str, Any]) -> None:
    """Make one check result the newest one of the in-memory gate state."""
    state["history"] = [*state["history"], result][-GATE_STATE_HISTORY_LIMIT:]
    state["latest_by_file"][result["file"]] = result
    state["last_status"] = result


def record_cleared_failures(
    state_path: Path,
    seen_history: list[dict[str, Any]],
    cleared: list[dict[str, Any]],
) -> None:
    """Record the passing re-runs of failed checks in one locked write.

    Nothing is written when any check was recorded since ``seen_history`` was
    read: that newer result may belong to an edit which the re-run never saw.
    """
    with gate_state_lock(state_path):
        state = load_gate_state(state_path, acquire_lock=False, require_existing=True)
        if state["history"] != seen_history:
            return
        for result in cleared:
            _append_result(state, result)
        _write_gate_state_atomically(state_path, state)


def reports_type_errors(entry: dict[str, Any] | None) -> bool:
    """Return whether this entry holds errors that a type check run reported."""
    return (
        entry is not None
        and entry["linter"] == "tsc"
        and not entry["passed"]
        and not entry["output"].startswith(TYPE_CHECK_NOT_RUN_PREFIXES)
    )


def _entries_of(history: list[dict[str, Any]], file_path: str) -> list[dict[str, Any]]:
    """Return the recorded results of one file, oldest first."""
    return [entry for entry in history if entry["file"] == file_path]


def update_gate_state(
    file_path: str,
    linter: str,
    passed: bool,
    output: str,
    *,
    seen_history: list[dict[str, Any]] | None = None,
) -> None:
    """Record linter and syntax audit results to persistent gate state.

    A pass never replaces a failure of the same file that was recorded after
    ``seen_history`` was read: that edit came too late for this run. What was
    recorded for other files meanwhile does not hold the pass back. A type check
    that did not run never replaces the errors of one that did.
    """
    state_path = get_gate_state_path()
    try:
        with gate_state_lock(state_path):
            marker_exists = has_gate_state_initialization_marker(state_path)
            try:
                state_path.stat()
                state_exists = True
            except FileNotFoundError:
                state_exists = False
            except OSError as exc:
                raise RuntimeError("Could not inspect hook gate state.") from exc
            if marker_exists and not state_exists:
                raise RuntimeError(
                    "Hook gate state is missing after initialization; refusing to "
                    "reinitialize and discard prior quality results."
                )

            state = load_gate_state(
                state_path,
                acquire_lock=False,
                require_existing=state_exists,
            )
            latest = state["latest_by_file"].get(file_path)
            if (
                passed
                and seen_history is not None
                and _entries_of(state["history"], file_path)
                != _entries_of(seen_history, file_path)
                and latest is not None
                and not latest["passed"]
            ):
                return
            result = {
                "file": file_path,
                "linter": linter,
                "passed": passed,
                "output": output.strip()[:1000],
            }
            if reports_type_errors(latest) and result["output"].startswith(
                TYPE_CHECK_NOT_RUN_PREFIXES
            ):
                result = latest
            _append_result(state, result)
            if not marker_exists:
                _write_gate_state_initialization_marker_atomically(state_path)
            _write_gate_state_atomically(state_path, state)
    except RuntimeError:
        raise
    except OSError as exc:
        raise RuntimeError("Could not update hook gate state.") from exc


def format_and_lint_python(file_path: Path, repo_root: Path) -> tuple[bool, str]:
    """Run Ruff auto-fix, format, and syntax compilation on Python file."""
    diagnostics: list[str] = []
    all_passed = True

    # 1. Syntax check via py_compile
    code, stdout, stderr = run_process(
        [sys.executable, "-m", "py_compile", str(file_path)],
        cwd=repo_root,
        timeout=10,
    )
    if code != 0:
        diagnostics.append(f"Python syntax error: {stderr.strip() or stdout.strip()}")
        all_passed = False

    # 2. Ruff check --fix
    ruff_cmd = ["uv", "run", "ruff"] if find_executable("uv") else ["ruff"]
    check_code, check_out, check_err = run_process(
        [*ruff_cmd, "check", "--fix", str(file_path)],
        cwd=repo_root,
        timeout=15,
    )
    if check_code != 0:
        diagnostics.append(
            f"Ruff check issues: {check_out.strip() or check_err.strip()}"
        )
        all_passed = False

    # 3. Ruff format
    fmt_code, fmt_out, fmt_err = run_process(
        [*ruff_cmd, "format", str(file_path)],
        cwd=repo_root,
        timeout=15,
    )
    if fmt_code != 0:
        diagnostics.append(f"Ruff format issues: {fmt_out.strip() or fmt_err.strip()}")
        all_passed = False

    output = "\n".join(diagnostics)
    return all_passed, output


def check_typescript(file_path: Path, repo_root: Path) -> tuple[bool, str]:
    """Run TypeScript compiler check inside frontend/."""
    frontend_dir = repo_root / "frontend"
    if not frontend_dir.exists():
        return True, "No frontend directory found."

    node_tsc = frontend_dir / "node_modules" / "typescript" / "bin" / "tsc"
    if node_tsc.exists() and find_executable("node"):
        cmd = ["node", "node_modules/typescript/bin/tsc", "--noEmit", "--skipLibCheck"]
    else:
        npx_bin = "npx.cmd" if os.name == "nt" else "npx"
        cmd = [npx_bin, "tsc", "--noEmit", "--skipLibCheck"]

    try:
        # No waiting after an edit: a postponed check is recorded as not passing,
        # and the stop gate runs it.
        with type_check_slot() as slot:
            code, stdout, stderr = run_process(
                cmd, cwd=frontend_dir, timeout=90, slot=slot
            )
    except TypeCheckNotStarted as exc:
        return False, f"{TYPE_CHECK_POSTPONED_PREFIX} {exc}. It has not run."
    if code == -1:
        return (
            False,
            f"{TYPE_CHECK_TIMED_OUT_PREFIX} quality status is unresolved.",
        )
    passed = code == 0
    output = stdout.strip() if stdout else stderr.strip()
    return passed, output


def format_and_check_go(file_path: Path, repo_root: Path) -> tuple[bool, str]:
    """Run gofmt -w and go vet on Go file."""
    diagnostics: list[str] = []
    all_passed = True

    # 1. gofmt -w
    fmt_code, fmt_out, fmt_err = run_process(
        ["gofmt", "-w", str(file_path)],
        cwd=repo_root,
        timeout=10,
    )
    if fmt_code != 0:
        diagnostics.append(f"gofmt failed: {fmt_err.strip() or fmt_out.strip()}")
        all_passed = False

    # 2. go vet in file's package dir
    pkg_dir = file_path.parent
    vet_code, vet_out, vet_err = run_process(
        ["go", "vet", "."],
        cwd=pkg_dir,
        timeout=90,
    )
    if vet_code != 0:
        diagnostics.append(f"go vet failed: {vet_err.strip() or vet_out.strip()}")
        all_passed = False

    output = "\n".join(diagnostics)
    return all_passed, output


def evaluate_post_tool(payload: dict[str, Any]) -> dict[str, Any]:
    """Main evaluation entry point for PostToolUse events."""
    tool_call = get_field(payload, "toolCall", "tool_call", default={})
    if not isinstance(tool_call, dict):
        return {}

    args = get_field(tool_call, "args", "arguments", default={})
    if not isinstance(args, dict):
        args = {}

    target_file = get_field(
        args, "Path", "TargetFile", "target_file", "path", "file", default=""
    )
    if not target_file:
        return {}

    repo_root = find_repo_root()
    try:
        repo_root = repo_root.resolve()
        target_path = Path(target_file)
        if not target_path.is_absolute():
            target_path = repo_root / target_path
        target_path = target_path.resolve()
        target_path.relative_to(repo_root)
    except (ValueError, OSError):
        try:
            gemini_root = (Path.home() / ".gemini").resolve()
            target_path.relative_to(gemini_root)
            return {}
        except (ValueError, OSError):
            pass
        return {
            "decision": "deny",
            "reason": "Post-tool formatting is restricted to files inside the repository.",
        }

    if not target_path.exists():
        return {}

    suffix = target_path.suffix.lower()

    if suffix == ".py":
        passed, output = format_and_lint_python(target_path, repo_root)
        update_gate_state(str(target_path), "ruff/py_compile", passed, output)
    elif suffix in (".ts", ".tsx", ".js", ".jsx"):
        seen_history = load_gate_state(get_gate_state_path())["history"]
        passed, output = check_typescript(target_path, repo_root)
        update_gate_state(
            str(target_path), "tsc", passed, output, seen_history=seen_history
        )
        result = payload.get("result")
        if output.startswith(TYPE_CHECK_POSTPONED_PREFIX) and isinstance(result, str):
            # Antigravity shows this instead of the tool's output, so the agent
            # learns at the edit that nothing was checked.
            note = (
                f"NOT CHECKED: {output} This says nothing about the code. The stop "
                "gate runs the check later; do not change code to get past this."
            )
            return {"overwriteResult": f"{result}\n\n{note}"}
    elif suffix == ".go":
        passed, output = format_and_check_go(target_path, repo_root)
        update_gate_state(str(target_path), "gofmt/govet", passed, output)

    return {}
