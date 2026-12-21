"""The scheduled mutation score recorder is read-only, serialised and fail-closed."""

from __future__ import annotations

import asyncio
import os
import re
import shutil
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
RECORDER = WORKFLOWS / "mutation-score-record.yml"
NIGHTLY = WORKFLOWS / "nightly-full-gate.yml"
FULL_BACKEND = WORKFLOWS / "reusable-full-backend-mutation.yml"
RECORDER_PATH = ".github/workflows/mutation-score-record.yml"
NIGHTLY_PATH = ".github/workflows/nightly-full-gate.yml"
SCRIPTS = ROOT / "scripts" / "quality"


def _load(path: Path) -> dict[str, Any]:
    document: dict[str, Any] = yaml.safe_load(path.read_text(encoding="utf-8"))
    return document


def _job() -> dict[str, Any]:
    job: dict[str, Any] = _load(RECORDER)["jobs"]["record"]
    return job


def _steps() -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = _job()["steps"]
    return steps


def _step(name: str) -> dict[str, Any]:
    matches = [step for step in _steps() if step.get("name") == name]
    assert len(matches) == 1, name
    return matches[0]


def _index(name: str) -> int:
    return _steps().index(_step(name))


def _bash() -> str:
    if os.name == "nt":
        git = shutil.which("git")
        if git:
            git_dir = Path(git).resolve().parent
            for candidate in (
                git_dir / "bash.exe",
                git_dir.parent / "bin" / "bash.exe",
            ):
                if candidate.is_file():
                    return str(candidate)
    executable = shutil.which("bash")
    if not executable:
        pytest.fail("Bash is required to execute the recorder step bodies")
    return executable


def test_only_a_schedule_and_a_repository_dispatch_start_the_recorder() -> None:
    workflow = _load(RECORDER)
    triggers = workflow[True] if True in workflow else workflow["on"]

    assert set(triggers) == {"schedule", "repository_dispatch"}
    assert len(triggers["schedule"]) == 1
    assert re.fullmatch(r"\d+ [\d,]+ \* \* \*", triggers["schedule"][0]["cron"])
    assert triggers["repository_dispatch"] == {"types": ["run-mutation-score-record"]}
    text = RECORDER.read_text(encoding="utf-8")
    assert "workflow_run" not in text
    assert "pull_request" not in text
    assert "workflow_dispatch:" not in text


def test_the_recorder_has_read_only_permissions_and_no_secrets() -> None:
    workflow = _load(RECORDER)

    assert workflow["permissions"] == {"contents": "read"}
    assert _job()["permissions"] == {"contents": "read", "actions": "read"}
    text = RECORDER.read_text(encoding="utf-8")
    assert "secrets." not in text
    assert "write" not in text.replace("overwrite", "")
    assert "GITHUB_TOKEN" not in text
    assert (
        _job()["if"]
        == "${{ github.repository == 'egorribun/university_ecosystem' && github.ref == 'refs/heads/main' && vars.MUTATION_SCORE_RECORD_ENABLED == 'true' }}"
    )
    assert _job()["timeout-minutes"] <= 30


def _action_pins(path: Path) -> dict[str, set[str]]:
    pins: dict[str, set[str]] = {}
    for match in re.finditer(
        r"uses:\s+([\w./-]+)@([0-9a-f]{40}) # (v[\w.]+)", path.read_text("utf-8")
    ):
        pins.setdefault(match.group(1), set()).add(f"{match.group(2)} {match.group(3)}")
    return pins


def test_every_action_is_pinned_to_a_sha_the_nightly_already_uses() -> None:
    recorder = _action_pins(RECORDER)
    nightly = _action_pins(NIGHTLY)
    declared = [step["uses"] for step in _steps() if isinstance(step.get("uses"), str)]

    assert declared
    assert all(re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", use) for use in declared)
    assert set(recorder) == {
        "actions/checkout",
        "actions/setup-python",
        "actions/download-artifact",
        "actions/upload-artifact",
    }
    for action, pins in recorder.items():
        assert len(pins) == 1
        assert pins <= nightly[action], action


def test_checkout_keeps_no_credentials_and_runs_the_default_branch() -> None:
    checkout = next(
        step for step in _steps() if step["uses"].startswith("actions/checkout@")
    )

    assert checkout["with"] == {"persist-credentials": False}
    assert "ref" not in checkout["with"]


def test_the_nightly_sources_are_checked_out_as_data_for_the_registry() -> None:
    name = "Check out the sources of that nightly run"
    checkout = _step(name)

    assert checkout["if"] == "${{ steps.pick.outputs.has_run == 'true' }}"
    assert checkout["uses"].startswith("actions/checkout@")
    assert checkout["with"] == {
        "ref": "${{ steps.pick.outputs.nightly_head_sha }}",
        "path": "nightly-source",
        "persist-credentials": False,
        "sparse-checkout": "app\nfrontend/src\nquality\n",
    }
    assert (
        _index("Choose the finished nightly run without a record")
        < _index(name)
        < _index("Build the mutation score record")
    )
    build = _step("Build the mutation score record")["run"]
    assert "--source-root nightly-source" in build
    assert "--registry" not in build


def test_nothing_from_the_nightly_checkout_is_executed() -> None:
    execution = re.compile(
        r"(?:\b(?:python3?|bash|sh|node|npm|npx|uv|source)\s+|\./|\bcd\s+)"
        r"\S*nightly-source"
    )

    for step in _steps():
        script = step.get("run", "")
        assert execution.search(script) is None, step["name"]


def test_overlapping_schedules_are_serialised_per_tool() -> None:
    job = _job()

    assert job["concurrency"] == {
        "group": "mutation-score-record-${{ matrix.tool }}",
        "cancel-in-progress": False,
    }
    assert job["strategy"]["fail-fast"] is False
    assert job["strategy"]["max-parallel"] == 2
    assert [entry["tool"] for entry in job["strategy"]["matrix"]["include"]] == [
        "stryker",
        "mutmut",
    ]


def test_every_step_after_the_choice_waits_for_a_finished_unrecorded_run() -> None:
    steps = _steps()
    choose = _index("Choose the finished nightly run without a record")

    for step in steps[choose + 1 :]:
        assert "steps.pick.outputs.has_run == 'true'" in step["if"], step["name"]
    assert _step("Choose the finished nightly run without a record")["id"] == "pick"
    assert "if" not in _step("Choose the finished nightly run without a record")


def test_the_record_is_uploaded_before_it_is_judged_and_failures_stay_visible() -> None:
    build = _index("Build the mutation score record")
    upload = _index("Upload the mutation score record")
    baseline = _index("Select the last passing complete record")
    history = _index("Collect the earlier records for the trend")
    judge = _index("Fail on a mutation score regression or an incomplete run")
    publish = _index("Publish the mutation score trend")

    assert build < upload < baseline < history < judge < publish
    assert "continue-on-error" not in RECORDER.read_text(encoding="utf-8")
    assert _step("Publish the mutation score trend")["if"].startswith(
        "${{ !cancelled()"
    )
    upload_step = _steps()[upload]
    assert upload_step["with"]["overwrite"] is False
    assert upload_step["with"]["retention-days"] == 90
    assert upload_step["with"]["if-no-files-found"] == "error"
    assert (
        upload_step["with"]["name"] == "mutation-score-record-${{ matrix.tool }}-"
        "${{ steps.pick.outputs.nightly_run_id }}-"
        "${{ steps.pick.outputs.nightly_run_attempt }}"
    )
    judge_script = _steps()[judge]["run"]
    assert "mutation_regression.py compare" in judge_script
    assert "--require-baseline" not in judge_script
    assert "pipefail" in judge_script


def test_run_blocks_do_not_interpolate_expressions_and_stop_on_errors() -> None:
    for step in _steps():
        script = step.get("run")
        if script is None:
            continue
        assert "${{" not in script, step["name"]
        assert script.lstrip().startswith("set -euo pipefail"), step["name"]


def test_the_matrix_follows_the_shard_contracts_of_the_nightly_workflow() -> None:
    entries = {
        entry["tool"]: entry for entry in _job()["strategy"]["matrix"]["include"]
    }
    nightly = _load(NIGHTLY)["jobs"]["frontend-mutation-shards"]
    backend = FULL_BACKEND.read_text(encoding="utf-8")

    assert (
        entries["stryker"]["expected_shards"] == nightly["env"]["STRYKER_SHARD_COUNT"]
    )
    assert (
        "nightly-frontend-mutation-shard-${{ github.run_id }}-"
        "${{ github.run_attempt }}-${{ matrix.shard-index }}"
    ) in NIGHTLY.read_text(encoding="utf-8")
    assert (
        entries["stryker"]["shard_pattern"] == "nightly-frontend-mutation-shard-{run}-*"
    )
    assert (
        "-mutmut-shard-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}"
        in backend
    )
    assert 'artifact_namespace = "nightly"' in backend
    assert "expected=128" in backend
    assert entries["mutmut"]["expected_shards"] == "128"
    assert (
        entries["mutmut"]["shard_pattern"] == "nightly-mutmut-shard-{run}-{attempt}-*"
    )


async def _run_script(script: str, cwd: Path, env: dict[str, str]) -> tuple[int, str]:
    process = await asyncio.create_subprocess_exec(
        _bash(),
        "-c",
        script,
        cwd=cwd,
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    return process.returncode or 0, stderr.decode("utf-8", "replace")


def test_the_shard_pattern_step_substitutes_the_run_and_attempt(tmp_path: Path) -> None:
    script = _step("Name the shard artifacts of that run")["run"]
    for template, expected in (
        (
            "nightly-frontend-mutation-shard-{run}-*",
            "nightly-frontend-mutation-shard-4242-*",
        ),
        ("nightly-mutmut-shard-{run}-{attempt}-*", "nightly-mutmut-shard-4242-3-*"),
    ):
        with_dir = tmp_path / template.split("-")[1]
        with_dir.mkdir(parents=True)
        output = with_dir / "github-output"
        output.write_text("", encoding="utf-8")
        returncode, stderr = asyncio.run(
            _run_script(
                script,
                with_dir,
                {
                    **os.environ,
                    "SHARD_PATTERN": template,
                    "NIGHTLY_RUN_ID": "4242",
                    "NIGHTLY_RUN_ATTEMPT": "3",
                    "GITHUB_OUTPUT": str(output),
                },
            )
        )
        assert returncode == 0, stderr
        assert output.read_text(encoding="utf-8") == f"pattern={expected}\n"
        assert (with_dir / "mutation-evidence").is_dir()


def _flags(script: Path) -> set[str]:
    return set(re.findall(r'add_argument\(\s*"(--[a-z-]+)"', script.read_text("utf-8")))


@pytest.mark.parametrize(
    ("step", "script"),
    [
        (
            "Choose the finished nightly run without a record",
            "select_nightly_mutation_run_cli.py",
        ),
        ("Build the mutation score record", "mutation_regression.py"),
        ("Select the last passing complete record", "select_mutation_baseline_cli.py"),
        (
            "Collect the earlier records for the trend",
            "select_mutation_baseline_cli.py",
        ),
        (
            "Fail on a mutation score regression or an incomplete run",
            "mutation_regression.py",
        ),
        ("Publish the mutation score trend", "generate_dashboard.py"),
    ],
)
def test_workflow_arguments_exist_in_the_scripts_they_call(
    step: str, script: str
) -> None:
    run = _step(step)["run"]

    assert f"python3 scripts/quality/{script}" in run
    used = set(re.findall(r"(?<![\w-])(--[a-z][a-z-]+)", run))
    assert used
    assert used <= _flags(SCRIPTS / script), used - _flags(SCRIPTS / script)


def test_the_recorder_and_baseline_selectors_agree_on_names_and_paths() -> None:
    choose = _step("Choose the finished nightly run without a record")["run"]
    baseline = _step("Select the last passing complete record")["run"]

    assert f'--recorder-workflow-path "{RECORDER_PATH}"' in choose
    assert f'--nightly-workflow-path "{NIGHTLY_PATH}"' in choose
    assert f'--workflow-path "{RECORDER_PATH}"' in baseline
    assert (NIGHTLY).is_file() and RECORDER.is_file()
    assert "mutation-score-record-${TOOL}-" in choose
    assert "mutation-score-record-${TOOL}-" in baseline
    for event in ("schedule", "repository_dispatch"):
        assert f"--event {event}" in baseline
    assert "--nightly-event workflow_dispatch" in choose
    assert "--branch main" in choose and "--branch main" in baseline


def test_the_nightly_workflow_does_not_know_the_recorder() -> None:
    nightly = NIGHTLY.read_text(encoding="utf-8")

    assert "mutation-score-record" not in nightly
    assert "mutation_regression" not in nightly
