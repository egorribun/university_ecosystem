"""The nightly test-order lane is advisory, read-only and reproducible.

The lane runs the frontend Vitest suite in a shuffled order with one seed per
run. These tests pin its triggers, its permissions and action pins, the way the
seed is resolved and validated (by executing the real step body under bash), the
shard command, and the failure reporting that must not blame test order for a
setup failure.
"""

from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path
from typing import Any

import pytest
import yaml

pytest_plugins = ("pytester",)

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
LANE = WORKFLOWS / "nightly-test-order.yml"
PR_FRONTEND = WORKFLOWS / "reusable-frontend-tests.yml"
FRONTEND = ROOT / "frontend"
SEED_STEP = "Resolve and validate the seed"
SHARD_STEP = "Run the unit-test shard in shuffled order"
FAILURE_STEP = "Point at the failing order"
SETUP_FAILURE_STEP = "Report a setup failure"
ANNOUNCE_STEP = "Announce the shuffle seed"
COMMIT_SHA = "a" * 40


def _load(path: Path) -> dict[str, Any]:
    document: dict[str, Any] = yaml.safe_load(path.read_text(encoding="utf-8"))
    return document


def _triggers(workflow: dict[str, Any]) -> dict[str, Any]:
    # PyYAML reads the bare key `on` as the boolean True.
    triggers: dict[str, Any] = workflow[True] if True in workflow else workflow["on"]
    return triggers


def _jobs() -> dict[str, Any]:
    jobs: dict[str, Any] = _load(LANE)["jobs"]
    return jobs


def _step(job_id: str, name: str) -> dict[str, Any]:
    matches = [step for step in _jobs()[job_id]["steps"] if step.get("name") == name]
    assert len(matches) == 1, name
    return matches[0]


def _bash() -> str:
    windows_bash = Path("C:/Program Files/Git/bin/bash.exe")
    if os.name == "nt" and windows_bash.exists():
        return str(windows_bash)
    executable = shutil.which("bash")
    if not executable:
        pytest.fail("Bash is required to execute the seed step body")
    return executable


def test_only_a_schedule_and_a_repository_dispatch_start_the_lane() -> None:
    triggers = _triggers(_load(LANE))

    assert set(triggers) == {"schedule", "repository_dispatch"}
    assert triggers["schedule"] == [{"cron": "40 6 * * *"}]
    assert triggers["repository_dispatch"] == {"types": ["run-nightly-test-order"]}
    text = LANE.read_text(encoding="utf-8")
    assert "workflow_dispatch:" not in text
    assert "workflow_run" not in text
    assert "pull_request" not in text


def test_the_schedule_slot_is_not_shared_with_another_workflow() -> None:
    lane_cron = _triggers(_load(LANE))["schedule"][0]["cron"]
    shared: list[str] = []
    for path in sorted(WORKFLOWS.glob("*.yml")):
        if path == LANE:
            continue
        triggers = _triggers(_load(path))
        schedule = triggers.get("schedule") if isinstance(triggers, dict) else None
        if any(entry["cron"] == lane_cron for entry in schedule or []):
            shared.append(path.name)

    assert shared == []


def test_the_lane_is_read_only_and_uses_its_own_concurrency_queue() -> None:
    workflow = _load(LANE)
    jobs = workflow["jobs"]

    assert workflow["permissions"] == {}
    assert jobs["resolve-seed"]["permissions"] == {}
    assert jobs["shuffled-unit-tests"]["permissions"] == {"contents": "read"}
    assert workflow["concurrency"] == {
        "group": "nightly-test-order-${{ github.repository }}",
        "cancel-in-progress": False,
    }
    text = LANE.read_text(encoding="utf-8")
    assert "secrets." not in text
    assert "write" not in text
    for job in jobs.values():
        assert isinstance(job["timeout-minutes"], int)
        assert job["runs-on"] == "ubuntu-24.04"
    assert jobs["resolve-seed"]["if"] == (
        "${{ github.repository == 'egorribun/university_ecosystem' }}"
    )


def test_every_action_is_pinned_like_the_pr_unit_test_job() -> None:
    pr_steps = _load(PR_FRONTEND)["jobs"]["unit-tests-shard"]["steps"]
    pr_uses = {
        step["uses"].split("@")[0]: step["uses"] for step in pr_steps if "uses" in step
    }
    lane_steps = [
        step for job in _jobs().values() for step in job["steps"] if "uses" in step
    ]

    assert {step["uses"].split("@")[0] for step in lane_steps} == {
        "actions/checkout",
        "actions/setup-node",
    }
    for step in lane_steps:
        assert re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", step["uses"]), step["uses"]
        assert step["uses"] == pr_uses[step["uses"].split("@")[0]]
    checkout = next(s for s in lane_steps if s["uses"].startswith("actions/checkout@"))
    assert checkout["with"] == {"persist-credentials": False}
    setup_node = next(
        s for s in lane_steps if s["uses"].startswith("actions/setup-node@")
    )
    assert setup_node["with"] == {
        "node-version": "24",
        "cache": "npm",
        "cache-dependency-path": "frontend/package-lock.json",
    }


def test_the_shards_match_the_pr_unit_test_job_and_share_one_seed() -> None:
    pr_job = _load(PR_FRONTEND)["jobs"]["unit-tests-shard"]
    job = _jobs()["shuffled-unit-tests"]

    assert job["strategy"]["matrix"] == pr_job["strategy"]["matrix"]
    assert job["strategy"]["max-parallel"] == pr_job["strategy"]["max-parallel"]
    assert job["strategy"]["fail-fast"] is False
    assert job["timeout-minutes"] == pr_job["timeout-minutes"]
    assert job["needs"] == "resolve-seed"
    assert job["defaults"]["run"]["working-directory"] == "frontend"
    assert _jobs()["resolve-seed"]["outputs"] == {
        "seed": "${{ steps.seed.outputs.seed }}"
    }


def test_the_shard_command_shuffles_with_the_shared_seed_and_no_expression() -> None:
    step = _step("shuffled-unit-tests", SHARD_STEP)

    assert step["id"] == "shuffled-run"
    assert step["env"] == {
        "CI": "true",
        "SHARD_ID": "${{ matrix.shard }}",
        "SHUFFLE_SEED": "${{ needs.resolve-seed.outputs.seed }}",
    }
    assert "${{" not in step["run"]
    assert step["run"].split() == [
        "npm",
        "run",
        "test",
        "--",
        '--shard="${SHARD_ID}/4"',
        "--sequence.shuffle",
        '--sequence.seed="${SHUFFLE_SEED}"',
        "--maxWorkers=4",
    ]
    assert "--coverage" not in step["run"]


def test_untrusted_dispatch_input_never_reaches_a_script_body() -> None:
    for job in _jobs().values():
        for step in job["steps"]:
            assert "${{" not in step.get("run", ""), step.get("name")
    seed_step = _step("resolve-seed", SEED_STEP)
    assert seed_step["env"]["REQUESTED_SEED"] == (
        "${{ github.event.client_payload.seed }}"
    )
    expression_uses = [
        step["name"]
        for job in _jobs().values()
        for step in job["steps"]
        if "client_payload" in json.dumps(step)
    ]
    assert expression_uses == [SEED_STEP]


def test_the_committed_wasm_modules_are_verified_by_the_install_hook() -> None:
    """`npm ci` already runs the same validation, so no second step is needed."""
    package = json.loads((FRONTEND / "package.json").read_text(encoding="utf-8"))
    ensure = (FRONTEND / "scripts" / "ensure-wasm.mjs").read_text(encoding="utf-8")
    verify = (FRONTEND / "scripts" / "verify-wasm-artifacts.mjs").read_text(
        encoding="utf-8"
    )
    call = "validateWasmArtifacts({root}, {{ requireSourceProvenance: true }})"

    assert package["scripts"]["preinstall"] == "node scripts/ensure-wasm.mjs"
    assert call.format(root="pkgRoot") in ensure
    assert call.format(root="frontendRoot") in verify
    install = _step("shuffled-unit-tests", "Install dependencies")
    assert install["run"] == "npm ci --no-audit --no-fund"
    text = LANE.read_text(encoding="utf-8")
    assert "--ignore-scripts" not in text
    assert "verify-wasm-artifacts" not in text


def _run_seed_step(
    pytester: pytest.Pytester,
    monkeypatch: pytest.MonkeyPatch,
    *,
    requested: str,
    run_id: str = "35470088045",
) -> tuple[pytest.RunResult, str, str]:
    output = pytester.path / "github-output"
    summary = pytester.path / "github-summary"
    output.write_text("", encoding="utf-8")
    summary.write_text("", encoding="utf-8")
    for name in ("BASH_ENV", "ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("REQUESTED_SEED", requested)
    monkeypatch.setenv("RUN_ID", run_id)
    monkeypatch.setenv("COMMIT_SHA", COMMIT_SHA)
    monkeypatch.setenv("GITHUB_OUTPUT", str(output))
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))
    completed = pytester.run(
        _bash(),
        "--noprofile",
        "--norc",
        "-c",
        _step("resolve-seed", SEED_STEP)["run"],
        timeout=30,
    )
    return (
        completed,
        output.read_text(encoding="utf-8"),
        summary.read_text(encoding="utf-8"),
    )


@pytest.mark.parametrize("seed", ["1", "7310", "20261221", "999999999", "9999999999"])
def test_a_valid_requested_seed_is_used_verbatim(
    seed: str, pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    completed, output, summary = _run_seed_step(pytester, monkeypatch, requested=seed)

    assert completed.ret == 0, completed.stderr.lines
    assert output.replace("\r\n", "\n") == f"seed={seed}\n"
    assert f"::notice title=Test order seed::{seed} on commit {COMMIT_SHA}" in (
        completed.outlines
    )
    assert f"Shuffle seed: `{seed}`" in summary
    assert f"Commit: `{COMMIT_SHA}`" in summary
    assert "check it out before reproducing" in summary
    assert "Any rerun of this run replays the same seed" in summary


@pytest.mark.parametrize(
    "run_id", ["1", "999999998", "999999999", "35470088045", "99999999999999"]
)
def test_the_default_seed_comes_from_the_run_id_and_is_stable(
    run_id: str, pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    first, first_output, _ = _run_seed_step(
        pytester, monkeypatch, requested="", run_id=run_id
    )
    second, second_output, _ = _run_seed_step(
        pytester, monkeypatch, requested="", run_id=run_id
    )

    assert first.ret == 0, first.stderr.lines
    assert second.ret == 0, second.stderr.lines
    expected = (int(run_id) % 999999999) + 1
    assert first_output.replace("\r\n", "\n") == f"seed={expected}\n"
    assert second_output == first_output
    assert 1 <= expected <= 999999999


def test_different_runs_get_different_default_seeds(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    seeds = set()
    for run_id in ("35470088045", "35470088046", "35470088047"):
        completed, output, _ = _run_seed_step(
            pytester, monkeypatch, requested="", run_id=run_id
        )
        assert completed.ret == 0, completed.stderr.lines
        seeds.add(output)

    assert len(seeds) == 3


@pytest.mark.parametrize(
    "seed",
    [
        "0",
        "012",
        "-5",
        "+5",
        "1.5",
        "1e3",
        "0x10",
        " 7",
        "7 ",
        "12345678901",
        "abc",
        "7310\nseed=1",
        "1;touch pwned",
        "$(touch pwned)",
        "`touch pwned`",
        "1 && touch pwned",
        "${IFS}",
    ],
)
def test_an_invalid_requested_seed_is_rejected_without_running_it(
    seed: str, pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    completed, output, summary = _run_seed_step(pytester, monkeypatch, requested=seed)

    assert completed.ret == 1
    assert (
        "::error::The shuffle seed must be 1-10 ASCII digits without a leading zero."
        in completed.outlines
    )
    assert output == ""
    assert summary == ""
    assert not (pytester.path / "pwned").exists()


def test_the_seed_and_commit_are_announced_for_every_shard() -> None:
    step = _step("shuffled-unit-tests", ANNOUNCE_STEP)

    assert step["env"] == {
        "SHUFFLE_SEED": "${{ needs.resolve-seed.outputs.seed }}",
        "SHARD_ID": "${{ matrix.shard }}",
        "COMMIT_SHA": "${{ github.sha }}",
    }
    for text in (
        "git checkout ${COMMIT_SHA}",
        "cd frontend && npm ci",
        "npm run test -- --shard=${SHARD_ID}/4 --sequence.shuffle "
        "--sequence.seed=${SHUFFLE_SEED}",
        "The order is fixed only for this commit",
    ):
        assert text in step["run"]
    steps = _jobs()["shuffled-unit-tests"]["steps"]
    assert steps.index(step) < steps.index(_step("shuffled-unit-tests", SHARD_STEP))


def test_only_a_failed_test_run_is_reported_as_an_order_finding() -> None:
    steps = _jobs()["shuffled-unit-tests"]["steps"]
    run = _step("shuffled-unit-tests", SHARD_STEP)
    finding = _step("shuffled-unit-tests", FAILURE_STEP)
    setup = _step("shuffled-unit-tests", SETUP_FAILURE_STEP)

    assert finding["if"] == (
        "${{ failure() && steps.shuffled-run.outcome == 'failure' }}"
    )
    assert setup["if"] == "${{ failure() && steps.shuffled-run.outcome != 'failure' }}"
    assert steps.index(run) < steps.index(finding) < steps.index(setup)
    assert "::error title=Shuffled unit tests failed::" in finding["run"]
    assert "${COMMIT_SHA}" in finding["run"]
    assert "--sequence.seed=${SHUFFLE_SEED}" in finding["run"]
    assert "::error title=Shard setup failed::" in setup["run"]
    assert "not a test-order finding" in setup["run"]
    assert "order-dependent" not in setup["run"].lower()
    assert "--sequence" not in setup["run"]
    assert "SHUFFLE_SEED" not in setup["run"]
    assert "SHUFFLE_SEED" not in setup["env"]
