"""Common utilities and Protojson stdio handlers for Antigravity lifecycle hooks.

Standard-library-only implementation (OS-agnostic: Windows, Linux, macOS).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import IO, Any


def find_repo_root(start_path: Path | None = None) -> Path:
    """Traverse upwards to find the repository root directory."""
    if start_path is None:
        start_path = Path(__file__).resolve().parent

    current = start_path.resolve()
    for parent in [current, *current.parents]:
        if (parent / ".git").exists() or (parent / "pyproject.toml").exists():
            return parent
        if (parent / ".agents" / "hooks.json").exists():
            return parent

    # Fallback to current working directory
    return Path.cwd().resolve()


def get_gate_state_path() -> Path:
    """Return the shared lifecycle-hook state file path."""
    return Path(__file__).resolve().parent / ".gate_state.json"


GATE_STATE_LOCK_TIMEOUT_SECONDS = 5.0
GATE_STATE_LOCK_POLL_SECONDS = 0.05


def _try_lock(lock_file: Any) -> bool:
    """Lock an open file without waiting; False while another handle holds it.

    The operating system drops the lock when the owning process ends in any way,
    so a lock file that is left behind blocks nobody.
    """
    try:
        if os.name == "nt":
            import msvcrt

            lock_file.seek(0)
            msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


def _unlock(lock_file: Any) -> None:
    """Release a lock taken by _try_lock."""
    if os.name == "nt":
        import msvcrt

        lock_file.seek(0)
        msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


@contextmanager
def gate_state_lock(state_path: Path) -> Iterator[None]:
    """Acquire the cross-process lock shared by gate-state readers and writers."""
    lock_path = state_path.with_name(f"{state_path.name}.lock")
    try:
        lock_file = lock_path.open("a+b")
    except OSError as exc:
        raise RuntimeError("Could not open the hook gate state lock.") from exc

    with lock_file:
        lock_file.seek(0, os.SEEK_END)
        if lock_file.tell() == 0:
            lock_file.write(b"\0")
            lock_file.flush()

        deadline = time.monotonic() + GATE_STATE_LOCK_TIMEOUT_SECONDS
        while not _try_lock(lock_file):
            if time.monotonic() >= deadline:
                raise RuntimeError("Timed out acquiring the hook gate state lock.")
            time.sleep(GATE_STATE_LOCK_POLL_SECONDS)
        try:
            yield
        finally:
            _unlock(lock_file)


# A type check takes a lot of memory. Several agents that each started one after
# their edits took the developer's computer to 99 %, so only one runs at a time,
# and it starts only while this share of the memory or less is used.
TYPE_CHECK_MAX_USED_MEMORY_PERCENT = 72
TYPE_CHECK_SLOT_POLL_SECONDS = 0.5


class TypeCheckNotStarted(RuntimeError):
    """The type check did not run: the slot is taken or memory is short."""


def get_type_check_slot_path() -> Path:
    """Return the lock file shared by every clone and worktree of one user."""
    return Path.home() / ".cache" / "university-ecosystem" / "type-check.lock"


def _windows_used_memory_percent() -> float:
    import ctypes

    class MemoryStatus(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [
            (f"bytes_{index}", ctypes.c_ulonglong) for index in range(7)
        ]

    status = MemoryStatus()
    status.length = ctypes.sizeof(status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        raise OSError("GlobalMemoryStatusEx failed")
    return float(status.load)


def _linux_used_memory_percent(meminfo: str) -> float:
    values = dict(re.findall(r"^(\w+):\s+(\d+)", meminfo, re.MULTILINE))
    return 100 * (1 - int(values["MemAvailable"]) / int(values["MemTotal"]))


def _macos_used_memory_percent(vm_stat: str, total_bytes: int) -> float:
    page_size = int(re.findall(r"page size of (\d+) bytes", vm_stat)[0])
    pages = dict(re.findall(r"^Pages (\w+):\s+(\d+)\.", vm_stat, re.MULTILINE))
    available = (int(pages["free"]) + int(pages["inactive"])) * page_size
    return 100 * (1 - available / total_bytes)


def used_memory_percent() -> float | None:
    """Return the share of physical memory in use, or None when it is unknown.

    Never raises: a system whose memory cannot be read must not break the hook.
    """
    try:
        if os.name == "nt":
            return _windows_used_memory_percent()
        if sys.platform == "darwin":
            _, vm_stat, _ = run_process(["vm_stat"], timeout=5)
            total = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
            return _macos_used_memory_percent(vm_stat, total)
        meminfo = Path("/proc/meminfo").read_text(encoding="utf-8")
        return _linux_used_memory_percent(meminfo)
    except Exception:
        return None


@contextmanager
def type_check_slot(
    wait_seconds: float = 0.0, *, on_wait: Callable[[str], None] | None = None
) -> Iterator[IO[bytes]]:
    """Hold the user's one type check slot while enough memory is free.

    Waits at most ``wait_seconds`` for both and then raises TypeCheckNotStarted;
    ``on_wait`` hears once why a wait begins. Unknown memory does not block: the
    slot still allows only one check. Give the yielded file to ``run_process``,
    so that the slot stays taken as long as the compiler really runs.
    """
    deadline = time.monotonic() + wait_seconds
    try:
        path = get_type_check_slot_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        lock_file = path.open("a+b")
    except (OSError, RuntimeError) as exc:
        raise TypeCheckNotStarted(f"the slot file cannot be opened: {exc}") from exc

    with lock_file:
        while True:
            if _try_lock(lock_file):
                used = used_memory_percent()
                if used is None or used <= TYPE_CHECK_MAX_USED_MEMORY_PERCENT:
                    break
                _unlock(lock_file)
                reason = (
                    f"memory is short ({used:.0f} % in use, a type check starts "
                    f"only up to {TYPE_CHECK_MAX_USED_MEMORY_PERCENT} %)"
                )
            else:
                reason = "another type check is running on this computer"
            if time.monotonic() >= deadline:
                raise TypeCheckNotStarted(reason)
            if on_wait is not None:
                on_wait(reason)
                on_wait = None
            time.sleep(TYPE_CHECK_SLOT_POLL_SECONDS)
        try:
            yield lock_file
        finally:
            _unlock(lock_file)


def _slot_popen_options(slot: IO[bytes] | None) -> dict[str, Any]:
    """Hand the slot down to the compiler, where a lock can be shared that way.

    On Linux and macOS the lock belongs to the open file, so it stays taken until
    the compiler has ended too, even when the hook that started it was killed. A
    Windows lock belongs to one process: see ``end_children_with_this_process``.
    """
    if slot is None or os.name == "nt":
        return {}
    return {"pass_fds": (slot.fileno(),)}


# The job of this process on Windows. Never closed by hand: it closes with the
# process, and Windows then ends every child that is still running.
_own_job: int | None = None


def end_children_with_this_process() -> None:
    """On Windows, let no child of this process outlive it, however it ends.

    This process joins a job that Windows empties when its handle closes, so a
    killed hook takes its compiler along. Children are born into the job, so
    none can start a child of its own before it is tied. Elsewhere the compiler
    keeps the slot instead, see ``_slot_popen_options``.
    """
    global _own_job
    if os.name != "nt" or _own_job is not None:
        return

    import ctypes
    from ctypes import wintypes

    class BasicLimits(ctypes.Structure):
        _fields_ = [
            ("process_user_time", ctypes.c_int64),
            ("job_user_time", ctypes.c_int64),
            ("limit_flags", wintypes.DWORD),
            ("minimum_working_set", ctypes.c_size_t),
            ("maximum_working_set", ctypes.c_size_t),
            ("active_process_limit", wintypes.DWORD),
            ("affinity", ctypes.c_size_t),
            ("priority_class", wintypes.DWORD),
            ("scheduling_class", wintypes.DWORD),
        ]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("basic", BasicLimits),
            ("io_counters", ctypes.c_uint64 * 6),
            ("process_memory", ctypes.c_size_t),
            ("job_memory", ctypes.c_size_t),
            ("peak_process_memory", ctypes.c_size_t),
            ("peak_job_memory", ctypes.c_size_t),
        ]

    kill_on_job_close = 0x2000
    extended_limit_information = 9

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle = wintypes.HANDLE
    kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel32.CreateJobObjectW.restype = handle
    kernel32.SetInformationJobObject.argtypes = [
        handle,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    kernel32.GetCurrentProcess.restype = handle
    kernel32.AssignProcessToJobObject.argtypes = [handle, handle]
    kernel32.CloseHandle.argtypes = [handle]

    limits = ExtendedLimits()
    limits.basic.limit_flags = kill_on_job_close
    job = kernel32.CreateJobObjectW(None, None)
    if job and (
        kernel32.SetInformationJobObject(
            job,
            extended_limit_information,
            ctypes.byref(limits),
            ctypes.sizeof(limits),
        )
        and kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess())
    ):
        _own_job = job
        return
    if job:
        kernel32.CloseHandle(job)
    sys.stderr.write(
        "[hooks.common] A killed hook would leave this type check running.\n"
    )


def _validate_gate_state_entry(entry: Any) -> dict[str, Any]:
    """Validate one persisted check result without discarding malformed state."""
    if not isinstance(entry, dict):
        raise RuntimeError("Malformed hook gate state entry.")
    if (
        not isinstance(entry.get("file"), str)
        or not entry["file"]
        or not isinstance(entry.get("linter"), str)
        or not entry["linter"].strip()
        or not isinstance(entry.get("passed"), bool)
        or not isinstance(entry.get("output"), str)
    ):
        raise RuntimeError("Malformed hook gate state entry.")
    return {
        "file": entry["file"],
        "linter": entry["linter"],
        "passed": entry["passed"],
        "output": entry["output"],
    }


def _unique_json_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Reject ambiguous duplicate keys in JSON objects."""
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate key in JSON object.")
        result[key] = value
    return result


def load_gate_state(
    state_path: Path,
    *,
    acquire_lock: bool = True,
    require_existing: bool = False,
) -> dict[str, Any]:
    """Load shared hook state, validating and migrating its legacy shape.

    The one historical empty-success sentinel is treated as an empty state.
    All other malformed or inconsistent data raises so callers fail closed.
    Set ``require_existing`` when absence must be distinguished from bootstrap.
    """
    if acquire_lock:
        with gate_state_lock(state_path):
            return load_gate_state(
                state_path,
                acquire_lock=False,
                require_existing=require_existing,
            )

    try:
        with state_path.open(encoding="utf-8") as state_file:
            loaded = json.load(state_file, object_pairs_hook=_unique_json_object)
    except FileNotFoundError:
        if require_existing:
            raise
        return {"history": [], "latest_by_file": {}}
    except (OSError, ValueError) as exc:
        raise RuntimeError("Could not read valid hook gate state.") from exc

    if (
        isinstance(loaded, dict)
        and set(loaded) == {"history", "last_status"}
        and loaded["history"] == []
        and isinstance(loaded["last_status"], dict)
        and set(loaded["last_status"]) == {"passed"}
        and loaded["last_status"]["passed"] is True
    ):
        return {"history": [], "latest_by_file": {}}
    if (
        isinstance(loaded, dict)
        and set(loaded) == {"history", "latest_by_file"}
        and loaded["history"] == []
        and loaded["latest_by_file"] == {}
    ):
        return {"history": [], "latest_by_file": {}}
    if not isinstance(loaded, dict) or not isinstance(loaded.get("history"), list):
        raise RuntimeError("Malformed hook gate state.")

    history = [_validate_gate_state_entry(entry) for entry in loaded["history"]]
    raw_last_status = loaded.get("last_status")
    last_status = (
        _validate_gate_state_entry(raw_last_status)
        if raw_last_status is not None
        else None
    )
    if history and last_status is not None and history[-1] != last_status:
        raise RuntimeError("Inconsistent latest hook gate state entry.")
    if last_status is None and history:
        last_status = history[-1]

    if "latest_by_file" not in loaded:
        latest_by_file = {entry["file"]: entry for entry in history}
        if last_status is not None:
            latest_by_file[last_status["file"]] = last_status
    else:
        raw_latest = loaded["latest_by_file"]
        if not isinstance(raw_latest, dict):
            raise RuntimeError("Malformed latest-by-file hook gate state.")
        latest_by_file = {}
        for file_name, raw_entry in raw_latest.items():
            entry = _validate_gate_state_entry(raw_entry)
            if not isinstance(file_name, str) or file_name != entry["file"]:
                raise RuntimeError("Mismatched latest-by-file hook gate state.")
            latest_by_file[file_name] = entry

        latest_in_history: dict[str, dict[str, Any]] = {}
        for entry in history:
            latest_in_history[entry["file"]] = entry
        if any(
            latest_by_file.get(name) != entry
            for name, entry in latest_in_history.items()
        ):
            raise RuntimeError("Inconsistent latest-by-file hook gate state.")
        if (
            last_status is not None
            and latest_by_file.get(last_status["file"]) != last_status
        ):
            raise RuntimeError("Inconsistent latest hook gate state entry.")
        if (history or latest_by_file) and last_status is None:
            raise RuntimeError("Missing latest hook gate state entry.")

    state = {"history": history, "latest_by_file": latest_by_file}
    if not history and not latest_by_file and last_status is None:
        raise RuntimeError("Empty persisted hook gate state.")
    if last_status is not None:
        state["last_status"] = last_status
    return state


def read_json_stdin() -> dict[str, Any]:
    """Read and parse camelCase JSON payload from sys.stdin."""
    try:
        if sys.stdin and sys.stdin.isatty():
            return {"__hook_parse_error__": "Hook input is empty."}
        raw = sys.stdin.read()
        if not raw or not raw.strip():
            return {"__hook_parse_error__": "Hook input is empty."}
        payload = json.loads(raw, object_pairs_hook=_unique_json_object)
        if not isinstance(payload, dict):
            return {"__hook_parse_error__": "Hook input must be a JSON object."}
        return payload
    except Exception as exc:
        sys.stderr.write(f"[hooks.common] Failed to parse stdin JSON: {exc}\n")
        return {"__hook_parse_error__": str(exc)}


def write_json_stdout(data: dict[str, Any]) -> None:
    """Serialize and write camelCase JSON payload to sys.stdout."""
    output = json.dumps(data, ensure_ascii=False, indent=2)
    sys.stdout.write(output)
    sys.stdout.write("\n")
    sys.stdout.flush()


def get_field(data: dict[str, Any], *keys: str, default: Any = None) -> Any:
    """Retrieve the first matching key from dictionary (supports camelCase and snake_case)."""
    for key in keys:
        if key in data:
            return data[key]
    return default


def run_process(
    cmd: list[str],
    cwd: Path | str | None = None,
    timeout: int | None = 30,
    env: dict[str, str] | None = None,
    *,
    slot: IO[bytes] | None = None,
    capture: bool = True,
) -> tuple[int, str, str]:
    """Execute a subprocess command with timeout and captured output.

    ``slot`` is the held type check slot of a compiler run. Without ``capture``
    the command writes to the terminal of the caller.
    """
    process_env = os.environ.copy()
    if env:
        process_env.update(env)

    proc: subprocess.Popen[str] | None = None
    try:
        if slot is not None:
            end_children_with_this_process()
        # Python 3.14 is required; these Python <3.6 compatibility findings do not apply.
        proc = subprocess.Popen(  # noqa: S603
            cmd,
            cwd=str(cwd) if cwd else None,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE if capture else None,
            stderr=subprocess.PIPE if capture else None,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=process_env,
            shell=False,
            start_new_session=os.name != "nt",
            **_slot_popen_options(slot),
        )
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
            return proc.returncode, stdout or "", stderr or ""
        except subprocess.TimeoutExpired:
            cleanup_ok, cleanup_detail = _cleanup_owned_process(proc)
            diagnostic = f"Command timed out after {timeout} seconds: {' '.join(cmd)}"
            if not cleanup_ok:
                diagnostic += " Process cleanup failed: " + cleanup_detail
            return -1, "", diagnostic
    except KeyboardInterrupt:
        if proc is not None:
            _cleanup_owned_process(proc)
        raise
    except Exception as exc:
        cleanup_detail = ""
        if proc is not None:
            cleanup_ok, detail = _cleanup_owned_process(proc)
            if not cleanup_ok:
                cleanup_detail = " Process cleanup failed: " + detail
        if proc is None and isinstance(exc, FileNotFoundError):
            return 127, "", f"Command not found: {cmd[0]} ({exc})"
        return 1, "", f"Execution error: {exc}{cleanup_detail}"


def _terminate_owned_process_tree(
    process: subprocess.Popen[str],
) -> tuple[bool, str]:
    """Terminate only the process tree created for this hook command."""
    errors: list[str] = []
    tree_termination_confirmed = False
    if os.name == "nt":
        if process.poll() is None:
            taskkill_path = shutil.which("taskkill.exe") or shutil.which("taskkill")
            if taskkill_path is None:
                errors.append(
                    "Windows process-tree termination command was unavailable."
                )
            else:
                try:
                    result = subprocess.run(  # noqa: S603 - fixed Windows process-tree command
                        [taskkill_path, "/PID", str(process.pid), "/T", "/F"],
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=5,
                        check=False,
                        shell=False,
                    )
                    if result.returncode != 0:
                        errors.append(
                            "Windows process-tree termination command failed."
                        )
                    else:
                        tree_termination_confirmed = True
                except subprocess.TimeoutExpired:
                    errors.append("Windows process-tree termination command timed out.")
                except OSError:
                    errors.append(
                        "Windows process-tree termination command was unavailable."
                    )
        else:
            errors.append("Owned process exited before its tree could be verified.")
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
            tree_termination_confirmed = True
        except ProcessLookupError:
            tree_termination_confirmed = True
        except OSError:
            errors.append("POSIX process-group termination failed.")

    if process.poll() is None and not tree_termination_confirmed:
        try:
            process.kill()
        except OSError:
            if process.poll() is None:
                errors.append("Direct owned-process termination failed.")

    return not errors, " ".join(errors)


def _cleanup_owned_process(process: subprocess.Popen[str]) -> tuple[bool, str]:
    """Terminate and reap an owned process after timeout or an unexpected error."""
    errors: list[str] = []
    try:
        tree_terminated, detail = _terminate_owned_process_tree(process)
        if not tree_terminated:
            errors.append(detail or "Could not confirm process-tree termination.")
    except Exception:
        tree_terminated = False
        errors.append("Owned process-tree termination could not be confirmed.")

    if not tree_terminated and process.poll() is None:
        try:
            process.kill()
        except OSError:
            if process.poll() is None:
                errors.append("Could not terminate the owned process.")

    try:
        process.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        errors.append("Timed out reaping the owned process.")
        if process.poll() is None:
            try:
                process.kill()
            except OSError:
                errors.append("Could not terminate the owned process.")
        try:
            process.wait(timeout=5)
        except Exception:
            errors.append("Could not reap the owned process.")
    except Exception:
        errors.append("Could not collect output while reaping the owned process.")
        if process.poll() is None:
            try:
                process.kill()
            except OSError:
                errors.append("Could not terminate the owned process.")
        try:
            process.wait(timeout=5)
        except Exception:
            errors.append("Could not reap the owned process.")
    finally:
        for name in ("stdout", "stderr"):
            stream = getattr(process, name)
            if stream is not None and not stream.closed:
                reader = getattr(process, f"{name}_thread", None)
                if reader is not None and reader.is_alive():
                    # Closing a buffered pipe while the Windows reader holds
                    # its lock can block forever when a descendant retains it.
                    errors.append("An owned output reader is still running.")
                    continue
                try:
                    stream.close()
                except Exception:
                    errors.append("Could not close an owned process output pipe.")

    return not errors, " ".join(errors)


def find_executable(name: str) -> str | None:
    """Find executable on system PATH."""
    return shutil.which(name)
