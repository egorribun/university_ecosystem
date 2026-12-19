"""Behavioural tests for the live chaos proof's port-forward watchdog.

The real supervisor functions are extracted from the proof script and run in Bash
with stand-in ``kubectl`` and ``curl`` functions: no cluster, socket or network.
"""

from __future__ import annotations

import asyncio
import os
import shutil
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/chaos/aud346_live_kind_proof.sh"
UNRESPONSIVE = "port-forward unresponsive; killing"
RESTARTED = "port-forward exited; restarting"

# MODE selects how the stand-in forwarder behaves:
#   wedged_first    the first kubectl never exits and never answers; later ones answer
#   intermittent    one probe in two times out; the forwarder always stays alive
#   double_timeout  probes time out twice, then answer once (28, 28, 0, 28, 28, 0 ...);
#                   the forwarder never exits by itself
#   refused         every kubectl exits at once and every probe is refused
# Probes use the real exit codes of curl: 28 is a timeout, 7 a refused connection.
PROGRAM = """set -euo pipefail
STATE='@STATE@'
MODE='@MODE@'
PORT=1
CONTEXT=context
TARGET_NAMESPACE=namespace
TARGET_SERVICE=service
: >"$STATE/calls"
: >"$STATE/probes"
sleep() { command sleep 0.02; }
kubectl() {
  echo started >>"$STATE/calls"
  if [[ "$MODE" != refused ]]; then
    while true; do command sleep 0.02; done
  fi
}
curl() {
  echo probe >>"$STATE/probes"
  case "$MODE" in
    wedged_first)
      [[ "$(wc -l <"$STATE/calls")" -eq 1 ]] && return 28
      return 0 ;;
    intermittent)
      (( $(wc -l <"$STATE/probes") % 2 )) && return 28
      return 0 ;;
    double_timeout)
      (( $(wc -l <"$STATE/probes") % 3 )) && return 28
      return 0 ;;
    refused) return 7 ;;
  esac
}
@FUNCTIONS@
supervise_port_forward >"$STATE/port-forward.log" 2>&1 &
supervisor=$!
for _ in $(seq 1 400); do
  command sleep 0.02
  [[ "$(wc -l <"$STATE/@WAIT_FILE@")" -ge @WAIT_LINES@ ]] && break
done
command sleep 0.5
kill "$supervisor"
wait "$supervisor" || true
"""


def _bash() -> str:
    if os.name == "nt":
        git = shutil.which("git")
        if git:
            git_bash = Path(git).resolve().parent.parent / "bin" / "bash.exe"
            if git_bash.is_file():
                return str(git_bash)
    bash = shutil.which("bash")
    assert bash is not None, "Bash is required to execute the proof supervisor"
    return bash


def _supervisor_functions() -> str:
    script = SCRIPT.read_text(encoding="utf-8")
    start = script.index("forwarder_is_silent() {")
    supervisor = script.index("supervise_port_forward() {", start)
    return script[start : script.index("\n}\n", supervisor) + 3]


def _run(tmp_path: Path, mode: str, wait_file: str, wait_lines: int) -> tuple[int, str]:
    program = (
        PROGRAM.replace("@STATE@", tmp_path.as_posix())
        .replace("@MODE@", mode)
        .replace("@FUNCTIONS@", _supervisor_functions())
        .replace("@WAIT_FILE@", wait_file)
        .replace("@WAIT_LINES@", str(wait_lines))
    )
    env = {
        key: os.environ[key]
        for key in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR")
        if key in os.environ
    }

    async def run() -> tuple[int, str]:
        process = await asyncio.create_subprocess_exec(
            _bash(),
            "--noprofile",
            "--norc",
            "-c",
            program,
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            _stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=60)
        except BaseException:
            if process.returncode is None:
                process.kill()
            await process.wait()
            raise
        return process.returncode or 0, stderr.decode("utf-8", errors="replace")

    returncode, stderr = asyncio.run(run())
    assert returncode == 0, stderr
    started = len((tmp_path / "calls").read_text(encoding="utf-8").splitlines())
    return started, (tmp_path / "port-forward.log").read_text(encoding="utf-8")


def test_a_forwarder_that_accepts_but_never_answers_is_replaced(
    tmp_path: Path,
) -> None:
    started, log = _run(tmp_path, "wedged_first", "calls", 2)
    # Bash also reports the killed child in the log; only the markers matter.
    markers = [line for line in log.splitlines() if line.startswith("port-forward ")]
    # The wedged kubectl never exits by itself. Only the watchdog ends it; the
    # replacement answers its probes, so it is left alone while the run goes on.
    assert markers == [UNRESPONSIVE, RESTARTED]
    assert started == 2


def test_a_single_timed_out_probe_does_not_replace_a_forwarder(
    tmp_path: Path,
) -> None:
    started, log = _run(tmp_path, "intermittent", "probes", 40)
    assert started == 1
    assert log == ""


def test_exactly_two_consecutive_timed_out_probes_replace_a_forwarder(
    tmp_path: Path,
) -> None:
    # Two timeouts then an answer is the longest run the stand-in forwarder
    # produces, so a watchdog that waits for three in a row never fires here.
    started, log = _run(tmp_path, "double_timeout", "calls", 2)
    assert UNRESPONSIVE in log
    assert started >= 2


def test_refused_connections_never_count_as_a_wedged_forwarder(
    tmp_path: Path,
) -> None:
    # kubectl exits on a refused in-pod connection, which the injected fault
    # causes by design: the supervisor restarts it and the watchdog stays quiet.
    started, log = _run(tmp_path, "refused", "calls", 10)
    assert started >= 10
    assert UNRESPONSIVE not in log
    assert RESTARTED in log


@pytest.mark.parametrize("marker", [UNRESPONSIVE, RESTARTED])
def test_log_markers_match_the_failure_diagnostic_counter(marker: str) -> None:
    helper = (ROOT / "scripts/chaos/failure_diagnostics.py").read_text(encoding="utf-8")
    assert f'b"{marker}"' in helper
    assert f'echo "{marker}"' in SCRIPT.read_text(encoding="utf-8")
