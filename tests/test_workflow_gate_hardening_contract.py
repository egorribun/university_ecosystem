"""Workflow contracts for the CI gate hardening."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import shutil
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
pytest_plugins = ("pytester",)

PERSIST_CREDENTIAL_FILES = (
    "auto-merge-patches.yml",
    "chromatic.yml",
    "contract-validation.yml",
    "dast.yml",
    "go-lint.yml",
    "lhci-linux.yml",
    "quality-promotion-check.yml",
    "reusable-full-backend-mutation.yml",
    "reusable-helm-dependencies.yml",
    "sbom.yml",
    "sonar.yml",
    "trufflehog.yml",
)


def _load(name: str) -> dict[str, Any]:
    loaded: dict[str, Any] = yaml.safe_load(
        (WORKFLOWS / name).read_text(encoding="utf-8")
    )
    return loaded


def _step(job: dict[str, Any], name: str) -> dict[str, Any]:
    matches = [step for step in job["steps"] if step.get("name") == name]
    assert len(matches) == 1, name
    step: dict[str, Any] = matches[0]
    return step


_COVERAGE_SELECTOR_ARGV = [
    "python3",
    "-m",
    "scripts.quality.select_coverage_producer_artifacts",
    "--repository",
    "${COVERAGE_REPOSITORY}",
    "--run-id",
    "${COVERAGE_RUN_ID}",
    "--consumer-run-attempt",
    "${COVERAGE_RUN_ATTEMPT}",
    "--commit-sha",
    "${COVERAGE_COMMIT_SHA}",
    "--run-head-sha",
    "${COVERAGE_RUN_HEAD_SHA}",
    "--event",
    "${COVERAGE_EVENT}",
    "--workflow-path",
    ".github/workflows/ci.yml",
]


def _assert_coverage_selector_argv(script: str) -> None:
    normalized = re.sub(r"\\\r?\n[ \t]*", " ", script)
    lines = [line.strip() for line in normalized.splitlines() if line.strip()]
    assert not re.search(r"\b(?:GH_TOKEN|GITHUB_TOKEN)\b", script), (
        "coverage selector run must not reference token variables"
    )
    commands = [
        line
        for line in lines
        if "scripts.quality.select_coverage_producer_artifacts" in line
    ]
    assert len(commands) == 1, "coverage selector command count changed"
    assert lines == ["set -euo pipefail", commands[0]], (
        "coverage selector has extra commands"
    )
    assert shlex.split(commands[0]) == _COVERAGE_SELECTOR_ARGV, (
        "coverage selector argv changed"
    )


def _names(job: dict[str, Any]) -> list[str]:
    return [step.get("name", "") for step in job["steps"]]


def test_zizmor_configuration_disables_no_audit() -> None:
    config = yaml.safe_load((ROOT / "zizmor.yml").read_text(encoding="utf-8"))

    assert config == {"rules": {}}


def test_dependabot_auto_merge_gates_on_immutable_pr_author_id() -> None:
    job = _load("auto-merge-patches.yml")["jobs"]["auto-merge"]

    assert job["if"] == "github.event.pull_request.user.id == 49699333"


def test_deploy_and_lhci_default_to_read_only_repository_contents() -> None:
    deploy = _load("deploy.yml")
    lhci = _load("lhci-linux.yml")

    assert deploy["permissions"] == {"contents": "read"}
    assert deploy["jobs"]["validate"]["permissions"] == {
        "contents": "read",
        "actions": "read",
    }
    assert lhci["permissions"] == {"contents": "read"}


def test_nightly_slack_notification_reads_a_step_output_in_its_condition() -> None:
    job = _load("nightly-full-gate.yml")["jobs"]["notify-failure"]
    detect = next(step for step in job["steps"] if step.get("id") == "slack_config")
    send = _step(job, "Send optional Slack notification")

    assert set(detect["env"]) == {"SLACK_WEBHOOK_URL"}
    assert send["if"] == (
        "${{ !cancelled() && steps.trusted_source.outcome == 'success' "
        "&& steps.slack_config.outputs.configured == 'true' }}"
    )
    assert "env." not in send["if"]
    assert "secrets." not in send["if"]


@pytest.mark.parametrize(
    "case", ["real", "missing", "duplicate", "malformed", "non_semgrep_hook"]
)
def test_semgrep_workflow_resolves_exactly_one_immutable_image_from_the_hook(
    pytester, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    job = _load("ci.yml")["jobs"]["semgrep-sast"]
    script = _step(job, "Resolve the pinned Semgrep image")["run"]
    assert "${{" not in script

    config = (ROOT / ".pre-commit-config.yaml").read_text(encoding="utf-8")
    parsed = yaml.safe_load(config)
    hooks = [
        hook
        for repo in parsed["repos"]
        for hook in repo["hooks"]
        if hook.get("id") == "semgrep-docker"
    ]
    assert len(hooks) == 1
    image = next(
        part
        for part in hooks[0]["entry"].split()
        if part.startswith("semgrep/semgrep:")
    )
    entry_line = f"entry: {hooks[0]['entry']}"
    assert config.count(entry_line) == 1
    if case == "missing":
        config = config.replace(image, "no-image")
    elif case == "duplicate":
        config = config.replace(
            entry_line,
            f"{entry_line}\n        entry: {hooks[0]['entry']}",
            1,
        )
    elif case == "malformed":
        config = config.replace(image, image.split("@", 1)[0])
    elif case == "non_semgrep_hook":
        config = config.replace(image, "no-image")
        config += (
            "\n- repo: local\n"
            "  hooks:\n"
            "    - id: unrelated-container\n"
            f"      entry: {image}\n"
        )

    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    bash = (
        str(git_bash) if os.name == "nt" and git_bash.exists() else shutil.which("bash")
    )
    assert bash, "Real Bash is required to execute the Semgrep image resolver"
    monkeypatch.chdir(pytester.path)
    monkeypatch.delenv("BASH_ENV", raising=False)
    monkeypatch.setenv("GITHUB_ENV", "step.env")
    Path(".pre-commit-config.yaml").write_text(config, encoding="utf-8", newline="\n")
    Path("resolve-image.sh").write_text(script, encoding="utf-8", newline="\n")

    result = pytester.run(
        bash,
        "--noprofile",
        "--norc",
        "-e",
        "-o",
        "pipefail",
        "resolve-image.sh",
        timeout=20,
    )
    if case == "real":
        assert result.ret == 0
        assert (
            Path("step.env").read_text(encoding="utf-8") == f"SEMGREP_IMAGE={image}\n"
        )
    else:
        assert result.ret != 0
        assert not Path("step.env").exists()


def test_live_e2e_catalog_matches_the_pr_only_aggregate_dependency() -> None:
    jobs = _load("ci.yml")["jobs"]
    job = jobs["live-realtime-visual"]
    assert job["if"] == (
        "${{ github.event_name == 'pull_request' && github.base_ref == 'main' }}"
    )
    assert job["uses"] == "./.github/workflows/reusable-live-realtime-visual.yml"
    assert "live-realtime-visual" in jobs["ci-success"]["needs"]

    catalog = yaml.safe_load((ROOT / "quality/ci-check-catalog.json").read_text())
    ci = next(
        workflow
        for workflow in catalog["workflows"]
        if workflow["path"] == ".github/workflows/ci.yml"
    )
    assert ci["jobs"]["live-realtime-visual"]["profile"] == "required-pr"
    assert ci["jobs"]["live-realtime-visual"]["guard"] == job["if"]
    assert "live-realtime-visual" in ci["jobs"]["ci-success"]["needs"]


@pytest.mark.parametrize(
    ("event", "base_ref", "live_result", "expected_status"),
    [
        ("pull_request", "main", "success", 0),
        ("pull_request", "main", "failure", 1),
        ("pull_request", "main", "skipped", 1),
        ("pull_request", "main", "cancelled", 1),
        ("pull_request", "other", "skipped", 0),
        ("push", "", "skipped", 0),
        ("push", "", "success", 1),
    ],
)
def test_ci_success_executes_pr_live_e2e_result_policy(
    pytester,
    monkeypatch: pytest.MonkeyPatch,
    event: str,
    base_ref: str,
    live_result: str,
    expected_status: int,
) -> None:
    step = _step(_load("ci.yml")["jobs"]["ci-success"], "Check all jobs passed")
    assert step["shell"] == "bash"
    results = {
        "live-realtime-visual": live_result,
        "codecov-upload": "success" if event == "push" else "skipped",
    }

    def substitute(match: re.Match[str]) -> str:
        return results.get(match.group(1), "success")

    script = re.sub(
        r"\$\{\{\s*needs\.([a-z0-9-]+)\.result\s*\}\}", substitute, step["run"]
    )
    assert "${{" not in script
    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    bash = (
        str(git_bash) if os.name == "nt" and git_bash.exists() else shutil.which("bash")
    )
    assert bash, "Real Bash is required to execute the CI Success aggregate"
    monkeypatch.chdir(pytester.path)
    monkeypatch.delenv("BASH_ENV", raising=False)
    monkeypatch.setenv("EVENT_NAME", event)
    monkeypatch.setenv(
        "EVENT_REF", "refs/heads/main" if event == "push" else "refs/pull/1/merge"
    )
    monkeypatch.setenv("BASE_REF", base_ref)
    for name in step["env"]:
        if name.endswith("_RESULT"):
            monkeypatch.setenv(name, "success")
    Path("ci-success.sh").write_text(script, encoding="utf-8", newline="\n")

    result = pytester.run(
        bash,
        "--noprofile",
        "--norc",
        "-e",
        "-o",
        "pipefail",
        "ci-success.sh",
        timeout=20,
    )
    assert result.ret == expected_status
    if expected_status:
        assert "Event-gated CI job 'live-realtime-visual'" in result.stdout.str()


def test_dast_nuclei_gate_runs_after_publication_and_delegates_to_the_parser() -> None:
    job = _load("dast.yml")["jobs"]["nuclei"]
    names = _names(job)
    evidence = _step(job, "Validate Nuclei report evidence")
    code_scanning = _step(job, "Upload results to GitHub Security")
    gate = _step(job, "Fail on medium, high or critical Nuclei findings")
    run = gate["run"]

    assert gate["if"] == "${{ always() }}"
    assert "if" not in evidence
    assert (
        'nuclei_findings_gate.py "$RUNNER_TEMP/nuclei-results.json"' in evidence["run"]
    )
    assert '--check-sarif "$RUNNER_TEMP/nuclei-results.sarif"' in evidence["run"]
    assert names.index(evidence["name"]) < names.index(code_scanning["name"])
    assert code_scanning["if"] == (
        "${{ success() && hashFiles('nuclei-results.sarif') != '' }}"
    )
    for upload in ("Upload sanitized JSON findings", "Upload sanitized SARIF report"):
        assert names.index(upload) < names.index(gate["name"])
    assert 'nuclei_findings_gate.py "$RUNNER_TEMP/nuclei-results.json"' in run
    assert '--summary-file "$GITHUB_STEP_SUMMARY"' in run
    assert "jq" not in run
    assert gate.get("continue-on-error", False) is False


def test_dast_nuclei_checkout_includes_the_parser_and_the_scan_stays_native() -> None:
    job = _load("dast.yml")["jobs"]["nuclei"]
    checkout = next(
        step
        for step in job["steps"]
        if step.get("uses", "").startswith("actions/checkout@")
    )
    scan = _step(job, "Run Nuclei scan")["run"]

    # The owned stand is built from the full event commit, which includes the parser.
    assert checkout["with"]["fetch-depth"] == 0
    assert "sparse-checkout" not in checkout["with"]
    assert '-json-export "$RUNNER_TEMP/nuclei-results.json"' in scan
    assert "-severity critical,high,medium,low,info" in scan


@pytest.mark.parametrize(
    ("export", "expected_status", "expected_output", "summary_row"),
    [
        ("[]", 0, "no medium, high or critical findings", "| medium | 0 | yes |"),
        (
            '[{"info":{"severity":"medium"}}]',
            1,
            "Nuclei reported 1 medium, high or critical finding",
            "| medium | 1 | yes |",
        ),
        (
            '[{"info":{"severity":"high"}}]',
            1,
            "Nuclei reported 1 medium, high or critical finding",
            "| high | 1 | yes |",
        ),
        (
            '[{"info":{"severity":"critical"}}]',
            1,
            "Nuclei reported 1 medium, high or critical finding",
            "| critical | 1 | yes |",
        ),
        (
            '[{"info":{"severity":"low"}}]',
            0,
            "no medium, high or critical findings",
            "| low | 1 | no |",
        ),
        (
            '[{"info":{"severity":"info"}}]',
            0,
            "no medium, high or critical findings",
            "| info | 1 | no |",
        ),
        (None, 1, "Nuclei produced no JSON export", None),
    ],
)
def test_nuclei_workflow_executes_the_checked_in_gate_and_propagates_its_status(
    pytester,
    monkeypatch: pytest.MonkeyPatch,
    export: str | None,
    expected_status: int,
    expected_output: str,
    summary_row: str | None,
) -> None:
    gate = _step(
        _load("dast.yml")["jobs"]["nuclei"],
        "Fail on medium, high or critical Nuclei findings",
    )
    script = gate["run"]
    assert gate["shell"] == "bash"
    assert "${{" not in script

    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    bash = (
        str(git_bash) if os.name == "nt" and git_bash.exists() else shutil.which("bash")
    )
    assert bash, "Real Bash is required to execute the Nuclei workflow gate"
    monkeypatch.chdir(pytester.path)
    monkeypatch.delenv("BASH_ENV", raising=False)
    monkeypatch.setenv("TEST_GATE_PYTHON", Path(sys.executable).as_posix())
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", "summary.md")
    monkeypatch.setenv("RUNNER_TEMP", pytester.path.as_posix())

    parser = Path("scripts/quality/nuclei_findings_gate.py")
    parser.parent.mkdir(parents=True)
    shutil.copyfile(ROOT / parser, parser)
    if export is not None:
        Path("nuclei-results.json").write_text(export, encoding="utf-8")
    workflow_script = Path("actual-nuclei-gate.sh")
    workflow_script.write_text(
        'python3() { "$TEST_GATE_PYTHON" "$@"; }\n' + script,
        encoding="utf-8",
        newline="\n",
    )

    result = pytester.run(
        bash,
        "--noprofile",
        "--norc",
        "-e",
        "-o",
        "pipefail",
        workflow_script.as_posix(),
        timeout=20,
    )
    assert result.ret == expected_status
    assert expected_output in result.stdout.str() + result.stderr.str()
    if summary_row is not None:
        assert summary_row in Path("summary.md").read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("step_name", "artifact_name", "path", "condition"),
    [
        (
            "Upload sanitized JSON findings",
            "nuclei-results-${{ github.run_id }}-attempt-${{ github.run_attempt }}",
            "nuclei-results.json",
            "always()",
        ),
        (
            "Upload sanitized SARIF report",
            "nuclei-sarif-${{ github.run_id }}-attempt-${{ github.run_attempt }}",
            "nuclei-results.sarif",
            "${{ always() && hashFiles('nuclei-results.sarif') != '' }}",
        ),
    ],
)
def test_dast_nuclei_reports_are_retained_for_ninety_days(
    step_name: str, artifact_name: str, path: str, condition: str
) -> None:
    job = _load("dast.yml")["jobs"]["nuclei"]
    upload = _step(job, step_name)

    assert upload["if"] == condition
    assert upload["with"]["name"] == artifact_name
    assert upload["with"]["path"] == path
    assert upload["with"]["retention-days"] == 90
    assert upload["with"]["if-no-files-found"] == "error"


def test_scorecard_publishes_every_check_then_gates_per_key_floor() -> None:
    job = _load("scorecard.yml")["jobs"]["analysis"]
    names = _names(job)
    json_run = _step(job, "Run OpenSSF Scorecard (native JSON for the floor gate)")
    sarif_run = _step(job, "Run OpenSSF Scorecard (SARIF for Code Scanning)")
    upload = _step(job, "Upload SARIF results to GitHub Security tab")
    gate = _step(job, "Gate Scorecard key-check floors")

    assert json_run["with"]["results_format"] == "json"
    assert sarif_run["with"]["results_format"] == "sarif"
    assert names.index(upload["name"]) < names.index(gate["name"])
    assert "python3 scripts/quality/scorecard_floors_gate.py" in gate["run"]
    assert "quality/scorecard-floors.json" in gate["run"]
    assert "security-severity" not in gate["run"]
    assert "continue-on-error" not in gate
    assert "Filter policy-only" not in " ".join(names)


def test_scorecard_gate_refuses_to_run_on_an_unsuccessful_json_scan() -> None:
    job = _load("scorecard.yml")["jobs"]["analysis"]
    gate = _step(job, "Gate Scorecard key-check floors")

    assert gate["env"] == {
        "SCORECARD_RESULT_OUTCOME": "${{ steps.scorecard-json.outcome }}",
        "EVENT_SHA": "${{ github.sha }}",
    }
    assert '"$SCORECARD_RESULT_OUTCOME" != "success"' in gate["run"]


def test_scorecard_reports_are_retained_for_ninety_days() -> None:
    job = _load("scorecard.yml")["jobs"]["analysis"]
    upload = _step(job, "Upload Scorecard reports")

    assert upload["if"] == "${{ always() }}"
    assert upload["with"]["retention-days"] == 90
    assert upload["with"]["if-no-files-found"] == "error"


def test_sqlmap_runs_both_scans_gates_each_outcome_and_retains_reports() -> None:
    job = _load("sqlmap.yml")["jobs"]["sqlmap"]
    openapi_scan = _step(job, "Run SQLMap scan for every anonymous OpenAPI operation")
    news_scan = _step(job, "Run SQLMap Scan on API")
    openapi_gate = _step(job, "Gate SQLMap complete OpenAPI scan")
    news_gate = _step(job, "Gate SQLMap seeded news proof scan")
    publish = _step(job, "Publish sanitized SQLMap evidence receipt")
    upload = _step(job, "Upload SQLMap reports and evidence receipt")

    for scan, scan_id, output_dir in (
        (openapi_scan, "sqlmap-openapi-scan", "sqlmap-openapi-output"),
        (news_scan, "sqlmap-news-scan", "sqlmap-output"),
    ):
        assert scan["id"] == scan_id
        assert scan["continue-on-error"] is True
        assert "set -euo pipefail" in scan["run"]
        assert f"--output-dir={output_dir}" in scan["run"]
        assert f"> {output_dir}/scan-console.log 2>&1" in scan["run"]
        assert "| tee" not in scan["run"]

    for gate, gate_id, scan_id, mode, output_dir in (
        (
            openapi_gate,
            "sqlmap-openapi-gate",
            "sqlmap-openapi-scan",
            "gate-openapi",
            "sqlmap-openapi-output",
        ),
        (
            news_gate,
            "sqlmap-news-gate",
            "sqlmap-news-scan",
            "gate-news",
            "sqlmap-output",
        ),
    ):
        assert gate["id"] == gate_id
        assert gate["if"] == "${{ always() }}"
        assert "continue-on-error" not in gate
        assert gate["env"] == {"SCAN_OUTCOME": f"${{{{ steps.{scan_id}.outcome }}}}"}
        assert f"sqlmap_scan_gate.py {mode}" in gate["run"]
        assert '--scan-outcome "$SCAN_OUTCOME"' in gate["run"]
        assert f"--output-dir {output_dir}" in gate["run"]
        assert f"--console-log {output_dir}/scan-console.log" in gate["run"]

    assert publish["if"] == "${{ always() }}"
    assert publish["env"] == {
        "NEWS_SCAN_OUTCOME": "${{ steps.sqlmap-news-scan.outcome }}",
        "NEWS_GATE_OUTCOME": "${{ steps.sqlmap-news-gate.outcome }}",
        "OPENAPI_SCAN_OUTCOME": "${{ steps.sqlmap-openapi-scan.outcome }}",
        "OPENAPI_GATE_OUTCOME": "${{ steps.sqlmap-openapi-gate.outcome }}",
        "SOURCE_SHA": "${{ github.sha }}",
    }
    assert "scripts/quality/sqlmap_scan_gate.py publish-evidence" in publish["run"]
    assert "sqlmap-evidence/receipt.json" in publish["run"]
    assert "--openapi-output-dir sqlmap-openapi-output" in publish["run"]
    assert publish.get("continue-on-error", False) is False
    names = _names(job)
    assert (
        names.index(news_gate["name"])
        < names.index(openapi_gate["name"])
        < names.index(publish["name"])
        < names.index(upload["name"])
    )
    assert upload["if"] == "${{ always() }}"
    assert upload["with"]["path"].splitlines() == [
        "sqlmap-output/",
        "sqlmap-openapi-output/",
        "sqlmap-evidence/receipt.json",
    ]
    assert upload["with"]["retention-days"] == 90
    assert upload["with"]["if-no-files-found"] == "error"


def test_pull_request_vulnerability_gate_runs_read_only_osv_inventory() -> None:
    job = _load("sbom.yml")["jobs"]["vuln-gate-pr"]
    names = _names(job)
    scan = _step(job, "Scan Go modules for vulnerabilities (pull request inventory)")
    validate = _step(job, "Validate OSV scanner result (pull request inventory)")

    assert "Install osv-scanner (pull request inventory)" in names
    assert job["permissions"] == {"contents": "read"}
    assert "scan source --recursive --format sarif" in scan["run"]
    assert "::error::OSV scanner exited 0 but reported" in validate["run"]
    assert not any("upload" in str(step.get("uses", "")) for step in job["steps"])


def test_hardened_workflows_do_not_persist_checkout_credentials() -> None:
    for workflow_name in PERSIST_CREDENTIAL_FILES:
        workflow = _load(workflow_name)
        for job_name, job in workflow["jobs"].items():
            for step in job.get("steps", []):
                if not str(step.get("uses", "")).startswith("actions/checkout@"):
                    continue
                persist = step.get("with", {}).get("persist-credentials")
                assert persist is False, f"{workflow_name}:{job_name}"


def test_coverage_consumer_has_only_job_scoped_artifact_read_permission() -> None:
    workflow = _load("ci.yml")
    job = workflow["jobs"]["coverage-policy-gate"]
    selector = _step(job, "Select retry-safe same-run coverage producer artifacts")

    assert workflow["permissions"] == {"contents": "read"}
    assert job.get("permissions") == {"contents": "read", "actions": "read"}
    assert selector["env"] == {
        "COVERAGE_REPOSITORY": "${{ github.repository }}",
        "COVERAGE_RUN_ID": "${{ github.run_id }}",
        "COVERAGE_RUN_ATTEMPT": "${{ github.run_attempt }}",
        "COVERAGE_COMMIT_SHA": "${{ github.sha }}",
        "COVERAGE_RUN_HEAD_SHA": "${{ github.event.pull_request.head.sha || github.sha }}",
        "COVERAGE_EVENT": "${{ github.event_name }}",
        "GH_TOKEN": "${{ github.token }}",
    }
    selector_run = str(selector["run"])
    assert "scripts.quality.select_coverage_producer_artifacts" in selector_run
    _assert_coverage_selector_argv(selector_run)
    assert "${{ github." not in selector_run


def test_coverage_selector_contract_rejects_duplicate_identity_arguments() -> None:
    selector = _step(
        _load("ci.yml")["jobs"]["coverage-policy-gate"],
        "Select retry-safe same-run coverage producer artifacts",
    )
    duplicate_run_id = str(selector["run"]).replace(
        '--run-id "${COVERAGE_RUN_ID}"',
        '--run-id "${COVERAGE_RUN_ID}" --run-id "${ATTACKER_RUN_ID}"',
        1,
    )
    assert duplicate_run_id != selector["run"]
    with pytest.raises(AssertionError, match="coverage selector argv changed"):
        _assert_coverage_selector_argv(duplicate_run_id)


def test_coverage_selector_contract_rejects_token_logging_and_extra_commands() -> None:
    selector = _step(
        _load("ci.yml")["jobs"]["coverage-policy-gate"],
        "Select retry-safe same-run coverage producer artifacts",
    )
    run = str(selector["run"])

    token_logging = run + "\nprintf '%s\\n' \"$GH_TOKEN\"\n"
    with pytest.raises(AssertionError, match="must not reference token variables"):
        _assert_coverage_selector_argv(token_logging)

    extra_command = run + "\nprintf harmless\n"
    with pytest.raises(AssertionError, match="has extra commands"):
        _assert_coverage_selector_argv(extra_command)


def test_inline_trivy_builds_do_not_use_shared_github_actions_cache() -> None:
    workflow = _load("ci.yml")
    job = workflow["jobs"]["docker-security-scan-additional"]
    build = _step(job, "Build local runtime image for scanning")["with"]
    scan = _step(job, "Run Trivy vulnerability scanner")["with"]

    assert workflow["cache-mode"] == "none"
    assert "cache-from" not in build
    assert "cache-to" not in build
    assert build["push"] is False
    assert build["load"] is True
    assert {row["image_name"] for row in job["strategy"]["matrix"]["include"]} == {
        "frontend",
        "gateway",
        "ws-hub",
        "file-processor",
        "caddy",
    }
    assert scan["severity"] == "CRITICAL,HIGH"
    assert scan["exit-code"] == "1"


def test_weekly_duration_refresh_keeps_trust_and_read_only_boundaries() -> None:
    workflow = _load("weekly-test-durations.yml")
    events = workflow.get("on", workflow.get(True))
    assert set(events) == {"schedule", "repository_dispatch"}
    assert events["repository_dispatch"] == {"types": ["run-weekly-test-durations"]}
    assert workflow["permissions"] == {"actions": "read", "contents": "read"}
    shard = workflow["jobs"]["refresh-shard"]
    publisher = workflow["jobs"]["refresh"]
    assert shard["permissions"] == {"contents": "read"}
    assert shard["if"] == "${{ github.ref == 'refs/heads/main' }}"
    assert publisher["permissions"] == {"actions": "read", "contents": "read"}
    assert publisher["needs"] == "refresh-shard"
    assert publisher["if"] == "${{ always() && github.ref == 'refs/heads/main' }}"
    assert _step(publisher, "Fail if a duration shard failed")["if"] == (
        "${{ needs.refresh-shard.result != 'success' }}"
    )
    names = _names(publisher)
    assert names[-3:] == [
        "Rewrite duration map",
        "Record duration map provenance",
        "Upload refreshed duration map",
    ]
    assert names.index("Verify trusted main source") < len(names) - 3
    assert _step(publisher, "Checkout")["with"]["ref"] == "main"
    for job in (shard, publisher):
        assert _step(job, "Checkout")["with"]["persist-credentials"] is False

    # Actions may not open pull requests here: no token reaches a step, and no
    # step writes to the repository. The map leaves the run only as an artifact.
    source = (WORKFLOWS / "weekly-test-durations.yml").read_text(encoding="utf-8")
    assert not re.search(r"github\.token|GITHUB_TOKEN|GH_TOKEN|secrets\.", source)
    for step in (*shard["steps"], *publisher["steps"]):
        assert not re.search(
            r"\bgit\s+(?:add|commit|push|switch|checkout|branch)\b|\bgh\s",
            step.get("run", ""),
        ), step.get("name")
    # A partial rerun leaves passed shards under an earlier attempt, so the
    # download takes every attempt and the merge picks the newest per shard.
    download = _step(publisher, "Download shard JUnit reports")["with"]
    assert download["pattern"] == "weekly-test-duration-shard-*"
    assert download["digest-mismatch"] == "error"
    assert "run-id" not in download
    assert (
        '--run-attempt "$GITHUB_RUN_ATTEMPT"'
        in (_step(publisher, "Merge shard JUnit reports")["run"])
    )
    upload = _step(publisher, "Upload refreshed duration map")
    assert upload["uses"].startswith("actions/upload-artifact@")
    assert upload["with"] == {
        "name": (
            "weekly-test-duration-map-${{ github.run_id }}"
            "-attempt-${{ github.run_attempt }}"
        ),
        "path": "test-duration-map",
        "if-no-files-found": "error",
    }


@pytest.mark.parametrize("case", ["trusted", "wrong-ref", "stale-source"])
def test_weekly_duration_refresh_builds_the_map_beside_the_checkout(
    pytester, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    publisher = _load("weekly-test-durations.yml")["jobs"]["refresh"]
    steps = [
        _step(publisher, name)["run"]
        for name in (
            "Verify trusted main source",
            "Rewrite duration map",
            "Record duration map provenance",
        )
    ]
    assert not any("${{" in step for step in steps), "Runner expressions remain"

    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    bash = (
        str(git_bash) if os.name == "nt" and git_bash.exists() else shutil.which("bash")
    )
    assert bash, "Real Bash is required for the duration refresh contract"
    monkeypatch.chdir(pytester.path)
    for name in ("BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS"):
        monkeypatch.delenv(name, raising=False)
    sha = "a" * 40
    for name, value in {
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_SHA": sha,
        "GITHUB_RUN_ID": "12345",
        "GITHUB_RUN_ATTEMPT": "2",
        "GITHUB_STEP_SUMMARY": "summary.md",
        "EVENT_SHA": sha,
        "WORKFLOW_SHA": sha,
        "TEST_TRUSTED_SHA": sha,
        "TEST_PYTHON": Path(sys.executable).as_posix(),
        "TEST_ROOT": ROOT.as_posix(),
    }.items():
        monkeypatch.setenv(name, value)
    if case == "wrong-ref":
        monkeypatch.setenv("GITHUB_REF", "refs/heads/other")
    elif case == "stale-source":
        monkeypatch.setenv("WORKFLOW_SHA", "b" * 40)

    checked_in = Path("quality/test-durations.json")
    checked_in.parent.mkdir()
    history = {
        "version": 1,
        "default_duration_seconds": 1.0,
        "durations": {"tests/test_old.py": 2.5},
    }
    checked_in.write_text(json.dumps(history), encoding="utf-8")
    before = checked_in.read_bytes()
    Path("pytest-report.xml").write_text(
        '<testsuite><testcase file="tests/test_new.py" time="4.25" /></testsuite>',
        encoding="utf-8",
    )
    # Only the remote Git reads and the locked interpreter are doubled; the
    # checked-in Bash and both repository scripts execute as written.
    transport = r"""
git() {
  case "$*" in
    "fetch origin refs/heads/main:refs/remotes/origin/main --depth=1") ;;
    "rev-parse refs/remotes/origin/main") printf '%s\n' "$TEST_TRUSTED_SHA" ;;
    "rev-parse HEAD") printf '%s\n' "$TEST_TRUSTED_SHA" ;;
    *) return 90 ;;
  esac
}
uv() {
  [[ "$1 $2" == "run python" ]] || return 91
  local script="$3"
  shift 3
  "$TEST_PYTHON" "$TEST_ROOT/$script" "$@"
}
"""
    Path("refresh.sh").write_text(
        transport + "".join(f"\n(\n{step}\n)\n" for step in steps),
        encoding="utf-8",
        newline="\n",
    )

    result = pytester.run(
        bash,
        "--noprofile",
        "--norc",
        "-e",
        "-o",
        "pipefail",
        "refresh.sh",
        timeout=60,
    )

    assert checked_in.read_bytes() == before
    if case != "trusted":
        assert result.ret != 0
        assert not Path("test-duration-map").exists()
        return
    assert result.ret == 0, result.stderr.str()
    published = Path("test-duration-map/test-durations.json").read_bytes()
    assert json.loads(published)["durations"] == {
        "tests/test_new.py": 4.25,
        "tests/test_old.py": 2.5,
    }
    provenance = json.loads(
        Path("test-duration-map/provenance.json").read_text(encoding="utf-8")
    )
    assert provenance["run_id"] == 12345
    assert provenance["run_attempt"] == 2
    assert provenance["source_sha"] == sha
    assert provenance["sha256"] == hashlib.sha256(published).hexdigest()
    assert provenance["differs_from_source"] is True
    assert provenance["sha256"] in Path("summary.md").read_text(encoding="utf-8")


def test_weekly_cleanup_stays_manual_until_the_first_deployment() -> None:
    workflow = _load("weekly-cleanup.yml")
    # Owner decision 2026-12-22: there is no deployed database to clean yet.
    assert workflow.get("on", workflow.get(True)) == {"workflow_dispatch": None}
    assert workflow["permissions"] == {"contents": "read"}
    job = workflow["jobs"]["cleanup"]
    assert job["if"] == "${{ github.ref == 'refs/heads/main' }}"
    names = _names(job)
    assert (
        names.index("Verify trusted main source")
        < names.index("Validate cleanup configuration")
        < names.index("Run weekly cleanup")
    )
    assert not any("continue-on-error" in step for step in job["steps"])


@pytest.mark.parametrize(
    "has_url, has_key", [(True, True), (False, True), (True, False), (False, False)]
)
def test_weekly_cleanup_configuration_check_fails_closed(
    pytester, monkeypatch: pytest.MonkeyPatch, has_url: bool, has_key: bool
) -> None:
    job = _load("weekly-cleanup.yml")["jobs"]["cleanup"]
    script = _step(job, "Validate cleanup configuration")["run"]

    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    bash = (
        str(git_bash) if os.name == "nt" and git_bash.exists() else shutil.which("bash")
    )
    assert bash, "Real Bash is required for the cleanup configuration contract"
    monkeypatch.chdir(pytester.path)
    monkeypatch.delenv("BASH_ENV", raising=False)
    for name, present in (("DATABASE_URL", has_url), ("SECRET_KEY", has_key)):
        monkeypatch.setenv(name, "configured" if present else "")
    Path("validate.sh").write_text(script, encoding="utf-8", newline="\n")

    result = pytester.run(bash, "--noprofile", "--norc", "validate.sh", timeout=20)

    assert result.ret == (0 if has_url and has_key else 1)
