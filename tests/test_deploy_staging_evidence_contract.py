from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
DEPLOY_WORKFLOW = ROOT / ".github" / "workflows" / "deploy.yml"


def _load(path: Path) -> dict[str, object]:
    document = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert isinstance(document, dict)
    return document


def _triggers(workflow: dict[str, object]) -> dict[str, object]:
    triggers = workflow.get("on", workflow.get(True))
    assert isinstance(triggers, dict)
    return triggers


def _step(job: dict[str, object], name: str) -> dict[str, object]:
    steps = job["steps"]
    assert isinstance(steps, list)
    step = next(item for item in steps if item.get("name") == name)
    assert isinstance(step, dict)
    return step


def test_staging_deploy_emits_sha_bound_metadata_after_verification() -> None:
    workflow = _load(DEPLOY_WORKFLOW)
    deploy = workflow["jobs"]["deploy"]

    create = _step(deploy, "Create staging deployment evidence")
    upload = _step(deploy, "Upload staging deployment evidence")
    smoke_index = deploy["steps"].index(_step(deploy, "Post-deployment smoke test"))
    create_index = deploy["steps"].index(create)

    assert create_index > smoke_index
    assert create["if"] == "${{ inputs.environment == 'staging' }}"
    expected_environment = {
        "RELEASE_SHA": "${{ inputs.release-sha }}",
        "FRONTEND_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.frontend-digest }}",
        "IMAGE_MANIFEST_SHA256": "${{ needs.resolve-images.outputs.manifest-sha256 }}",
        "IMAGE_BUILD_RUN_ID": "${{ inputs.image-build-run-id }}",
        "IMAGE_BUILD_RUN_ATTEMPT": "${{ inputs.image-build-run-attempt }}",
        "BACKEND_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.backend-digest }}",
        "CADDY_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.caddy-digest }}",
        "WS_HUB_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.ws-hub-digest }}",
        "GATEWAY_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.gateway-digest }}",
        "FILE_PROCESSOR_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.file-processor-digest }}",
        "DEPLOY_RUN_ID": "${{ github.run_id }}",
        "DEPLOY_RUN_ATTEMPT": "${{ github.run_attempt }}",
    }
    assert create["env"] == expected_environment
    create_script = create["run"]
    assert "staging-deployment.json" in create_script
    assert "staging-deployment.json.sha256" in create_script
    assert "sha256sum" in create_script

    assert upload["if"] == "${{ inputs.environment == 'staging' }}"
    assert str(upload["uses"]).startswith("actions/upload-artifact@")
    assert upload["with"]["name"] == (
        "staging-deployment-${{ inputs.release-sha }}-attempt-${{ github.run_attempt }}"
    )
    assert upload["with"]["path"] == (
        "artifacts/staging-evidence/staging-deployment.json\n"
        "artifacts/staging-evidence/staging-deployment.json.sha256\n"
    )
    assert upload["with"]["if-no-files-found"] == "error"
    assert upload["with"]["retention-days"] == 30


def test_production_deploy_requires_exact_staging_evidence() -> None:
    workflow = _load(DEPLOY_WORKFLOW)
    dispatch = _triggers(workflow)["workflow_dispatch"]
    assert "staging-deploy-run-id" in dispatch["inputs"]
    assert "staging-deploy-run-attempt" in dispatch["inputs"]
    assert "image-build-run-id" in dispatch["inputs"]
    assert "image-build-run-attempt" in dispatch["inputs"]
    deploy = workflow["jobs"]["deploy"]
    assert deploy["permissions"]["actions"] == "read"

    verify = _step(deploy, "Verify production staging deployment run")
    download = _step(deploy, "Download production staging evidence")
    validate = _step(deploy, "Validate production staging evidence")
    production_guard = "${{ inputs.environment == 'production' }}"
    assert verify["if"] == production_guard
    assert download["if"] == production_guard
    assert validate["if"] == production_guard
    helm_deploy = _step(deploy, "Deploy Helm release atomically")
    order = [
        deploy["steps"].index(step)
        for step in (verify, download, validate, helm_deploy)
    ]
    assert order == sorted(order)
    assert verify["env"]["STAGING_RUN_ID"] == "${{ inputs.staging-deploy-run-id }}"
    verify_script = verify["run"]
    for invariant in (
        "set -euo pipefail",
        '.head_sha == $sha and .conclusion == "success"',
        ".run_attempt == $attempt",
        '.event == "workflow_dispatch" and .head_branch == "main"',
        '.path == ".github/workflows/deploy.yml"',
        "staging-deployment-$RELEASE_SHA-attempt-$STAGING_RUN_ATTEMPT",
    ):
        assert invariant in verify_script
    assert download["with"]["run-id"] == "${{ inputs.staging-deploy-run-id }}"
    assert download["with"]["name"] == (
        "staging-deployment-${{ inputs.release-sha }}-attempt-"
        "${{ inputs.staging-deploy-run-attempt }}"
    )
    validate_script = validate["run"]
    for invariant in (
        "set -euo pipefail",
        "sha256sum --check staging-deployment.json.sha256",
        '.schema_version == 2 and .environment == "staging"',
        ".release_sha == $sha and .frontend_image_digest == $digest",
        ".image_manifest_sha256 == $manifest_sha256",
        ".image_build_run_id == $build_run_id",
        ".image_build_run_attempt == $build_run_attempt",
        "(.images | length) == 6 and .images.frontend == $digest",
        ".workflow_run_id == $run_id",
        ".workflow_run_attempt == $run_attempt",
    ):
        assert invariant in validate_script


def test_production_reads_the_staging_job_age_from_github() -> None:
    deploy = _load(DEPLOY_WORKFLOW)["jobs"]["deploy"]
    # The job listing names the staging job by the rendered job name.
    assert deploy["name"] == "Deploy to ${{ inputs.environment }}"
    assert deploy["permissions"] == {
        "contents": "read",
        "actions": "read",
        "deployments": "write",
        "id-token": "write",
    }
    verify = _step(deploy, "Verify production staging deployment run")
    assert verify["env"] == {
        "GH_TOKEN": "${{ github.token }}",
        "RELEASE_SHA": "${{ inputs.release-sha }}",
        "FRONTEND_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.frontend-digest }}",
        "STAGING_RUN_ID": "${{ inputs.staging-deploy-run-id }}",
        "STAGING_RUN_ATTEMPT": "${{ inputs.staging-deploy-run-attempt }}",
    }
    script = verify["run"]
    for invariant in (
        "actions/runs/$STAGING_RUN_ID/attempts/$STAGING_RUN_ATTEMPT/jobs?per_page=100",
        '--expected-job "Deploy to staging"',
        '--now-epoch "$(date -u +%s)"',
        "--max-age-seconds 259200",
    ):
        assert invariant in script
    validate = _step(deploy, "Validate production staging evidence")
    assert validate["env"] == {
        "RELEASE_SHA": "${{ inputs.release-sha }}",
        "FRONTEND_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.frontend-digest }}",
        "IMAGE_MANIFEST_SHA256": "${{ needs.resolve-images.outputs.manifest-sha256 }}",
        "IMAGE_BUILD_RUN_ID": "${{ inputs.image-build-run-id }}",
        "IMAGE_BUILD_RUN_ATTEMPT": "${{ inputs.image-build-run-attempt }}",
        "STAGING_RUN_ID": "${{ inputs.staging-deploy-run-id }}",
        "STAGING_RUN_ATTEMPT": "${{ inputs.staging-deploy-run-attempt }}",
    }


# The real step script runs; only its outside world is replaced. The clock is
# fixed so both sides of the limit are exact, and jq is replaced only on a
# machine without it, by the one filter this step runs.
_STUBS = r"""
gh() {
  printf '%s\n' "$*" >> "$STUB_LOG"
  local argument endpoint=""
  for argument in "$@"; do
    case "$argument" in repos/*) endpoint="$argument" ;; esac
  done
  case "$endpoint" in
    repos/o/r/actions/runs/7) cat "$STUB_FILES/run.json" ;;
    repos/o/r/actions/runs/7/attempts/*/jobs\?per_page=100)
      endpoint="${endpoint%/jobs*}"
      cat "$STUB_FILES/jobs-${endpoint##*/}.json"
      ;;
    repos/o/r/actions/runs/7/artifacts\?per_page=100)
      cat "$STUB_FILES/artifacts.json"
      ;;
    *)
      echo "unexpected call: $*" >&2
      return 2
      ;;
  esac
}
date() {
  if [ "$*" = "-u +%s" ]; then
    echo "$STUB_NOW"
  else
    echo "unexpected date call: $*" >&2
    return 2
  fi
}
python() { "$STUB_PYTHON" "$@"; }
if ! command -v jq >/dev/null 2>&1; then
  jq() { "$STUB_PYTHON" "$STUB_FILES/jq.py" "$@"; }
fi
"""
_JQ_STAND_IN = """
import json
import sys

arguments = sys.argv[1:]
assert arguments[:3] == ["--exit-status", "--arg", "sha"], arguments
assert arguments[4:6] == ["--argjson", "attempt"], arguments
with open(arguments[-1], encoding="utf-8") as handle:
    run = json.load(handle)
expected = {
    "head_sha": arguments[3],
    "conclusion": "success",
    "run_attempt": int(arguments[6]),
    "event": "workflow_dispatch",
    "head_branch": "main",
    "path": ".github/workflows/deploy.yml",
}
sys.exit(0 if all(run.get(key) == value for key, value in expected.items()) else 1)
"""
_SHA = "a" * 40
_NOW = 1_800_000_000
_LIMIT = 259_200


def _bash() -> str:
    if os.name == "nt":
        git = shutil.which("git")
        if git:
            git_dir = Path(git).resolve().parent
            for candidate in (git_dir / "bash.exe", git_dir.parent / "bin/bash.exe"):
                if candidate.is_file():
                    return str(candidate)
    executable = shutil.which("bash")
    if not executable:
        pytest.fail("Bash is required to execute the production step body")
    return executable


def _staging_job(age: int = 60, **overrides: object) -> dict[str, object]:
    completed = datetime.fromtimestamp(_NOW - age, UTC)
    return {
        "name": "Deploy to staging",
        "conclusion": "success",
        "completed_at": completed.strftime("%Y-%m-%dT%H:%M:%SZ"),
        **overrides,
    }


def _run_step(
    command: list[str], cwd: Path, environment: dict[str, str]
) -> subprocess.CompletedProcess[str]:
    """Run the tracked step body with a fixed local bash, killed after 120 s."""
    if sys.platform == "win32":
        loop = asyncio.ProactorEventLoop()
    else:
        loop = asyncio.new_event_loop()

    async def _execute() -> subprocess.CompletedProcess[str]:
        process = await asyncio.create_subprocess_exec(
            *command,
            cwd=cwd,
            env=environment,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=120)
        except TimeoutError:
            process.kill()
            await process.communicate()
            raise
        assert process.returncode is not None
        out, err = (
            stream.decode("utf-8", errors="replace").replace("\r\n", "\n")
            for stream in (stdout, stderr)
        )
        return subprocess.CompletedProcess(command, process.returncode, out, err)

    try:
        return loop.run_until_complete(_execute())
    finally:
        loop.close()


def _verify_staging(
    tmp_path: Path, jobs: dict[int, list[dict[str, object]]], *, attempt: int = 1
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    work = tmp_path / "work"
    validator = "scripts/quality/validate_release_artifact_evidence.py"
    (work / validator).parent.mkdir(parents=True)
    shutil.copy(ROOT / validator, work / validator)
    served = tmp_path / "served"
    served.mkdir()
    run = {
        "head_sha": _SHA,
        "conclusion": "success",
        "run_attempt": attempt,
        "event": "workflow_dispatch",
        "head_branch": "main",
        "path": ".github/workflows/deploy.yml",
    }
    artifact = {
        "id": 1,
        "name": f"staging-deployment-{_SHA}-attempt-{attempt}",
        "expired": False,
    }
    documents: dict[str, object] = {
        "run.json": run,
        "artifacts.json": [{"total_count": 1, "artifacts": [artifact]}],
    }
    for number, listed in jobs.items():
        documents[f"jobs-{number}.json"] = [
            {"total_count": len(listed), "jobs": listed}
        ]
    for name, document in documents.items():
        (served / name).write_text(json.dumps(document), encoding="utf-8")
    (served / "jq.py").write_text(_JQ_STAND_IN, encoding="utf-8")
    deploy = _load(DEPLOY_WORKFLOW)["jobs"]["deploy"]
    step = _step(deploy, "Verify production staging deployment run")
    (work / "step.sh").write_text(_STUBS + step["run"], encoding="utf-8", newline="\n")
    log = tmp_path / "gh.log"
    log.write_text("", encoding="utf-8")
    environment = {
        **os.environ,
        "GH_TOKEN": "token",
        "GITHUB_REPOSITORY": "o/r",
        "RELEASE_SHA": _SHA,
        "FRONTEND_IMAGE_DIGEST": "sha256:" + "b" * 64,
        "STAGING_RUN_ID": "7",
        "STAGING_RUN_ATTEMPT": str(attempt),
        "STUB_FILES": served.as_posix(),
        "STUB_LOG": log.as_posix(),
        "STUB_NOW": str(_NOW),
        "STUB_PYTHON": Path(sys.executable).as_posix(),
    }
    completed = _run_step(
        [_bash(), "--noprofile", "--norc", "-eo", "pipefail", "step.sh"],
        work,
        environment,
    )
    return completed, log.read_text(encoding="utf-8").splitlines()


@pytest.mark.parametrize("age", [0, 60, _LIMIT])
def test_production_step_accepts_a_staging_job_within_72_hours(
    tmp_path: Path, age: int
) -> None:
    completed, calls = _verify_staging(tmp_path, {1: [_staging_job(age)]})

    assert completed.returncode == 0, completed.stderr
    assert f"completed {age} seconds ago" in completed.stdout
    assert any(call.endswith("/runs/7/artifacts?per_page=100") for call in calls)


@pytest.mark.parametrize(
    ("jobs", "reason"),
    [
        ([_staging_job(_LIMIT + 1)], "the limit is 259200"),
        ([_staging_job(-1)], "completed in the future"),
        ([_staging_job(completed_at=None)], "has no completion time"),
        ([{"name": "Deploy to staging", "conclusion": "success"}], "no completion"),
        ([_staging_job(conclusion="failure")], "did not succeed"),
        ([_staging_job(conclusion=None)], "did not succeed"),
        ([], "found 0"),
        ([_staging_job(name="Deploy to production")], "found 0"),
        ([_staging_job(), _staging_job()], "found 2"),
    ],
    ids=[
        "one-second-over",
        "future",
        "null-time",
        "missing-time",
        "failed-job",
        "unfinished-job",
        "no-job",
        "other-job",
        "two-jobs",
    ],
)
def test_production_step_refuses_the_staging_job(
    tmp_path: Path, jobs: list[dict[str, object]], reason: str
) -> None:
    completed, calls = _verify_staging(tmp_path, {1: jobs})

    assert completed.returncode != 0
    assert reason in completed.stderr
    # The step stops before it looks at the uploaded evidence.
    assert not any("/artifacts" in call for call in calls)


@pytest.mark.parametrize(
    ("first_age", "second_age"), [(_LIMIT + 1, 60), (60, _LIMIT + 1)]
)
def test_production_step_ages_the_requested_attempt(
    tmp_path: Path, first_age: int, second_age: int
) -> None:
    completed, calls = _verify_staging(
        tmp_path,
        {1: [_staging_job(first_age)], 2: [_staging_job(second_age)]},
        attempt=2,
    )

    assert (completed.returncode == 0) == (second_age <= _LIMIT), completed.stderr
    assert any("/runs/7/attempts/2/jobs?" in call for call in calls)
    assert not any("/attempts/1/" in call for call in calls)
