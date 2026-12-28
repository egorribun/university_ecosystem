"""Run one type check in the shared slot, for .husky/pre-push and the mypy hook.

    python .agents/hooks/run_in_type_check_slot.py -- <command> [argument ...]

The Antigravity hooks and this command share one slot, so a push or a commit
never starts a compiler beside another one. It waits up to ten minutes for the
slot and for free memory and then ends with an error: a type check is never left
out in silence. A GitHub runner has the machine to itself, so the command runs
directly there.
"""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path
from typing import IO

current_dir = Path(__file__).resolve().parent
if str(current_dir) not in sys.path:
    sys.path.insert(0, str(current_dir))

try:
    from .common import TypeCheckNotStarted, run_process, type_check_slot
except (ImportError, ValueError):
    from common import TypeCheckNotStarted, run_process, type_check_slot

WAIT_SECONDS = 600


def _say(message: str) -> None:
    sys.stderr.write(f"[type check slot] {message}\n")
    sys.stderr.flush()


def _run(command: list[str], slot: IO[bytes] | None) -> int:
    code, _, error = run_process(command, timeout=None, slot=slot, capture=False)
    if error:
        _say(error)
    return code


def main(arguments: list[str]) -> int:
    """Run the command after ``--`` and return its exit code."""
    command = arguments[1:] if arguments[:1] == ["--"] else arguments
    if not command:
        _say("No command was given, so nothing was checked.")
        return 2
    # npm is npm.cmd on Windows, which only a search of PATH finds.
    command = [shutil.which(command[0]) or command[0], *command[1:]]
    if os.environ.get("GITHUB_ACTIONS") == "true":
        return _run(command, None)

    def announce(reason: str) -> None:
        _say(
            f"Waiting up to {WAIT_SECONDS // 60} minutes for the type check: {reason}."
        )

    try:
        with type_check_slot(WAIT_SECONDS, on_wait=announce) as slot:
            return _run(command, slot)
    except TypeCheckNotStarted as exc:
        _say(
            f"The type check did NOT run: {exc}. This says nothing about the code. "
            "Commit or push again when the other check has ended or memory is free."
        )
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
