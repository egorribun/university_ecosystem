"""The client-IP acceptance workflow reports failure counters before teardown."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/owned-client-ip-acceptance.yml"
MODULE = ROOT / "scripts/owned_client_ip_failure_evidence.py"

_PROBE = "Run the owned client-IP probe"
_WINDOW = "Record the probe window start"
_REPORT = "Report probe failure counters"
_STOP = "Stop owned containers"


def _document() -> dict[str, Any]:
    return yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))


def _steps() -> list[dict[str, Any]]:
    return _document()["jobs"]["owned-client-ip"]["steps"]


def _names() -> list[str]:
    return [step["name"] for step in _steps()]


def _step(name: str) -> dict[str, Any]:
    return next(step for step in _steps() if step["name"] == name)


def test_the_report_runs_after_the_probe_and_before_teardown() -> None:
    names = _names()

    assert names.index(_PROBE) + 1 == names.index(_REPORT)
    assert names.index(_REPORT) + 1 == names.index(_STOP)


def test_the_report_runs_only_after_a_failed_probe_attempt() -> None:
    assert _step(_PROBE)["id"] == "probe"
    assert _step(_REPORT)["if"] == (
        "${{ failure() && steps.probe.outcome == 'failure' }}"
    )


def test_the_report_is_bounded_so_it_cannot_delay_the_teardown() -> None:
    assert _step(_REPORT)["timeout-minutes"] == 5
    assert _step(_REPORT)["timeout-minutes"] < _step(_PROBE)["timeout-minutes"]


def test_the_probe_window_starts_right_before_the_probe() -> None:
    names = _names()

    assert names.index(_WINDOW) + 1 == names.index(_PROBE)
    run = _step(_WINDOW)["run"]
    assert "date -u +%Y-%m-%dT%H:%M:%SZ" in run
    assert run.rstrip().endswith('>> "$GITHUB_ENV"')
    assert "if" not in _step(_WINDOW)


def test_the_report_only_calls_the_closed_module_with_the_window() -> None:
    step = _step(_REPORT)
    command = " ".join(str(step["run"]).split())

    assert command == (
        "uv run --frozen --no-sync python -m scripts.owned_client_ip_failure_evidence"
        ' --state-dir "$LIVE_STATE_DIR" --since "$PROBE_WINDOW_START"'
    )
    assert set(step) == {"name", "if", "timeout-minutes", "run"}
    assert MODULE.is_file()


def test_the_report_adds_no_privilege_secret_or_tolerance() -> None:
    document = _document()
    text = WORKFLOW.read_text(encoding="utf-8")

    assert document["permissions"] == {"contents": "read"}
    assert document["jobs"]["owned-client-ip"]["permissions"] == {"contents": "read"}
    assert "secrets." not in text
    assert "GITHUB_TOKEN" not in text
    assert all("continue-on-error" not in step for step in _steps())
    assert "docker logs" not in text


def test_teardown_still_always_runs_and_the_probe_keeps_its_budget() -> None:
    assert (
        _step(_STOP)["if"]
        == "${{ always() && steps.start-stand.outcome != 'skipped' }}"
    )
    assert _step(_PROBE)["timeout-minutes"] == 10


def test_the_pull_request_trigger_covers_the_new_module() -> None:
    paths = _document()[True]["pull_request"]["paths"]

    assert "scripts/owned_client_ip_*.py" in paths
    assert re.fullmatch(
        r"scripts/owned_client_ip_[a-z_]+\.py", MODULE.relative_to(ROOT).as_posix()
    )


@pytest.mark.parametrize("name", [_WINDOW, _REPORT])
def test_the_new_steps_run_through_the_workflow_shell(name: str) -> None:
    assert "shell" not in _step(name)
    assert _document()["jobs"]["owned-client-ip"]["defaults"]["run"]["shell"] == "bash"
