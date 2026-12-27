from __future__ import annotations

import ast
import json
import re
import shlex
import subprocess
import sys
import tomllib
from copy import deepcopy
from pathlib import Path
from shutil import which

import pytest
import yaml

from scripts.quality.capture_isolated_benchmarks import GO_IMAGE as BENCHMARK_GO_IMAGE
from scripts.quality.filter_checkov_sarif import filter_suppressed_results


def _find_repo_root() -> Path:
    current = Path(__file__).resolve().parent
    for parent in [current, *current.parents]:
        if parent.name == "mutants":
            continue
        if (parent / "pyproject.toml").exists() and (
            parent / "native" / "rust_ext" / ".cargo" / "audit.toml"
        ).exists():
            return parent
    for parent in [current, *current.parents]:
        if parent.name == "mutants":
            continue
        if (parent / "pyproject.toml").exists():
            return parent
    return Path(__file__).resolve().parents[1]


def _assert_helm_dependency_helper_invocation(
    script: str, *, skip_refresh: bool = False
) -> None:
    """Require workflows to use the bounded, fail-closed Helm helper."""

    assert "python3 scripts/ci/helm_dependency_build.py" in script
    assert "charts/university-ecosystem" in script
    assert "redis-0.1.0.tgz" in script
    assert "nats-2.15.0.tgz" in script
    assert "helm dependency build" not in script
    if skip_refresh:
        assert "--skip-refresh" in script
    else:
        assert "--skip-refresh" not in script


REPOSITORY_ROOT = _find_repo_root()
CI_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "ci.yml"
SQLMAP_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "sqlmap.yml"
LHCI_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "lhci-linux.yml"
SQLMAP_OPENAPI_URL = "http://127.0.0.1:8000/api/openapi.json"
SQLMAP_OPENAPI_BASE_URL = "http://127.0.0.1:8000"
ACTIONLINT_CONFIG_PATH = REPOSITORY_ROOT / ".github" / "actionlint.yaml"
LIGHTHOUSE_CONFIG_PATH = REPOSITORY_ROOT / ".lighthouserc.js"
LHCI_SCRIPT_PATH = REPOSITORY_ROOT / "frontend" / "scripts" / "run-lhci.mjs"
CONTRACT_VALIDATION_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "contract-validation.yml"
)
BACKEND_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "reusable-backend-tests.yml"
)
BACKEND_INTEGRATION_HELPER_PATH = (
    REPOSITORY_ROOT / "scripts" / "ci" / "backend-run-integration-tests.ps1"
)
FRONTEND_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "reusable-frontend-tests.yml"
)
E2E_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "reusable-e2e-tests.yml"
GO_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "reusable-go-tests.yml"
GO_LINT_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "go-lint.yml"
BUILD_ORCHESTRATED_LINUX_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "build-orchestrated-linux.yml"
)
SECURITY_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "reusable-security-audit.yml"
)
CHECKOV_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "checkov.yml"
PACT_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "contract-tests.yml"
PR_RUN_CANCELLATION_WORKFLOWS = (
    "benchmark.yml",
    "cargo-deny.yml",
    "checkov.yml",
    "codeql.yml",
    "db-perf-gate.yml",
    "dependency-review.yml",
    "generate-openapi.yml",
    "gitleaks.yml",
    "go-fuzz.yml",
    "go-lint.yml",
    "nilaway.yml",
    "python-fuzz.yml",
    "renovate-config-validation.yml",
    "rust-fuzz.yml",
    "semantic-pr.yml",
    "sqlmap.yml",
    "trufflehog.yml",
    "zizmor.yml",
)
QUALITY_HISTORY_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "quality-history.yml"
)
NIGHTLY_FULL_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "nightly-full-gate.yml"
)
FULL_BACKEND_MUTATION_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "reusable-full-backend-mutation.yml"
)
SBOM_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "sbom.yml"
DEPENDENCY_AUDIT_VALIDATOR_PATH = (
    REPOSITORY_ROOT / "scripts" / "check_dependency_audit_report.py"
)
OSV_BATCH_AUDIT_PATH = REPOSITORY_ROOT / "scripts" / "osv_batch_audit.py"
RUST_AUDIT_CONFIG_PATH = (
    REPOSITORY_ROOT / "native" / "rust_ext" / ".cargo" / "audit.toml"
)
QUALITY_PROMOTION_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "quality-promotion-check.yml"
)
DAST_WORKFLOW_PATH = REPOSITORY_ROOT / ".github" / "workflows" / "dast.yml"
MANUAL_MUTATION_EVIDENCE_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "manual-mutation-evidence.yml"
)
MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH = (
    REPOSITORY_ROOT / ".github" / "workflows" / "manual-performance-evidence.yml"
)
QUALITY_CONTRACT_PATH = REPOSITORY_ROOT / "quality" / "quality-contract.json"
MUTMUT_GATE_PATH = REPOSITORY_ROOT / "scripts" / "mutmut_ci_gate.py"
CHECKOUT_ACTION_PIN = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"
SETUP_PYTHON_ACTION_PIN = (
    "actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0"
)
UPLOAD_ARTIFACT_ACTION_PIN = (
    "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9"
)
CODEQL_UPLOAD_SARIF_ACTION_PIN = (
    "github/codeql-action/upload-sarif@536ab0cf61cdc964bbc218ac93b5274e7c297b2c"
)
CAPTURE_ALLOWED_CONDITIONAL_ORS = (
    'if [[ "$BASE_SHA" == "$ZERO_SHA" || "$CANDIDATE_SHA" == "$ZERO_SHA" ]]; then',
    'if [[ "$PYTHON_BIN" != /* || ! -x "$PYTHON_BIN" ]]; then',
)
COMPARISON_ALLOWED_CONDITIONAL_ORS = (
    'if [[ "$PYTHON_BIN" != /* || ! -x "$PYTHON_BIN" ]]; then',
)
FAIL_CLOSED_SHELL_DISABLE = re.compile(
    r"(?:^|[;\n])\s*set\s+\+(?:[a-z]*e[a-z]*|o\s+(?:errexit|pipefail))(?=\s|;|$)",
    re.IGNORECASE,
)
FORBIDDEN_SHELL_INDIRECTION_OR_OPTION_CONTROL = re.compile(
    r"`|\b(?:eval|builtin)\b|\bcommand\s+set\b|\bset\s+\+",
    re.IGNORECASE,
)
REQUIRED_PERFORMANCE_CONTEXTS = frozenset(
    {
        "Run Go Benchmarks",
        "WS-Hub Go Benchmark Regression Gate",
        "Rust Native Optimizer Regression Gate",
    }
)
KYVERNO_POLICY_PATH = REPOSITORY_ROOT / "k8s" / "kyverno" / "cluster-policies.yaml"
KYVERNO_TEST_ROOT = REPOSITORY_ROOT / "k8s" / "kyverno" / "tests"
REQUIRED_CI_CONTEXTS = frozenset(
    {
        "CI Diagnostic",
        "Pre-commit & Linting (Read-only)",
        "CI Success",
        "Coverage & Quality Policy Gate",
        "Source/Test Inventory & Anti-Pattern Check",
        "Backend Tests (Python 3.14) / Unit Tests (All-Python 3.14)",
        "Backend Tests (Python 3.14) / Integration Tests (All-Python 3.14)",
        "Backend Type Check",
        "Frontend Tests / Lint & Format",
        "Frontend Tests / Unit Tests",
        "Frontend Tests / Production Build",
        "Frontend Tests / Bundle Analysis",
        "Go Tests (services/gateway) / Test Go Service (services/gateway)",
        "Go Tests (services/ws-hub) / Test Go Service (services/ws-hub)",
        "Go Tests (services/file-processor) / Test Go Service (services/file-processor)",
        "Go Tests (services/cmd/uni-cli) / Test Go Service (services/cmd/uni-cli)",
        "Go Tests (services/pkg/logging) / Test Go Service (services/pkg/logging)",
        "Go Tests (services/pkg/spiffe) / Test Go Service (services/pkg/spiffe)",
        "Go Tests (services/pkg/spicedb) / Test Go Service (services/pkg/spicedb)",
        "Rust - cargo test (x3 crates) + wasm-pack + coverage",
        "Rust Lint & Format",
        "Alembic Migrations",
        "DB Migration Gate (Postgres)",
        "Helm Lint & Validate",
        "Contract Tests",
        "OpenAPI Backward Compatibility Check",
        "Verify OpenAPI Types",
        "Security Audit / Python Dependency Audit",
        "Security Audit / Node.js Dependency Audit",
        "Security Audit / Go Vulnerability Scan",
        "Security Audit / detect-secrets Baseline Integrity",
        "Trivy Image Scan",
        "Dockerfile Lint",
        "Lint GitHub Actions Workflows",
        "Kyverno policy tests",
        "Run Go Benchmarks",
        "WS-Hub Go Benchmark Regression Gate",
        "Rust Native Optimizer Regression Gate",
        "Run cargo fuzz",
    }
)
RUST_FUZZ_MANUAL_CONTEXT_EXPRESSION = (
    "${{ (github.event_name == 'pull_request' || github.event_name == 'push') && "
    "'Run cargo fuzz' || 'Extended Rust fuzz evidence' }}"
)
RUST_FUZZ_CONTEXT_BY_EVENT = {
    "pull_request": "Run cargo fuzz",
    "push": "Run cargo fuzz",
    "schedule": "Extended Rust fuzz evidence",
    "workflow_dispatch": "Extended Rust fuzz evidence",
}


def _workflow_triggers(workflow: dict[str, object]) -> dict[str, object]:
    """PyYAML 5/6 parses the YAML 1.1 key ``on`` as boolean True."""

    value = workflow.get("on", workflow.get(True))
    assert isinstance(value, dict)
    return value


def _job_context_for_event(
    workflow_path: Path, job_id: str, job_name: str, event_name: str
) -> str:
    """Resolve the one audited event-conditional job name before collision checks."""

    if workflow_path.name == "rust-fuzz.yml" and job_id == "fuzz":
        assert job_name == RUST_FUZZ_MANUAL_CONTEXT_EXPRESSION
        return RUST_FUZZ_CONTEXT_BY_EVENT[event_name]
    return job_name


def test_ci_triggers_when_draft_pull_request_becomes_ready() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    triggers = _workflow_triggers(workflow)
    pull_request = triggers.get("pull_request")

    assert isinstance(pull_request, dict)
    assert set(pull_request["types"]) >= {
        "opened",
        "synchronize",
        "reopened",
        "ready_for_review",
    }


def test_pr_branch_push_does_not_duplicate_contract_workflows() -> None:
    """Push validation is reserved for main; PRs use the pull_request event."""

    renovate = yaml.safe_load(
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "renovate-config-validation.yml"
        ).read_text(encoding="utf-8")
    )
    contract = yaml.safe_load(PACT_WORKFLOW_PATH.read_text(encoding="utf-8"))

    for workflow in (renovate, contract):
        triggers = _workflow_triggers(workflow)
        push = triggers.get("push")
        assert isinstance(push, dict)
        assert push.get("branches") == ["main"]
        assert "pull_request" in triggers


def test_pr_workflows_cancel_superseded_runs_without_cancelling_main() -> None:
    """Stale PR runs must release scarce hosted runners for the newest SHA."""

    expected_group = (
        "${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}"
    )
    expected_cancel = "${{ github.event_name == 'pull_request' }}"
    for filename in PR_RUN_CANCELLATION_WORKFLOWS:
        workflow = yaml.safe_load(
            (REPOSITORY_ROOT / ".github" / "workflows" / filename).read_text(
                encoding="utf-8"
            )
        )
        concurrency = workflow.get("concurrency")
        assert isinstance(concurrency, dict), filename
        assert concurrency.get("group") == expected_group, filename
        assert concurrency.get("cancel-in-progress") == expected_cancel, filename


def test_sbom_cancels_superseded_pr_and_main_push_runs_only() -> None:
    """SBOM must release stale PR runners without cancelling manual evidence."""

    workflow = yaml.safe_load(SBOM_WORKFLOW_PATH.read_text(encoding="utf-8"))
    assert isinstance(workflow, dict)
    concurrency = workflow.get("concurrency")
    assert concurrency == {
        "group": "${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}",
        "cancel-in-progress": "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}",
    }


def test_no_pickle_gate_runs_fail_closed_ast_scan_of_backend_source() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    step = next(
        step
        for step in workflow["jobs"]["compose-validate"]["steps"]
        if step.get("name") == "Enforce no-pickle gate"
    )
    assert "if" not in step
    assert not step.get("continue-on-error", False)
    assert shlex.split(step["run"]) == [
        "python",
        "scripts/quality/check_no_pickle.py",
        "app/",
    ]


def test_dockerfile_lint_excludes_companion_dockerignore_files() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    hadolint_step = next(
        step
        for step in workflow["jobs"]["dockerfile-lint"]["steps"]
        if step.get("name") == "Run Hadolint"
    )

    assert '! -name "*.dockerignore"' in hadolint_step["run"]


def test_rust_codecov_reports_are_staged_for_trusted_upload() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    rust_job = workflow["jobs"]["rust-tests"]
    coverage_gate = workflow["jobs"]["coverage-policy-gate"]
    staging_step = next(
        step
        for step in coverage_gate["steps"]
        if step.get("name") == "Stage trusted Codecov reports"
    )
    trusted_uploads = {
        step.get("with", {}).get("flags"): step
        for step in workflow["jobs"]["codecov-upload"]["steps"]
        if str(step.get("uses", "")).startswith("codecov/codecov-action@")
    }

    report_commands = {
        "rust-native": "cargo llvm-cov report --codecov",
        "rust-wasm-sanitizer": "cargo llvm-cov report --codecov",
        "rust-crypto": "cargo llvm-cov report --codecov",
    }
    for component, command in report_commands.items():
        report_path = f"artifacts/coverage/rust/{component}/codecov.json"
        coverage_step = next(
            step
            for step in rust_job["steps"]
            if f"{component}/llvm.json" in step.get("run", "")
        )
        coverage_script = coverage_step["run"]
        # Rust coverage commands are lockfile-bound.  Normalize the flag here
        # so this artifact-shape contract remains focused on report routing;
        # the dedicated lockfile contract below asserts the flag itself.
        normalized_script = coverage_script.replace(" --locked", "")
        assert command in normalized_script
        assert f"--output-path ../../{report_path}" in coverage_script
        report_line = next(
            line.strip()
            for line in coverage_script.splitlines()
            if line.strip().startswith("cargo llvm-cov report") and report_path in line
        )
        assert report_line.replace(" --locked", "") == (
            f"{command} --output-path ../../{report_path}"
        )
        assert (
            coverage_script.index(f"{component}/llvm.json")
            < coverage_script.index(report_path)
            < coverage_script.index(f"{component}/branch-llvm.json")
        )
        assert (
            f"cp {report_path} artifacts/coverage/codecov/{component}.json"
            in staging_step["run"]
        )
        assert trusted_uploads[component]["with"]["files"] == (
            f"artifacts/coverage/codecov/{component}.json"
        )

    assert not any(
        str(step.get("uses", "")).startswith("codecov/codecov-action@")
        for step in rust_job["steps"]
    )


@pytest.fixture
def downloaded_coverage_shape(tmp_path: Path) -> str:
    """Stage producer file layouts, then execute the consumer's real shape checks.

    Run 37120306322's digest-verified ZIPs confirmed that the three Rust
    diagnostic reports retain their component directories on download.
    Provenance bytes are verified separately by the provenance test suite;
    this fixture exercises the shell boundary before those identity checks.
    """

    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    frontend = yaml.safe_load(FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    rust_job = workflow["jobs"]["rust-tests"]
    rust_upload = _step_named(rust_job, "Upload Rust coverage artifacts")
    codecov_upload = _step_named(rust_job, "Upload Rust Codecov diagnostic artifacts")
    frontend_upload = _step_named(
        frontend["jobs"]["unit-tests"], "Upload coverage artifacts"
    )
    contract = json.loads(QUALITY_CONTRACT_PATH.read_text(encoding="utf-8"))
    rust_components = {
        report["component"]
        for report in contract["coverage_reports"]
        if report["format"] == "llvm-cov-json"
    }
    assert rust_components == {"rust-native", "rust-wasm-sanitizer", "rust-crypto"}
    assert set(codecov_upload["with"]["path"].splitlines()) == {
        f"artifacts/coverage/rust/{component}/codecov.json"
        for component in rust_components
    }

    paths = [
        f"artifacts/coverage/python/shards/.coverage.shard-{shard}"
        for shard in range(4)
    ]
    paths.extend(
        (
            "artifacts/coverage/python/shards/.coverage.migration",
            "artifacts/coverage/python/shards/coverage-provenance-migration.json",
        )
    )
    for upload in (frontend_upload, rust_upload, codecov_upload):
        paths.extend(upload["with"]["path"].splitlines())
    for producer in workflow["jobs"]["go-tests"]["strategy"]["matrix"]["include"]:
        report = Path(producer["coverage-canonical-path"])
        paths.extend((str(report), str(report.with_name("coverage-provenance.json"))))
    for relative_path in paths:
        destination = tmp_path / relative_path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text("producer report\n", encoding="utf-8")

    verify = _step_named(
        workflow["jobs"]["coverage-policy-gate"], "Verify downloaded coverage artifacts"
    )
    shape_checks, separator, _ = verify["run"].partition("verify_producer() {")
    assert separator, "the artifact shape checks must precede provenance verification"
    return shape_checks


def _run_coverage_shape_checks(
    script: str, root: Path
) -> subprocess.CompletedProcess[str]:
    candidates = [
        Path("C:/Program Files/Git/bin/bash.exe"),
        Path(which("bash") or ""),
    ]
    bash = next(
        (str(candidate) for candidate in candidates if candidate.is_file()), None
    )
    assert bash is not None, "the workflow's Bash shell is required"
    return subprocess.run(  # noqa: S603 -- execute the repository-owned workflow step
        [bash, "-e", "-o", "pipefail", "-c", script],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )


def test_downloaded_coverage_shape_accepts_the_complete_producer_inventory(
    downloaded_coverage_shape: str, tmp_path: Path
) -> None:
    result = _run_coverage_shape_checks(downloaded_coverage_shape, tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize(
    "component", ["rust-native", "rust-wasm-sanitizer", "rust-crypto"]
)
@pytest.mark.parametrize("damage", ["missing", "empty", "misplaced"])
def test_downloaded_coverage_shape_rejects_invalid_required_rust_diagnostics(
    downloaded_coverage_shape: str, tmp_path: Path, component: str, damage: str
) -> None:
    report = tmp_path / "artifacts/coverage/rust" / component / "codecov.json"
    if damage == "missing":
        report.unlink()
    elif damage == "empty":
        report.write_text("", encoding="utf-8")
    else:
        # Preserve the count while substituting an unrecognized component.
        replacement = report.parent.parent / "unexpected" / report.name
        replacement.parent.mkdir()
        report.rename(replacement)

    result = _run_coverage_shape_checks(downloaded_coverage_shape, tmp_path)
    output = result.stdout + result.stderr
    assert result.returncode != 0, "invalid required Rust diagnostic was accepted"
    assert (
        f"::error::Missing or empty required Rust Codecov report: "
        f"artifacts/coverage/rust/{component}/codecov.json"
    ) in output


@pytest.mark.parametrize("extra_directory", ["unexpected", "rust-native/nested"])
def test_downloaded_coverage_shape_rejects_extra_rust_diagnostics(
    downloaded_coverage_shape: str, tmp_path: Path, extra_directory: str
) -> None:
    extra = tmp_path / "artifacts/coverage/rust" / extra_directory / "codecov.json"
    extra.parent.mkdir(parents=True)
    extra.write_text("unexpected report\n", encoding="utf-8")

    result = _run_coverage_shape_checks(downloaded_coverage_shape, tmp_path)
    assert (
        "::error::Rust Codecov report inventory does not match the required components"
        in result.stdout + result.stderr
    )
    assert result.returncode != 0, "extra Rust diagnostic was accepted"


def test_rust_coverage_job_does_not_restore_stale_llvm_build_artifacts() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    rust_job = workflow["jobs"]["rust-tests"]

    cache_step = next(
        step
        for step in rust_job["steps"]
        if step.get("name") == "Cache Cargo registry + target dirs (coverage-safe)"
    )
    assert "cargo-rust-tests-v2-" in cache_step["with"]["key"]
    assert "Cargo.lock" in cache_step["with"]["key"]
    assert all(
        "cargo-rust-tests-v2-" in restore_key
        for restore_key in cache_step["with"]["restore-keys"].splitlines()
        if restore_key.strip()
    )

    components = {
        "rust-native": "rust_ext — native unit tests + coverage (--no-default-features)",
        "rust-wasm-sanitizer": "wasm-sanitizer — native unit tests + coverage",
        "rust-crypto": "rust-crypto — native KAT tests + coverage",
    }
    for component, step_name in components.items():
        coverage_step = next(
            step for step in rust_job["steps"] if step.get("name") == step_name
        )
        assert coverage_step["env"]["CARGO_TARGET_DIR"] == (
            "${{ runner.temp }}/llvm-cov/" + component
        )
        assert coverage_step["env"]["NIGHTLY_CARGO_TARGET_DIR"] == (
            "${{ runner.temp }}/llvm-cov/" + component + "-nightly"
        )
        coverage_script = coverage_step["run"]
        stable_clean = "cargo llvm-cov clean"
        stable_report = f"{component}/llvm.json"
        codecov_report = f"{component}/codecov.json"
        nightly_target = 'export CARGO_TARGET_DIR="$nightly_target_dir"'
        nightly_clean = "cargo +nightly llvm-cov clean"
        nightly_report = f"{component}/branch-llvm.json"
        assert stable_clean in coverage_script
        assert nightly_clean in coverage_script
        assert 'nightly_target_dir="${NIGHTLY_CARGO_TARGET_DIR:?}"' in coverage_script
        assert nightly_target in coverage_script
        assert (
            coverage_script.index(stable_clean)
            < coverage_script.index(stable_report)
            < coverage_script.index(codecov_report)
            < coverage_script.index(nightly_target)
            < coverage_script.index(nightly_clean)
            < coverage_script.index(nightly_report)
        )


def test_rust_dependency_commands_are_lockfile_bound_and_coverage_tool_pinned() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))

    lint_run = _run_text(workflow["jobs"]["rust-lint"])
    clippy_lines = [
        line.strip()
        for line in lint_run.splitlines()
        if line.strip().startswith("cargo clippy ")
    ]
    udeps_lines = [
        line.strip()
        for line in lint_run.splitlines()
        if line.strip().startswith("cargo +nightly udeps ")
    ]
    assert len(clippy_lines) == 3
    assert len(udeps_lines) == 3
    assert all("--locked" in line for line in [*clippy_lines, *udeps_lines])

    rust_tests = workflow["jobs"]["rust-tests"]
    install = next(
        step
        for step in rust_tests["steps"]
        if step.get("name") == "Install cargo-llvm-cov"
    )
    assert install["with"]["tool"] == "cargo-llvm-cov@0.9.1"
    coverage_commands = [
        line.strip()
        for line in _run_text(rust_tests).splitlines()
        if line.strip().startswith(("cargo llvm-cov ", "cargo +nightly llvm-cov "))
        and " clean" not in line
        and " --version" not in line
    ]
    assert coverage_commands
    assert all("--locked" in line for line in coverage_commands)


def test_required_openapi_compatibility_check_runs_for_every_pull_request() -> None:
    workflow = yaml.safe_load(
        CONTRACT_VALIDATION_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    triggers = _workflow_triggers(workflow)
    pull_request = triggers.get("pull_request")

    assert isinstance(pull_request, dict)
    assert "paths" not in pull_request, (
        "A required check must not be hidden behind a pull_request path filter"
    )
    assert set(pull_request["types"]) >= {
        "opened",
        "synchronize",
        "reopened",
        "ready_for_review",
    }
    assert (
        workflow["jobs"]["openapi-diff"]["name"]
        == "OpenAPI Backward Compatibility Check"
    )


def test_quality_policy_gate_is_properly_wired_in_ci() -> None:
    assert CI_WORKFLOW_PATH.exists()

    with open(CI_WORKFLOW_PATH, encoding="utf-8") as file:
        workflow = yaml.safe_load(file)

    jobs = workflow.get("jobs", {})

    # We expect a job named 'coverage-policy-gate' or similar.
    # Let's search for a job that runs both validate_quality_contract.py and normalize_coverage_reports.py.
    policy_job_name = None
    policy_job = None

    for job_name, job_config in jobs.items():
        if job_name == "ci-success":
            continue

        steps = job_config.get("steps", [])
        has_validator = False
        has_normalizer = False

        for step in steps:
            run_cmd = step.get("run", "")
            if "validate_quality_contract.py" in run_cmd:
                has_validator = True
            if "normalize_coverage_reports.py" in run_cmd:
                has_normalizer = True

        if has_validator and has_normalizer:
            policy_job_name = job_name
            policy_job = job_config
            break

    assert policy_job_name is not None, (
        "Could not find a CI job that runs both the contract validator and coverage normalizer"
    )

    # Assert no continue-on-error at the job level
    assert policy_job.get("continue-on-error") is not True, (
        f"Job {policy_job_name} must not have continue-on-error enabled"
    )

    # Assert steps do not have continue-on-error
    for step in policy_job.get("steps", []):
        assert step.get("continue-on-error") is not True, (
            f"Steps in {policy_job_name} must not have continue-on-error enabled"
        )

    # Assert included in the needs of ci-success job
    ci_success = jobs.get("ci-success")
    assert ci_success is not None, "ci-success job is missing"

    needs = ci_success.get("needs", [])
    assert policy_job_name in needs, (
        f"{policy_job_name} must be in the needs list of ci-success"
    )

    # Assert included in the results array of ci-success step
    steps = ci_success.get("steps", [])
    assert len(steps) > 0
    finalizer_step = steps[0]
    run_script = finalizer_step.get("run", "")
    finalizer_env = str(finalizer_step.get("env", {}))
    expected_result_check = f"${{{{ needs.{policy_job_name}.result }}}}"
    # The finalizer may carry the expression through a job-level environment
    # variable before evaluating it in a shell array.  Keep the trust-boundary
    # assertion strict while accepting either equivalent representation.
    assert (
        expected_result_check in run_script
        or expected_result_check in finalizer_env
        or (f"{policy_job_name}|$" in run_script)
    ), f"ci-success must assert the result of {policy_job_name}"

    # Assert quality-manifest.json is uploaded as an artifact
    has_upload = False
    for step in policy_job.get("steps", []):
        uses = step.get("uses", "")
        if "upload-artifact" in uses:
            path = step.get("with", {}).get("path", "")
            if "quality-manifest.json" in path or "quality-manifest.json" in str(path):
                has_upload = True

    assert has_upload, (
        f"Job {policy_job_name} must upload quality-manifest.json as an artifact"
    )

    policy_commands = "\n".join(
        str(step.get("run", ""))
        for step in policy_job.get("steps", [])
        if isinstance(step, dict)
    )
    assert "--mutation-registry quality/mutation-exclusions.json" in policy_commands

    # ── Verify quality-inventory-check job ──
    inventory_job = jobs.get("quality-inventory-check")
    assert inventory_job is not None, "quality-inventory-check job is missing in ci.yml"

    # Assert no continue-on-error
    assert inventory_job.get("continue-on-error") is not True, (
        "quality-inventory-check must not have continue-on-error enabled"
    )
    for step in inventory_job.get("steps", []):
        assert step.get("continue-on-error") is not True, (
            "Steps in quality-inventory-check must not have continue-on-error enabled"
        )

    inventory_commands = "\n".join(
        str(step.get("run", ""))
        for step in inventory_job.get("steps", [])
        if isinstance(step, dict)
    )
    for command in (
        "uv run python scripts/quality/generate_test_inventory.py",
        "uv run python scripts/quality/audit_model_defaults.py",
        "uv run python scripts/quality/validate_ci_check_catalog.py",
        "uv run python scripts/quality/check_orphans_and_anti_patterns.py",
        "uv run python verify_harness.py --repo-only",
    ):
        assert command in inventory_commands, (
            "quality-inventory-check must run every Python helper through the "
            f"locked uv environment: missing {command!r}"
        )
    assert "npm --prefix frontend ci --no-audit --no-fund" in inventory_commands

    # The inventory helper imports SQLAlchemy models, which loads application
    # settings.  Keep the workflow-level secret intentionally empty, but give
    # this unprivileged metadata-only job a fresh process-scoped key so the
    # fail-closed settings validator can run without consuming a repository
    # secret or relying on a checked-in default.
    inventory_step_text = "\n".join(
        str(step.get("run", ""))
        for step in inventory_job.get("steps", [])
        if isinstance(step, dict)
    )
    assert 'secret="$(openssl rand -hex 32)"' in inventory_step_text
    assert '>> "$GITHUB_ENV"' in inventory_step_text

    inventory_uploads = [
        step
        for step in inventory_job.get("steps", [])
        if "upload-artifact" in str(step.get("uses", ""))
    ]
    assert len(inventory_uploads) == 1, (
        "quality-inventory-check must publish exactly one model-default inventory artifact"
    )
    inventory_upload = inventory_uploads[0].get("with", {})
    assert (
        inventory_upload.get("name")
        == "model-default-inventory-${{ github.run_id }}-${{ github.run_attempt }}-${{ github.sha }}"
    )
    assert (
        inventory_upload.get("path") == "artifacts/quality/model-default-inventory.json"
    )
    assert inventory_upload.get("if-no-files-found") == "error"

    # Assert in needs of ci-success
    assert "quality-inventory-check" in needs, (
        "quality-inventory-check must be in the needs list of ci-success"
    )

    # Assert checked in results array
    expected_inventory_check = "${{ needs.quality-inventory-check.result }}"
    assert expected_inventory_check in run_script, (
        "ci-success must assert the result of quality-inventory-check"
    )

    kyverno_job = jobs.get("kyverno-test")
    assert kyverno_job is not None, "kyverno-test job is missing in ci.yml"
    kyverno_text = "\n".join(
        step.get("run", "")
        for step in kyverno_job.get("steps", [])
        if isinstance(step, dict)
    )
    assert 'version="v1.19.1"' in kyverno_text
    assert 'archive="kyverno-cli_v1.19.1_linux_x86_64.tar.gz"' in kyverno_text
    assert "kyverno test k8s/kyverno/tests/ --require-tests" in kyverno_text
    assert "--retry-connrefused" in kyverno_text
    assert "--retry-all-errors" not in kyverno_text
    assert "--connect-timeout 20" in kyverno_text
    assert 'test -s "$archive_path"' in kyverno_text
    assert 'test -s "$checksum_path"' in kyverno_text
    assert 'expected_sha256="$(awk' in kyverno_text
    assert (
        'printf \'%s  %s\\n\' "$expected_sha256" "$archive_path" | sha256sum --check -'
        in kyverno_text
    )
    assert "kyverno-test" in needs
    assert "needs.kyverno-test.result" in run_script
    assert kyverno_job["timeout-minutes"] == 15


def test_release_download_retries_are_transient_only() -> None:
    """Never retry deterministic HTTP/product errors as if they were flakes."""

    workflow_paths = (
        REPOSITORY_ROOT / ".github" / "workflows" / "ci.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "nightly-full-gate.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-e2e-tests.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-frontend-tests.yml",
    )
    for workflow_path in workflow_paths:
        text = workflow_path.read_text(encoding="utf-8")
        assert "--retry-all-errors" not in text, workflow_path
        assert "--retry-connrefused" in text, workflow_path


def test_ci_success_publishes_current_run_health_artifact() -> None:
    """The existing finalizer must publish one current-run health projection."""

    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    ci_success = workflow["jobs"]["ci-success"]
    assert ci_success["permissions"] == {"actions": "read", "contents": "read"}
    steps = ci_success["steps"]
    checkout = next(
        step
        for step in steps
        if step.get("name") == "Checkout source for CI health report"
    )
    assert checkout["uses"] == CHECKOUT_ACTION_PIN
    assert checkout["with"] == {
        "ref": "${{ github.sha }}",
        "fetch-depth": 1,
        "persist-credentials": False,
    }
    analyzer = next(
        step
        for step in steps
        if step.get("name") == "Generate current-run CI timing ledger"
    )
    analyzer_run = analyzer["run"]
    assert "--diagnostic-lower-bound" in analyzer_run
    assert "${GITHUB_RUN_ID}" in analyzer_run
    assert '--run-attempt "${GITHUB_RUN_ATTEMPT}"' in analyzer_run
    assert "--concurrency-cap 20" in analyzer_run
    renderer = next(
        step
        for step in steps
        if step.get("name") == "Render compact current-run CI health report"
    )
    assert "render_ci_health_report.py" in renderer["run"]
    upload = next(
        step
        for step in steps
        if step.get("name") == "Upload current-run CI health report"
    )
    assert upload["uses"] == UPLOAD_ARTIFACT_ACTION_PIN
    assert upload["with"] == {
        "name": "ci-health-${{ github.run_id }}-${{ github.run_attempt }}",
        "path": "artifacts/quality/ci-health-report.*",
        "if-no-files-found": "error",
        "retention-days": 14,
    }


def test_lhci_is_outside_blocking_ci_after_q4_migration() -> None:
    """Blocking CI must not depend on a disabled Lighthouse artifact producer."""

    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    jobs = workflow["jobs"]

    assert "performance-gate" not in jobs
    assert "performance-gate" not in jobs["ci-success"]["needs"]
    assert jobs["frontend-tests"]["with"]["run-lighthouse"] is False
    finalizer = jobs["ci-success"]["steps"][0]["run"]
    assert "performance-gate" not in finalizer
    assert "performance_expected_result" not in finalizer

    lhci = yaml.safe_load(LHCI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    trigger = lhci.get("on", lhci.get(True))
    assert "schedule" in trigger
    assert "workflow_dispatch" in trigger
    assert "pull_request" not in trigger
    assert "push" not in trigger
    assert "github.ref == 'refs/heads/main'" in lhci["jobs"]["lhci"]["if"]


def test_kyverno_matrix_covers_every_policy_with_positive_and_negative_cases() -> None:
    policies = {
        document["metadata"]["name"]
        for document in yaml.safe_load_all(
            KYVERNO_POLICY_PATH.read_text(encoding="utf-8")
        )
        if isinstance(document, dict)
        and document.get("apiVersion") == "policies.kyverno.io/v1"
        and document.get("kind") == "ValidatingPolicy"
        and isinstance(document.get("metadata"), dict)
    }
    suites = {
        path.name
        for path in KYVERNO_TEST_ROOT.iterdir()
        if path.is_dir() and (path / "kyverno-test.yaml").is_file()
    }

    assert policies, "Kyverno policy file must declare at least one ValidatingPolicy"
    assert suites == policies, (
        "Every ValidatingPolicy must have exactly one executable test suite; "
        f"missing={sorted(policies - suites)}, extra={sorted(suites - policies)}"
    )

    for policy_name in sorted(policies):
        suite_path = KYVERNO_TEST_ROOT / policy_name / "kyverno-test.yaml"
        suite = yaml.safe_load(suite_path.read_text(encoding="utf-8"))
        assert suite["metadata"]["name"] == policy_name
        assert "../../cluster-policies.yaml" in suite["policies"]
        results = [
            result
            for result in suite.get("results", [])
            if result.get("policy") == policy_name
        ]
        assert any(result.get("result") == "pass" for result in results), (
            f"Kyverno suite {policy_name} needs a passing case"
        )
        assert any(result.get("result") == "fail" for result in results), (
            f"Kyverno suite {policy_name} needs a rejecting case"
        )


def test_pact_workflow_replays_every_cross_process_boundary() -> None:
    workflow = yaml.safe_load(PACT_WORKFLOW_PATH.read_text(encoding="utf-8"))
    jobs = workflow["jobs"]

    assert {"consumer", "message-provider-verify", "pact-provider-verify"} <= set(jobs)
    assert jobs["message-provider-verify"]["needs"] == "consumer"
    assert jobs["pact-provider-verify"]["needs"] == "consumer"

    consumer_text = "\n".join(
        str(step.get("run", ""))
        for step in jobs["consumer"]["steps"]
        if isinstance(step, dict)
    )
    artifact_path = str(jobs["consumer"]["steps"][-1]["with"]["path"])
    assert "test_ws_hub_contract.py" in consumer_text
    assert "test_gateway_rest_contract.py" in consumer_text
    assert "test_file_processor_grpc_contract.py" in consumer_text
    # These two schemas currently have no independently replayable provider:
    # the callback sender is not implemented in file-processor, and the
    # files.process producer is not exposed as a backend provider handler.
    # Keep them in the consumer-side CI contract suite, but do not let the
    # cross-process artifact job publish an unverified/orphan Pact file.
    assert "test_file_processor_contract.py" not in consumer_text
    assert "test_files_process_contract.py" not in consumer_text
    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    consumer_contract_run = next(
        str(step.get("run", ""))
        for step in ci["jobs"]["contract-tests"]["steps"]
        if step.get("name") == "Run contract tests (consumer-side)"
    )
    assert "uv run --frozen --no-sync pytest tests/contracts/" in consumer_contract_run
    assert '-k "not integration"' in consumer_contract_run
    assert (
        "--ignore=tests/contracts/test_file_processor_contract.py"
        not in consumer_contract_run
    )
    assert (
        "--ignore=tests/contracts/test_files_process_contract.py"
        not in consumer_contract_run
    )
    assert "test_nats_message_contract.py" in consumer_text
    assert "ws-hub-university-backend.json" in artifact_path
    assert "gateway-university-backend.json" in artifact_path
    assert "university-backend-file-processor.json" in artifact_path
    assert "file-processor-university-backend.json" not in artifact_path

    message_provider_text = "\n".join(
        str(step.get("run", ""))
        for step in jobs["message-provider-verify"]["steps"]
        if isinstance(step, dict)
    )
    http_provider_text = "\n".join(
        str(step.get("run", ""))
        for step in jobs["pact-provider-verify"]["steps"]
        if isinstance(step, dict)
    )
    assert "services/file-processor" in str(jobs["message-provider-verify"]["steps"])
    assert "go test -tags contract" in message_provider_text
    assert "scripts/quality/verify_pact_provider.py" in http_provider_text
    assert "uvicorn app.main:app" in http_provider_text


def test_unreplayed_pacts_remain_consumer_only() -> None:
    """Unreplayed schemas must not create artifacts consumed as provider pacts."""

    for filename in (
        "test_file_processor_contract.py",
        "test_files_process_contract.py",
        "test_optimizer_grpc_contract.py",
    ):
        source = (REPOSITORY_ROOT / "tests" / "contracts" / filename).read_text(
            encoding="utf-8"
        )
        assert ".write_file(" not in source

    workflow = yaml.safe_load(PACT_WORKFLOW_PATH.read_text(encoding="utf-8"))
    consumer = workflow["jobs"]["consumer"]
    artifact_path = str(consumer["steps"][-1]["with"]["path"])
    assert "file-processor-university-backend.json" not in artifact_path
    assert "university-backend-optimizer-service.json" not in artifact_path
    assert "university-backend-file-processor.json" in artifact_path
    assert not (
        REPOSITORY_ROOT
        / "tests/contracts/pacts/university-backend-optimizer-service.json"
    ).exists()


def test_pact_privileged_install_preserves_configured_go_toolchain() -> None:
    """The Pact installer must not fall back to the runner's system Go under sudo.

    ``actions/setup-go`` prepends the selected toolchain to ``PATH``.  A plain
    ``sudo go`` invocation uses sudo's secure_path instead, which can launch an
    older system Go and trigger an unbounded toolchain download.  The workflow
    therefore has to pass the configured PATH and local toolchain mode
    explicitly into the privileged command.
    """

    workflow = yaml.safe_load(PACT_WORKFLOW_PATH.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["message-provider-verify"]["steps"]
    setup_go = next(step for step in steps if step.get("name") == "Set up Go")
    install = next(
        step for step in steps if step.get("name") == "Install Pact FFI library"
    )

    assert setup_go["with"]["go-version"] == "1.27.5"
    assert setup_go["with"]["cache"] is True
    command = str(install["run"])
    assert "sudo env" in command
    assert 'PATH="$PATH"' in command
    assert "GOTOOLCHAIN=local" in command
    assert "sudo go run" not in command


def test_pact_go_build_directory_is_outside_native_library_search_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Isolate Go archives without disabling native linker-input validation."""

    workflow = yaml.safe_load(PACT_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["message-provider-verify"]
    steps = job["steps"]
    prepare = next(
        step for step in steps if step.get("name") == "Prepare Go build directory"
    )
    # runner context is not valid in job-level env. Configure later steps via
    # GITHUB_ENV after the runner has provided its actual temporary directory.
    assert "GITHUB_ENV" in prepare["run"]
    runner_temp = tmp_path / "runner temporary files"
    runner_temp.mkdir()
    env_file = tmp_path / "github-env"
    monkeypatch.setenv("RUNNER_TEMP", str(runner_temp))
    monkeypatch.setenv("GITHUB_RUN_ID", "123")
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "2")
    monkeypatch.setenv("GITHUB_ENV", str(env_file))
    monkeypatch.delenv("GOTMPDIR", raising=False)
    result = _run_coverage_shape_checks(prepare["run"], tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    go_tmpdir = runner_temp / "pact-go-build-123-2"
    assert env_file.read_text(encoding="utf-8") == f"GOTMPDIR={go_tmpdir}\n"
    assert go_tmpdir.is_dir()
    assert go_tmpdir.stat().st_mode & 0o777 == 0o700

    install = next(
        step for step in steps if step.get("name") == "Install Pact FFI library"
    )
    assert steps.index(prepare) < steps.index(install)
    assert 'GOTMPDIR="$GOTMPDIR"' in install["run"]
    for env in (job.get("env", {}), *(step.get("env", {}) for step in steps)):
        assert "GOTMPDIR" not in env
        assert "TMPDIR" not in env
        assert "CGO_LDFLAGS_ALLOW" not in env


def test_cross_browser_e2e_is_nightly_while_live_pr_smoke_remains() -> None:
    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    nightly = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    jobs = nightly["jobs"]
    browser = jobs["browser-matrix"]

    assert "e2e-tests-cross-browser" not in ci["jobs"]
    assert "e2e-tests-cross-browser" not in ci["jobs"]["ci-success"]["needs"]
    assert ci["jobs"]["frontend-tests"]["with"]["run-lighthouse"] is False
    chromium = [
        entry
        for entry in browser["strategy"]["matrix"]["include"]
        if entry["browser"] == "chromium"
    ]
    assert [entry["shard-index"] for entry in chromium] == [1, 2, 3, 4]
    assert all(entry["shard-total"] == 4 for entry in chromium)
    assert {entry["browser"] for entry in browser["strategy"]["matrix"]["include"]} == {
        "chromium",
        "firefox",
        "webkit",
        "mobile-webkit",
    }
    assert browser["if"] == "${{ github.ref == 'refs/heads/main' }}"
    live_path = REPOSITORY_ROOT / ".github" / "workflows" / "live-acceptance.yml"
    live = yaml.safe_load(live_path.read_text(encoding="utf-8"))
    assert "pull_request" in _workflow_triggers(live)


def test_trivy_job_id_matches_stable_code_scanning_configuration() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    jobs = workflow["jobs"]

    assert "docker-security-scan" in jobs
    assert "docker-security" not in jobs
    assert "docker-security-scan" in jobs["ci-success"]["needs"]

    blocking_script = jobs["ci-success"]["steps"][0]["run"]
    assert "needs.docker-security-scan.result" in blocking_script
    assert "needs.docker-security.result" not in blocking_script


def test_trivy_sarif_categories_preserve_main_configuration_keys() -> None:
    ci_workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    image_upload = next(
        step
        for step in ci_workflow["jobs"]["docker-security-scan"]["steps"]
        if step.get("uses", "").startswith("github/codeql-action/upload-sarif@")
    )
    assert image_upload["with"]["category"] == (
        ".github/workflows/ci.yml:docker-security-scan"
    )

    security_workflow = yaml.safe_load(
        SECURITY_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    security_uploads = [
        step
        for step in security_workflow["jobs"]["docker-security"]["steps"]
        if step.get("uses", "").startswith("github/codeql-action/upload-sarif@")
    ]
    categories_by_sarif = {
        step["with"]["sarif_file"]: step["with"]["category"]
        for step in security_uploads
    }
    assert categories_by_sarif == {
        "trivy-fs.sarif": ".github/workflows/ci.yml:docker-security",
        "trivy-config.sarif": "trivy-config",
        "trivy-revocation-config.sarif": "trivy-revocation-config",
        "trivy-university-config.sarif": "trivy-university-config",
        "trivy-redis-compat-config.sarif": "trivy-redis-compat-config",
    }

    trivy_steps = [
        step
        for step in security_workflow["jobs"]["docker-security"]["steps"]
        if step.get("uses", "").startswith("aquasecurity/trivy-action@")
    ]
    assert trivy_steps
    assert all(
        step["with"]["limit-severities-for-sarif"] is True
        for step in trivy_steps
        if step["with"].get("format") == "sarif"
    )

    image_scan = next(
        step
        for step in ci_workflow["jobs"]["docker-security-scan"]["steps"]
        if step.get("uses", "").startswith("aquasecurity/trivy-action@")
    )
    assert image_scan["with"]["limit-severities-for-sarif"] is True
    assert image_scan["env"]["TRIVY_DB_REPOSITORY"] == "ghcr.io/aquasecurity/trivy-db:2"

    image_scan_steps = [
        step
        for step in ci_workflow["jobs"]["docker-security-scan"]["steps"]
        if step.get("uses", "").startswith("aquasecurity/trivy-action@")
    ]
    assert len(image_scan_steps) == 1
    assert image_scan_steps[0]["id"] == "trivy_scan"
    assert "continue-on-error" not in image_scan_steps[0]
    image_step_names = [
        step.get("name", "")
        for step in ci_workflow["jobs"]["docker-security-scan"]["steps"]
    ]
    assert not any("retry" in name.lower() for name in image_step_names)
    assert not any("first trivy" in name.lower() for name in image_step_names)
    assert not any("re-assert trivy" in name.lower() for name in image_step_names)


def test_reusable_trivy_materializes_and_validates_each_helm_chart() -> None:
    security_workflow = yaml.safe_load(
        SECURITY_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    steps = security_workflow["jobs"]["docker-security"]["steps"]
    steps_by_id = {step.get("id"): step for step in steps if step.get("id")}

    helm_setup = next(step for step in steps if step.get("name") == "Set up Helm")
    assert helm_setup["uses"] == (
        "azure/setup-helm@2f5e7bc67f1f9972ab16657bb795f36d8f04de0e"
    )
    assert re.fullmatch(r"4\.2\.\d+", str(helm_setup["with"]["version"]))

    dependency_build = next(
        step
        for step in steps
        if step.get("name") == "Build Helm dependencies for Trivy"
    )
    dependency_script = dependency_build["run"]
    _assert_helm_dependency_helper_invocation(dependency_script)

    build = next(
        step
        for step in steps
        if step.get("name") == "Build source-bound backend OCI archive"
    )
    assert build["uses"] == (
        "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069"
    )
    profiles = next(
        step
        for step in steps
        if step.get("name") == "Export backend OCI and prepare isolated Helm profiles"
    )
    assert profiles["env"] == {
        "SOURCE_SHA": "${{ github.sha }}",
        "SOURCE_REPOSITORY": "${{ github.repository }}",
    }
    profile_script = profiles["run"]
    assert '[[ "$(git rev-parse --verify HEAD)" == "$SOURCE_SHA" ]]' in profile_script
    assert "docker buildx build" in profile_script
    assert "--platform linux/amd64" in profile_script
    assert "--provenance=false" in profile_script
    assert "--sbom=false" in profile_script
    assert (
        '--label "org.opencontainers.image.source=https://github.com/${SOURCE_REPOSITORY}"'
        in profile_script
    )
    assert '--label "org.opencontainers.image.revision=${SOURCE_SHA}"' in profile_script
    assert '--tag "ghcr.io/${image_repository}/backend:${SOURCE_SHA}"' in profile_script
    assert '--output "type=oci,dest=${archive}"' in profile_script
    assert "--push" not in profile_script
    assert "prepare_trivy_backend_values.py" in profile_script
    assert '--archive "$archive"' in profile_script
    assert '--repository "$SOURCE_REPOSITORY"' in profile_script
    assert '--source-sha "$SOURCE_SHA"' in profile_script
    assert '--repository-root "$GITHUB_WORKSPACE"' in profile_script

    preflight = next(
        step
        for step in steps
        if step.get("name") == "Validate isolated Helm profiles before Trivy scans"
    )
    preflight_script = preflight["run"]
    assert "charts/revocation-store" in preflight_script
    assert "charts/university-ecosystem" in preflight_script
    assert "charts/redis-compat" in preflight_script
    assert "--values security/trivy-revocation-values.yaml" in preflight_script
    assert "--values security/trivy-university-values.yaml" in preflight_script
    assert "--values security/trivy-redis-compat-values.yaml" in preflight_script
    assert (
        'trivy config --config "$config" --misconfig-scanners helm' in preflight_script
    )
    assert (
        'type == "object" and (.Results | type == "array" and length > 0)'
        in preflight_script
    )
    assert 'grep -Fqi "Skipping chart"' in preflight_script
    assert 'grep -Fqi "missing in charts/"' in preflight_script
    assert 'grep -Fqi "Failed to render Chart files"' in preflight_script
    assert "pipefail" in preflight_script

    configuration = next(
        step
        for step in steps
        if step.get("name") == "Run Trivy configuration scanner (IaC)"
    )
    assert configuration["id"] == "trivy_config"
    assert configuration["with"]["trivy-config"] == (
        "security/trivy-university-config.yaml"
    )
    assert configuration["with"]["skip-dirs"] == (
        "charts/revocation-store,charts/university-ecosystem,charts/redis-compat"
    )
    assert configuration["continue-on-error"] is True
    assert configuration["with"]["exit-code"] == "1"

    chart_scans = {
        "trivy_revocation": (
            "charts/revocation-store",
            "${{ runner.temp }}/trivy-inputs/trivy-revocation-config.json",
            "trivy-revocation-config.sarif",
        ),
        "trivy_university": (
            "charts/university-ecosystem",
            "${{ runner.temp }}/trivy-inputs/trivy-university-config.json",
            "trivy-university-config.sarif",
        ),
        "trivy_redis_compat": (
            "charts/redis-compat",
            "${{ runner.temp }}/trivy-inputs/trivy-redis-compat-config.json",
            "trivy-redis-compat-config.sarif",
        ),
    }
    for scan_id, (chart, config_path, output) in chart_scans.items():
        scan = steps_by_id[scan_id]
        assert scan["continue-on-error"] is True
        assert scan["with"]["scan-ref"] == chart
        assert scan["with"]["trivy-config"] == config_path
        assert scan["with"]["output"] == output
        assert scan["with"]["exit-code"] == "1"

    assert yaml.safe_load(
        (REPOSITORY_ROOT / "security" / "trivy-revocation-config.yaml").read_text(
            encoding="utf-8"
        )
    )["misconfiguration"]["helm"]["values"] == ["security/trivy-revocation-values.yaml"]
    revocation_base = yaml.safe_load(
        (REPOSITORY_ROOT / "security" / "trivy-revocation-values.yaml").read_text(
            encoding="utf-8"
        )
    )
    assert revocation_base["applicationReleaseName"] == "trivy-scan"
    assert revocation_base["redis"]["fullnameOverride"] == "trivy-scan-revocation-redis"
    assert "image" not in revocation_base["redis"]

    profile_inputs = {
        "revocation": (
            "trivy-revocation-config.yaml",
            "trivy-revocation-values.yaml",
        ),
        "university": (
            "trivy-university-chart-config.yaml",
            "trivy-university-values.yaml",
        ),
        "redis-compat": (
            "trivy-redis-compat-config.yaml",
            "trivy-redis-compat-values.yaml",
        ),
    }
    for config_name, values_name in profile_inputs.values():
        config = yaml.safe_load(
            (REPOSITORY_ROOT / "security" / config_name).read_text(encoding="utf-8")
        )
        assert config["misconfiguration"]["scanners"] == ["helm"]
        assert config["misconfiguration"]["helm"]["values"] == [
            f"security/{values_name}"
        ]

    university_base = yaml.safe_load(
        (REPOSITORY_ROOT / "security" / "trivy-university-values.yaml").read_text(
            encoding="utf-8"
        )
    )
    assert university_base["global"]["environment"] == "development"
    redis_compat_base = yaml.safe_load(
        (REPOSITORY_ROOT / "security" / "trivy-redis-compat-values.yaml").read_text(
            encoding="utf-8"
        )
    )
    assert redis_compat_base == {}

    broad_config = yaml.safe_load(
        (REPOSITORY_ROOT / "security" / "trivy-university-config.yaml").read_text(
            encoding="utf-8"
        )
    )
    assert broad_config["misconfiguration"]["helm"]["values"] == []


def test_reusable_trivy_install_isolated_from_hosted_apt_mirror_drift() -> None:
    """Trivy must be checksum-bound and independent of hosted apt mirrors."""

    security_workflow = yaml.safe_load(
        SECURITY_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    install = next(
        step
        for step in security_workflow["jobs"]["docker-security"]["steps"]
        if step.get("name") == "Install checksum-pinned Trivy"
    )
    script = str(install["run"])

    assert install["env"] == {
        "TRIVY_VERSION": "0.75.0",
        "TRIVY_ARCHIVE_SHA256": (
            "c6e65abddb348e25f10549df887045629cf28cc72453cd1c63acb717316b3f3f"
        ),
    }
    assert "--proto '=https'" in script
    assert "--tlsv1.2" in script
    assert (
        "https://github.com/aquasecurity/trivy/releases/download/"
        "v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz"
    ) in script
    assert "sha256sum --check --strict" in script
    assert "apt-get" not in script
    assert "aquasecurity.github.io/trivy-repo" not in script
    assert "wget" not in script

    lines = [line.strip() for line in script.splitlines()]
    checksum_index = next(
        index
        for index, line in enumerate(lines)
        if "sha256sum --check --strict" in line
    )
    extract_index = next(
        index for index, line in enumerate(lines) if line.startswith("tar --extract")
    )
    install_index = next(
        index for index, line in enumerate(lines) if line.startswith("sudo install")
    )
    assert checksum_index < extract_index < install_index


def test_iac_scan_exceptions_use_supported_scoped_syntax() -> None:
    """Keep documented IaC exceptions active instead of silently ignored."""

    exception_files = (
        REPOSITORY_ROOT / ".github" / "workflows" / "lhci-linux.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "dast.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "build-orchestrated-linux.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "visual-audit.yml",
        REPOSITORY_ROOT / "Dockerfile.test",
        REPOSITORY_ROOT / "Dockerfile.protogen",
        REPOSITORY_ROOT / "k8s" / "backend" / "deployment.yaml",
        REPOSITORY_ROOT / "k8s" / "frontend" / "deployment.yaml",
    )
    assert all(
        "# checkov:skip" not in path.read_text(encoding="utf-8")
        for path in exception_files
    )

    security_workflow = yaml.safe_load(
        SECURITY_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    config_scan = next(
        step
        for step in security_workflow["jobs"]["docker-security"]["steps"]
        if step.get("name") == "Run Trivy configuration scanner (IaC)"
    )
    assert config_scan["with"]["trivyignores"] == ".trivyignore.yaml"

    trivy_ignore = yaml.safe_load(
        (REPOSITORY_ROOT / ".trivyignore.yaml").read_text(encoding="utf-8")
    )
    expected_exception_ids = [
        "KSV-0012",
        "KSV-0104",
        "KSV-0023",
        "KSV-0001",
        "KSV-0118",
        "KSV-0014",
        "KSV-0009",
        "KSV-0010",
        "KSV-0008",
        "KSV-0024",
    ]
    assert [
        entry["id"] for entry in trivy_ignore["misconfigurations"]
    ] == expected_exception_ids

    fixture_path = "k8s/kyverno/tests/disallow-host-access/host-access.yaml"
    scoped_fixture_entries = trivy_ignore["misconfigurations"][-2:]
    assert [entry["paths"] for entry in scoped_fixture_entries] == [
        [fixture_path],
        [fixture_path],
    ]
    assert [str(entry["expired_at"]) for entry in scoped_fixture_entries] == [
        "2027-03-15",
        "2027-03-15",
    ]
    assert all(
        set(entry) == {"id", "paths", "expired_at", "statement"}
        for entry in scoped_fixture_entries
    )


def test_trivy_fixture_preflight_is_ordered_pinned_and_nonprinting() -> None:
    workflow = yaml.safe_load(SECURITY_WORKFLOW_PATH.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["docker-security"]["steps"]
    preflight = next(
        step
        for step in steps
        if step.get("name")
        == "Verify the pinned Kyverno fixture before the Trivy configuration scan"
    )
    config_scan = next(
        step
        for step in steps
        if step.get("name") == "Run Trivy configuration scanner (IaC)"
    )

    assert steps.index(preflight) < steps.index(config_scan)
    assert preflight["shell"] == "bash"
    script = str(preflight["run"])
    version_command = 'version_output="$(trivy --version)"'
    version_guard = "grep -Fxq 'Version: 0.75.0'"
    assert version_command in script
    assert version_guard in script
    assert (
        script.index(version_command)
        < script.index(version_guard)
        < script.index("trivy config")
    )
    assert "--ignorefile=" in script
    assert "--format json" in script
    assert '--output "$report"' in script
    assert "trivy-host-access-noignore.json" in script
    assert "python3 scripts/quality/validate_trivy_kyverno_fixture.py" in script
    path_scope_proof = (
        "python3 -m unittest tests.test_validate_trivy_kyverno_fixture "
        "scripts.quality.prove_trivy_path_scope"
    )
    assert script.splitlines().count(path_scope_proof) == 1
    assert "set -euo pipefail" in script
    assert script.index("python3 scripts/quality/validate_trivy_kyverno_fixture.py") < (
        script.index(path_scope_proof)
    )
    assert "--format table" not in script
    assert not any(
        line.lstrip().startswith(("cat ", "tee ", "jq "))
        for line in script.splitlines()
    )


def test_checkov_sarif_filter_removes_only_source_backed_suppressions(tmp_path) -> None:
    suppressed = tmp_path / "suppressed.yml"
    suppressed.write_text(
        "workflow_dispatch: #checkov:skip=CKV_GHA_7:manual input is intentional\n",
        encoding="utf-8",
    )
    unsuppressed = tmp_path / "unsuppressed.yml"
    unsuppressed.write_text("workflow_dispatch:\n", encoding="utf-8")
    annotated = tmp_path / "annotated.yml"
    annotated.write_text(
        "checkov.io/skip1: CKV_K8S_43=the deployment pipeline pins the image\n",
        encoding="utf-8",
    )

    def result(path: str, rule_id: str = "CKV_GHA_7") -> dict[str, object]:
        return {
            "ruleId": rule_id,
            "locations": [
                {
                    "physicalLocation": {
                        "artifactLocation": {"uri": path},
                        "region": {"startLine": 1, "endLine": 1},
                    }
                }
            ],
        }

    document: dict[str, object] = {
        "runs": [
            {
                "results": [
                    result("suppressed.yml"),
                    result("annotated.yml", "CKV_K8S_43"),
                    result("unsuppressed.yml"),
                ]
            }
        ]
    }

    assert filter_suppressed_results(document, tmp_path) == 2
    assert len(document["runs"][0]["results"]) == 1
    assert (
        document["runs"][0]["results"][0]["locations"][0]["physicalLocation"][
            "artifactLocation"
        ]["uri"]
        == "unsuppressed.yml"
    )


def test_checkov_workflow_filters_sarif_before_upload() -> None:
    workflow = yaml.safe_load(CHECKOV_WORKFLOW_PATH.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["checkov"]["steps"]
    filter_index = next(
        index
        for index, step in enumerate(steps)
        if step.get("name") == "Remove inline-suppressed results from SARIF"
    )
    upload_index = next(
        index
        for index, step in enumerate(steps)
        if step.get("uses", "").startswith("github/codeql-action/upload-sarif@")
    )
    assert filter_index < upload_index
    assert steps[filter_index]["if"] == "always()"
    assert steps[filter_index]["run"] == (
        "python scripts/quality/filter_checkov_sarif.py results.sarif "
        "--output-path filtered-results.sarif"
    )
    assert steps[upload_index]["with"]["sarif_file"] == "filtered-results.sarif"


def test_e2e_coverage_is_chromium_opt_in_and_staged_for_codecov() -> None:
    e2e_workflow = yaml.safe_load(E2E_WORKFLOW_PATH.read_text(encoding="utf-8"))
    call = _workflow_triggers(e2e_workflow)["workflow_call"]
    inputs = call["inputs"]
    assert inputs["collect-coverage"]["default"] is False
    assert "CODECOV_TOKEN" not in call.get("secrets", {})

    steps = e2e_workflow["jobs"]["e2e"]["steps"]
    merge_step = next(
        step
        for step in steps
        if step.get("name") == "Merge Chromium JavaScript coverage"
    )
    assert "inputs.collect-coverage" in merge_step["if"]
    assert "inputs.browser == 'chromium'" in merge_step["if"]
    assert "merge-playwright-coverage.mjs" in merge_step["run"]
    merger_test_step = next(
        step for step in steps if step.get("name") == "Verify E2E coverage merger"
    )
    assert merger_test_step["run"] == "npm run test:e2e:coverage-tool"

    artifact_step = next(
        step for step in steps if step.get("name") == "Upload E2E coverage artifact"
    )
    assert "inputs.collect-coverage" in artifact_step["if"]
    assert "inputs.browser == 'chromium'" in artifact_step["if"]
    assert artifact_step["with"]["path"] == "frontend/coverage/e2e/"
    assert not any(
        str(step.get("uses", "")).startswith("codecov/codecov-action@")
        for step in steps
    )
    assert e2e_workflow["permissions"] == {"contents": "read"}
    assert e2e_workflow["jobs"]["e2e"]["permissions"] == {
        "contents": "read",
        "actions": "read",
    }

    ci_workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    staging = next(
        step
        for step in ci_workflow["jobs"]["coverage-policy-gate"]["steps"]
        if step.get("name") == "Stage trusted Codecov reports"
    )
    assert "frontend/coverage/lcov.info" in staging["run"]
    assert "artifacts/coverage/codecov/frontend.lcov" in staging["run"]

    nightly = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    browser = nightly["jobs"]["browser-matrix"]
    assert browser["with"]["collect-coverage"] == "${{ matrix.browser == 'chromium' }}"
    assert "e2e-tests" not in ci_workflow["jobs"]


def test_codecov_oidc_permissions_are_scoped_to_trusted_upload_job() -> None:
    """Only the trusted main-branch uploader receives an OIDC token."""

    reusable_workflows = (
        (BACKEND_WORKFLOW_PATH, "unit-tests"),
        (FRONTEND_WORKFLOW_PATH, "unit-tests"),
        (E2E_WORKFLOW_PATH, "e2e"),
        (GO_WORKFLOW_PATH, "test"),
    )
    for workflow_path, upload_job_name in reusable_workflows:
        workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
        call = _workflow_triggers(workflow)["workflow_call"]
        assert workflow["permissions"] == {"contents": "read"}
        assert "CODECOV_TOKEN" not in call.get("secrets", {})
        expected_permissions = {"contents": "read"}
        if workflow_path == E2E_WORKFLOW_PATH:
            expected_permissions["actions"] = "read"
        assert workflow["jobs"][upload_job_name]["permissions"] == expected_permissions
        assert not any(
            str(step.get("uses", "")).startswith("codecov/codecov-action@")
            for step in workflow["jobs"][upload_job_name]["steps"]
        )

    nightly = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    assert nightly["permissions"] == {"contents": "read"}
    assert "CODECOV_TOKEN" not in NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8")
    for job_name in ("backend-full", "backend-integration"):
        assert nightly["jobs"][job_name]["permissions"] == {"contents": "read"}
    assert nightly["jobs"]["browser-matrix"]["permissions"] == {
        "contents": "read",
        "actions": "read",
    }

    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    trusted = ci["jobs"]["codecov-upload"]
    assert trusted["permissions"] == {"contents": "read", "id-token": "write"}
    assert "github.ref == 'refs/heads/main'" in trusted["if"]
    uploads = [
        step
        for step in trusted["steps"]
        if str(step.get("uses", "")).startswith("codecov/codecov-action@")
    ]
    expected_reports = {
        "python": "artifacts/coverage/codecov/python.xml",
        "frontend": "artifacts/coverage/codecov/frontend.lcov",
        "go-gateway": "artifacts/coverage/codecov/go-gateway.out",
        "go-ws-hub": "artifacts/coverage/codecov/go-ws-hub.out",
        "go-file-processor": "artifacts/coverage/codecov/go-file-processor.out",
        "go-shared": "artifacts/coverage/codecov/go-shared.out",
        "rust-native": "artifacts/coverage/codecov/rust-native.json",
        "rust-wasm-sanitizer": ("artifacts/coverage/codecov/rust-wasm-sanitizer.json"),
        "rust-crypto": "artifacts/coverage/codecov/rust-crypto.json",
    }
    assert len(uploads) == len(expected_reports)
    assert {step["with"]["flags"] for step in uploads} == set(expected_reports)
    for upload in uploads:
        settings = upload["with"]
        flag = settings["flags"]
        assert settings["files"] == expected_reports[flag]
        assert settings["use_oidc"] is True
        assert settings["disable_search"] is True
        assert settings["fail_ci_if_error"] is True
        assert settings["name"] == f"trusted-main-{flag}-${{{{ github.sha }}}}"


def test_sbom_go_gate_uses_symbol_aware_reachable_vulnerability_analysis() -> None:
    """Keep full OSV reporting while blocking every reachable Go vulnerability."""

    workflow = yaml.safe_load(SBOM_WORKFLOW_PATH.read_text(encoding="utf-8"))
    report_job = workflow["jobs"]["sbom-go"]
    report_script = "\n".join(str(step.get("run", "")) for step in report_job["steps"])
    assert '"$OSV_SCANNER_BIN" scan source --recursive --format sarif' in report_script
    assert any(
        str(step.get("uses", "")).startswith("github/codeql-action/upload-sarif@")
        for step in report_job["steps"]
    )

    gate_steps = workflow["jobs"]["vuln-gate"]["steps"]
    install = next(
        step for step in gate_steps if step.get("name") == "Install govulncheck"
    )
    assert re.fullmatch(
        r"go install golang.org/x/vuln/cmd/govulncheck@v?\d+\.\d+\.\d+",
        install["run"],
    )

    scan = next(
        step
        for step in gate_steps
        if step.get("name") == "Go — govulncheck reachable vulnerability gate"
    )
    scan_script = scan["run"]
    expected_packages = (
        "./services/gateway/...",
        "./services/ws-hub/...",
        "./services/file-processor/...",
        "./services/cmd/uni-cli/...",
        "./services/pkg/logging/...",
        "./services/pkg/spiffe/...",
        "./services/pkg/spicedb/...",
    )
    assert scan_script.strip().startswith("govulncheck \\")
    assert all(package in scan_script for package in expected_packages)
    assert "osv-scanner" not in scan_script
    assert "max_cvss" not in scan_script
    assert "score < 0" not in scan_script

    reusable_audit = (
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-security-audit.yml"
    ).read_text(encoding="utf-8")
    assert re.search(
        r"go install golang.org/x/vuln/cmd/govulncheck@v?\d+\.\d+\.\d+",
        reusable_audit,
    )
    assert "govulncheck@v1.5.0" not in reusable_audit


def test_dependency_audit_scanners_and_rust_policy_are_exactly_pinned() -> None:
    """Keep scanner behavior and RustSec severity policy reproducible."""

    project = tomllib.loads(
        (REPOSITORY_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    )
    security_dependencies = project["dependency-groups"]["security"]
    assert "pip-audit==2.10.1" in security_dependencies
    assert not any(
        dependency.startswith("pip-audit") and dependency != "pip-audit==2.10.1"
        for dependency in security_dependencies
    )
    dev_dependencies = project["dependency-groups"]["dev"]
    assert "pip-audit==2.10.1" in dev_dependencies
    assert not any(
        dependency.startswith("pip-audit") and dependency != "pip-audit==2.10.1"
        for dependency in dev_dependencies
    )
    uv_overrides = project["tool"]["uv"]["override-dependencies"]
    assert "pip>=26.2.0" in uv_overrides

    lock = tomllib.loads((REPOSITORY_ROOT / "uv.lock").read_text(encoding="utf-8"))
    pip_audit_packages = [
        package for package in lock["package"] if package.get("name") == "pip-audit"
    ]
    assert [package["version"] for package in pip_audit_packages] == ["2.10.1"]
    pip_packages = [
        package for package in lock["package"] if package.get("name") == "pip"
    ]
    assert [package["version"] for package in pip_packages] == ["26.2.1"]

    sbom_text = SBOM_WORKFLOW_PATH.read_text(encoding="utf-8")
    cargo_audit_versions = re.findall(
        r"cargo install cargo-audit --version (\d+\.\d+\.\d+) --locked",
        sbom_text,
    )
    assert len(cargo_audit_versions) == 3
    assert len(set(cargo_audit_versions)) == 1

    audit_config = tomllib.loads(RUST_AUDIT_CONFIG_PATH.read_text(encoding="utf-8"))
    assert audit_config["advisories"] == {
        "ignore": [],
        "severity_threshold": "high",
    }
    assert DEPENDENCY_AUDIT_VALIDATOR_PATH.is_file()
    assert OSV_BATCH_AUDIT_PATH.is_file()


def test_pytest_asyncio_import_is_clean_under_python314_deprecation_errors() -> None:
    """Keep the Python 3.14 test runner free of import-time deprecation errors."""

    result = subprocess.run(  # noqa: S603 -- trusted interpreter, fixed import probe
        [
            sys.executable,
            "-W",
            "error::DeprecationWarning",
            "-c",
            "import pytest_asyncio",
        ],
        cwd=REPOSITORY_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_sbom_python_and_rust_audits_capture_then_validate_reports() -> None:
    """Require report validation to distinguish findings from scanner failures."""

    workflow = yaml.safe_load(SBOM_WORKFLOW_PATH.read_text(encoding="utf-8"))
    gate = workflow["jobs"]["vuln-gate"]
    # The push gate carries a distinct name so the skipped push job on pull
    # requests cannot satisfy the required PR context of ``vuln-gate-pr``.
    assert gate["name"] == "Vulnerability gate (CRITICAL/HIGH, main)"
    assert (
        workflow["jobs"]["vuln-gate-pr"]["name"] == "Vulnerability gate (CRITICAL/HIGH)"
    )
    # A cold gate compiles cargo-audit and runs Python, Go, and Rust network
    # scanners sequentially; fifteen minutes is too close to observed cold time.
    assert gate["timeout-minutes"] >= 30
    gate_steps = gate["steps"]
    gate_step_names = {step.get("name") for step in gate_steps}
    python_name = "Python — known-vulnerability allowlist gate"
    rust_name = "Rust — high/critical/unknown vulnerability gate"
    assert python_name in gate_step_names
    assert rust_name in gate_step_names

    python_script = next(
        step["run"] for step in gate_steps if step.get("name") == python_name
    )
    assert (
        "uv run --frozen --no-sync python scripts/osv_batch_audit.py" in python_script
    )
    assert "--requirement /tmp/requirements.txt" in python_script
    assert "--timeout 30" in python_script
    assert "--attempts 4" in python_script
    assert "--batch-size 100" in python_script
    assert "--output /tmp/pip-audit.json" in python_script
    assert "pip_audit_status=$?" in python_script
    assert "set +e" in python_script and "set -e" in python_script
    assert python_script.index("set +e") < python_script.index("pip_audit_status=$?")
    assert python_script.index("pip_audit_status=$?") < python_script.index("set -e")
    assert (
        "uv run --frozen --no-sync python scripts/check_dependency_audit_report.py pip"
    ) in python_script
    assert "--allowlist security/audit-allowlist.yaml" in python_script

    rust_script = next(
        step["run"] for step in gate_steps if step.get("name") == rust_name
    )
    assert 'cargo audit "${cargo_audit_fetch_args[@]}"' in rust_script
    assert '--file "../../$lockfile"' in rust_script
    assert '--json > "/tmp/rust-audit-reports/$report_name"' in rust_script
    assert "cargo_audit_status=$?" in rust_script
    assert "set +e" in rust_script and "set -e" in rust_script
    assert "scripts/check_dependency_audit_report.py cargo" in rust_script
    assert "--report-only" not in rust_script

    report_steps = workflow["jobs"]["sbom-rust"]["steps"]
    report_script = next(
        step["run"]
        for step in report_steps
        if step.get("name") == "Run cargo-audit report and validate output"
    )
    assert "cargo_audit_status=$?" in report_script
    assert "scripts/check_dependency_audit_report.py cargo" in report_script
    assert "--report-only" in report_script

    relevant_scripts = (python_script, rust_script, report_script)
    for script in relevant_scripts:
        assert "|| true" not in script
        assert "2>/dev/null" not in script
        assert "--ignore-vuln-file" not in script
        assert "uvx pip-audit" not in script
        assert "float(cvss)" not in script


def test_sbom_rust_audit_covers_every_tracked_lockfile() -> None:
    """Every Rust lockfile, including fuzz targets, must be audited fail-closed."""

    workflow = yaml.safe_load(SBOM_WORKFLOW_PATH.read_text(encoding="utf-8"))
    git_executable = which("git")
    assert git_executable is not None, "Git is required for repository contracts"
    tracked_result = subprocess.run(  # noqa: S603 -- resolved Git, fixed operation
        [git_executable, "ls-files", "-z", "--", "*Cargo.lock"],
        cwd=REPOSITORY_ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    tracked_lockfiles = {path for path in tracked_result.stdout.split("\0") if path}
    configured_lockfiles = {
        path.strip()
        for path in workflow["env"]["RUST_AUDIT_LOCKFILES"].splitlines()
        if path.strip()
    }

    assert configured_lockfiles == tracked_lockfiles
    assert any("/fuzz/" in path for path in configured_lockfiles)

    report_script = next(
        step["run"]
        for step in workflow["jobs"]["sbom-rust"]["steps"]
        if step.get("name") == "Run cargo-audit report and validate output"
    )
    gate_script = next(
        step["run"]
        for step in workflow["jobs"]["vuln-gate"]["steps"]
        if step.get("name") == "Rust — high/critical/unknown vulnerability gate"
    )
    for script in (report_script, gate_script):
        assert "while IFS= read -r lockfile" in script
        assert 'done <<< "$RUST_AUDIT_LOCKFILES"' in script
        assert 'cargo audit "${cargo_audit_fetch_args[@]}"' in script
        assert '--file "../../$lockfile"' in script
        assert 'report_name="${lockfile//\\//__}.json"' in script
        assert 'if [[ ! -f "../../$lockfile" ]]' in script
        assert "audit_count=$((audit_count + 1))" in script
        assert "if (( audit_count == 0 ))" in script

    artifact_step = next(
        step
        for step in workflow["jobs"]["sbom-rust"]["steps"]
        if step.get("name") == "Upload Rust audit artifact"
    )
    assert artifact_step["with"]["path"] == "rust-audit-reports/"


def test_reusable_python_audit_uses_the_same_fail_closed_validator() -> None:
    """Do not leave the duplicate active Python audit path fail-open."""

    workflow = yaml.safe_load(SECURITY_WORKFLOW_PATH.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["pip-audit"]["steps"]
    step_name = "Run Python known-vulnerability allowlist gate"
    assert step_name in {step.get("name") for step in steps}
    script = next(step["run"] for step in steps if step.get("name") == step_name)
    assert "uv run --frozen --no-sync python scripts/osv_batch_audit.py" in script
    assert "--requirement /tmp/requirements.txt" in script
    assert "--timeout 30" in script
    assert "--attempts 4" in script
    assert "--batch-size 100" in script
    assert "--output /tmp/pip-audit.json" in script
    assert "pip_audit_status=$?" in script
    assert "set +e" in script and "set -e" in script
    assert (
        "uv run --frozen --no-sync python scripts/check_dependency_audit_report.py pip"
    ) in script
    assert "--allowlist security/audit-allowlist.yaml" in script
    for unsafe in ("|| true", "2>/dev/null", "--ignore-vuln-file", "uvx pip-audit"):
        assert unsafe not in script

    npm_helper = (REPOSITORY_ROOT / "scripts" / "audit_dependencies.py").read_text(
        encoding="utf-8"
    )
    assert "collect_pip_advisories" not in npm_helper
    assert 'parser.add_argument("--pip"' not in npm_helper
    assert 'parser.add_argument("--npm"' in npm_helper


@pytest.mark.parametrize(
    "workflow_path,job_name",
    (
        (SBOM_WORKFLOW_PATH, "vuln-gate"),
        (SECURITY_WORKFLOW_PATH, "pip-audit"),
    ),
)
def test_python_audit_exports_exclude_local_workspace_editables(
    workflow_path: Path, job_name: str
) -> None:
    """pip-audit must receive third-party pins resolvable outside the checkout."""

    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    export_step = next(
        step
        for step in workflow["jobs"][job_name]["steps"]
        if step.get("name") == "Export Python requirements"
    )
    assert (
        "uv export --frozen --no-hashes --no-dev --no-emit-workspace"
        in export_step["run"]
    )


def test_cargo_audit_validator_has_no_runtime_pyyaml_dependency() -> None:
    """The Rust SBOM job invokes cargo validation before uv/PyYAML setup."""

    validator_module = ast.parse(
        DEPENDENCY_AUDIT_VALIDATOR_PATH.read_text(encoding="utf-8")
    )
    top_level_imports = {
        alias.name
        for statement in validator_module.body
        if isinstance(statement, ast.Import)
        for alias in statement.names
    }
    top_level_imports.update(
        statement.module
        for statement in validator_module.body
        if isinstance(statement, ast.ImportFrom) and statement.module is not None
    )
    assert "yaml" not in top_level_imports


def test_active_go_toolchain_pins_use_current_security_patch() -> None:
    """Executable Go surfaces use a pinned security-patched toolchain.

    Every Go surface, the bounded fuzz workflows included, uses the
    repository-wide Go 1.27.5 security patch: GO-2026-7038 has no fix on the
    1.26 line, and 1.27.5 also fixes GO-2026-7051/7052.
    """

    expected_version = "1.27.5"
    # The module `go` directives stay one patch behind the toolchain: the paired
    # WS-Hub benchmark builds the candidate with the base helper's image and
    # GOTOOLCHAIN=local, and the security fix comes from the pinned toolchain.
    manifest_expected_version = "1.26.11"
    workspace_expected_version = "1.27.5"
    manifests = (
        "go.mod",
        "go.work",
        "gen/go/go.mod",
        "services/cmd/uni-cli/go.mod",
        "services/file-processor/go.mod",
        "services/gateway/go.mod",
        "services/pkg/logging/go.mod",
        "services/pkg/spicedb/go.mod",
        "services/pkg/spiffe/go.mod",
        "services/ws-hub/go.mod",
    )
    for relative_path in manifests:
        directives = [
            line.split(maxsplit=1)[1]
            for line in (REPOSITORY_ROOT / relative_path)
            .read_text(encoding="utf-8")
            .splitlines()
            if line.startswith("go ")
        ]
        expected = (
            workspace_expected_version
            if relative_path == "go.work"
            else manifest_expected_version
        )
        assert directives == [expected], relative_path

    literal_version_workflows = (
        "benchmark.yml",
        "ci.yml",
        "go-fuzz.yml",
        "gitleaks.yml",
        "go-lint.yml",
        "go-mutation-diagnostic.yml",
        "manual-performance-evidence.yml",
        "nilaway.yml",
        "reusable-cache-deps.yml",
        "reusable-go-integration-tests.yml",
        "reusable-go-tests.yml",
        "reusable-security-audit.yml",
        "contract-tests.yml",
        "sbom.yml",
    )
    for workflow_name in literal_version_workflows:
        workflow_text = (
            REPOSITORY_ROOT / ".github" / "workflows" / workflow_name
        ).read_text(encoding="utf-8")
        assert '"1.26.4"' not in workflow_text, workflow_name
        assert '"1.26.5"' not in workflow_text, workflow_name
        assert '"1.26.9"' not in workflow_text, workflow_name
        assert '"1.26.10"' not in workflow_text, workflow_name
        assert '"1.26.11"' not in workflow_text, workflow_name
        assert '"1.26.12"' not in workflow_text, workflow_name
        assert '"1.27.4"' not in workflow_text, workflow_name
        assert '"1.27.3"' not in workflow_text, workflow_name
        assert '"1.27.2"' not in workflow_text, workflow_name
        assert f'"{expected_version}"' in workflow_text, workflow_name

    assert BENCHMARK_GO_IMAGE == (
        "docker.io/library/golang:1.27.5-bookworm@"
        "sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f"
    )


def test_pr_executed_go_jobs_never_persist_the_workflow_token() -> None:
    """PR-controlled Go tooling must not receive a persisted Git credential."""

    jobs = (
        ("ci.yml", "go-fuzz"),
        ("go-fuzz.yml", "fuzz"),
        ("nilaway.yml", "nilaway"),
        ("reusable-go-integration-tests.yml", "integration"),
    )
    for workflow_name, job_name in jobs:
        workflow = yaml.safe_load(
            (REPOSITORY_ROOT / ".github" / "workflows" / workflow_name).read_text(
                encoding="utf-8"
            )
        )
        checkout = next(
            step
            for step in workflow["jobs"][job_name]["steps"]
            if str(step.get("uses", "")).startswith("actions/checkout@")
        )
        assert checkout["with"]["persist-credentials"] is False, (
            workflow_name,
            job_name,
        )


def test_go_service_container_example_uses_canonical_immutable_toolchain() -> None:
    """The documented race-test container must match audited CI provenance."""

    services_agents = (REPOSITORY_ROOT / "services" / "AGENTS.md").read_text(
        encoding="utf-8"
    )
    assert BENCHMARK_GO_IMAGE in services_agents
    assert "golang:1.26.4-bookworm" not in services_agents


def test_go_integration_workflow_validates_service_input_before_shell_use() -> None:
    workflow_path = (
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-go-integration-tests.yml"
    )
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    job = workflow["jobs"]["integration"]

    assert job["env"]["SERVICE_DIRECTORY"] == "${{ inputs.service-directory }}"
    scripts = "\n".join(str(step.get("run", "")) for step in job["steps"])
    assert "${{ inputs.service-directory }}" not in scripts

    validation = next(
        step for step in job["steps"] if step.get("id") == "validate-service"
    )
    for service in (
        "services/gateway",
        "services/file-processor",
        "services/ws-hub",
    ):
        assert service in validation["run"]

    upload = next(
        step
        for step in job["steps"]
        if str(step.get("uses", "")).startswith("actions/upload-artifact@")
    )
    assert "inputs.service-directory" not in upload["with"]["path"]
    assert "steps.validate-service.outcome == 'success'" in upload["if"]


def test_e2e_postgres_healthcheck_uses_declared_credentials() -> None:
    workflow = yaml.safe_load(E2E_WORKFLOW_PATH.read_text(encoding="utf-8"))
    options = workflow["jobs"]["e2e"]["services"]["postgres"]["options"]

    assert "pg_isready -U test -d test_e2e" in options
    assert "--health-cmd pg_isready\n" not in options


def test_e2e_linux_build_memory_budget_keeps_both_limits_bounded() -> None:
    workflow = yaml.safe_load(E2E_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["e2e"]
    env = job["env"]

    assert env["FRONTEND_BUILD_MAX_RSS_MB"] == "2048"
    assert env["FRONTEND_BUILD_MAX_OLD_SPACE_MB"] == "1536"


def test_frontend_build_memory_budget_keeps_native_headroom_bounded() -> None:
    workflow = yaml.safe_load(FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    env = workflow["jobs"]["build"]["env"]

    # RSS includes Rolldown's native worker pool in addition to V8's bounded
    # heap, so the process ceiling must retain finite native-memory headroom.
    assert env["FRONTEND_BUILD_MAX_RSS_MB"] == "2048"
    assert env["FRONTEND_BUILD_MAX_OLD_SPACE_MB"] == "1536"
    assert env["ROLLDOWN_WORKER_THREADS"] == "2"


def test_linux_build_reproducibility_gate_canonicalizes_known_metadata() -> None:
    workflow = yaml.safe_load(
        BUILD_ORCHESTRATED_LINUX_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    run = next(
        step["run"]
        for step in workflow["jobs"]["build-validation"]["steps"]
        if step.get("name") == "Run build-orchestrated.mjs × N"
    )

    assert "SHELL_STABLE_HASH=$(sed -E" in run
    assert 'nonce="__CSP_NONCE__"' in run
    assert "match-updated-at" in run
    assert "SW_STABLE_HASH=$(sed -E" in run
    assert "_shell\\.html" in run
    assert '"url":"_shell.html"' in run
    assert '"url":"offline.html"' in run
    assert '"${SHELL_STABLE_HASHES[$i]}"' in run
    assert '"${SW_STABLE_HASHES[$i]}"' in run
    assert "grep -q 'nonce=\"__CSP_NONCE__\"'" in run


def test_e2e_wasm_build_retries_transient_binaryen_downloads() -> None:
    workflow = yaml.safe_load(E2E_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["e2e"]
    assert job["env"]["SKIP_WASM_BUILD"] == "1"

    build_step = next(
        step for step in job["steps"] if step.get("name") == "Build WASM modules"
    )
    run = build_step["run"]
    assert build_step["env"]["SKIP_WASM_BUILD"] == "0"
    assert "for attempt in 1 2 3" in run
    assert "wasm-pack build rust-crypto --target web --release" in run
    assert "wasm-pack build wasm-sanitizer --target web --release" in run
    assert "sleep 10" in run
    assert "WASM build failed after 3 attempts" in run


def test_e2e_playwright_install_retries_and_ignores_stale_chrome_apt_source() -> None:
    workflow = yaml.safe_load(E2E_WORKFLOW_PATH.read_text(encoding="utf-8"))
    install_step = next(
        step
        for step in workflow["jobs"]["e2e"]["steps"]
        if step.get("name") == "Install Playwright"
    )
    assert install_step["run"].strip() == (
        'bash ../scripts/ci/install-playwright-with-deps.sh "$BROWSER"'
    )

    helper = (
        REPOSITORY_ROOT / "scripts" / "ci" / "install-playwright-with-deps.sh"
    ).read_text(encoding="utf-8")

    assert "google-chrome.list" in helper
    assert "google-chrome.sources" in helper
    assert "for attempt in 1 2 3" in helper
    assert 'npx playwright install --with-deps "${browsers[@]}"' in helper
    assert 'npx playwright install-deps --dry-run "${browsers[@]}"' in helper
    assert 'npx playwright install "${browsers[@]}"' in helper
    assert "PLAYWRIGHT_SKIP_SYSTEM_DEPS must be 0/false or 1/true" in helper
    assert "system dependency probe failed" in helper
    assert "Playwright installation failed after 3 attempts" in helper

    assert install_step["env"]["PLAYWRIGHT_SKIP_SYSTEM_DEPS"] == "1"


def test_e2e_playwright_browser_cache_is_lock_bound_and_narrow() -> None:
    workflow = yaml.safe_load(E2E_WORKFLOW_PATH.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["e2e"]["steps"]
    restore_step = next(
        step for step in steps if step.get("name") == "Restore Playwright browser cache"
    )
    save_step = next(
        step for step in steps if step.get("name") == "Save Playwright browser cache"
    )

    # Public actions/cache commit identifier, not credential material.
    expected_cache_action = (
        "55cc8345863c7cc4c66a329aec7e433d2d1c52a9"  # pragma: allowlist secret
    )
    assert restore_step["uses"] == "actions/cache/restore@" + expected_cache_action
    assert save_step["uses"] == "actions/cache/save@" + expected_cache_action
    assert restore_step["with"]["path"] == "~/.cache/ms-playwright"
    assert save_step["with"]["path"] == "~/.cache/ms-playwright"

    cache_key = restore_step["with"]["key"]
    assert cache_key == save_step["with"]["key"]
    assert cache_key.startswith("playwright-browsers-v1-")
    assert "${{ runner.os }}" in cache_key
    assert "inputs.browser == 'mobile-webkit' && 'webkit' || inputs.browser" in (
        cache_key
    )
    assert "hashFiles('frontend/package-lock.json')" in cache_key
    assert "node_modules" not in cache_key
    assert "frontend/playwright-report" not in cache_key
    assert "steps.restore_playwright_browser_cache.outputs.cache-hit" in save_step["if"]


def test_all_linux_playwright_bootstraps_use_the_resilient_helper() -> None:
    helper = REPOSITORY_ROOT / "scripts" / "ci" / "install-playwright-with-deps.sh"
    assert helper.is_file()
    helper_text = helper.read_text(encoding="utf-8")
    for workflow_path in (
        E2E_WORKFLOW_PATH,
        REPOSITORY_ROOT / ".github" / "workflows" / "unauthenticated-routes-smoke.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "admin-smoke-monitoring.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "visual-audit.yml",
    ):
        workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
        install_steps = [
            step
            for job in workflow.get("jobs", {}).values()
            if isinstance(job, dict)
            for step in job.get("steps", [])
            if isinstance(step, dict)
            and (
                "playwright install --with-deps" in str(step.get("run", ""))
                or "install-playwright-with-deps.sh" in str(step.get("run", ""))
            )
        ]
        assert install_steps, f"{workflow_path.name} has no Playwright bootstrap"
        assert all(
            "install-playwright-with-deps.sh" in str(step["run"])
            for step in install_steps
        )

    assert "set -euo pipefail" in helper_text
    assert "Acquire::Retries" not in helper_text
    assert "exit 1" in helper_text

    # The hosted reusable E2E lane is the only caller opting out of the apt
    # bootstrap. Local and standalone smoke/audit workflows must retain the
    # helper's default full dependency installation.
    e2e_workflow = yaml.safe_load(E2E_WORKFLOW_PATH.read_text(encoding="utf-8"))
    e2e_install = next(
        step
        for step in e2e_workflow["jobs"]["e2e"]["steps"]
        if step.get("name") == "Install Playwright"
    )
    assert e2e_install["env"]["PLAYWRIGHT_SKIP_SYSTEM_DEPS"] == "1"
    for workflow_path in (
        REPOSITORY_ROOT / ".github" / "workflows" / "unauthenticated-routes-smoke.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "admin-smoke-monitoring.yml",
        REPOSITORY_ROOT / ".github" / "workflows" / "visual-audit.yml",
    ):
        workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
        for job in workflow.get("jobs", {}).values():
            for step in job.get("steps", []):
                if "install-playwright-with-deps.sh" in str(step.get("run", "")):
                    assert "PLAYWRIGHT_SKIP_SYSTEM_DEPS" not in step.get("env", {})


def test_cross_browser_navigation_retries_only_transient_abort_errors() -> None:
    source = (
        REPOSITORY_ROOT / "frontend" / "tests" / "e2e" / "utils" / "navigation.ts"
    ).read_text(encoding="utf-8")

    assert "NS_BINDING_ABORTED" in source
    assert "net::ERR_ABORTED" in source
    assert "MAX_ATTEMPTS = 3" in source
    assert "waitForTimeout(250 * attempt)" in source
    assert "if (!TRANSIENT_NAVIGATION_ERROR.test(message)" in source


def test_go_coverage_artifacts_are_staged_for_trusted_codecov_upload() -> None:
    workflow = yaml.safe_load(GO_WORKFLOW_PATH.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["test"]["steps"]
    upload = next(
        step for step in steps if step.get("name") == "Upload coverage artifacts"
    )
    assert "coverage.out" in upload["with"]["path"]
    assert upload["with"]["name"] == "${{ steps.artifact-name.outputs.name }}"
    artifact_name = next(
        step for step in steps if step.get("name") == "Generate artifact name"
    )
    assert artifact_name["env"]["RUN_ATTEMPT"] == "${{ github.run_attempt }}"
    assert "go-coverage-$SANITIZED-attempt-${RUN_ATTEMPT}" in artifact_name["run"]

    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    go_matrix = ci["jobs"]["go-tests"]["strategy"]["matrix"]["include"]
    assert {entry["coverage-threshold"] for entry in go_matrix} == {100}
    staging = next(
        step
        for step in ci["jobs"]["coverage-policy-gate"]["steps"]
        if step.get("name") == "Stage trusted Codecov reports"
    )
    for report in (
        "go-gateway.out",
        "go-ws-hub.out",
        "go-file-processor.out",
        "go-shared.out",
    ):
        assert f"artifacts/coverage/codecov/{report}" in staging["run"]


def test_go_integration_is_blocking_while_full_chaos_stays_nightly() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    nightly_workflow = yaml.safe_load(
        NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    blocking_script = workflow["jobs"]["ci-success"]["steps"][0]["run"]

    for job_name in (
        "go-integration-ws-hub",
        "go-integration-file-processor",
        "go-integration-gateway",
    ):
        assert f"needs.{job_name}.result" in blocking_script

    # Full load/chaos remains in the intentionally longer nightly workflow.
    assert "chaos-tests" not in workflow["jobs"]
    assert "chaos-loadtest-orchestrator" not in workflow["jobs"]
    assert "load-and-chaos" not in workflow["jobs"]
    assert "Load and Chaos Resilience Tests" not in CI_WORKFLOW_PATH.read_text(
        encoding="utf-8"
    )
    assert {"chaos-tests", "chaos-loadtest-orchestrator", "load-and-chaos"} <= set(
        nightly_workflow["jobs"]
    )
    assert nightly_workflow["jobs"]["load-and-chaos"]["name"] == (
        "Load and chaos resilience"
    )
    assert nightly_workflow["jobs"]["load-and-chaos"]["timeout-minutes"] == 45


def test_blocking_ci_contains_no_mutation_evidence_execution() -> None:
    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    jobs = ci["jobs"]
    ci_success = jobs["ci-success"]
    gate = _step_named(ci_success, "Check all jobs passed")["run"].lower()

    assert not any("mutation" in job_id or "stryker" in job_id for job_id in jobs)
    assert not any(
        "mutation" in need or "stryker" in need for need in ci_success["needs"]
    )
    assert not any(
        token in gate
        for token in ("mutation", "stryker", "schemathesis", "chaos", "cross-browser")
    )
    assert {
        "coverage-policy-gate",
        "security-audit",
        "provenance-check",
        "openapi-verify",
    } <= set(ci_success["needs"])
    assert jobs["frontend-tests"]["with"]["run-lighthouse"] is False


def test_backend_mutation_evidence_remains_nightly_and_manual() -> None:
    nightly = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    nightly_triggers = _workflow_triggers(nightly)
    assert {"schedule", "workflow_dispatch"} <= set(nightly_triggers)
    caller = nightly["jobs"]["mutation-tests-full"]
    assert (
        caller["if"]
        == "${{ github.repository == 'egorribun/university_ecosystem' && github.ref == 'refs/heads/main' }}"
    )
    assert caller["uses"] == "./.github/workflows/reusable-full-backend-mutation.yml"

    full = yaml.safe_load(
        FULL_BACKEND_MUTATION_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    full_jobs = full["jobs"]
    plan = full_jobs["mutation-tests-full-plan"]
    mutation = full_jobs["mutation-tests-full"]
    aggregate = full_jobs["mutation-tests-full-aggregate"]
    assert mutation["strategy"]["matrix"]["shard"] == list(range(1, 129))
    assert mutation["strategy"]["max-parallel"] == 8
    assert plan["needs"] == [
        "verify-full-mutation-provenance",
        "mutation-tests-full-stats",
    ]
    plan_step = _step_named(plan, "Plan and budget every exact full mutation shard")
    assert "scripts/plan_mutmut_shards.py" in plan_step["run"]
    assert "--num-shards 128" in plan_step["run"]
    assert '--max-timeout-seconds "$MUTMUT_SHARD_CEILING_SECONDS"' in plan_step["run"]
    aggregate_step = _step_named(aggregate, "Merge and gate full mutation evidence")
    assert "--expected-shards 128" in aggregate_step["run"]
    assert "scripts/check_mutation_score.py --min-score 100" in aggregate_step["run"]

    manual = yaml.safe_load(
        MANUAL_MUTATION_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    assert "workflow_dispatch" in _workflow_triggers(manual)
    manual_jobs = manual["jobs"]
    assert manual_jobs["manual-mutation-stats"]["strategy"]["matrix"][
        "stats_shard"
    ] == list(range(8))
    assert manual_jobs["manual-mutation-tests"]["strategy"]["matrix"]["shard"] == list(
        range(1, 129)
    )
    assert manual_jobs["manual-mutation-tests"]["needs"] == "manual-mutation-stats"


def test_manual_incremental_mutation_keeps_deadline_and_exact_artifact_proof() -> None:
    manual = yaml.safe_load(
        MANUAL_MUTATION_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    jobs = manual["jobs"]
    mutation = jobs["manual-mutation-tests"]
    assert mutation["timeout-minutes"] == 360
    assert mutation["strategy"]["max-parallel"] == 20
    deadline = _step_named(mutation, "Record mutmut job deadline")["run"]
    assert "MUTMUT_JOB_DEADLINE_EPOCH" in deadline
    run = _step_named(
        mutation, "Run manual incremental mutmut (blocking, stats-derived budget)"
    )["run"]
    for invariant in (
        "scripts/plan_mutmut_shards.py",
        "--num-shards 128",
        "--max-timeout-seconds 20970",
        "--prepare-exact-execution",
        "--verify-exact-execution",
        "scripts/mutmut_ci_gate.py",
    ):
        assert invariant in run
    assert "MUTMUT_JOB_DEADLINE_EPOCH" in str(
        mutation.get("env", {})
    ) or "Record mutmut job deadline" in str(mutation["steps"])
    assert (
        _step_named(mutation, "Validate manual mutation evidence artifact")[
            "run"
        ].count("test -s")
        >= 3
    )
    for job_id in ("manual-mutation-stats", "manual-mutation-tests"):
        checkout = next(
            step
            for step in jobs[job_id]["steps"]
            if str(step.get("uses", "")).startswith("actions/checkout@")
        )
        assert checkout["with"]["persist-credentials"] is False


def test_pr_code_execution_never_receives_repository_ci_secret() -> None:
    workflow_text = CI_WORKFLOW_PATH.read_text(encoding="utf-8")
    workflow = yaml.safe_load(workflow_text)

    assert workflow["env"]["SECRET_KEY"] == ""
    assert "secrets.CI_TEST_SECRET_KEY" not in workflow_text


def test_reusable_node_cache_never_restores_stale_node_modules() -> None:
    """Dependency cache must contain only the lock-bound npm download store.

    Restoring ``node_modules`` from a broad prefix can silently combine an
    older executable tree with the current lockfile.  The reusable cache
    workflow therefore caches only ``~/.npm`` and always runs ``npm ci``.
    """

    workflow_path = (
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-cache-deps.yml"
    )
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["cache"]["steps"]
    cache_step = next(
        step
        for step in steps
        if isinstance(step, dict) and step.get("name") == "Cache Node.js dependencies"
    )
    cache_paths = str(cache_step["with"]["path"])
    assert "frontend/node_modules" not in cache_paths
    assert "~/.npm" in cache_paths
    assert "hashFiles('frontend/package-lock.json')" in cache_step["with"]["key"]
    assert "restore-keys" not in cache_step["with"]

    install_step = next(
        step
        for step in steps
        if isinstance(step, dict) and step.get("name") == "Install Node.js dependencies"
    )
    assert "if" not in install_step
    assert install_step["run"] == "npm ci --no-audit --no-fund"


def test_manual_mutation_evidence_is_isolated_from_required_ci_contexts() -> None:
    ci_workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    ci_text = CI_WORKFLOW_PATH.read_text(encoding="utf-8")
    workflow = yaml.safe_load(
        MANUAL_MUTATION_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    jobs = workflow["jobs"]

    # A manual workflow must never emit the required CI contexts.  GitHub
    # rulesets match check names across event types, so a workflow_dispatch
    # run with skipped PR-only work must not be able to satisfy protection.
    assert "workflow_dispatch" not in _workflow_triggers(ci_workflow)
    assert "github.event.inputs" not in ci_text
    assert ci_workflow["jobs"]["ci-success"]["name"] == "CI Success"

    assert set(_workflow_triggers(workflow)) == {"workflow_dispatch"}
    dispatch = _workflow_triggers(workflow)["workflow_dispatch"]
    assert isinstance(dispatch, dict)
    assert dispatch["inputs"]["backend_scope"] == {
        "description": "Choose the default incremental backend evidence or full backend evidence.",
        "required": True,
        "type": "choice",
        "default": "incremental",
        "options": ["incremental", "full"],
    }
    assert dispatch["inputs"]["mutation_base_sha"] == {
        "description": "Required strict-ancestor SHA for incremental backend evidence; ignored in full mode.",
        "required": False,
        "type": "string",
    }
    assert (
        jobs["manual-mutation-stats"]["if"]
        == "${{ inputs.backend_scope == 'incremental' }}"
    )
    assert (
        jobs["manual-mutation-tests"]["if"]
        == "${{ inputs.backend_scope == 'incremental' }}"
    )
    full_call = jobs["manual-full-backend-mutation"]
    assert full_call["if"] == "${{ inputs.backend_scope == 'full' }}"
    assert full_call["uses"] == "./.github/workflows/reusable-full-backend-mutation.yml"
    assert full_call["with"]["source_sha"] == "${{ github.sha }}"
    assert full_call["with"]["helm_artifact_name"] == (
        "${{ needs.manual-full-helm-dependencies.outputs.artifact_name }}"
    )
    assert jobs["manual-full-helm-dependencies"]["uses"] == (
        "./.github/workflows/reusable-helm-dependencies.yml"
    )
    assert jobs["manual-full-backend-scope-guard"]["if"] == (
        "${{ inputs.backend_scope == 'full' }}"
    )
    assert workflow["permissions"] == {"contents": "read"}
    assert workflow["concurrency"]["group"] == (
        "manual-mutation-evidence-${{ github.ref }}"
    )
    assert workflow["concurrency"]["cancel-in-progress"] is False
    assert all(
        isinstance(job.get("name"), str) and job["name"].startswith("Manual ")
        for job in jobs.values()
    )
    assert {job["name"] for job in jobs.values()}.isdisjoint(REQUIRED_CI_CONTEXTS)

    stats_job = jobs["manual-mutation-stats"]
    stats_upload = next(
        step
        for step in stats_job["steps"]
        if step.get("name") == "Upload manual mutmut stats shard"
    )
    assert stats_upload["with"]["name"] == (
        "manual-mutmut-stats-${{ github.run_id }}-${{ github.run_attempt }}-"
        "${{ matrix.stats_shard }}"
    )

    for job_name in ("manual-mutation-stats", "manual-mutation-tests"):
        mutation_scope = next(
            step
            for step in jobs[job_name]["steps"]
            if step.get("name") == "Resolve manual mutation comparison base"
        )
        scope_script = mutation_scope["run"]
        assert mutation_scope["env"]["MANUAL_BASE_SHA"] == (
            "${{ inputs.mutation_base_sha }}"
        )
        assert "scripts/resolve_mutation_base.py" in scope_script
        assert '--event-name "workflow_dispatch"' in scope_script
        assert '--manual-base-sha "$MANUAL_BASE_SHA"' in scope_script

    manual_mutation_job = jobs["manual-mutation-tests"]
    assert manual_mutation_job["strategy"]["matrix"]["shard"] == list(range(1, 129))
    assert manual_mutation_job["strategy"]["max-parallel"] == 20
    assert manual_mutation_job["timeout-minutes"] == 360
    manual_mutation_text = "\n".join(
        step.get("run", "")
        for step in manual_mutation_job["steps"]
        if isinstance(step, dict)
    )
    assert "--num-shards 128" in manual_mutation_text
    assert "scripts/mutmut_shard_budget.py" in manual_mutation_text
    assert "--max-timeout-seconds 20970" in manual_mutation_text
    assert "--metadata-startup-reserve-seconds 120" in manual_mutation_text
    assert '--prepare-exact-execution "$MUTMUT_EVIDENCE_DIR/execution-plan.json"' in (
        manual_mutation_text
    )
    assert '--verify-exact-execution "$MUTMUT_EVIDENCE_DIR/execution-plan.json"' in (
        manual_mutation_text
    )
    manual_upload = next(
        step
        for step in manual_mutation_job["steps"]
        if step.get("name") == "Upload manual mutation evidence"
    )
    assert manual_upload["with"]["name"] == (
        "manual-mutation-evidence-${{ github.run_id }}-${{ github.run_attempt }}-"
        "${{ matrix.shard }}"
    )
    assert "mutants/mutmut-exact-evidence/" in manual_upload["with"]["path"]

    stats_download = next(
        step
        for step in manual_mutation_job["steps"]
        if step.get("name") == "Download manual mutmut stats shards"
    )
    assert stats_download["with"]["pattern"] == (
        "manual-mutmut-stats-${{ github.run_id }}-*"
    )
    assert "if-no-artifact-found" not in stats_download["with"]
    require_stats = next(
        step
        for step in manual_mutation_job["steps"]
        if step.get("name") == "Require all manual mutmut stats shards"
    )
    assert "select_mutation_shard_artifacts stats" in require_stats["run"]
    assert "--family manual-stats" in require_stats["run"]
    assert "--candidates mutmut-stats-candidates" in require_stats["run"]


def test_mutation_execution_deadlines_and_evidence_are_owned_by_scheduled_lanes() -> (
    None
):
    manual = yaml.safe_load(
        MANUAL_MUTATION_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    manual_job = manual["jobs"]["manual-mutation-tests"]
    nightly = yaml.safe_load(
        FULL_BACKEND_MUTATION_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    nightly_job = nightly["jobs"]["mutation-tests-full"]

    assert (
        "mutation-tests-incremental"
        not in yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))["jobs"]
    )
    assert manual_job["timeout-minutes"] == 360
    assert (
        "MUTMUT_JOB_DEADLINE_EPOCH"
        in _step_named(manual_job, "Record mutmut job deadline")["run"]
    )
    manual_run = _step_named(
        manual_job, "Run manual incremental mutmut (blocking, stats-derived budget)"
    )["run"]
    assert "execution-proof.json" in manual_run
    assert "scripts/mutmut_ci_gate.py" in manual_run
    nightly_run = _step_named(nightly_job, "Plan and run exact full mutation shard")[
        "run"
    ]
    assert "--verify-exact-execution" in nightly_run
    assert "mutmut-full-plan" in nightly_run
    assert "Validate full mutation shard evidence artifact" in str(nightly_job["steps"])


def test_dispatchable_mutation_evidence_is_not_a_required_ci_context() -> None:
    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    manual = yaml.safe_load(
        MANUAL_MUTATION_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    assert "workflow_dispatch" in _workflow_triggers(manual)
    assert not any("mutation" in job_id or "stryker" in job_id for job_id in ci["jobs"])
    assert "manual-frontend-mutation-aggregate" in manual["jobs"]
    assert "manual-mutation-tests" in manual["jobs"]


def test_nightly_full_gate_contains_the_long_running_quality_suites() -> None:
    workflow = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    triggers = _workflow_triggers(workflow)
    assert triggers["schedule"][0]["cron"] == "0 1 * * *"
    jobs = workflow["jobs"]

    # Nightly remains a main-only caller. The mutation implementation is
    # shared with the explicitly scoped manual full-evidence route.
    helm_call = jobs["nightly-helm-dependencies"]
    assert (
        helm_call["if"]
        == "${{ github.repository == 'egorribun/university_ecosystem' && github.ref == 'refs/heads/main' }}"
    )
    assert helm_call["uses"] == "./.github/workflows/reusable-helm-dependencies.yml"
    assert helm_call["with"]["source_sha"] == "${{ github.sha }}"
    mutation_call = jobs["mutation-tests-full"]
    assert (
        mutation_call["if"]
        == "${{ github.repository == 'egorribun/university_ecosystem' && github.ref == 'refs/heads/main' }}"
    )
    assert mutation_call["needs"] == "nightly-helm-dependencies"
    assert mutation_call["uses"] == (
        "./.github/workflows/reusable-full-backend-mutation.yml"
    )
    assert mutation_call["with"]["source_sha"] == "${{ github.sha }}"
    assert mutation_call["with"]["helm_artifact_name"] == (
        "${{ needs.nightly-helm-dependencies.outputs.artifact_name }}"
    )
    full_workflow = yaml.safe_load(
        FULL_BACKEND_MUTATION_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    full_jobs = full_workflow["jobs"]
    assert {
        "verify-full-mutation-provenance",
        "mutation-tests-full-stats",
        "mutation-tests-full-plan",
        "mutation-tests-full",
        "mutation-tests-full-aggregate",
    } <= set(full_jobs)
    mutation_steps = full_jobs["mutation-tests-full-aggregate"]["steps"]
    export_step = next(
        step
        for step in mutation_steps
        if step.get("name") == "Merge and gate full mutation evidence"
    )
    assert "scripts/merge_mutmut_cicd_stats.py" in export_step["run"]
    assert "--expected-shards 128" in export_step["run"]
    assert "scripts/check_mutation_score.py --min-score 100" in export_step["run"]
    assert "mutmut export-cicd-stats" not in export_step["run"]

    assert jobs["go-integration"]["strategy"]["matrix"]["service-directory"] == [
        "services/gateway",
        "services/ws-hub",
        "services/file-processor",
    ]
    assert jobs["backend-integration"]["strategy"]["matrix"]["integration-shard"] == [
        0,
        1,
        2,
        3,
    ]
    assert jobs["backend-full"]["strategy"]["matrix"]["unit-shard"] == [0, 1, 2, 3]
    assert jobs["backend-full"]["with"]["run-unit-tests"] is True
    assert jobs["backend-full"]["with"]["num-shards"] == 4
    assert jobs["backend-integration"]["with"]["run-unit-tests"] is False
    assert jobs["backend-integration"]["with"]["integration-num-shards"] == 4
    assert "backend-integration" in jobs["notify-failure"]["needs"]
    cell_job = jobs["container-integration-cells"]
    assert cell_job["env"]["USE_TESTCONTAINERS_MINIO"] == "1"
    assert cell_job["env"]["USE_TESTCONTAINERS_SPICEDB"] == "1"
    cell_text = "\n".join(
        step.get("run", "") for step in cell_job["steps"] if isinstance(step, dict)
    )
    assert "test_s3_storage_integration.py" in cell_text
    assert "test_spicedb_integration.py" in cell_text
    browser_entries = jobs["browser-matrix"]["strategy"]["matrix"]["include"]
    assert {entry["browser"] for entry in browser_entries} == {
        "chromium",
        "firefox",
        "webkit",
        "mobile-webkit",
    }
    assert [
        entry["shard-index"]
        for entry in browser_entries
        if entry["browser"] == "chromium"
    ] == [1, 2, 3, 4]
    assert all(
        entry["shard-total"] == 4
        for entry in browser_entries
        if entry["browser"] == "chromium"
    )
    assert "always()" in jobs["notify-failure"]["if"]
    assert "mutation-tests-full" in jobs["notify-failure"]["needs"]
    assert "mutation-tests-full-stats" not in jobs["notify-failure"]["needs"]
    assert "mutation-tests-full-plan" not in jobs["notify-failure"]["needs"]
    assert "frontend-mutation-tests-full" in jobs["notify-failure"]["needs"]
    assert workflow["permissions"] == {"contents": "read"}
    assert jobs["notify-failure"]["permissions"] == {
        "contents": "read",
        "issues": "write",
    }
    assert jobs["notify-failure"]["timeout-minutes"] == 5
    nightly_kyverno_install = next(
        step
        for step in jobs["kyverno-test"]["steps"]
        if step.get("name") == "Install Kyverno CLI v1.19.1"
    )
    assert 'version="v1.19.1"' in nightly_kyverno_install["run"]
    assert (
        'archive="kyverno-cli_v1.19.1_linux_x86_64.tar.gz"'
        in nightly_kyverno_install["run"]
    )
    assert jobs["kyverno-test"]["timeout-minutes"] == 15
    assert jobs["miri"]["env"]["PROPTEST_DISABLE_FAILURE_PERSISTENCE"] == "1"
    assert jobs["miri"]["env"]["MIRIFLAGS"] == (
        "-Zmiri-tree-borrows -Zmiri-disable-isolation -Zmiri-isolation-error=warn"
    )
    chaos_job = jobs["load-and-chaos"]
    assert chaos_job["timeout-minutes"] == 45
    chaos_steps = "\n".join(
        f"{step.get('name', '')}\n{step.get('run', '')}"
        for step in chaos_job["steps"]
        if isinstance(step, dict)
    )
    assert "Prepare full chaos compose environment" in chaos_steps
    assert "Start the chaos dependency closure" in chaos_steps
    assert "docker-compose.ci-loadtest.yml" in chaos_steps
    assert "54321/test_ecosystem" in chaos_steps
    assert "Tear down full chaos compose stack" in chaos_steps


def test_nightly_chaos_starts_only_its_declared_compose_dependency_closure() -> None:
    """Keep the nightly chaos runner bounded to services the suite exercises.

    Compose follows ``depends_on`` recursively for targeted services.  Derive
    that graph from the same four layered manifests used by the workflow and
    pin the roots/closure so a future test or dependency change cannot silently
    start the 27-service production-like stack (or omit a required dependency).
    Optional ToxiProxy/real-MinIO chaos remains disabled in this workflow, as it
    has no corresponding service or endpoint configuration here.
    """

    nightly = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = nightly["jobs"]["load-and-chaos"]
    start_step = _provenance_step(job, "Start the chaos dependency closure")
    run_text = str(start_step["run"])
    assert (
        'docker compose "${CF[@]}" up -d --build backend gateway ws-hub outbox-worker'
    ) in run_text

    dependency_map: dict[str, set[str]] = {}
    for relative_path in (
        "docker-compose.yml",
        "docker-compose.infra.yml",
        "docker-compose.go.yml",
        "docker-compose.ci-loadtest.yml",
    ):
        compose = yaml.safe_load(
            (REPOSITORY_ROOT / relative_path)
            .read_text(encoding="utf-8")
            .replace("!override", "")
        )
        for service_name, service in compose["services"].items():
            depends_on = service.get("depends_on") or {}
            dependency_names = (
                depends_on.keys() if isinstance(depends_on, dict) else depends_on
            )
            dependency_map.setdefault(service_name, set()).update(dependency_names)

    roots = {"backend", "gateway", "ws-hub", "outbox-worker"}
    expected_closure = {
        "backend",
        "gateway",
        "ws-hub",
        "outbox-worker",
        "migrations",
        "minio-init",
        "nats",
        "revocation-valkey",
        "valkey",
        "postgres",
        "postgres-roles-init",
        "postgres-databases-init",
        "minio",
    }
    closure: set[str] = set()
    pending = list(roots)
    while pending:
        service_name = pending.pop()
        if service_name in closure:
            continue
        assert service_name in dependency_map, service_name
        closure.add(service_name)
        pending.extend(dependency_map[service_name])

    assert closure == expected_closure
    assert roots <= closure

    run_env = next(
        step.get("env", {})
        for step in job["steps"]
        if step.get("name") == "Run chaos and resilience tests"
    )
    assert "TOXIPROXY_URL" not in run_env
    assert "MINIO_PROXY_ENDPOINT" not in run_env
    assert "MINIO_DIRECT_ENDPOINT" not in run_env


def test_go_service_dockerfiles_package_local_spiffe_replacement() -> None:
    for service in ("gateway", "ws-hub", "file-processor"):
        dockerfile = (REPOSITORY_ROOT / "services" / service / "Dockerfile").read_text(
            encoding="utf-8"
        )
        assert "COPY services/pkg/spiffe ./services/pkg/spiffe" in dockerfile
        assert "COPY services/pkg/logging ./services/pkg/logging" in dockerfile


def test_go_fuzz_workflow_executes_all_service_fuzz_targets() -> None:
    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "go-fuzz.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    assert workflow["jobs"]["fuzz"]["timeout-minutes"] == 15
    setup_go = next(
        step
        for step in workflow["jobs"]["fuzz"]["steps"]
        if step.get("name") == "Set up Go"
    )
    assert setup_go["with"]["go-version"] == "1.27.5"
    text = "\n".join(
        step.get("run", "")
        for step in workflow["jobs"]["fuzz"]["steps"]
        if isinstance(step, dict)
    )
    assert "FuzzEstimateQueryDepth" in text
    assert "FuzzJWTValidation" in text
    assert "FuzzParseMessage" in text
    assert "FuzzParseResumeToken" in text
    fuzz_commands = [
        line.strip()
        for line in text.splitlines()
        if line.strip().startswith("bash ../../scripts/ci/run-go-fuzz.sh ")
    ]
    assert len(fuzz_commands) == 4
    # Go 1.27.5 includes the upstream fix for golang/go#75804, so retain the
    # full bounded smoke budget without relying on retries or ignored failures.
    assert all("-fuzztime=20s" in command for command in fuzz_commands)
    assert all("-parallel=1" in command for command in fuzz_commands)


def test_ci_ws_hub_fuzz_uses_deadline_margin() -> None:
    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "ci.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    job = workflow["jobs"]["go-fuzz"]
    setup_go = next(
        step
        for step in job["steps"]
        if step.get("uses", "").startswith("actions/setup-go@")
    )
    assert setup_go["with"]["go-version"] == "1.27.5"
    text = "\n".join(
        step.get("run", "") for step in job["steps"] if isinstance(step, dict)
    )
    fuzz_commands = [
        line.strip()
        for line in text.splitlines()
        if line.strip().startswith("bash ../../scripts/ci/run-go-fuzz.sh ")
    ]
    assert len(fuzz_commands) == 2
    assert all("-fuzztime=20s" in command for command in fuzz_commands)
    assert all("-parallel=1" in command for command in fuzz_commands)
    assert all("-timeout=3m" in command for command in fuzz_commands)


def test_python_fuzz_workflow_is_bounded() -> None:
    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "python-fuzz.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    job = workflow["jobs"]["fuzz"]
    assert job["timeout-minutes"] == 15
    assert job["env"] == {
        "DATABASE_URL": "sqlite+aiosqlite:///:memory:",
        "ENVIRONMENT": "testing",
        "SECRET_KEY": "",
    }
    steps = job["steps"]
    configure = next(
        step
        for step in steps
        if step.get("name") == "Configure ephemeral application secret"
    )
    fuzzer = next(step for step in steps if step.get("name") == "Run Atheris Fuzzer")
    assert steps.index(configure) < steps.index(fuzzer)
    assert 'secret="$(openssl rand -hex 32)"' in configure["run"]
    assert 'echo "::add-mask::$secret"' in configure["run"]
    assert "$GITHUB_ENV" in configure["run"]


def test_rust_fuzz_workflow_caches_every_declared_target_workspace() -> None:
    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "rust-fuzz.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    assert workflow["jobs"]["fuzz"]["timeout-minutes"] == 30
    assert workflow["jobs"]["fuzz-additional-rust-crates"]["timeout-minutes"] == 30
    cache_step = next(
        step
        for step in workflow["jobs"]["fuzz"]["steps"]
        if step.get("uses", "").startswith("actions/cache")
    )
    cache_paths = str(cache_step["with"]["path"])
    cache_key = str(cache_step["with"]["key"])

    for workspace in (
        "native/rust_ext/target/",
        "frontend/wasm-sanitizer/fuzz/target/",
        "frontend/rust-crypto/fuzz/target/",
    ):
        assert workspace in cache_paths

    for manifest in (
        "native/rust_ext/Cargo.toml",
        "frontend/wasm-sanitizer/fuzz/Cargo.toml",
        "frontend/rust-crypto/fuzz/Cargo.toml",
    ):
        assert manifest in cache_key

    additional_cache = next(
        step
        for step in workflow["jobs"]["fuzz-additional-rust-crates"]["steps"]
        if step.get("uses", "").startswith("actions/cache")
    )
    assert "${{ matrix.directory }}/target/" in str(additional_cache["with"]["path"])
    additional_key = str(additional_cache["with"]["key"])
    assert "${{ matrix.name }}" in additional_key
    assert "matrix.parent_manifest" in additional_key
    assert "../Cargo.toml" not in additional_key


def test_cargo_deny_scans_all_release_rust_crates_in_parallel() -> None:
    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "cargo-deny.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    jobs = workflow["jobs"]

    matrix_job = jobs["cargo-deny-crates"]
    assert matrix_job["name"] == "Cargo Deny (${{ matrix.name }})"
    assert matrix_job["strategy"]["fail-fast"] is False
    assert matrix_job["strategy"]["max-parallel"] == 4
    entries = matrix_job["strategy"]["matrix"]["include"]
    assert {entry["manifest-path"] for entry in entries} == {
        "native/rust_ext/Cargo.toml",
        "frontend/wasm-sanitizer/Cargo.toml",
        "frontend/rust-crypto/Cargo.toml",
    }
    assert all(entry["name"] for entry in entries)
    assert {entry["config-path"] for entry in entries} == {"native/rust_ext/deny.toml"}

    deny_step = next(
        step for step in matrix_job["steps"] if step.get("name") == "Run Cargo Deny"
    )
    assert deny_step["with"]["manifest-path"] == "${{ matrix.manifest-path }}"
    assert deny_step["with"]["command"] == "check"
    assert (
        deny_step["with"]["arguments"]
        == "--config ${{ matrix.config-path }} --all-features"
    )

    aggregate = jobs["cargo-deny"]
    assert aggregate["name"] == "Cargo Deny Scan"
    assert aggregate["needs"] == ["cargo-deny-crates"]
    assert aggregate["if"] == "${{ always() }}"
    assert aggregate["runs-on"] == "ubuntu-24.04"
    assert workflow.get("defaults", {}).get("run", {}).get("shell") is None
    assert aggregate.get("defaults", {}).get("run", {}).get("shell") is None
    aggregate_step = aggregate["steps"][0]
    assert "shell" not in aggregate_step
    assert aggregate_step["env"] == {
        "CARGO_DENY_CRATES_RESULT": "${{ needs.cargo-deny-crates.result }}"
    }
    aggregate_run = aggregate_step["run"]
    assert '"$CARGO_DENY_CRATES_RESULT"' in aggregate_run
    assert '!= "success"' in aggregate_run


@pytest.mark.parametrize(
    ("outcome", "expected"),
    [
        ("success", 0),
        ("failure", 1),
        ("cancelled", 1),
        ("skipped", 1),
        ("", 1),
        ("success; exit 0", 1),
    ],
)
def test_cargo_deny_aggregate_requires_success(
    outcome: str, expected: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "cargo-deny.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    aggregate = workflow["jobs"]["cargo-deny"]
    assert aggregate["needs"] == ["cargo-deny-crates"]
    assert aggregate["if"] == "${{ always() }}"
    step = aggregate["steps"][0]
    assert step["env"] == {
        "CARGO_DENY_CRATES_RESULT": "${{ needs.cargo-deny-crates.result }}"
    }
    monkeypatch.setenv("CARGO_DENY_CRATES_RESULT", outcome)
    result = _run_coverage_shape_checks(step["run"], REPOSITORY_ROOT)
    assert result.returncode == expected
    if expected == 0:
        assert result.stdout.strip() == "All three Rust crate dependency scans passed."
    else:
        assert result.stdout.strip() == (
            f"::error::Cargo Deny matrix result was '{outcome}'; refusing aggregate success."
        )


def test_rust_fuzz_matrix_covers_every_fuzz_workspace() -> None:
    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "rust-fuzz.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    matrix = workflow["jobs"]["fuzz-additional-rust-crates"]["strategy"]["matrix"]
    entries = matrix["include"]

    by_directory = {entry["directory"]: entry for entry in entries}
    assert set(by_directory) == {
        "frontend/wasm-sanitizer/fuzz",
        "frontend/rust-crypto/fuzz",
    }
    assert "crates/" not in workflow_path.read_text(encoding="utf-8")

    for directory in by_directory:
        workspace = REPOSITORY_ROOT / directory
        manifest = tomllib.loads((workspace / "Cargo.toml").read_text(encoding="utf-8"))
        for member in manifest["workspace"]["members"]:
            assert list(workspace.glob(f"{member}/Cargo.toml")), (
                f"{directory}: workspace member {member!r} has no Cargo.toml"
            )


def test_rust_fuzz_required_context_runs_when_its_workflow_changes() -> None:
    """A workflow-only PR change must exercise the required fuzz context."""

    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "rust-fuzz.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    triggers = _workflow_triggers(workflow)

    for event_name in ("push", "pull_request"):
        event = triggers[event_name]
        assert isinstance(event, dict)
        assert ".github/workflows/rust-fuzz.yml" in event["paths"]


def test_rust_fuzz_keeps_the_required_pr_context_out_of_manual_and_scheduled_runs() -> (
    None
):
    """The extended fuzz duration must not mint a required PR status context."""

    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "rust-fuzz.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    fuzz_job = workflow["jobs"]["fuzz"]

    assert "Run cargo fuzz" in REQUIRED_CI_CONTEXTS
    assert "workflow_dispatch" in _workflow_triggers(workflow)
    assert fuzz_job["name"] == RUST_FUZZ_MANUAL_CONTEXT_EXPRESSION
    assert (
        _job_context_for_event(workflow_path, "fuzz", fuzz_job["name"], "pull_request")
        == "Run cargo fuzz"
    )
    assert (
        _job_context_for_event(
            workflow_path, "fuzz", fuzz_job["name"], "workflow_dispatch"
        )
        == "Extended Rust fuzz evidence"
    )
    assert "Extended Rust fuzz evidence" not in REQUIRED_CI_CONTEXTS

    fuzz_step = next(
        step for step in fuzz_job["steps"] if step.get("name") == "Run fuzz targets"
    )
    assert (
        'if [ "${EVENT_NAME}" = "schedule" ] || [ "${EVENT_NAME}" = "workflow_dispatch" ]; then'
        in fuzz_step["run"]
    )
    assert "DURATION=300" in fuzz_step["run"]
    assert "DURATION=60" in fuzz_step["run"]


def test_incremental_mutation_gate_is_blocking_and_fails_on_timeout() -> None:
    manual_workflow = yaml.safe_load(
        MANUAL_MUTATION_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    jobs = manual_workflow["jobs"]
    mutation_job = jobs["manual-mutation-tests"]
    assert mutation_job["timeout-minutes"] == 360
    deadline_step = mutation_job["steps"][0]
    assert deadline_step["name"] == "Record mutmut job deadline"
    assert (
        'MUTMUT_JOB_DEADLINE_EPOCH="$((MUTMUT_JOB_STARTED_EPOCH + 21600))"'
        in deadline_step["run"]
    )
    mutation_text = "\n".join(
        step.get("run", "") for step in mutation_job["steps"] if isinstance(step, dict)
    )
    assert "exceeded its stats-derived budget" in mutation_text
    assert "--max-timeout-seconds 20970" in mutation_text
    assert "MUTMUT_TIMEOUT_KILL_GRACE_SECONDS=30" in mutation_text
    assert "Skipping score verification" not in mutation_text
    assert (
        "mutation-tests-incremental"
        not in yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))["jobs"]
    )
    export_index = mutation_text.index("scripts/export_mutmut_shard_stats.py")
    gate_index = mutation_text.index("scripts/mutmut_ci_gate.py")
    assert export_index < gate_index
    assert "--selected-file /tmp/mutmut-shard.txt" in mutation_text
    assert (
        '--prepare-exact-execution "$MUTMUT_EVIDENCE_DIR/execution-plan.json"'
        in mutation_text
    )
    assert (
        '--verify-exact-execution "$MUTMUT_EVIDENCE_DIR/execution-plan.json"'
        in mutation_text
    )
    assert '"$MUTMUT_EVIDENCE_DIR/execution-proof.json"' in mutation_text
    assert "--output mutants/mutmut-cicd-stats.json" in mutation_text
    assert "uv run mutmut export-cicd-stats" not in mutation_text
    assert "test -s mutants/mutmut-cicd-stats.json" in mutation_text


def test_blocking_mutation_jobs_are_not_mislabeled_as_advisory() -> None:
    ci_text = CI_WORKFLOW_PATH.read_text(encoding="utf-8")

    assert "advisory mutation" not in ci_text.lower()
    assert "mutation: $mut" not in ci_text
    assert "stryker: $stryker" not in ci_text


def test_full_mutation_gate_uses_the_fail_closed_exporter() -> None:
    full_workflow = yaml.safe_load(
        FULL_BACKEND_MUTATION_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    mutation_job = full_workflow["jobs"]["mutation-tests-full-aggregate"]
    mutation_text = "\n".join(
        step.get("run", "") for step in mutation_job["steps"] if isinstance(step, dict)
    )

    export_index = mutation_text.index("scripts/merge_mutmut_cicd_stats.py")
    gate_index = mutation_text.index("scripts/check_mutation_score.py")
    assert export_index < gate_index
    assert "--expected-shards 128" in mutation_text
    assert "uv run mutmut export-cicd-stats" not in mutation_text
    assert "test -s mutants/mutmut-cicd-stats.json" in mutation_text


def test_full_mutation_gate_isolates_stats_and_clean_pytest_invocations() -> None:
    """Keep sharded stats isolated and the clean baseline fresh."""

    full_workflow = yaml.safe_load(
        FULL_BACKEND_MUTATION_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    jobs = full_workflow["jobs"]
    stats_job = jobs["mutation-tests-full-stats"]
    plan_job = jobs["mutation-tests-full-plan"]
    plan_steps = plan_job["steps"]
    mutation_job = jobs["mutation-tests-full"]
    mutation_steps = mutation_job["steps"]
    assert mutation_job["needs"] == [
        "verify-full-mutation-provenance",
        "mutation-tests-full-plan",
    ]
    assert plan_job["needs"] == [
        "verify-full-mutation-provenance",
        "mutation-tests-full-stats",
    ]
    assert mutation_job["strategy"]["matrix"]["shard"] == list(range(1, 129))
    assert jobs["mutation-tests-full"]["strategy"]["max-parallel"] == 8
    assert stats_job["strategy"]["matrix"]["stats_shard"] == list(range(8))
    stats_steps = stats_job["steps"]
    stats_helm = next(step for step in stats_steps if step.get("name") == "Set up Helm")
    stats_dependencies = next(
        step
        for step in stats_steps
        if step.get("name") == "Resolve Helm chart dependencies"
    )
    stats_step = next(
        step
        for step in stats_steps
        if step.get("name") == "Collect full mutmut stats shard"
    )
    upload_step = next(
        step
        for step in stats_steps
        if step.get("name") == "Upload full mutmut stats shard"
    )
    run_step_index = next(
        index
        for index, step in enumerate(mutation_steps)
        if step.get("name") == "Plan and run exact full mutation shard"
    )
    download_step = next(
        step
        for step in plan_steps
        if step.get("name") == "Download full mutmut stats shards"
    )
    merge_step = next(
        step
        for step in plan_steps
        if step.get("name") == "Merge full mutmut stats shards"
    )
    preflight_step = next(
        step
        for step in plan_steps
        if step.get("name") == "Plan and budget every exact full mutation shard"
    )
    stats_script = stats_step["run"]
    run_script = mutation_steps[run_step_index]["run"]

    assert stats_helm["uses"].startswith("azure/setup-helm@")
    assert set(stats_helm["with"]) == {"version"}
    assert re.fullmatch(r"v?4\.2\.\d+", str(stats_helm["with"]["version"]))
    _assert_helm_dependency_helper_invocation(
        stats_dependencies["run"], skip_refresh=True
    )
    assert stats_steps.index(stats_dependencies) < stats_steps.index(stats_step)

    mutation_helm = next(
        step for step in mutation_steps if step.get("name") == "Set up Helm"
    )
    mutation_dependencies = next(
        step
        for step in mutation_steps
        if step.get("name") == "Resolve Helm chart dependencies"
    )
    assert mutation_helm["uses"].startswith("azure/setup-helm@")
    assert set(mutation_helm["with"]) == {"version"}
    assert re.fullmatch(r"v?4\.2\.\d+", str(mutation_helm["with"]["version"]))
    _assert_helm_dependency_helper_invocation(
        mutation_dependencies["run"], skip_refresh=True
    )
    assert mutation_steps.index(mutation_dependencies) < run_step_index

    generation_job = jobs["mutation-tests-full-generation-base"]
    generation_steps = generation_job["steps"]
    generation_step = next(
        step
        for step in generation_steps
        if step.get("name") == "Generate reusable mutmut source and metadata"
    )
    generation_script = generation_step["run"]
    generation_upload = next(
        step
        for step in generation_steps
        if step.get("name") == "Upload full mutmut generation base"
    )
    assert generation_job["needs"] == "verify-full-mutation-provenance"
    assert stats_job["needs"] == [
        "verify-full-mutation-provenance",
        "mutation-tests-full-generation-base",
    ]
    assert "rm -rf mutants" in generation_script
    assert "--prepare-only" in generation_script
    assert "test -s mutants/mutmut-generation.json" in generation_script
    assert "mutants/" in generation_upload["with"]["path"]
    assert "rm -rf mutants" not in stats_script
    assert "--reuse-generated-universe" in stats_script
    assert "test ! -e mutants/mutmut-stats.json" in stats_script
    stats_step_names = [
        step.get("name") for step in stats_steps if isinstance(step, dict)
    ]
    assert stats_step_names.index(
        "Download selected same-run mutmut generation base"
    ) < stats_step_names.index("Verify selected full mutmut generation payload")
    assert stats_step_names.index(
        "Verify selected full mutmut generation payload"
    ) < stats_step_names.index("Select retry-safe full mutmut generation base")
    assert stats_step_names.index(
        "Select retry-safe full mutmut generation base"
    ) < stats_step_names.index("Collect full mutmut stats shard")
    assert "scripts/mutmut_stats_shard.py" in stats_script
    assert '--shard-id "${{ matrix.stats_shard }}"' in stats_script
    assert "--num-shards 8" in stats_script
    assert "--max-children 2" in stats_script
    assert upload_step["with"]["name"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}-mutmut-stats-${{ github.run_id }}-${{ github.run_attempt }}-"
        "${{ matrix.stats_shard }}"
    )
    assert download_step["with"]["pattern"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}-mutmut-stats-${{ github.run_id }}-*"
    )
    assert "if-no-artifact-found" not in download_step["with"]
    require_stats = next(
        step
        for step in plan_steps
        if step.get("name") == "Require all full mutmut stats shards"
    )
    assert require_stats["env"]["ARTIFACT_NAMESPACE"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}"
    )
    assert "select_mutation_shard_artifacts stats" in require_stats["run"]
    assert "--family full-stats" in require_stats["run"]
    assert "--candidates mutmut-stats-candidates" in require_stats["run"]
    assert '"$ARTIFACT_NAMESPACE"' in require_stats["run"]
    assert "${{" not in require_stats["run"]
    plan_upload = next(
        step
        for step in plan_steps
        if step.get("name") == "Upload preflighted full mutation plan"
    )
    assert plan_upload["with"]["name"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}-mutmut-plan-${{ github.run_id }}-${{ github.run_attempt }}"
    )
    plan_download = next(
        step
        for step in mutation_steps
        if step.get("name") == "Download preflighted full mutation plan"
    )
    assert plan_download["with"]["pattern"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}-mutmut-plan-${{ github.run_id }}-*"
    )
    assert "if-no-artifact-found" not in plan_download["with"]
    shard_upload = next(
        step
        for step in mutation_steps
        if step.get("name") == "Upload full mutation shard evidence"
    )
    assert shard_upload["with"]["name"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}-mutmut-shard-${{ github.run_id }}-${{ github.run_attempt }}-"
        "${{ matrix.shard }}"
    )
    assert "scripts/merge_mutmut_stats.py" in merge_step["run"]
    assert "--input-root mutmut-stats" in merge_step["run"]
    assert "--output-directory mutants/mutmut-full-plan" in preflight_step["run"]
    assert "for shard in $(seq 1 128)" in preflight_step["run"]
    assert "scripts/mutmut_shard_budget.py" in preflight_step["run"]
    assert "scripts/plan_mutmut_shards.py" in run_script
    assert "--num-shards 128" in run_script
    assert "cmp --silent" in run_script
    assert (
        "scripts/run_mutmut_with_stats.py --reuse-generated-universe --max-children 8"
    ) in run_script
    # One boxed run confirms all survivors of the shard against the full map.
    assert '--confirm-survivors "$MUTMUT_EVIDENCE_DIR/confirmation.json"' in run_script
    assert '--max-children 4 "${FULL_MAP_SURVIVORS[@]}"' in run_script
    assert "uv run mutmut run" not in run_script
    assert "scripts/mutmut_stats_shard.py" not in run_script
    aggregate_job = jobs["mutation-tests-full-aggregate"]
    assert aggregate_job["needs"] == [
        "verify-full-mutation-provenance",
        "mutation-tests-full",
    ]
    aggregate_text = "\n".join(
        step.get("run", "") for step in aggregate_job["steps"] if isinstance(step, dict)
    )
    aggregate_download = next(
        step
        for step in aggregate_job["steps"]
        if step.get("name") == "Download full mutation shard evidence"
    )
    assert aggregate_download["with"]["pattern"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}-mutmut-{plan,shard}-${{ github.run_id }}-*"
    )
    assert "if-no-artifact-found" not in aggregate_download["with"]
    require_shards = next(
        step
        for step in aggregate_job["steps"]
        if step.get("name") == "Require all full mutmut execution shards"
    )
    assert "--candidates mutmut-shard-candidates" in require_shards["run"]
    assert (
        "python3 -m scripts.quality.select_mutation_shard_artifacts aggregate"
        in require_shards["run"]
    )
    assert "needs.mutation-tests-full.result" in aggregate_job["steps"][0]["if"]
    assert require_shards["env"]["ARTIFACT_NAMESPACE"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}"
    )
    assert '"$ARTIFACT_NAMESPACE"' in require_shards["run"]
    assert "${{" not in require_shards["run"]
    assert "exit 1" in aggregate_job["steps"][0]["run"]
    # Incomplete shards still report what they measured, before the score gate.
    aggregate_names = [step.get("name") for step in aggregate_job["steps"]]
    summarize = next(
        step
        for step in aggregate_job["steps"]
        if step.get("name") == "Summarize full mutation shard evidence"
    )
    assert summarize["if"] == "always()"
    assert "scripts/summarize_mutmut_shards.py" in summarize["run"]
    assert "--expected-shards 128" in summarize["run"]
    assert (
        aggregate_names.index(require_shards["name"])
        < aggregate_names.index(summarize["name"])
        < aggregate_names.index("Merge and gate full mutation evidence")
    )
    # A failed shard fails the job first; the report still gets its input.
    for step_name in (
        "Checkout",
        "Set up Python",
        "Download full mutation shard evidence",
    ):
        step = next(
            step for step in aggregate_job["steps"] if step.get("name") == step_name
        )
        assert step["if"] == "${{ !cancelled() }}", step_name
    assert "--input-root mutmut-shard-candidates" in summarize["run"]
    aggregate_upload = next(
        step
        for step in aggregate_job["steps"]
        if step.get("name") == "Upload aggregate mutation evidence"
    )
    assert aggregate_upload["with"]["name"] == (
        "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}-mutmut-${{ github.run_id }}-${{ github.run_attempt }}"
    )
    assert "scripts/merge_mutmut_cicd_stats.py" in aggregate_text
    assert "--expected-shards 128" in aggregate_text


def test_pr_quality_gates_enforce_contract_policy_values() -> None:
    contract = json.loads(QUALITY_CONTRACT_PATH.read_text(encoding="utf-8"))
    policy = contract["policy"]
    patch_coverage = policy["patch_coverage"]
    viable_mutant_score = policy["viable_mutant_score"]
    assert patch_coverage == 100
    assert viable_mutant_score == 100

    backend_workflow = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    diff_coverage_step = next(
        step
        for step in backend_workflow["jobs"]["unit-tests"]["steps"]
        if step.get("name") == "Check differential coverage (diff-cover)"
    )
    assert "github.event_name == 'pull_request'" in diff_coverage_step["if"]
    assert "inputs.num-shards <= 1" in diff_coverage_step["if"]
    assert diff_coverage_step["env"]["COMPARE_BRANCH"] == "${{ github.base_ref }}"
    assert f"--fail-under={patch_coverage}" in diff_coverage_step["run"]
    assert "git fetch origin $compareBranch" in diff_coverage_step["run"]
    assert "origin/$compareBranch" in diff_coverage_step["run"]
    assert not diff_coverage_step.get("continue-on-error", False)

    ci_workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    aggregate_coverage_job = ci_workflow["jobs"]["coverage-policy-gate"]
    aggregate_diff_step = next(
        step
        for step in aggregate_coverage_job["steps"]
        if step.get("name") == "Enforce aggregate PR differential coverage"
    )
    aggregate_checkout_step = next(
        step
        for step in aggregate_coverage_job["steps"]
        if step.get("name") == "Checkout"
    )
    assert aggregate_checkout_step.get("with", {}).get("fetch-depth") == 0
    assert aggregate_diff_step["if"] == "${{ github.event_name == 'pull_request' }}"
    assert aggregate_diff_step["env"]["COMPARE_BRANCH"] == "${{ github.base_ref }}"
    assert f"--fail-under={patch_coverage}" in aggregate_diff_step["run"]
    assert 'git fetch origin "$COMPARE_BRANCH"' in aggregate_diff_step["run"]
    assert "origin/$COMPARE_BRANCH" in aggregate_diff_step["run"]
    assert not aggregate_diff_step.get("continue-on-error", False)

    combine_index = next(
        index
        for index, step in enumerate(aggregate_coverage_job["steps"])
        if step.get("name") == "Combine Python shard coverage"
    )
    aggregate_diff_index = next(
        index
        for index, step in enumerate(aggregate_coverage_job["steps"])
        if step is aggregate_diff_step
    )
    assert combine_index < aggregate_diff_index

    mutation_gate = MUTMUT_GATE_PATH.read_text(encoding="utf-8")
    assert 'main(["--min-score", "100"])' in mutation_gate


def test_scheduled_lhci_linux_keeps_threshold_and_route_privacy_checks() -> None:
    workflow = yaml.safe_load(LHCI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["lhci"]
    run = next(step for step in job["steps"] if step.get("name") == "Run Lighthouse CI")
    assert run["run"] == "npm run lhci"

    runner = LHCI_SCRIPT_PATH.read_text(encoding="utf-8")
    assert '"lhci assert"' in runner
    assert "assertLhciRoutePolicy" in runner

    lighthouse_config = LIGHTHOUSE_CONFIG_PATH.read_text(encoding="utf-8")
    assert (
        '"categories:performance": ["error", { minScore: 0.95 }]' in lighthouse_config
    )
    assert (
        '"categories:accessibility": ["error", { minScore: 0.95 }]' in lighthouse_config
    )


def test_lighthouse_config_uses_supported_budget_path_and_audit() -> None:
    lighthouse_config = LIGHTHOUSE_CONFIG_PATH.read_text(encoding="utf-8")

    assert "budgetPath:" in lighthouse_config
    assert "budgetsPath:" not in lighthouse_config
    assert "budgets:" not in lighthouse_config
    assert "assertMatrix:" in lighthouse_config
    assert '"total-blocking-time": [' in lighthouse_config
    assert (
        '"categories:performance": ["error", { minScore: 0.95 }]' in lighthouse_config
    )
    assert (
        '"categories:accessibility": ["error", { minScore: 0.95 }]' in lighthouse_config
    )
    assert re.search(r'"largest-contentful-paint":\s*\[\s*"error"', lighthouse_config)
    assert re.search(r'"total-blocking-time":\s*\[\s*"error"', lighthouse_config)
    assert "publicSeoUrlPattern" in lighthouse_config
    assert "INP is a field metric" in lighthouse_config
    assert "--disable-gpu" not in lighthouse_config


def test_lhci_collection_uses_lighthouse_budget_path_inside_settings() -> None:
    lhci_script = LHCI_SCRIPT_PATH.read_text(encoding="utf-8")

    assert 'budgetPath: path.resolve(frontendRoot, "../budget.json")' in lhci_script
    assert "budgetsPath:" not in lhci_script
    assert '"categories:performance": ["error", { minScore: 0.95 }]' in lhci_script
    assert '"categories:accessibility": ["error", { minScore: 0.95 }]' in lhci_script
    assert "INP is a field metric" in lhci_script
    assert "--disable-gpu" not in lhci_script


def test_lhci_collection_scores_the_real_404_document_without_rewriting_status() -> (
    None
):
    lhci_script = LHCI_SCRIPT_PATH.read_text(encoding="utf-8")

    assert "ignoreStatusCode: true" in lhci_script


def _assert_maplibre_budget_artifact_transport(workflow: dict[str, object]) -> None:
    build = workflow["jobs"]["build"]
    analysis = workflow["jobs"]["bundle-analysis"]
    assert build["timeout-minutes"] == 45
    assert analysis["timeout-minutes"] == 15
    assert analysis["needs"] == "build"
    assert "permissions" not in build
    assert "permissions" not in analysis
    expected_outputs = {
        "bundle-artifact-id": "steps.upload-production-bundle.outputs.artifact-id",
        "bundle-artifact-digest": "steps.upload-production-bundle.outputs.artifact-digest",
        "metadata-artifact-id": "steps.upload-maplibre-metadata.outputs.artifact-id",
        "html-artifact-id": "steps.upload-final-html-inventory.outputs.artifact-id",
        "metadata-sha256": "steps.capture-maplibre-metadata.outputs.metadata-sha256",
        "html-sha256": "steps.capture-final-html-inventory.outputs.html-sha256",
        "tree-sha": "steps.capture-final-html-inventory.outputs.tree-sha",
    }
    assert build["outputs"] == {
        key: "${{ " + value + " }}" for key, value in expected_outputs.items()
    }
    producers = {step.get("id"): step for step in build["steps"] if "id" in step}
    upload = producers["upload-maplibre-metadata"]
    assert upload["uses"] == producers["upload-production-bundle"]["uses"]
    assert upload["with"] == {
        "name": (
            "frontend-maplibre-metadata-${{ github.run_id }}-"
            "${{ github.run_attempt }}-${{ github.sha }}"
        ),
        "path": (
            "${{ runner.temp }}/maplibre-inventory-${{ github.run_id }}-"
            "${{ github.run_attempt }}-${{ github.sha }}.json"
        ),
        "if-no-files-found": "error",
        "retention-days": 1,
    }
    metadata = producers["capture-maplibre-metadata"]["run"]
    html = producers["capture-final-html-inventory"]["run"]
    assert metadata.index("\n'\n") < metadata.index("metadata_sha=")
    assert html.index("\n'\n") < html.index("report_sha=")
    assert "sha256sum --" in metadata and "sha256sum --" in html
    assert "metadata-sha256=%s" in metadata
    assert "html-sha256=%s" in html and "tree-sha=%s" in html
    assert "GIT_NO_REPLACE_OBJECTS=1 git rev-parse 'HEAD^{tree}'" in html
    steps = analysis["steps"]
    names = [step.get("name") for step in steps]
    by_name = {step.get("name"): step for step in steps}
    guard = by_name["Validate bundle artifact receipts"]
    assert guard["env"] == {
        "BUNDLE_ARTIFACT_ID": "${{ needs.build.outputs.bundle-artifact-id }}",
        "METADATA_ARTIFACT_ID": "${{ needs.build.outputs.metadata-artifact-id }}",
        "HTML_ARTIFACT_ID": "${{ needs.build.outputs.html-artifact-id }}",
        "METADATA_SHA256": "${{ needs.build.outputs.metadata-sha256 }}",
        "HTML_SHA256": "${{ needs.build.outputs.html-sha256 }}",
        "BUILD_TREE_SHA": "${{ needs.build.outputs.tree-sha }}",
    }
    for required in (
        "/^[1-9][0-9]{0,19}$/u.test(value)",
        "Number.isSafeInteger(Number(value))",
        "new Set(ids).size !== 3",
        "/^[0-9a-f]{64}$/u.test(value)",
        "/^[0-9a-f]{40}$/u.test(process.env.BUILD_TREE_SHA)",
        "process.exitCode = 1",
        "BUNDLE_ARTIFACT_RECEIPTS_REJECTED",
    ):
        assert required in guard["run"]
    download_action = by_name["Download immutable WASM modules"]["uses"]
    for name, output, destination in (
        (
            "Download production bundle",
            "bundle-artifact-id",
            "${{ inputs.working-directory }}/dist",
        ),
        (
            "Download MapLibre compiler metadata",
            "metadata-artifact-id",
            "${{ runner.temp }}/maplibre-budget-metadata",
        ),
        (
            "Download final HTML budget evidence",
            "html-artifact-id",
            "${{ runner.temp }}/maplibre-budget-html",
        ),
    ):
        step = by_name[name]
        assert step["uses"] == download_action
        assert step["with"] == {
            "artifact-ids": "${{ needs.build.outputs." + output + " }}",
            "path": destination,
            "merge-multiple": True,
            "digest-mismatch": "error",
        }
        assert names.index(guard["name"]) < names.index(name)
        assert names.index(name) < names.index("Analyze bundle size")
        assert "if" not in step
        assert "continue-on-error" not in step
    analyze = by_name["Analyze bundle size"]
    assert analyze["env"] == {
        "NODE_OPTIONS": "--max-old-space-size=512 --max-semi-space-size=16",
        "MAPLIBRE_BUDGET_METADATA_PATH": (
            "${{ runner.temp }}/maplibre-budget-metadata/"
            "maplibre-inventory-${{ github.run_id }}-"
            "${{ github.run_attempt }}-${{ github.sha }}.json"
        ),
        "MAPLIBRE_BUDGET_METADATA_SHA256": "${{ needs.build.outputs.metadata-sha256 }}",
        "MAPLIBRE_BUDGET_HTML_PATH": (
            "${{ runner.temp }}/maplibre-budget-html/"
            "final-html-inventory-${{ github.run_id }}-"
            "${{ github.run_attempt }}-${{ github.sha }}.json"
        ),
        "MAPLIBRE_BUDGET_HTML_SHA256": "${{ needs.build.outputs.html-sha256 }}",
        "MAPLIBRE_BUDGET_TREE_SHA": "${{ needs.build.outputs.tree-sha }}",
    }
    for step in (guard, analyze, upload):
        assert "if" not in step
        assert "continue-on-error" not in step


@pytest.mark.parametrize(
    "defect",
    (
        "name-fallback",
        "empty-id",
        "digest-warning",
        "foreign-run-token",
        "missing-content-hash",
        "wrong-producer",
        "nonblocking-analyzer",
        "missing-id-guard",
        "unsafe-id-guard",
        "download-before-guard",
        "missing-bundle-digest",
        "empty-bundle-digest",
        "wrong-bundle-digest-producer",
        "unexpected-build-output",
    ),
)
def test_maplibre_budget_transport_rejects_wiring_near_misses(defect: str) -> None:
    workflow = yaml.safe_load(FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    _assert_maplibre_budget_artifact_transport(workflow)
    changed = deepcopy(workflow)
    build = changed["jobs"]["build"]
    steps = changed["jobs"]["bundle-analysis"]["steps"]
    by_name = {step.get("name"): step for step in steps}
    download = by_name["Download MapLibre compiler metadata"]
    analyze = by_name["Analyze bundle size"]
    guard = by_name["Validate bundle artifact receipts"]
    if defect == "missing-bundle-digest":
        build["outputs"].pop("bundle-artifact-digest")
    elif defect == "empty-bundle-digest":
        build["outputs"]["bundle-artifact-digest"] = ""
    elif defect == "wrong-bundle-digest-producer":
        build["outputs"]["bundle-artifact-digest"] = (
            "${{ steps.upload-maplibre-metadata.outputs.artifact-digest }}"
        )
    elif defect == "unexpected-build-output":
        build["outputs"]["unreviewed-output"] = "${{ steps.other.outputs.value }}"
    elif defect == "name-fallback":
        download["with"].pop("artifact-ids")
        download["with"]["name"] = "frontend-maplibre-metadata"
    elif defect == "empty-id":
        download["with"]["artifact-ids"] = ""
    elif defect == "digest-warning":
        download["with"]["digest-mismatch"] = "warn"
    elif defect == "foreign-run-token":
        download["with"]["github-token"] = "${{ secrets.GITHUB_TOKEN }}"
        download["with"]["run-id"] = "1"
    elif defect == "missing-content-hash":
        analyze["env"].pop("MAPLIBRE_BUDGET_METADATA_SHA256")
    elif defect == "wrong-producer":
        build["outputs"]["metadata-artifact-id"] = build["outputs"]["html-artifact-id"]
    elif defect == "nonblocking-analyzer":
        analyze["continue-on-error"] = True
    elif defect == "missing-id-guard":
        guard["run"] = guard["run"].replace("/^[1-9][0-9]{0,19}$/u.test(value)", "true")
    elif defect == "unsafe-id-guard":
        guard["run"] = guard["run"].replace(
            "Number.isSafeInteger(Number(value))", "true"
        )
    else:
        steps.remove(download)
        steps.insert(steps.index(guard), download)
    with pytest.raises(AssertionError):
        _assert_maplibre_budget_artifact_transport(changed)


def test_bundle_analysis_uses_portable_fail_closed_analyzer_and_real_report() -> None:
    workflow = yaml.safe_load(FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    _assert_maplibre_budget_artifact_transport(workflow)
    analysis_job = workflow["jobs"]["bundle-analysis"]
    test_step = next(
        step
        for step in analysis_job["steps"]
        if step.get("name") == "Test bundle analyzer"
    )
    analyze_step = next(
        step
        for step in analysis_job["steps"]
        if step.get("name") == "Analyze bundle size"
    )

    assert test_step["run"] == (
        "node --test scripts/check-bundle-budget.test.mjs "
        "scripts/maplibre-build-metadata.test.mjs"
    )
    assert analyze_step["run"] == "node scripts/check-bundle-budget.mjs"
    assert not analyze_step.get("continue-on-error", False)
    assert "echo '{}'" not in FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8")


def test_lhci_command_runner_uses_shell_free_platform_resolution() -> None:
    lhci_script = LHCI_SCRIPT_PATH.read_text(encoding="utf-8")
    command_script = (LHCI_SCRIPT_PATH.parent / "lhci-command.mjs").read_text(
        encoding="utf-8"
    )

    assert "shell: false" in lhci_script
    assert "shell: true" not in lhci_script
    assert "buildSafeCommandInvocation" in lhci_script
    assert '"npm-cli.js"' in command_script
    assert "args: [cliPath, ...args]" in command_script
    assert '"exec", "--yes",' in lhci_script


def test_lhci_system_dependency_bootstrap_is_explicitly_skippable() -> None:
    lhci_script = LHCI_SCRIPT_PATH.read_text(encoding="utf-8")

    assert "LHCI_SKIP_SYSTEM_DEPS" in lhci_script
    assert "playwright install-deps chromium" in lhci_script


def test_lhci_ci_uses_route_specific_ssr_preview_without_lowering_budgets() -> None:
    workflow = yaml.safe_load(FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    lighthouse_shards = workflow["jobs"]["lighthouse-shards"]
    assert lighthouse_shards["env"]["LHCI_USE_SSR_PREVIEW"] == "1"

    mode_script = (LHCI_SCRIPT_PATH.parent / "lhci-preview-mode.mjs").read_text(
        encoding="utf-8"
    )
    assert (
        'return { kind: "ssr", base: `http://127.0.0.1:${port}`, port }' in mode_script
    )
    assert 'return "node scripts/server-prod.mjs"' in mode_script
    assert 'return "server-prod: listening"' in mode_script
    ssr_response_script = (LHCI_SCRIPT_PATH.parent / "lhci-ssr-response.mjs").read_text(
        encoding="utf-8"
    )
    assert "stripLhciEntryScript" in ssr_response_script
    assert "pathForLhciPreview" in LHCI_SCRIPT_PATH.read_text(encoding="utf-8")
    assert (
        'collect.staticDistDir = path.resolve(frontendRoot, "dist", "client")'
        in LHCI_SCRIPT_PATH.read_text(encoding="utf-8")
    )


def test_chaos_job_provisions_real_s3_through_toxiproxy() -> None:
    nightly_workflow = yaml.safe_load(
        NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    chaos_job = nightly_workflow["jobs"]["chaos-tests"]
    minio_service = chaos_job["services"]["minio"]
    assert minio_service["image"] == (
        "ghcr.io/chrislusf/seaweedfs:4.48@sha256:"
        "4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d"
    )
    assert minio_service["command"] == "mini -dir=/data -s3.port=9000"
    assert minio_service["env"]["AWS_ACCESS_KEY_ID"] == "minioadmin"
    assert minio_service["env"]["S3_BUCKET"] == "quality-chaos"
    assert "9003:9003" in chaos_job["services"]["toxiproxy"]["ports"]

    configure_text = next(
        step["run"]
        for step in chaos_job["steps"]
        if step.get("name") == "Configure ToxiProxy proxies"
    )
    assert '"name":"minio"' in configure_text
    assert '"upstream":"minio:9000"' in configure_text
    assert "http://localhost:9000/status" in configure_text

    chaos_env = next(
        step["env"]
        for step in chaos_job["steps"]
        if step.get("name") == "Run chaos tests"
    )
    assert chaos_env["MINIO_PROXY_ENDPOINT"] == "http://localhost:9003"
    assert chaos_env["MINIO_DIRECT_ENDPOINT"] == "localhost:9000"
    assert chaos_env["STORAGE_S3_ENDPOINT_URL"] == "http://localhost:9003"
    assert (
        minio_service["env"]["AWS_SECRET_ACCESS_KEY"]
        == chaos_env["STORAGE_S3_SECRET_ACCESS_KEY"]
    )


def test_actionlint_uses_native_github_service_command_validation() -> None:
    config = yaml.safe_load(ACTIONLINT_CONFIG_PATH.read_text(encoding="utf-8"))
    paths = config["paths"]
    nightly_ignores = paths[".github/workflows/nightly-full-gate.yml"]["ignore"]
    config_text = ACTIONLINT_CONFIG_PATH.read_text(encoding="utf-8")
    workflow = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    service_commands = [
        service.get("command")
        for job in workflow["jobs"].values()
        for service in (job.get("services") or {}).values()
    ]

    assert any(service_commands)
    assert ".github/workflows/ci.yml" not in paths
    assert nightly_ignores == ["SC2009", "SC2046", "SC2086", "SC2128", "SC2129"]
    assert 'unexpected key "command" for "services" section' not in config_text
    assert "actionlint v1.7.12" not in config_text


def test_stryker_duration_bounds_track_the_shard_job_cap() -> None:
    """Every duration bound in run-stryker.mjs must track the shard job cap.

    A shard cannot legitimately run longer than the job hosting it, so both
    bounds are derived from ``timeout-minutes`` rather than written out by
    hand.  Run 35545015344 and run 35547440861 each failed the whole frontend
    gate on a copy of that literal that had not been moved with the cap: the
    first rejected the configured ``STRYKER_SHARD_TIMEOUT_MS`` before any
    mutant ran, the second rejected shard 26/64's own 244-minute timing as
    malformed after it finally completed.  Pinning the derivation here means
    the next change to the cap fails locally instead of four hours into CI.
    """

    workflow = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    cap_minutes = workflow["jobs"]["frontend-mutation-shards"]["timeout-minutes"]
    cap_ms = cap_minutes * 60 * 1000

    script = (REPOSITORY_ROOT / "frontend" / "scripts" / "run-stryker.mjs").read_text(
        encoding="utf-8"
    )

    def literal(pattern: str) -> int:
        match = re.search(pattern, script)
        assert match, f"run-stryker.mjs no longer matches {pattern!r}"
        return int(match.group(1).replace("_", ""))

    historical_cost_bound = literal(
        r"const maximumHistoricalCostMs = ([0-9_]+)",
    )
    shard_timeout_bound = literal(
        r'"STRYKER_SHARD_TIMEOUT_MS",\s*[0-9_]+,\s*[0-9_]+,\s*([0-9_]+)',
    )

    assert historical_cost_bound == cap_ms
    assert shard_timeout_bound == cap_ms

    # The configured deadline must still sit strictly inside both the bound
    # and the cap, so an overrun is reported by the runner rather than by
    # GitHub cancelling the job.
    configured = int(
        workflow["jobs"]["frontend-mutation-shards"]["env"]["STRYKER_SHARD_TIMEOUT_MS"]
    )
    assert configured < shard_timeout_bound
    assert configured < cap_ms


def test_frontend_mutation_evidence_is_complete_on_nightly_and_manual_lanes() -> None:
    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    nightly = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    manual = yaml.safe_load(
        MANUAL_MUTATION_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    ci_jobs = ci["jobs"]
    assert not any("mutation" in job_id or "stryker" in job_id for job_id in ci_jobs)
    assert not any(
        token
        in _step_named(ci_jobs["ci-success"], "Check all jobs passed")["run"].lower()
        for token in ("mutation", "stryker")
    )

    for workflow, prefix, max_parallel, aggregate_id, aggregate_name, roundtrip_id in (
        (
            nightly,
            "frontend-mutation",
            16,
            "frontend-mutation-tests-full",
            "Aggregate and verify nightly frontend mutation evidence",
            "frontend-mutation-roundtrip",
        ),
        (
            manual,
            "manual-frontend-mutation",
            20,
            "manual-frontend-mutation-aggregate",
            "Aggregate and verify manual frontend mutation evidence",
            "manual-frontend-mutation-roundtrip",
        ),
    ):
        jobs = workflow["jobs"]
        assert "workflow_dispatch" in _workflow_triggers(
            workflow
        ) or "schedule" in _workflow_triggers(workflow)
        shards_id = f"{prefix}-shards"
        shards = jobs[shards_id]
        assert shards["strategy"]["matrix"]["shard-index"] == list(range(96))
        assert shards["strategy"]["max-parallel"] == max_parallel
        aggregate = jobs[aggregate_id]
        assert shards_id in aggregate["needs"]
        assert (
            _step_named(aggregate, aggregate_name)["run"].count("test:mutation:verify")
            == 1
        )
        roundtrip = jobs[roundtrip_id]
        assert roundtrip["needs"] == aggregate_id
        assert any(
            "Re-verify downloaded" in step.get("name", "")
            for step in roundtrip["steps"]
        )

    assert (
        nightly["jobs"]["frontend-mutation-preflight"]["if"]
        == "${{ github.ref == 'refs/heads/main' }}"
    )
    assert (
        manual["jobs"]["manual-frontend-mutation-aggregate"]["name"]
        == "Manual Mutation Evidence (frontend Stryker 100%)"
    )
    assert (
        nightly["jobs"]["frontend-mutation-tests-full"]["name"]
        == "Full frontend mutation score (100%)"
    )


def test_former_frontend_mutation_required_context_is_not_a_required_gate() -> None:
    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    assert "frontend-mutation-required-context" not in ci["jobs"]
    assert "stryker-aggregate" not in ci["jobs"]["ci-success"]["needs"]
    catalog_text = json.dumps(
        json.loads(
            (REPOSITORY_ROOT / "quality/ci-check-catalog.json").read_text(
                encoding="utf-8"
            )
        )
    )
    assert "Incremental Mutation Tests (frontend)" not in catalog_text
    assert "Full frontend mutation score (100%)" in catalog_text
    assert "Manual Mutation Evidence (frontend Stryker 100%)" in catalog_text


def test_quality_promotion_workflow_uses_fail_closed_stabilization_checker() -> None:
    workflow = yaml.safe_load(
        QUALITY_PROMOTION_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    triggers = _workflow_triggers(workflow)
    assert triggers == {"workflow_dispatch": {}}
    assert workflow["permissions"] == {"actions": "read", "contents": "read"}

    text = QUALITY_PROMOTION_WORKFLOW_PATH.read_text(encoding="utf-8")
    assert "inputs." not in text
    assert "github.event.inputs" not in text
    assert "TARGET_BRANCH: main" in text
    assert 'REQUIRED_DAYS: "30"' in text
    assert "nightly-full-gate.yml/runs" in text
    assert "check_stabilization_window.py" in text
    assert "Fail when promotion is not yet eligible" in text

    canonical_job = workflow["jobs"]["verify-canonical-ref"]
    canonical_step = canonical_job["steps"][0]
    assert canonical_step["env"] == {"WORKFLOW_REF": "${{ github.ref }}"}
    assert '"$WORKFLOW_REF" != "refs/heads/main"' in canonical_step["run"]
    assert workflow["jobs"]["stabilization-window"]["needs"] == "verify-canonical-ref"

    checkout = workflow["jobs"]["stabilization-window"]["steps"][0]
    # The read-only checkout must not persist its token for later steps.
    assert checkout["with"] == {
        "ref": "main",
        "fetch-depth": 1,
        "persist-credentials": False,
    }


def test_dast_active_scans_do_not_accept_pr_label_authorization() -> None:
    """A PR label must never authorize a secret-bearing active DAST scan."""

    workflow = yaml.safe_load(DAST_WORKFLOW_PATH.read_text(encoding="utf-8"))
    triggers = _workflow_triggers(workflow)
    assert "pull_request" not in triggers
    assert "pull_request_target" not in triggers

    for job_name in ("nuclei", "zap"):
        assert workflow["jobs"][job_name]["needs"] == "verify-trusted-ref"

    nuclei_setup = next(
        step
        for step in workflow["jobs"]["nuclei"]["steps"]
        if step.get("uses", "").startswith("projectdiscovery/nuclei-action@")
    )
    assert set(nuclei_setup["with"]) == {"version", "install-only"}
    assert re.fullmatch(r"v?\d+\.\d+\.\d+", str(nuclei_setup["with"]["version"]))
    assert nuclei_setup["with"]["install-only"] is True


def _step_named(job: dict[str, object], name: str) -> dict[str, object]:
    return next(
        step
        for step in job["steps"]
        if isinstance(step, dict) and step.get("name") == name
    )


def _assert_only_documented_conditional_ors(
    script: str, allowed_conditions: tuple[str, ...]
) -> None:
    """Permit only the audited conditional expressions, never shell fallbacks."""

    normalized_script = _normalize_shell_lexical_continuations(script)
    sanitized_script = normalized_script
    for condition in allowed_conditions:
        assert normalized_script.count(condition) == 1
        sanitized_script = sanitized_script.replace(condition, "")
    assert "||" not in sanitized_script


def _normalize_shell_lexical_continuations(script: str) -> str:
    """Make Bash backslash-newline token joins visible to contract assertions."""

    return script.replace("\\\r\n", "").replace("\\\n", "")


def _assert_fail_closed_shell_mode(script: str) -> None:
    """Prevent later shell-option changes from making a required command advisory."""

    assert script.splitlines()[0] == "set -euo pipefail"
    assert (
        FAIL_CLOSED_SHELL_DISABLE.search(_normalize_shell_lexical_continuations(script))
        is None
    )


def _canonical_shell_lines(script: str) -> tuple[str, ...]:
    """Canonicalize a small shell fragment without changing its command shape."""

    return tuple(
        " ".join(line.split())
        for line in _normalize_shell_lexical_continuations(script).splitlines()
        if line.strip()
    )


def _assert_critical_execution_segment(
    script: str, *, anchor: str, expected: tuple[str, ...]
) -> None:
    """Require the fail-closed hash-to-invocation tail to retain its exact shape."""

    assert script.count(anchor) == 1
    assert _canonical_shell_lines(script[script.index(anchor) :]) == expected


def _assert_no_shell_indirection_or_option_control(script: str) -> None:
    """Forbid unneeded constructs that can hide a required command's failure."""

    assert (
        FORBIDDEN_SHELL_INDIRECTION_OR_OPTION_CONTROL.search(
            _normalize_shell_lexical_continuations(script)
        )
        is None
    )


def _expected_capture_critical_execution_segment(
    capture_format: str,
    *,
    candidate_capture_helper: bool = False,
) -> tuple[str, ...]:
    """Return the narrow trusted capture tail for one benchmark format."""

    assert capture_format in {"go", "rust"}
    rust_dockerfile_argument = (
        ' --rust-dockerfile "$BASE_RUST_DOCKERFILE"' if capture_format == "rust" else ""
    )
    capture_helper_variable = (
        "CAPTURE_HELPER" if candidate_capture_helper else "BASE_CAPTURE_HELPER"
    )
    selected_helper_output = (
        '  echo "selected_capture_helper=$CAPTURE_HELPER"\n'
        if candidate_capture_helper
        else ""
    )
    return _canonical_shell_lines(
        'BASE_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"\n'
        'if [[ ! "$BASE_COMPARATOR_SHA256" =~ ^[0-9a-f]{64}$ ]]; then\n'
        '  echo "Trusted base comparator hash is invalid" >&2\n'
        "  exit 2\n"
        "fi\n"
        "\n"
        "{\n"
        '  echo "base_sha=$BASE_SHA"\n'
        '  echo "candidate_sha=$CANDIDATE_SHA"\n'
        '  echo "base_worktree=$BASE_WORKTREE"\n'
        '  echo "base_comparator=$BASE_COMPARATOR"\n'
        '  echo "base_comparator_sha256=$BASE_COMPARATOR_SHA256"\n'
        + selected_helper_output
        + '  echo "python_bin=$PYTHON_BIN"\n'
        + '} >> "$GITHUB_OUTPUT"\n'
        + "\n"
        f'"$PYTHON_BIN" -I "${capture_helper_variable}" '
        f"--format {capture_format} "
        '--base-worktree "$BASE_WORKTREE" '
        '--candidate-worktree "$GITHUB_WORKSPACE" '
        '--artifact-root "$ARTIFACT_ROOT" '
        '--runner-temp "$RUNNER_TEMP" '
        '--base-revision "$BASE_SHA" '
        '--candidate-revision "$CANDIDATE_SHA"' + rust_dockerfile_argument
    )


def _expected_candidate_helper_selection_segment() -> tuple[str, ...]:
    """Keep helper activation tied to the explicit PR and main-push context."""

    return _canonical_shell_lines(
        'CAPTURE_HELPER_SELECTOR="$GITHUB_WORKSPACE/scripts/quality/benchmark_capture_activation.py"\n'
        'if ! test -f "$CAPTURE_HELPER_SELECTOR"; then\n'
        '  echo "Capture helper selector is absent" >&2\n'
        "  exit 2\n"
        "fi\n"
        'CAPTURE_HELPER="$(\n'
        '  EVENT_NAME="$EVENT_NAME" \\\n'
        '  REPOSITORY_NAME="$REPOSITORY_NAME_VALUE" \\\n'
        '  PR_NUMBER="$PR_NUMBER_VALUE" \\\n'
        '  PR_HEAD_REPOSITORY="$PR_HEAD_REPOSITORY_VALUE" \\\n'
        '  PR_HEAD_REF="$PR_HEAD_REF_VALUE" \\\n'
        '  PR_BASE_REF="$PR_BASE_REF_VALUE" \\\n'
        '  PUSH_REF="$PUSH_REF_VALUE" \\\n'
        '  PUSH_BASE_REF="$PUSH_BASE_REF" \\\n'
        '  BASE_SHA="$BASE_SHA" \\\n'
        '  SOURCE_HEAD_SHA="$SOURCE_HEAD_SHA" \\\n'
        '  CANDIDATE_SHA="$CANDIDATE_SHA" \\\n'
        '  BASE_WORKTREE="$BASE_WORKTREE" \\\n'
        '  BASE_CAPTURE_HELPER="$BASE_CAPTURE_HELPER" \\\n'
        '  "$PYTHON_BIN" -I "$CAPTURE_HELPER_SELECTOR"\n'
        ')"\n'
        'if [[ -z "$CAPTURE_HELPER" ]]; then\n'
        '  echo "Selected capture helper is unavailable" >&2\n'
        "  exit 2\n"
        "fi\n"
        'if ! test -f "$CAPTURE_HELPER"; then\n'
        '  echo "Selected capture helper is unavailable" >&2\n'
        "  exit 2\n"
        "fi"
    )


def _expected_comparator_critical_execution_segment(
    comparator_format: str, capture_id: str
) -> tuple[str, ...]:
    """Return the narrow trusted comparator tail for one benchmark format."""

    assert comparator_format in {"go", "bencher"}
    assert capture_id in {"capture_ws_hub", "capture_rust_native"}
    base_revision = "$CAPTURED_BASE_SHA"
    candidate_revision = "$CAPTURED_CANDIDATE_SHA"
    return _canonical_shell_lines(
        'ACTUAL_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"\n'
        'if [[ "$ACTUAL_COMPARATOR_SHA256" != "$EXPECTED_COMPARATOR_SHA256" ]]; then\n'
        '  echo "Trusted base comparator changed after capture" >&2\n'
        "  exit 2\n"
        "fi\n"
        '"$PYTHON_BIN" -I "$BASE_COMPARATOR" '
        f"--format {comparator_format} "
        '--base-dir "$ARTIFACT_ROOT/base" '
        '--candidate-dir "$ARTIFACT_ROOT/candidate" '
        "--expected-pairs 12 "
        f'--base-revision "{base_revision}" '
        f'--candidate-revision "{candidate_revision}" '
        '--toolchain-json "$ARTIFACT_ROOT/toolchain.json" '
        '--output "$ARTIFACT_ROOT/comparison.json"'
    )


def _covered_action_uses(job: dict[str, object], action_name: str) -> list[str]:
    """Return every use of one covered action, including malformed missing pins."""

    return [
        uses
        for step in job["steps"]
        if isinstance(step, dict)
        and (uses := str(step.get("uses", ""))).partition("@")[0].casefold()
        == action_name
    ]


def _assert_paired_gate_variant(
    workflow: dict[str, object], *, workflow_path: Path, job_id: str
) -> None:
    """Apply the shared paired-gate contract to one parsed workflow variant."""

    jobs = workflow["jobs"]
    assert isinstance(jobs, dict)
    job = jobs[job_id]
    assert isinstance(job, dict)
    assert workflow_path in {
        REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
        MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
    }
    assert job_id in {"ws-hub-regression", "rust-native-regression"}

    is_manual = workflow_path == MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH
    is_rust = job_id == "rust-native-regression"
    revision_environment = (
        {
            "MANUAL_BASE_SHA": "${{ inputs.base_sha }}",
            "MANUAL_CANDIDATE_SHA": "${{ github.sha }}",
            "MANUAL_SOURCE_HEAD_SHA": "${{ github.sha }}",
            "MANUAL_BASE_REF": "${{ github.ref_name }}",
        }
        if is_manual
        else {
            "EVENT_NAME": "${{ github.event_name }}",
            "PR_BASE_SHA": "${{ github.event.pull_request.base.sha }}",
            "PR_CANDIDATE_SHA": "${{ github.sha }}",
            "PR_SOURCE_HEAD_SHA": "${{ github.event.pull_request.head.sha }}",
            "PR_BASE_REF": "${{ github.event.pull_request.base.ref }}",
            "PUSH_BASE_SHA": "${{ github.event.before }}",
            "PUSH_CANDIDATE_SHA": "${{ github.sha }}",
            "PUSH_SOURCE_HEAD_SHA": "${{ github.sha }}",
            "PUSH_BASE_REF": "${{ github.ref_name }}",
        }
    )
    if not is_manual and not is_rust:
        revision_environment.update(
            {
                "PR_NUMBER_VALUE": "${{ github.event.pull_request.number }}",
                "PR_HEAD_REPOSITORY_VALUE": "${{ github.event.pull_request.head.repo.full_name }}",
                "PR_HEAD_REF_VALUE": "${{ github.event.pull_request.head.ref }}",
                "PR_BASE_REF_VALUE": "${{ github.event.pull_request.base.ref }}",
                "REPOSITORY_NAME_VALUE": "${{ github.repository }}",
            }
        )
        revision_environment["PUSH_REF_VALUE"] = "${{ github.ref }}"
    _assert_paired_capture_contract(
        job,
        capture_format="rust" if is_rust else "go",
        comparator_format="bencher" if is_rust else "go",
        revision_environment=revision_environment,
        candidate_capture_helper=not is_manual and not is_rust,
        base_worktree_leaf=(
            "manual-performance-base-rust-native"
            if is_manual and is_rust
            else "manual-performance-base-ws-hub"
            if is_manual
            else "performance-base-rust-native"
            if is_rust
            else "performance-base-ws-hub"
        ),
        timeout_minutes=30 if is_rust else 20,
    )


def _wrap_standalone_invocation_in_if(script: str, invocation_prefix: str) -> str:
    """Turn the real multiline command into a Bash condition in memory."""

    command_start = script.index(invocation_prefix)
    command_block_start = script.rfind("\n", 0, command_start) + 1
    command_block_end = script.find("\n\n", command_start)
    if command_block_end == -1:
        command_block_end = len(script)
    command_block = script[command_block_start:command_block_end].strip()
    assert command_block.startswith(invocation_prefix)
    return (
        script[:command_block_start]
        + f"if {command_block}; then\n  :\nfi"
        + script[command_block_end:]
    )


def _wrap_standalone_invocation_in_substitution(
    script: str, invocation_prefix: str
) -> str:
    """Hide the real multiline command in a success-returning substitution."""

    command_start = script.index(invocation_prefix)
    command_block_start = script.rfind("\n", 0, command_start) + 1
    command_block_end = script.find("\n\n", command_start)
    if command_block_end == -1:
        command_block_end = len(script)
    command_block = script[command_block_start:command_block_end].strip()
    assert command_block.startswith(invocation_prefix)
    return (
        script[:command_block_start]
        + f': "$(\\\n  {command_block})'
        + script[command_block_end:]
    )


def _wrap_standalone_invocation_in_backticks(
    script: str, invocation_prefix: str
) -> str:
    """Hide the real multiline command in a success-returning legacy substitution."""

    command_start = script.index(invocation_prefix)
    command_block_start = script.rfind("\n", 0, command_start) + 1
    command_block_end = script.find("\n\n", command_start)
    if command_block_end == -1:
        command_block_end = len(script)
    command_block = script[command_block_start:command_block_end].strip()
    assert command_block.startswith(invocation_prefix)
    return (
        script[:command_block_start]
        + f": `\n  {command_block}`"
        + script[command_block_end:]
    )


def _wrap_standalone_invocation_in_outer_context(
    script: str, invocation_prefix: str, context: str
) -> str:
    """Put the direct command in an outer compound shell form with padding."""

    command_start = script.index(invocation_prefix)
    command_block_start = script.rfind("\n", 0, command_start) + 1
    command_block_end = script.find("\n\n", command_start)
    if command_block_end == -1:
        command_block_end = len(script)
    command_block = script[command_block_start:command_block_end].strip()
    assert command_block.startswith(invocation_prefix)
    contexts = {
        "if": ("if :; then\n  :\n", "  :\nfi"),
        "elif": ("if false; then\n  :\nelif :; then\n  :\n", "  :\nfi"),
        "negation": ("! {\n  :\n", "  :\n}"),
        "while": ("while :; do\n  :\n", "  break\ndone"),
        "until": ("until false; do\n  :\n", "  break\ndone"),
        "case": ("case 1 in\n  1)\n    :\n", "    :\n    ;;\nesac"),
    }
    assert context in contexts
    prefix, suffix = contexts[context]
    return (
        script[:command_block_start]
        + prefix
        + command_block
        + "\n\n"
        + suffix
        + script[command_block_end:]
    )


def _mutate_paired_gate(job: dict[str, object], mutation: str) -> None:
    """Introduce one real fail-open regression into an in-memory gate."""

    capture = _step_named(
        job, "Resolve immutable revisions and capture paired evidence"
    )
    comparator = _step_named(job, "Compare paired benchmark evidence")
    capture_helper = (
        '"$PYTHON_BIN" -I "$CAPTURE_HELPER"'
        if "CAPTURE_HELPER_SELECTOR=" in str(capture["run"])
        else '"$PYTHON_BIN" -I "$BASE_CAPTURE_HELPER"'
    )

    if mutation == "job-continue-on-error":
        job["continue-on-error"] = True
    elif mutation == "capture-continue-on-error":
        capture["continue-on-error"] = True
    elif mutation == "comparison-continue-on-error":
        comparator["continue-on-error"] = True
    elif mutation == "capture-error-swallowing":
        capture["run"] = f"{capture['run']}\ntrue || true\n"
    elif mutation == "comparison-error-swallowing":
        comparator["run"] = f"{comparator['run']}\ntrue || true\n"
    elif mutation == "capture-split-or-error-swallowing":
        capture["run"] = f"{capture['run']}\nfalse ||\n  true\n"
    elif mutation == "comparison-split-or-error-swallowing":
        comparator["run"] = f"{comparator['run']}\nfalse ||\n  true\n"
    elif mutation == "capture-lexical-split-or-error-swallowing":
        capture["run"] = f"{capture['run']}\nfalse |\\\n| true\n"
    elif mutation == "comparison-lexical-split-or-error-swallowing":
        comparator["run"] = f"{comparator['run']}\nfalse |\\\n| true\n"
    elif mutation == "capture-conditional-wrapper":
        capture["run"] = _wrap_standalone_invocation_in_if(
            str(capture["run"]), capture_helper
        )
    elif mutation == "comparison-conditional-wrapper":
        comparator["run"] = _wrap_standalone_invocation_in_if(
            str(comparator["run"]), '"$PYTHON_BIN" -I "$BASE_COMPARATOR"'
        )
    elif mutation == "capture-substitution-wrapper":
        capture["run"] = _wrap_standalone_invocation_in_substitution(
            str(capture["run"]), capture_helper
        )
    elif mutation == "capture-backtick-wrapper":
        capture["run"] = _wrap_standalone_invocation_in_backticks(
            str(capture["run"]), capture_helper
        )
    elif mutation.startswith("capture-outer-"):
        capture["run"] = _wrap_standalone_invocation_in_outer_context(
            str(capture["run"]),
            capture_helper,
            mutation.removeprefix("capture-outer-").removesuffix("-wrapper"),
        )
    elif mutation.startswith("comparison-outer-"):
        comparator["run"] = _wrap_standalone_invocation_in_outer_context(
            str(comparator["run"]),
            '"$PYTHON_BIN" -I "$BASE_COMPARATOR"',
            mutation.removeprefix("comparison-outer-").removesuffix("-wrapper"),
        )
    elif mutation == "capture-disable-errexit":
        capture["run"] = str(capture["run"]).replace(
            "set -euo pipefail", "set -euo pipefail\nset +e", 1
        )
    elif mutation == "capture-disable-errexit-option":
        capture["run"] = str(capture["run"]).replace(
            "set -euo pipefail", "set -euo pipefail\nset +o errexit", 1
        )
    elif mutation == "comparison-disable-pipefail":
        comparator["run"] = str(comparator["run"]).replace(
            "set -euo pipefail", "set -euo pipefail\nset +o pipefail", 1
        )
    elif mutation == "capture-builtin-disable-errexit":
        capture["run"] = str(capture["run"]).replace(
            "set -euo pipefail", "set -euo pipefail\nbuiltin set +e", 1
        )
    elif mutation == "comparison-builtin-disable-pipefail":
        comparator["run"] = str(comparator["run"]).replace(
            "set -euo pipefail", "set -euo pipefail\nbuiltin set +o pipefail", 1
        )
    elif mutation == "capture-eval-disable-errexit":
        capture["run"] = str(capture["run"]).replace(
            "set -euo pipefail", "set -euo pipefail\neval 'set +e'", 1
        )
    elif mutation == "comparison-command-set-disable-errexit":
        comparator["run"] = str(comparator["run"]).replace(
            "set -euo pipefail", "set -euo pipefail\ncommand set +e", 1
        )
    elif mutation == "pre-capture-hash-order":
        capture_text = str(capture["run"])
        hash_start = capture_text.index(
            'BASE_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"'
        )
        hash_end = capture_text.index("\n\n", hash_start) + 2
        hash_block = capture_text[hash_start:hash_end]
        capture["run"] = (
            capture_text[:hash_start] + capture_text[hash_end:] + hash_block
        )
    elif mutation == "checkout-pin":
        checkout = next(
            step
            for step in job["steps"]
            if isinstance(step, dict)
            and str(step.get("uses", "")).startswith("actions/checkout@")
        )
        checkout["uses"] = "actions/checkout@v7"
    elif mutation == "setup-python-pin":
        setup_python = _step_named(job, "Set up Python")
        setup_python["uses"] = "actions/setup-python@v7"
    elif mutation == "upload-pin":
        upload = _step_named(job, "Upload paired benchmark evidence")
        upload["uses"] = "actions/upload-artifact@v7"
    elif mutation == "upload-continue-on-error":
        upload = _step_named(job, "Upload paired benchmark evidence")
        upload["continue-on-error"] = True
    elif mutation.startswith("duplicate-unpinned-"):
        action_name = mutation.removeprefix("duplicate-unpinned-")
        action_pins = {
            "checkout": "actions/checkout@v7",
            "setup-python": "actions/setup-python@v7",
            "upload-artifact": "actions/upload-artifact@v7",
        }
        assert action_name in action_pins
        action_prefix = action_pins[action_name].split("@", maxsplit=1)[0] + "@"
        source_step = next(
            step
            for step in job["steps"]
            if isinstance(step, dict)
            and str(step.get("uses", "")).startswith(action_prefix)
        )
        duplicate_step = deepcopy(source_step)
        duplicate_step["uses"] = action_pins[action_name]
        cleanup = _step_named(job, "Remove immutable base worktree")
        steps = job["steps"]
        assert isinstance(steps, list)
        steps.insert(steps.index(cleanup), duplicate_step)
    elif mutation == "duplicate-case-variant-checkout":
        source_step = next(
            step
            for step in job["steps"]
            if isinstance(step, dict)
            and str(step.get("uses", "")).startswith("actions/checkout@")
        )
        duplicate_step = deepcopy(source_step)
        duplicate_step["uses"] = "Actions/checkout@v7"
        cleanup = _step_named(job, "Remove immutable base worktree")
        steps = job["steps"]
        assert isinstance(steps, list)
        steps.insert(steps.index(cleanup), duplicate_step)
    else:
        raise AssertionError(f"Unknown paired-gate mutation: {mutation}")


@pytest.mark.parametrize(
    ("workflow_path", "job_id", "mutation"),
    (
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "job-continue-on-error",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "ws-hub-regression",
            "capture-continue-on-error",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "rust-native-regression",
            "comparison-continue-on-error",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "capture-error-swallowing",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "comparison-error-swallowing",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "rust-native-regression",
            "pre-capture-hash-order",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "pre-capture-hash-order",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "checkout-pin",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "ws-hub-regression",
            "setup-python-pin",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "upload-pin",
        ),
    ),
    ids=(
        "automatic-job-continue-on-error",
        "manual-capture-continue-on-error",
        "automatic-comparison-continue-on-error",
        "automatic-capture-error-swallowing",
        "manual-comparison-error-swallowing",
        "automatic-pre-capture-hash-order",
        "manual-pre-capture-hash-order",
        "automatic-checkout-tag",
        "manual-setup-python-tag",
        "manual-upload-tag",
    ),
)
def test_paired_performance_contract_rejects_fail_open_mutations(
    workflow_path: Path, job_id: str, mutation: str
) -> None:
    """The shared contract must reject fail-open changes in memory, before CI."""

    workflow = deepcopy(yaml.safe_load(workflow_path.read_text(encoding="utf-8")))
    assert isinstance(workflow, dict)
    jobs = workflow["jobs"]
    assert isinstance(jobs, dict)
    job = jobs[job_id]
    assert isinstance(job, dict)
    _mutate_paired_gate(job, mutation)

    with pytest.raises(AssertionError):
        _assert_paired_gate_variant(
            workflow, workflow_path=workflow_path, job_id=job_id
        )


@pytest.mark.parametrize(
    ("workflow_path", "job_id", "mutation"),
    (
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "capture-split-or-error-swallowing",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "comparison-split-or-error-swallowing",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "ws-hub-regression",
            "upload-continue-on-error",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "duplicate-unpinned-checkout",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "ws-hub-regression",
            "duplicate-unpinned-setup-python",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "rust-native-regression",
            "duplicate-unpinned-upload-artifact",
        ),
    ),
    ids=(
        "automatic-capture-split-or-error-swallowing",
        "manual-comparison-split-or-error-swallowing",
        "manual-upload-continue-on-error",
        "automatic-duplicate-unpinned-checkout",
        "manual-duplicate-unpinned-setup-python",
        "automatic-duplicate-unpinned-upload-artifact",
    ),
)
def test_paired_performance_contract_rejects_evasion_mutations(
    workflow_path: Path, job_id: str, mutation: str
) -> None:
    """The shared contract must reject nonliteral fail-open evasions in memory."""

    workflow = deepcopy(yaml.safe_load(workflow_path.read_text(encoding="utf-8")))
    assert isinstance(workflow, dict)
    jobs = workflow["jobs"]
    assert isinstance(jobs, dict)
    job = jobs[job_id]
    assert isinstance(job, dict)
    _mutate_paired_gate(job, mutation)

    with pytest.raises(AssertionError):
        _assert_paired_gate_variant(
            workflow, workflow_path=workflow_path, job_id=job_id
        )


@pytest.mark.parametrize(
    ("workflow_path", "job_id", "mutation"),
    (
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "capture-lexical-split-or-error-swallowing",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "comparison-lexical-split-or-error-swallowing",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "ws-hub-regression",
            "duplicate-case-variant-checkout",
        ),
    ),
    ids=(
        "automatic-capture-lexical-split-or-error-swallowing",
        "manual-comparison-lexical-split-or-error-swallowing",
        "manual-case-variant-unpinned-checkout",
    ),
)
def test_paired_performance_contract_rejects_lexical_evasion_mutations(
    workflow_path: Path, job_id: str, mutation: str
) -> None:
    """Lexical spelling cannot bypass the fail-closed paired-gate contract."""

    workflow = deepcopy(yaml.safe_load(workflow_path.read_text(encoding="utf-8")))
    assert isinstance(workflow, dict)
    jobs = workflow["jobs"]
    assert isinstance(jobs, dict)
    job = jobs[job_id]
    assert isinstance(job, dict)
    _mutate_paired_gate(job, mutation)

    with pytest.raises(AssertionError):
        _assert_paired_gate_variant(
            workflow, workflow_path=workflow_path, job_id=job_id
        )


@pytest.mark.parametrize(
    ("workflow_path", "job_id", "mutation"),
    (
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "capture-conditional-wrapper",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "comparison-conditional-wrapper",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "rust-native-regression",
            "capture-substitution-wrapper",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "rust-native-regression",
            "capture-disable-errexit",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "ws-hub-regression",
            "capture-disable-errexit-option",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "comparison-disable-pipefail",
        ),
    ),
    ids=(
        "automatic-capture-conditional-wrapper",
        "manual-comparison-conditional-wrapper",
        "automatic-capture-substitution-wrapper",
        "automatic-capture-disable-errexit",
        "manual-capture-disable-errexit-option",
        "manual-comparison-disable-pipefail",
    ),
)
def test_paired_performance_contract_rejects_nonstandalone_invocation_mutations(
    workflow_path: Path, job_id: str, mutation: str
) -> None:
    """Immutable helper and comparator calls must remain independently blocking."""

    workflow = deepcopy(yaml.safe_load(workflow_path.read_text(encoding="utf-8")))
    assert isinstance(workflow, dict)
    jobs = workflow["jobs"]
    assert isinstance(jobs, dict)
    job = jobs[job_id]
    assert isinstance(job, dict)
    _mutate_paired_gate(job, mutation)

    with pytest.raises(AssertionError):
        _assert_paired_gate_variant(
            workflow, workflow_path=workflow_path, job_id=job_id
        )


@pytest.mark.parametrize(
    ("workflow_path", "job_id", "mutation"),
    (
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "capture-backtick-wrapper",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "comparison-outer-if-wrapper",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "rust-native-regression",
            "capture-outer-elif-wrapper",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "ws-hub-regression",
            "comparison-outer-negation-wrapper",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "capture-outer-while-wrapper",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "comparison-outer-until-wrapper",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "rust-native-regression",
            "capture-outer-case-wrapper",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "ws-hub-regression",
            "capture-builtin-disable-errexit",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "rust-native-regression",
            "comparison-builtin-disable-pipefail",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "ws-hub-regression",
            "capture-eval-disable-errexit",
        ),
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "rust-native-regression",
            "comparison-command-set-disable-errexit",
        ),
    ),
    ids=(
        "automatic-capture-backtick-wrapper",
        "manual-comparison-outer-if-wrapper",
        "automatic-capture-outer-elif-wrapper",
        "manual-comparison-outer-negation-wrapper",
        "automatic-capture-outer-while-wrapper",
        "manual-comparison-outer-until-wrapper",
        "automatic-capture-outer-case-wrapper",
        "automatic-capture-builtin-disable-errexit",
        "manual-comparison-builtin-disable-pipefail",
        "manual-capture-eval-disable-errexit",
        "automatic-comparison-command-set-disable-errexit",
    ),
)
def test_paired_performance_contract_rejects_compound_shell_mutations(
    workflow_path: Path, job_id: str, mutation: str
) -> None:
    """No compound shell form may turn a required paired-gate command advisory."""

    workflow = deepcopy(yaml.safe_load(workflow_path.read_text(encoding="utf-8")))
    assert isinstance(workflow, dict)
    jobs = workflow["jobs"]
    assert isinstance(jobs, dict)
    job = jobs[job_id]
    assert isinstance(job, dict)
    _mutate_paired_gate(job, mutation)

    with pytest.raises(AssertionError):
        _assert_paired_gate_variant(
            workflow, workflow_path=workflow_path, job_id=job_id
        )


def _assert_paired_capture_contract(
    job: dict[str, object],
    *,
    capture_format: str,
    comparator_format: str,
    revision_environment: dict[str, str],
    base_worktree_leaf: str,
    timeout_minutes: int,
    candidate_capture_helper: bool = False,
) -> None:
    """Assert the observable workflow contract for a fail-closed paired gate."""

    assert job["runs-on"] == "ubuntu-24.04"
    assert job["permissions"] == {"contents": "read"}
    assert job["timeout-minutes"] == timeout_minutes
    assert job.get("continue-on-error", False) is False
    for step in job["steps"]:
        assert isinstance(step, dict)
        assert step.get("continue-on-error", False) is False
    assert not any(
        "benchmark-action/github-action-benchmark" in str(step.get("uses", ""))
        for step in job["steps"]
        if isinstance(step, dict)
    )
    regression_job_text = "\n".join(
        str(step.get("run", "")) for step in job["steps"] if isinstance(step, dict)
    )
    for forbidden_fragment in (
        "go test",
        "cargo bench",
        "actions/setup-go",
        "dtolnay/rust-toolchain",
        "actions/cache",
        "for pair in",
        "run_base_then_candidate",
        "run_candidate_then_base",
    ):
        assert forbidden_fragment not in regression_job_text
    assert not any(
        forbidden_fragment in str(step.get("uses", ""))
        for step in job["steps"]
        if isinstance(step, dict)
        for forbidden_fragment in (
            "actions/setup-go",
            "dtolnay/rust-toolchain",
            "actions/cache",
        )
    )

    assert _covered_action_uses(job, "actions/checkout") == [CHECKOUT_ACTION_PIN]
    checkout = next(
        step
        for step in job["steps"]
        if isinstance(step, dict) and step.get("uses") == CHECKOUT_ACTION_PIN
    )
    assert checkout["with"]["ref"] == "${{ github.sha }}"
    assert checkout["with"]["fetch-depth"] == 0
    assert checkout["with"]["persist-credentials"] is False

    assert _covered_action_uses(job, "actions/setup-python") == [
        SETUP_PYTHON_ACTION_PIN
    ]
    setup_python = _step_named(job, "Set up Python")
    assert setup_python["uses"] == SETUP_PYTHON_ACTION_PIN

    capture = _step_named(
        job, "Resolve immutable revisions and capture paired evidence"
    )
    assert capture["shell"] == "bash"
    assert capture["env"] == revision_environment
    assert capture.get("continue-on-error", False) is False
    capture_text = str(capture["run"])
    normalized_capture_text = " ".join(capture_text.replace("\\\n", " ").split())
    assert normalized_capture_text.startswith("set -euo pipefail")
    _assert_fail_closed_shell_mode(capture_text)
    _assert_only_documented_conditional_ors(
        capture_text, CAPTURE_ALLOWED_CONDITIONAL_ORS
    )
    _assert_no_shell_indirection_or_option_control(capture_text)
    execution_contract_text = capture_text
    if candidate_capture_helper:
        selection_start = capture_text.index("CAPTURE_HELPER_SELECTOR=")
        selection_end = capture_text.index("\n\n{", selection_start)
        selection_segment = capture_text[selection_start:selection_end]
        assert _canonical_shell_lines(selection_segment) == (
            _expected_candidate_helper_selection_segment()
        )
        execution_contract_text = (
            capture_text[:selection_start] + capture_text[selection_end:]
        )
    _assert_critical_execution_segment(
        execution_contract_text,
        anchor='BASE_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"',
        expected=_expected_capture_critical_execution_segment(
            capture_format, candidate_capture_helper=candidate_capture_helper
        ),
    )
    capture_helper_command = (
        '"$PYTHON_BIN" -I "$CAPTURE_HELPER"'
        if candidate_capture_helper
        else '"$PYTHON_BIN" -I "$BASE_CAPTURE_HELPER"'
    )
    for required_fragment in (
        "0000000000000000000000000000000000000000",
        'git fetch --no-tags origin "$BASE_SHA" "$CANDIDATE_SHA"',
        'git cat-file -e "$BASE_SHA^{commit}"',
        'git cat-file -e "$CANDIDATE_SHA^{commit}"',
        'if [[ "$BASE_SHA" == "$CANDIDATE_SHA" ]]; then',
        'git merge-base --is-ancestor "$BASE_SHA" "$CANDIDATE_SHA"',
        'if [[ "$(git rev-parse HEAD)" != "$CANDIDATE_SHA" ]]; then',
        f'BASE_WORKTREE="${{RUNNER_TEMP}}/{base_worktree_leaf}"',
        'if [[ -e "$BASE_WORKTREE" ]]; then',
        'git worktree add --detach "$BASE_WORKTREE" "$BASE_SHA"',
        'BASE_CAPTURE_HELPER="$BASE_WORKTREE/scripts/quality/capture_isolated_benchmarks.py"',
        'BASE_COMPARATOR="$BASE_WORKTREE/scripts/quality/compare_paired_benchmarks.py"',
        'if ! test -f "$BASE_CAPTURE_HELPER"; then',
        'if ! test -f "$BASE_COMPARATOR"; then',
        'PYTHON_BIN="$(command -v python)"',
        'if [[ "$PYTHON_BIN" != /* || ! -x "$PYTHON_BIN" ]]; then',
        'ARTIFACT_ROOT="${RUNNER_TEMP}/',
        'if [[ -e "$ARTIFACT_ROOT" ]]; then',
        'BASE_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"',
        'if [[ ! "$BASE_COMPARATOR_SHA256" =~ ^[0-9a-f]{64}$ ]]; then',
        'echo "base_comparator=$BASE_COMPARATOR"',
        'echo "base_comparator_sha256=$BASE_COMPARATOR_SHA256"',
        'echo "artifact_root=$ARTIFACT_ROOT"',
        'echo "python_bin=$PYTHON_BIN"',
        capture_helper_command,
        f"--format {capture_format}",
        '--base-worktree "$BASE_WORKTREE"',
        '--candidate-worktree "$GITHUB_WORKSPACE"',
        '--artifact-root "$ARTIFACT_ROOT"',
        '--runner-temp "$RUNNER_TEMP"',
        '--base-revision "$BASE_SHA"',
        '--candidate-revision "$CANDIDATE_SHA"',
    ):
        assert " ".join(required_fragment.split()) in normalized_capture_text
    assert "trap " not in capture_text
    assert "$GITHUB_WORKSPACE/artifacts/performance" not in capture_text
    assert "scripts/quality/capture_isolated_benchmarks.py" not in capture_text.replace(
        "$BASE_WORKTREE/scripts/quality/capture_isolated_benchmarks.py", ""
    )
    if capture_format == "rust":
        assert (
            'BASE_RUST_DOCKERFILE="$BASE_WORKTREE/containers/quality/Dockerfile.performance-rust"'
            in normalized_capture_text
        )
        assert '--rust-dockerfile "$BASE_RUST_DOCKERFILE"' in normalized_capture_text
    else:
        assert "--rust-dockerfile" not in capture_text
    if candidate_capture_helper:
        assert (
            'CAPTURE_HELPER_SELECTOR="$GITHUB_WORKSPACE/scripts/quality/benchmark_capture_activation.py"'
            in normalized_capture_text
        )
        assert 'PUSH_REF="$PUSH_REF_VALUE"' in normalized_capture_text
        assert 'PUSH_BASE_REF="$PUSH_BASE_REF"' in normalized_capture_text
        assert '"$PYTHON_BIN" -I "$CAPTURE_HELPER_SELECTOR"' in normalized_capture_text
        assert 'if [[ -z "$CAPTURE_HELPER" ]]; then' in normalized_capture_text
        assert 'if ! test -f "$CAPTURE_HELPER"; then' in normalized_capture_text
        assert '"$PYTHON_BIN" -I "$BASE_CAPTURE_HELPER"' not in normalized_capture_text
    candidate_commit_validation = normalized_capture_text.index(
        'git cat-file -e "$CANDIDATE_SHA^{commit}"'
    )
    distinct_revision_validation = normalized_capture_text.index(
        'if [[ "$BASE_SHA" == "$CANDIDATE_SHA" ]]; then'
    )
    ancestor_validation = normalized_capture_text.index(
        'git merge-base --is-ancestor "$BASE_SHA" "$CANDIDATE_SHA"'
    )
    assert (
        candidate_commit_validation < distinct_revision_validation < ancestor_validation
    )
    assert capture_text.index(
        'echo "artifact_root=$ARTIFACT_ROOT"'
    ) < capture_text.index('git fetch --no-tags origin "$BASE_SHA" "$CANDIDATE_SHA"')
    assert capture_text.index(
        'echo "artifact_root=$ARTIFACT_ROOT"'
    ) < capture_text.index(capture_helper_command)
    assert (
        capture_text.index(
            'BASE_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"'
        )
        < capture_text.index('echo "base_comparator_sha256=$BASE_COMPARATOR_SHA256"')
        < capture_text.index(capture_helper_command)
    )
    if "EVENT_NAME" in revision_environment:
        for required_fragment in (
            'pull_request) BASE_SHA="$PR_BASE_SHA" CANDIDATE_SHA="$PR_CANDIDATE_SHA"',
            'push) BASE_SHA="$PUSH_BASE_SHA" CANDIDATE_SHA="$PUSH_CANDIDATE_SHA"',
        ):
            assert required_fragment in normalized_capture_text
    else:
        assert 'BASE_SHA="$MANUAL_BASE_SHA" CANDIDATE_SHA="$MANUAL_CANDIDATE_SHA"' in (
            normalized_capture_text
        )

    comparator = _step_named(job, "Compare paired benchmark evidence")
    assert comparator["shell"] == "bash"
    assert comparator.get("continue-on-error", False) is False
    comparator_text = str(comparator["run"])
    capture_id = str(capture["id"])
    comparator_env = comparator.get("env", {})
    assert isinstance(comparator_env, dict)
    for key, output in (
        ("ARTIFACT_ROOT", "artifact_root"),
        ("CAPTURED_BASE_COMPARATOR", "base_comparator"),
        ("CAPTURED_PYTHON_BIN", "python_bin"),
        ("CAPTURED_COMPARATOR_SHA256", "base_comparator_sha256"),
        ("CAPTURED_BASE_SHA", "base_sha"),
        ("CAPTURED_CANDIDATE_SHA", "candidate_sha"),
    ):
        assert (
            comparator_env.get(key)
            == "${{ steps." + capture_id + ".outputs." + output + " }}"
        )
    export_line = (
        "export -n CAPTURED_BASE_COMPARATOR CAPTURED_PYTHON_BIN "
        "CAPTURED_COMPARATOR_SHA256 CAPTURED_BASE_SHA CAPTURED_CANDIDATE_SHA"
    )
    assert (
        " ".join(
            _normalize_shell_lexical_continuations(comparator_text)
            .splitlines()[1]
            .split()
        )
        == export_line
    )
    for key in (
        "CAPTURED_BASE_COMPARATOR",
        "CAPTURED_PYTHON_BIN",
        "CAPTURED_COMPARATOR_SHA256",
        "CAPTURED_BASE_SHA",
        "CAPTURED_CANDIDATE_SHA",
    ):
        assert comparator_text.count(key) == 2
    assert 'BASE_COMPARATOR="$CAPTURED_BASE_COMPARATOR"' in comparator_text
    assert 'PYTHON_BIN="$CAPTURED_PYTHON_BIN"' in comparator_text
    assert 'EXPECTED_COMPARATOR_SHA256="$CAPTURED_COMPARATOR_SHA256"' in comparator_text
    assert "ARTIFACT_ROOT=" not in comparator_text
    assert "${{" not in comparator_text
    assert 'if [[ "$PYTHON_BIN" != /* || ! -x "$PYTHON_BIN" ]]; then' in comparator_text
    assert 'if ! test -f "$BASE_COMPARATOR"; then' in comparator_text
    assert (
        'ACTUAL_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"'
        in comparator_text
    )
    assert (
        'if [[ "$ACTUAL_COMPARATOR_SHA256" != "$EXPECTED_COMPARATOR_SHA256" ]]; then'
        in (comparator_text)
    )
    assert '"$PYTHON_BIN" -I "$BASE_COMPARATOR"' in comparator_text
    assert "set -euo pipefail" in comparator_text
    _assert_fail_closed_shell_mode(comparator_text)
    _assert_only_documented_conditional_ors(
        comparator_text, COMPARISON_ALLOWED_CONDITIONAL_ORS
    )
    _assert_no_shell_indirection_or_option_control(comparator_text)
    _assert_critical_execution_segment(
        comparator_text,
        anchor='ACTUAL_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"',
        expected=_expected_comparator_critical_execution_segment(
            comparator_format, capture_id
        ),
    )
    assert "python scripts/quality/compare_paired_benchmarks.py" not in comparator_text
    assert 'python "$BASE_COMPARATOR"' not in comparator_text
    assert "$GITHUB_WORKSPACE/scripts/quality/compare_paired_benchmarks.py" not in (
        comparator_text
    )
    for required_fragment in (
        f"--format {comparator_format}",
        '--base-dir "$ARTIFACT_ROOT/base"',
        '--candidate-dir "$ARTIFACT_ROOT/candidate"',
        "--expected-pairs 12",
        "--base-revision",
        "--candidate-revision",
        "--toolchain-json",
        "--output",
    ):
        assert required_fragment in comparator_text
    assert (
        comparator_text.index(
            'ACTUAL_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR" | awk \'{print $1}\')"'
        )
        < comparator_text.index(
            'if [[ "$ACTUAL_COMPARATOR_SHA256" != "$EXPECTED_COMPARATOR_SHA256" ]]; then'
        )
        < comparator_text.index('"$PYTHON_BIN" -I "$BASE_COMPARATOR"')
    )

    evidence_artifact = _step_named(job, "Upload paired benchmark evidence")
    assert _covered_action_uses(job, "actions/upload-artifact") == [
        UPLOAD_ARTIFACT_ACTION_PIN
    ]
    assert evidence_artifact["uses"] == UPLOAD_ARTIFACT_ACTION_PIN
    assert evidence_artifact["if"] == "always()"
    assert evidence_artifact["with"]["retention-days"] == 14
    assert evidence_artifact["with"]["path"] == (
        "${{ steps." + capture_id + ".outputs.artifact_root }}"
    )

    cleanup = _step_named(job, "Remove immutable base worktree")
    assert cleanup["if"] == "always()"
    assert cleanup["shell"] == "bash"
    assert cleanup.get("continue-on-error", False) is False
    cleanup_text = str(cleanup["run"])
    assert "set -euo pipefail" in cleanup_text
    assert f'BASE_WORKTREE="${{RUNNER_TEMP}}/{base_worktree_leaf}"' in cleanup_text
    assert 'git worktree remove --force "$BASE_WORKTREE" || true' in cleanup_text
    assert cleanup_text.count("|| true") == 1
    best_effort_steps = [
        step
        for step in job["steps"]
        if isinstance(step, dict) and "|| true" in str(step.get("run", ""))
    ]
    assert best_effort_steps == [cleanup]
    assert job["steps"][-1] is cleanup
    assert (
        job["steps"].index(cleanup)
        > job["steps"].index(evidence_artifact)
        > job["steps"].index(comparator)
    )


def _assert_paired_provenance_contract(
    job: dict[str, object], *, capture_id: str, is_pull_request_workflow: bool
) -> None:
    """Require revision provenance to be recorded and verified before comparison."""

    record = _step_named(job, "Record immutable benchmark provenance")
    assert record["shell"] == "bash"
    assert record.get("continue-on-error", False) is False
    record_text = str(record["run"])
    normalized_record_text = " ".join(record_text.replace("\\\n", " ").split())
    assert normalized_record_text.startswith("set -euo pipefail")
    for required_fragment in (
        'validate_sha "$BASE_SHA" "base SHA"',
        'validate_sha "$TESTED_COMMIT_SHA" "tested commit SHA"',
        'validate_sha "$SOURCE_HEAD_SHA" "source head SHA"',
        'if [[ ! "$GITHUB_RUN_ID" =~ ^[0-9]+$ ]]; then',
        'if [[ ! "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]]; then',
        'if [[ ! -d "$ARTIFACT_ROOT" ]]; then',
        "git rev-parse HEAD",
        'git rev-list --parents -n1 "$TESTED_COMMIT_SHA"',
        "tested_commit_parents",
        "jq -n",
        "provenance.json.tmp",
        'mv -- "$PROVENANCE_TMP" "$ARTIFACT_ROOT/provenance.json"',
    ):
        assert required_fragment in normalized_record_text
    record_env = record.get("env", {})
    assert isinstance(record_env, dict)
    assert record_env.get("EVENT_NAME") in {
        "workflow_dispatch",
        "${{ github.event_name }}",
    }

    comparator = _step_named(job, "Compare paired benchmark evidence")
    comparator_text = str(comparator["run"])
    normalized_comparator_text = " ".join(comparator_text.replace("\\\n", " ").split())
    assert comparator["env"]["CAPTURED_BASE_COMPARATOR"] == (
        "${{ steps." + capture_id + ".outputs.base_comparator }}"
    )
    assert 'BASE_COMPARATOR="$CAPTURED_BASE_COMPARATOR"' in comparator_text
    assert "jq -e" in normalized_comparator_text
    assert '"$ARTIFACT_ROOT/provenance.json" >/dev/null' in normalized_comparator_text
    for required_fragment in (
        ".schema_version == 1",
        ".event == $event",
        ".run_id",
        ".run_attempt",
        ".base_ref == $base_ref",
        ".base_sha == $base_sha",
        ".source_head_sha == $source_head_sha",
        ".tested_commit_sha == $tested_commit_sha",
        'git rev-list --parents -n1 "$EXPECTED_TESTED_COMMIT_SHA"',
        "ACTUAL_PARENTS_JSON",
        ".tested_commit_parents == $expected_parents",
    ):
        assert required_fragment in normalized_comparator_text
    if is_pull_request_workflow:
        comparator_env = comparator.get("env", {})
        assert isinstance(comparator_env, dict)
        assert (
            comparator_env.get("PR_SOURCE_HEAD_SHA")
            == "${{ github.event.pull_request.head.sha }}"
        )
    else:
        assert ".source_head_sha == .tested_commit_sha" in normalized_comparator_text
    assert normalized_comparator_text.index("jq -e") < normalized_comparator_text.index(
        'ACTUAL_COMPARATOR_SHA256="$(sha256sum "$BASE_COMPARATOR"'
    )
    expected_jq_checks = (
        2 if capture_id == "capture_ws_hub" and is_pull_request_workflow else 1
    )
    assert comparator_text.count("jq -e") == expected_jq_checks
    if expected_jq_checks == 2:
        for required_fragment in (
            '"$ARTIFACT_ROOT/capture-helper-provenance.json" >/dev/null',
            '--arg origin "$HELPER_ORIGIN"',
            '--arg sha256 "$HELPER_SHA256"',
            '"$ARTIFACT_ROOT/provenance.json" >/dev/null',
        ):
            assert required_fragment in normalized_comparator_text

    capture = _step_named(
        job, "Resolve immutable revisions and capture paired evidence"
    )
    capture_text = " ".join(str(capture["run"]).replace("\\\n", " ").split())
    assert 'git rev-list --parents -n1 "$CANDIDATE_SHA"' in capture_text
    assert 'if [[ "$EVENT_NAME" == "pull_request" ]]; then' in capture_text or (
        not is_pull_request_workflow
    )
    if is_pull_request_workflow:
        for required_fragment in (
            'if ! git cat-file -e "$SOURCE_HEAD_SHA^{commit}"; then',
            'read -r COMMIT_ID PARENT_ONE PARENT_TWO EXTRA_PARENTS <<< "$PARENT_LINE"',
            'if [[ "$PARENT_ONE" != "$BASE_SHA" ]]; then',
            'if [[ "$PARENT_TWO" != "$SOURCE_HEAD_SHA" ]]; then',
            'if [[ -n "$EXTRA_PARENTS" ]]; then',
        ):
            assert required_fragment in capture_text
    else:
        assert 'git cat-file -e "$SOURCE_HEAD_SHA^{commit}"' in capture_text
        assert 'if [[ "$SOURCE_HEAD_SHA" != "$CANDIDATE_SHA" ]]; then' in capture_text


def test_paired_performance_provenance_is_current_and_fail_closed() -> None:
    """Both required and manual paired gates bind evidence to one run and SHA set."""

    for workflow_path, is_pull_request_workflow in (
        (REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml", True),
        (MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH, False),
    ):
        workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
        jobs = workflow["jobs"]
        for job_id in ("ws-hub-regression", "rust-native-regression"):
            job = jobs[job_id]
            capture = _step_named(
                job, "Resolve immutable revisions and capture paired evidence"
            )
            _assert_paired_provenance_contract(
                job,
                capture_id=str(capture["id"]),
                is_pull_request_workflow=is_pull_request_workflow,
            )


def test_performance_workflow_uses_same_run_immutable_paired_gates() -> None:
    """A required performance gate must compare immutable revisions in one VM."""

    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    triggers = _workflow_triggers(workflow)
    assert "workflow_dispatch" not in triggers
    assert "paths" not in triggers["pull_request"]
    assert workflow["permissions"] == {"contents": "read"}

    jobs = workflow["jobs"]
    assert jobs["ws-hub-regression"]["name"] == ("WS-Hub Go Benchmark Regression Gate")
    assert jobs["rust-native-regression"]["name"] == (
        "Rust Native Optimizer Regression Gate"
    )

    shared_revision_environment = {
        "EVENT_NAME": "${{ github.event_name }}",
        "PR_BASE_SHA": "${{ github.event.pull_request.base.sha }}",
        "PR_CANDIDATE_SHA": "${{ github.sha }}",
        "PR_SOURCE_HEAD_SHA": "${{ github.event.pull_request.head.sha }}",
        "PR_BASE_REF": "${{ github.event.pull_request.base.ref }}",
        "PUSH_BASE_SHA": "${{ github.event.before }}",
        "PUSH_CANDIDATE_SHA": "${{ github.sha }}",
        "PUSH_SOURCE_HEAD_SHA": "${{ github.sha }}",
        "PUSH_BASE_REF": "${{ github.ref_name }}",
    }
    ws_revision_environment = {
        **shared_revision_environment,
        "PR_NUMBER_VALUE": "${{ github.event.pull_request.number }}",
        "PR_HEAD_REPOSITORY_VALUE": "${{ github.event.pull_request.head.repo.full_name }}",
        "PR_HEAD_REF_VALUE": "${{ github.event.pull_request.head.ref }}",
        "PR_BASE_REF_VALUE": "${{ github.event.pull_request.base.ref }}",
        "REPOSITORY_NAME_VALUE": "${{ github.repository }}",
        "PUSH_REF_VALUE": "${{ github.ref }}",
    }
    _assert_paired_capture_contract(
        jobs["ws-hub-regression"],
        capture_format="go",
        comparator_format="go",
        revision_environment=ws_revision_environment,
        base_worktree_leaf="performance-base-ws-hub",
        timeout_minutes=20,
        candidate_capture_helper=True,
    )
    _assert_paired_capture_contract(
        jobs["rust-native-regression"],
        capture_format="rust",
        comparator_format="bencher",
        revision_environment=shared_revision_environment,
        base_worktree_leaf="performance-base-rust-native",
        timeout_minutes=30,
    )


def test_benchmark_go_cache_covers_every_workspace_dependency_file() -> None:
    """Benchmark cache invalidation must include every Go module in the workspace."""

    workflow = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml").read_text(
            encoding="utf-8"
        )
    )
    setup_go = next(
        step
        for step in workflow["jobs"]["benchmark"]["steps"]
        if isinstance(step, dict)
        and str(step.get("uses", "")).startswith("actions/setup-go")
    )
    assert setup_go["with"]["cache"] is True
    assert setup_go["with"]["cache-dependency-path"].splitlines() == [
        "services/gateway/go.sum",
        "services/file-processor/go.sum",
        "services/ws-hub/go.sum",
        "services/cmd/uni-cli/go.sum",
        "services/pkg/spiffe/go.sum",
        "services/pkg/spicedb/go.mod",
        "services/pkg/logging/go.mod",
        "gen/go/go.sum",
        "go.sum",
    ]


def test_reusable_go_cache_covers_every_workspace_dependency_file() -> None:
    """Reusable Go callers must invalidate the shared cache for every module."""

    workflow = yaml.safe_load(GO_WORKFLOW_PATH.read_text(encoding="utf-8"))
    setup_go = next(
        step
        for step in workflow["jobs"]["test"]["steps"]
        if isinstance(step, dict)
        and str(step.get("uses", "")).startswith("actions/setup-go")
    )
    assert setup_go["with"]["cache"] is True
    assert setup_go["with"]["cache-dependency-path"].splitlines() == [
        "services/gateway/go.sum",
        "services/file-processor/go.sum",
        "services/ws-hub/go.sum",
        "services/cmd/uni-cli/go.sum",
        "services/pkg/spiffe/go.sum",
        "services/pkg/spicedb/go.mod",
        "services/pkg/logging/go.mod",
        "gen/go/go.sum",
        "go.sum",
    ]


def test_performance_history_is_main_only_and_advisory() -> None:
    """Historical charts cannot supply a PR decision or receive PR credentials."""

    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    jobs = workflow["jobs"]
    assert jobs["benchmark"]["name"] == "Run Go Benchmarks"
    assert "rust-criterion" not in jobs

    for job_id in ("benchmark",):
        job = jobs[job_id]
        assert not any(
            "benchmark-action/github-action-benchmark" in str(step.get("uses", ""))
            for step in job["steps"]
            if isinstance(step, dict)
        )
        checkout = next(
            step
            for step in job["steps"]
            if isinstance(step, dict)
            and str(step.get("uses", "")).startswith("actions/checkout")
        )
        assert checkout["with"]["persist-credentials"] is False
        assert any(
            str(step.get("uses", "")).startswith("actions/upload-artifact")
            for step in job["steps"]
            if isinstance(step, dict)
        )

    publisher = jobs["publish-performance-history"]
    assert publisher["needs"] == [
        "benchmark",
        "ws-hub-regression",
        "rust-native-regression",
    ]
    assert publisher["if"] == (
        "github.event_name == 'push' && github.ref == 'refs/heads/main'"
    )
    assert publisher["permissions"] == {"contents": "write"}
    publisher_steps = [
        step
        for step in publisher["steps"]
        if isinstance(step, dict)
        and "benchmark-action/github-action-benchmark" in str(step.get("uses", ""))
    ]
    assert len(publisher_steps) == 1
    for step in publisher_steps:
        assert step["with"]["auto-push"] is True
        assert step["with"]["comment-on-alert"] is False
        assert step["with"]["fail-on-alert"] is False

    assert [
        job_id
        for job_id, job in jobs.items()
        if job.get("permissions", {}).get("contents") == "write"
    ] == ["publish-performance-history"]

    combined_workflow_text = workflow_path.read_text(
        encoding="utf-8"
    ) + MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    for forbidden_fragment in (
        "pull_request_target",
        "self-hosted",
        "PERFORMANCE_BENCHMARK_RUNNER",
    ):
        assert forbidden_fragment not in combined_workflow_text
    for job in jobs.values():
        assert "${{" not in str(job["runs-on"])


def test_required_go_benchmark_job_is_not_mislabeled_as_advisory() -> None:
    """Keep workflow prose aligned with the live required status context."""

    workflow_text = (
        REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml"
    ).read_text(encoding="utf-8")
    assert "required by branch protection" in workflow_text
    assert "Capture advisory Go benchmark evidence" not in workflow_text
    assert "Upload advisory Go benchmark evidence" not in workflow_text


@pytest.mark.parametrize(
    "workflow_path",
    [
        REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
        MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
    ],
)
def test_performance_workflows_do_not_enforce_retired_gateway_hash_ring_budget(
    workflow_path: Path,
) -> None:
    """ADR-046 retired vector sharding and the root-package HashRing benchmark."""

    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["benchmark"]["steps"]
    assert all(
        step.get("name") != "Enforce gateway HashRing lookup budget" for step in steps
    )
    commands = "\n".join(str(step.get("run", "")) for step in steps)
    assert "BenchmarkHashRingLookup" not in commands
    assert "gateway-hashring-budget.txt" not in commands


@pytest.mark.parametrize(
    ("workflow_path", "capture_step_name"),
    [
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "benchmark.yml",
            "Capture Go benchmark evidence",
        ),
        (
            MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH,
            "Capture advisory Go benchmark evidence",
        ),
    ],
)
def test_performance_workflows_keep_active_go_benchmark_capture(
    workflow_path: Path,
    capture_step_name: str,
) -> None:
    """Retiring HashRing must preserve uninstrumented gateway and WS-Hub evidence."""

    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    job = workflow["jobs"]["benchmark"]
    assert job.get("continue-on-error", False) is False
    capture_step = _step_named(job, capture_step_name)
    assert capture_step == {
        "name": capture_step_name,
        "shell": "bash",
        "run": """\
set -euo pipefail
mkdir -p artifacts/performance/advisory/go
(
  cd services/gateway
  go test -bench=. -run='^$' ./...
) 2>&1 | tee artifacts/performance/advisory/go/gateway-bench.txt
(
  cd services/ws-hub
  go test -bench=. -run='^$' ./...
) 2>&1 | tee artifacts/performance/advisory/go/wshub-bench.txt
cat \\
  artifacts/performance/advisory/go/gateway-bench.txt \\
  artifacts/performance/advisory/go/wshub-bench.txt \\
  > artifacts/performance/advisory/go/benchmarks.txt
""",
    }
    command = capture_step["run"]
    _assert_fail_closed_shell_mode(command)
    _assert_no_shell_indirection_or_option_control(command)
    assert "-race" not in command
    assert "-cover" not in command


def test_manual_performance_evidence_uses_distinct_read_only_paired_contexts() -> None:
    """Manual evidence has explicit revisions and cannot satisfy required PR checks."""

    workflow = yaml.safe_load(
        MANUAL_PERFORMANCE_EVIDENCE_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    assert workflow["name"] == "Manual Performance Evidence"
    triggers = _workflow_triggers(workflow)
    assert set(triggers) == {"workflow_dispatch"}
    assert triggers["workflow_dispatch"]["inputs"]["base_sha"] == {
        "description": "Full immutable base commit SHA for same-run performance evidence",
        "required": True,
        "type": "string",
    }
    assert workflow["permissions"] == {"contents": "read"}

    jobs = workflow["jobs"]
    expected_names = {
        "benchmark": "Manual Performance Evidence / Run Go Benchmarks",
        "ws-hub-regression": (
            "Manual Performance Evidence / WS-Hub Go Benchmark Regression Gate"
        ),
        "rust-native-regression": (
            "Manual Performance Evidence / Rust Native Optimizer Regression Gate"
        ),
    }
    assert {job_id: jobs[job_id]["name"] for job_id in expected_names} == expected_names
    assert set(expected_names.values()).isdisjoint(REQUIRED_PERFORMANCE_CONTEXTS)

    manual_revision_environment = {
        "MANUAL_BASE_SHA": "${{ inputs.base_sha }}",
        "MANUAL_CANDIDATE_SHA": "${{ github.sha }}",
        "MANUAL_SOURCE_HEAD_SHA": "${{ github.sha }}",
        "MANUAL_BASE_REF": "${{ github.ref_name }}",
    }
    _assert_paired_capture_contract(
        jobs["ws-hub-regression"],
        capture_format="go",
        comparator_format="go",
        revision_environment=manual_revision_environment,
        base_worktree_leaf="manual-performance-base-ws-hub",
        timeout_minutes=20,
    )
    _assert_paired_capture_contract(
        jobs["rust-native-regression"],
        capture_format="rust",
        comparator_format="bencher",
        revision_environment=manual_revision_environment,
        base_worktree_leaf="manual-performance-base-rust-native",
        timeout_minutes=30,
    )

    assert all(
        "benchmark-action/github-action-benchmark" not in str(step.get("uses", ""))
        for job in jobs.values()
        for step in job["steps"]
        if isinstance(step, dict)
    )


def test_sqlmap_openapi_scan_is_pinned_local_and_bounded() -> None:
    workflow = yaml.safe_load(SQLMAP_WORKFLOW_PATH.read_text(encoding="utf-8"))
    sqlmap_job = workflow["jobs"]["sqlmap"]
    assert sqlmap_job.get("continue-on-error", False) is False
    assert sqlmap_job["timeout-minutes"] == 20

    steps = {step["name"]: step for step in sqlmap_job["steps"]}
    install = steps["Install SQLMap"]
    capability = steps["Verify SQLMap OpenAPI support"]
    readiness = steps["Start FastAPI Backend in Background"]
    full_scan = steps["Run SQLMap scan for every anonymous OpenAPI operation"]
    news_scan = steps["Run SQLMap Scan on API"]

    assert re.fullmatch(
        r'uv pip install "sqlmap==\d+\.\d+\.\d+"', install["run"].strip()
    )
    assert "uv run sqlmap -hh" in capability["run"]
    assert 'grep -Fq -- "--openapi="' in capability["run"]
    assert "exit 1" in capability["run"]
    assert SQLMAP_OPENAPI_URL in readiness["run"]
    assert "http://127.0.0.1:8000/openapi.json" not in readiness["run"]
    assert "curl --fail --silent --show-error" in readiness["run"]
    assert "test -s" in readiness["run"]
    assert "for i in {1..30}; do" in readiness["run"]
    assert "exit 1" in readiness["run"]
    assert "sqlmap_scan_gate.py scope-openapi" in readiness["run"]
    assert "sqlmap_scan_gate.py scope-full-openapi" in readiness["run"]
    assert "sqlmap-output/source-openapi.json" in readiness["run"]
    assert "sqlmap-output/scoped-openapi.json" in readiness["run"]
    assert "sqlmap-openapi-output/scoped-openapi.json" in readiness["run"]
    assert "db-query-evidence.log" in readiness["run"]
    assert "secrets.token_urlsafe(48)" in readiness["run"]

    for scan, output_dir in (
        (full_scan, "sqlmap-openapi-output"),
        (news_scan, "sqlmap-output"),
    ):
        scan_script = scan["run"]
        assert f'--openapi="{output_dir}/scoped-openapi.json"' in scan_script
        assert f'--openapi-base="{SQLMAP_OPENAPI_BASE_URL}"' in scan_script
        for option in (
            "--batch",
            "--crawl=0",
            "--technique=BEU",
            "--risk=1",
            "--level=1",
            "--threads=2",
            "--timeout=5",
            "--retries=0",
            f"--output-dir={output_dir}",
            f"--results-file={output_dir}/results.csv",
        ):
            assert option in scan_script
        assert scan_script.count(f"> {output_dir}/scan-console.log 2>&1") == 1
        assert "Authorization:" not in scan_script

    proxy_unset = (
        "unset http_proxy HTTP_PROXY https_proxy HTTPS_PROXY all_proxy ALL_PROXY"
    )
    for scan, output_dir, scope in (
        (
            full_scan,
            "sqlmap-openapi-output",
            "^http://127[.]0[.]0[.]1:8000/",
        ),
        (
            news_scan,
            "sqlmap-output",
            "^http://127[.]0[.]0[.]1:8000/api/v1/news([?]|$)",
        ),
    ):
        scan_script = scan["run"]
        assert proxy_unset in scan_script
        assert scan_script.index(proxy_unset) < scan_script.index("uv run sqlmap")
        sqlmap_invocation = scan_script[scan_script.index("uv run sqlmap") :]
        log = f"> {output_dir}/scan-console.log 2>&1"
        sqlmap_invocation = sqlmap_invocation.split(log, 1)[0]
        scan_arguments = shlex.split(
            sqlmap_invocation.replace("\\\n", ""), comments=True
        )
        assert scan_arguments == [
            "uv",
            "run",
            "sqlmap",
            f"--openapi={output_dir}/scoped-openapi.json",
            f"--openapi-base={SQLMAP_OPENAPI_BASE_URL}",
            "--headers=Accept-Encoding: identity\\nX-Request-ID: sqlmap-probe",
            "--ignore-redirects",
            *(
                ("--ignore-code=401,403,404,405,422",)
                if output_dir == "sqlmap-openapi-output"
                else ()
            ),
            "--answers=refresh=N",
            f"--scope={scope}",
            "--batch",
            "--crawl=0",
            "--technique=BEU",
            "--risk=1",
            "--level=1",
            "--threads=2",
            "--timeout=5",
            "--retries=0",
            f"--output-dir={output_dir}",
            f"--results-file={output_dir}/results.csv",
            "--flush-session",
        ]

    for step in (capability, readiness):
        assert step.get("continue-on-error", False) is False
        assert "|| true" not in step["run"]
    for step in (full_scan, news_scan):
        assert step["continue-on-error"] is True
        assert "|| true" not in step["run"]


def _provenance_step(job: dict[str, object], name: str) -> dict[str, object]:
    steps = job.get("steps")
    assert isinstance(steps, list)
    matches = [
        step for step in steps if isinstance(step, dict) and step.get("name") == name
    ]
    assert len(matches) == 1, f"expected exactly one workflow step named {name!r}"
    return matches[0]


def _run_text(job: dict[str, object]) -> str:
    steps = job.get("steps")
    assert isinstance(steps, list)
    return "\n".join(
        str(step.get("run", "")) for step in steps if isinstance(step, dict)
    )


def _assert_current_run_download(step: dict[str, object]) -> None:
    uses = str(step.get("uses", ""))
    assert uses.startswith("actions/download-artifact@")
    options = step.get("with", {})
    assert isinstance(options, dict)
    assert "run-id" not in options
    assert "github-token" not in options
    assert "repository" not in options


def _assert_scoped_artifact_download(step: dict[str, object]) -> None:
    """Require an aggregate download to use a validated server-issued ID."""

    uses = str(step.get("uses", ""))
    assert uses.startswith("actions/download-artifact@")
    options = step.get("with", {})
    assert isinstance(options, dict)
    assert "artifact-ids" in options
    assert "steps.select_coverage_producers.outputs.selections" in str(
        options["artifact-ids"]
    )
    assert options.get("repository") == "${{ github.repository }}"
    assert options.get("run-id") == "${{ github.run_id }}"
    assert options.get("github-token") == "${{ github.token }}"
    assert options.get("merge-multiple") is False
    assert "name" not in options
    assert "pattern" not in options


def test_coverage_producers_publish_closed_v2_sidecars() -> None:
    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    frontend = yaml.safe_load(FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    go = yaml.safe_load(GO_WORKFLOW_PATH.read_text(encoding="utf-8"))

    frontend_job = frontend["jobs"]["unit-tests"]
    frontend_steps = frontend_job["steps"]
    cleanup = _provenance_step(frontend_job, "Clean merged frontend coverage outputs")
    download = _provenance_step(frontend_job, "Download frontend coverage shards")
    assert frontend_steps.index(cleanup) < frontend_steps.index(download)
    _assert_current_run_download(download)
    provenance = _provenance_step(frontend_job, "Write frontend coverage provenance")
    provenance_run = str(provenance["run"])
    assert "scripts/quality/coverage_provenance.py write" in provenance_run
    assert (
        "frontend|lcov|frontend/coverage/lcov.info|frontend/coverage/lcov.info"
        in provenance_run
    )
    assert (
        "frontend|istanbul-json|frontend/coverage/coverage-final.json|frontend/coverage/coverage-final.json"
        in provenance_run
    )
    assert "test -s frontend/coverage/lcov.info" in provenance_run
    assert "test -s frontend/coverage/coverage-final.json" in provenance_run
    frontend_upload = _provenance_step(frontend_job, "Upload coverage artifacts")
    assert frontend_upload["with"]["if-no-files-found"] == "error"
    assert set(str(frontend_upload["with"]["path"]).splitlines()) == {
        "frontend/coverage/lcov.info",
        "frontend/coverage/coverage-final.json",
        "frontend/coverage/coverage-provenance.json",
    }

    go_job = go["jobs"]["test"]
    go_text = _run_text(go_job)
    assert "coverage-component" in _workflow_triggers(go)["workflow_call"]["inputs"]
    assert "Clean Go coverage outputs" in {
        str(step.get("name", "")) for step in go_job["steps"]
    }
    assert "scripts/quality/coverage_provenance.py write" in go_text
    assert "$COVERAGE_COMPONENT|go-coverprofile" in go_text
    go_upload = _provenance_step(go_job, "Upload coverage artifacts")
    assert go_upload["if"] == "${{ success() }}"
    assert go_upload["with"]["if-no-files-found"] == "error"
    assert "coverage-provenance.json" in str(go_upload["with"]["path"])
    assert go_upload["with"]["name"] == "${{ steps.artifact-name.outputs.name }}"

    rust_job = ci["jobs"]["rust-tests"]
    rust_steps = rust_job["steps"]
    rust_cleanup = _provenance_step(rust_job, "Clean Rust coverage outputs")
    rust_create = _provenance_step(rust_job, "Create coverage output directories")
    assert rust_steps.index(rust_cleanup) < rust_steps.index(rust_create)
    rust_provenance = _provenance_step(rust_job, "Write Rust coverage provenance")
    rust_run = str(rust_provenance["run"])
    assert '--artifact "rust-coverage-attempt-${RUN_ATTEMPT}"' in rust_run
    assert rust_run.count("|llvm-cov-json|") == 3
    assert rust_run.count("|llvm-cov-branch-json|") == 3
    assert (
        "test \"$(find artifacts/coverage/rust -name 'llvm.json' -type f | wc -l)\" -eq 3"
        in rust_run
    )
    assert (
        "test \"$(find artifacts/coverage/rust -name 'branch-llvm.json' -type f | wc -l)\" -eq 3"
        in rust_run
    )
    rust_upload = _provenance_step(rust_job, "Upload Rust coverage artifacts")
    assert rust_upload["with"]["if-no-files-found"] == "error"
    assert (
        rust_upload["with"]["name"] == "rust-coverage-attempt-${{ github.run_attempt }}"
    )
    assert "artifacts/coverage/rust/coverage-provenance.json" in str(
        rust_upload["with"]["path"]
    )


def test_coverage_aggregate_uses_scoped_current_run_artifacts_only() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["coverage-policy-gate"]
    steps = job["steps"]
    head_guard = _provenance_step(job, "Verify aggregate checkout SHA")
    cleanup = _provenance_step(job, "Clean aggregate coverage destinations")
    downloads = [
        step
        for step in steps
        if isinstance(step, dict)
        and str(step.get("uses", "")).startswith("actions/download-artifact@")
    ]
    assert downloads
    assert (
        steps.index(head_guard)
        < steps.index(cleanup)
        < min(steps.index(step) for step in downloads)
    )
    assert 'test "$(git rev-parse HEAD)" = "$EXPECTED_SHA"' in str(head_guard["run"])
    assert head_guard["env"]["EXPECTED_SHA"] == "${{ github.sha }}"
    cleanup_run = str(cleanup["run"])
    assert "rm -rf -- artifacts/coverage/python/shards" in cleanup_run
    assert "rm -rf -- frontend/coverage" in cleanup_run
    assert "rm -rf -- artifacts/coverage/go" in cleanup_run
    assert "rm -rf -- artifacts/coverage/rust" in cleanup_run
    assert "rm -rf -- artifacts/coverage" not in {
        line.strip() for line in cleanup_run.splitlines()
    }
    selector_step = _provenance_step(
        job, "Select retry-safe same-run coverage producer artifacts"
    )
    node_producer = _provenance_step(
        job, "Produce Node action coverage in the current run"
    )
    assert node_producer["uses"] == "./.github/actions/node-actions-coverage"
    assert "if" not in node_producer
    assert "continue-on-error" not in node_producer
    assert (
        steps.index(cleanup) < steps.index(node_producer) < steps.index(selector_step)
    )
    assert selector_step["id"] == "select_coverage_producers"
    assert "scripts.quality.select_coverage_producer_artifacts" in str(
        selector_step["run"]
    )
    for download in downloads:
        _assert_scoped_artifact_download(download)

    verify = _provenance_step(job, "Verify downloaded coverage artifacts")
    verify_run = str(verify["run"])
    assert "coverage_provenance.py verify" in verify_run
    assert '--expected-sha "$EXPECTED_SHA"' in verify_run
    assert '--expected-run-id "$RUN_ID"' in verify_run
    assert '--expected-run-attempt "$producer_attempt"' in verify_run
    assert "SELECTIONS_JSON" in verify["env"]
    assert "selection_value" in verify_run
    backend_verify = _provenance_step(job, "Verify backend shard provenance")
    assert (
        "test \"$(find artifacts/coverage/python/shards -name '.coverage.shard-*' -type f | wc -l)\" -eq 4"
        in str(backend_verify["run"])
    )
    assert (
        "test \"$(find artifacts/coverage/python/shards -name 'pytest-shard-*.json' -type f | wc -l)\" -eq 4"
        in str(backend_verify["run"])
    )
    assert (
        'test "$(find artifacts/coverage/python/shards -type f | wc -l)" -eq 14'
        in str(backend_verify["run"])
    )
    assert (
        "test \"$(find artifacts/coverage/go/shared-inputs -name 'coverage.out' -type f | wc -l)\" -eq 4"
        in verify_run
    )


def test_coverage_api_selection_receipt_is_bound_before_canonical_merge() -> None:
    """Keep retry-selected producer evidence bound to the aggregate merge."""

    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["coverage-policy-gate"]
    steps = job["steps"]

    verify = _provenance_step(job, "Verify downloaded coverage artifacts")
    receipt = _provenance_step(job, "Write API-bound coverage selection receipt")
    merge = _provenance_step(job, "Merge canonical coverage provenance")
    assert steps.index(verify) < steps.index(receipt) < steps.index(merge)

    receipt_run = str(receipt["run"])
    assert "coverage_provenance.py write-api-receipt" in receipt_run
    assert "--output artifacts/coverage/provenance/api-selection.json" in receipt_run
    assert receipt_run.count("--selection ") == 6
    for expected_selection in (
        "artifacts/coverage/node-actions/coverage-provenance.json|coverage-policy-gate|$node_actions_attempt|$node_actions_id|$node_actions_name|$node_actions_digest",
        "frontend/coverage/coverage-provenance.json|unit-tests|$frontend_attempt|$frontend_id|$frontend_name|$frontend_digest",
        "artifacts/coverage/go/gateway/coverage-provenance.json|test|$gateway_attempt|$gateway_id|$gateway_name|$gateway_digest",
        "artifacts/coverage/go/ws-hub/coverage-provenance.json|test|$ws_hub_attempt|$ws_hub_id|$ws_hub_name|$ws_hub_digest",
        "artifacts/coverage/go/file-processor/coverage-provenance.json|test|$file_processor_attempt|$file_processor_id|$file_processor_name|$file_processor_digest",
        "artifacts/coverage/rust/coverage-provenance.json|rust-tests|$rust_attempt|$rust_id|$rust_name|$rust_digest",
    ):
        assert f'--selection "{expected_selection}"' in receipt_run

    merge_run = str(merge["run"])
    assert (
        "--retry-selection-receipt artifacts/coverage/provenance/api-selection.json"
        in merge_run
    )

    upload = _provenance_step(job, "Upload canonical quality evidence")
    upload_paths = str(upload["with"]["path"])
    assert "artifacts/coverage/provenance/api-selection.json" in upload_paths
    assert steps.index(merge) < steps.index(upload)


def test_quality_gate_supplies_all_v2_reports_and_current_run_identity() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["coverage-policy-gate"]
    selection = _provenance_step(
        job, "Select retry-safe same-run coverage producer artifacts"
    )
    assert selection["env"] == {
        "COVERAGE_REPOSITORY": "${{ github.repository }}",
        "COVERAGE_RUN_ID": "${{ github.run_id }}",
        "COVERAGE_RUN_ATTEMPT": "${{ github.run_attempt }}",
        "COVERAGE_COMMIT_SHA": "${{ github.sha }}",
        "COVERAGE_RUN_HEAD_SHA": "${{ github.event.pull_request.head.sha || github.sha }}",
        "COVERAGE_EVENT": "${{ github.event_name }}",
        "GH_TOKEN": "${{ github.token }}",
    }
    normalize = _provenance_step(job, "Normalize coverage evidence")
    normalize_run = str(normalize["run"])

    for name, value in {
        "EXPECTED_SHA": "${{ github.sha }}",
        "SOURCE_HEAD_SHA": "${{ github.event.pull_request.head.sha || github.sha }}",
        "BASE_SHA": "${{ github.event.pull_request.base.sha || github.sha }}",
        "BASE_REF": "${{ github.event.pull_request.base.ref || github.ref_name }}",
        "WORKFLOW_REPOSITORY": "${{ github.repository }}",
        "WORKFLOW_REF": "${{ github.workflow_ref }}",
        "RUN_ID": "${{ github.run_id }}",
        "RUN_ATTEMPT": "${{ github.run_attempt }}",
        "WORKFLOW_EVENT": "${{ github.event_name }}",
    }.items():
        assert normalize["env"][name] == value

    # The coverage gate installs the locked development environment with uv.
    # Running the normalizer through the runner's system Python bypasses that
    # environment (and its jsonschema dependency), making the gate fail before
    # it can validate the manifest. Keep the interpreter provenance-bound.
    assert (
        "uv run python scripts/quality/normalize_coverage_reports.py" in normalize_run
    )
    assert "python scripts/quality/normalize_coverage_reports.py" not in {
        line.strip() for line in normalize_run.splitlines()
    }

    for required in (
        '--repository-root "$GITHUB_WORKSPACE"',
        '--commit-sha "$EXPECTED_SHA"',
        '--source-head-sha "$SOURCE_HEAD_SHA"',
        '--base-sha "$BASE_SHA"',
        '--base-ref "$BASE_REF"',
        "--provenance-mode github-actions",
        '--workflow-run-id "$RUN_ID"',
        '--workflow-run-attempt "$RUN_ATTEMPT"',
        '--workflow-event "$WORKFLOW_EVENT"',
        '--workflow-repository "$WORKFLOW_REPOSITORY"',
        '--workflow-ref "$WORKFLOW_REF"',
        "--workflow-job coverage-policy-gate",
        "--python-xml coverage.xml",
        "--python-json artifacts/coverage/python/coverage.json",
        "--frontend-lcov frontend/coverage/lcov.info",
        "--frontend-json frontend/coverage/coverage-final.json",
        "--node-actions-lcov artifacts/coverage/node-actions/lcov.info",
        "--node-actions-json artifacts/coverage/node-actions/coverage-final.json",
    ):
        assert required in normalize_run
    assert normalize_run.count("--go-report ") == 4
    assert normalize_run.count("--rust-report ") == 3
    assert normalize_run.count("--rust-branch-report ") == 3
    assert "ignore-outside" not in normalize_run
    assert normalize_run.count("--tool-version ") >= 7

    combine = _provenance_step(job, "Combine Python shard coverage")
    combine_run = str(combine["run"])
    assert (
        "coverage xml --data-file=.coverage --fail-under=0 -o coverage.xml"
        in combine_run
    )
    assert (
        "coverage json --data-file=.coverage --fail-under=0 "
        "-o artifacts/coverage/python/coverage.json"
    ) in combine_run
    coverage_config = tomllib.loads(
        (REPOSITORY_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    )["tool"]["coverage"]["report"]
    assert coverage_config["fail_under"] == 100
    validate = _provenance_step(
        job, "Validate quality policy, mutation registry, and Tier0 manifest"
    )
    assert job["steps"].index(combine) < job["steps"].index(validate)
    assert not validate.get("continue-on-error", False)
    assert (
        "coverage_version=\"$(uv run python -c 'import coverage; print(coverage.__version__)')\""
        in combine_run
    )
    assert "coverage --version | awk" not in combine_run
    assert '[[ ! "$coverage_version" =~' in combine_run

    merge = _provenance_step(job, "Merge canonical coverage provenance")
    merge_run = str(merge["run"])
    assert "coverage_provenance.py merge" in merge_run
    for name, value in {
        "EXPECTED_SHA": "${{ github.sha }}",
        "WORKFLOW_REPOSITORY": "${{ github.repository }}",
        "WORKFLOW_REF": "${{ github.workflow_ref }}",
        "WORKFLOW_SHA": "${{ github.workflow_sha }}",
        "RUN_ID": "${{ github.run_id }}",
        "RUN_ATTEMPT": "${{ github.run_attempt }}",
        "WORKFLOW_EVENT": "${{ github.event_name }}",
        "SELECTIONS_JSON": "${{ steps.select_coverage_producers.outputs.selections }}",
    }.items():
        assert merge["env"][name] == value
    assert merge_run.count("--metadata ") == 8
    assert (
        "--metadata artifacts/coverage/node-actions/coverage-provenance.json"
        in merge_run
    )
    assert "--contract quality/quality-contract.json" in merge_run
    assert (
        '--artifact "quality-evidence-${EXPECTED_SHA}-attempt-${RUN_ATTEMPT}"'
        in merge_run
    )

    validator = _provenance_step(
        job, "Validate quality policy, mutation registry, and Tier0 manifest"
    )
    validator_run = str(validator["run"])
    for name, value in {
        "EXPECTED_SHA": "${{ github.sha }}",
        "SOURCE_HEAD_SHA": "${{ github.event.pull_request.head.sha || github.sha }}",
        "BASE_SHA": "${{ github.event.pull_request.base.sha || github.sha }}",
        "BASE_REF": "${{ github.event.pull_request.base.ref || github.ref_name }}",
        "WORKFLOW_REPOSITORY": "${{ github.repository }}",
        "WORKFLOW_REF": "${{ github.workflow_ref }}",
        "RUN_ID": "${{ github.run_id }}",
        "RUN_ATTEMPT": "${{ github.run_attempt }}",
        "WORKFLOW_EVENT": "${{ github.event_name }}",
    }.items():
        assert validator["env"][name] == value
    assert "uv run python scripts/quality/validate_quality_contract.py" in validator_run
    assert "python scripts/quality/validate_quality_contract.py" not in {
        line.strip() for line in validator_run.splitlines()
    }
    for required in (
        "--schema quality/coverage-manifest.schema.json",
        '--artifact-root "$GITHUB_WORKSPACE"',
        '--expected-commit-sha "$EXPECTED_SHA"',
        '--expected-source-head-sha "$SOURCE_HEAD_SHA"',
        '--expected-tested-commit-sha "$EXPECTED_SHA"',
        '--expected-base-sha "$BASE_SHA"',
        '--expected-base-ref "$BASE_REF"',
        '--expected-workflow-run-id "$RUN_ID"',
        '--expected-workflow-run-attempt "$RUN_ATTEMPT"',
        '--expected-workflow-event "$WORKFLOW_EVENT"',
        '--expected-workflow-repository "$WORKFLOW_REPOSITORY"',
        '--expected-workflow-ref "$WORKFLOW_REF"',
        "--expected-workflow-job coverage-policy-gate",
    ):
        assert required in validator_run


def test_quality_evidence_bundle_is_hashed_after_validation_and_required() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["coverage-policy-gate"]
    steps = job["steps"]
    validator = _provenance_step(
        job, "Validate quality policy, mutation registry, and Tier0 manifest"
    )
    hash_step = _provenance_step(job, "Hash validated quality manifest")
    upload = _provenance_step(job, "Upload canonical quality evidence")
    assert steps.index(validator) < steps.index(hash_step) < steps.index(upload)
    hash_run = str(hash_step["run"])
    assert "sha256sum artifacts/coverage/quality-manifest.json" in hash_run
    assert "quality-manifest.json.sha256" in hash_run
    assert "sha256sum --check" in hash_run
    assert upload["with"]["name"] == (
        "quality-evidence-${{ github.sha }}-attempt-${{ github.run_attempt }}"
    )
    assert upload["with"]["if-no-files-found"] == "error"
    upload_paths = str(upload["with"]["path"])
    for required in (
        "artifacts/coverage/node-actions/lcov.info",
        "artifacts/coverage/node-actions/coverage-final.json",
        "artifacts/coverage/node-actions/coverage-provenance.json",
        "artifacts/coverage/node-actions/coverage-source-snapshot.json",
        "coverage.xml",
        "artifacts/coverage/python/coverage.json",
        "frontend/coverage/lcov.info",
        "frontend/coverage/coverage-final.json",
        "artifacts/coverage/go/gateway/coverage.out",
        "artifacts/coverage/go/ws-hub/coverage.out",
        "artifacts/coverage/go/file-processor/coverage.out",
        "artifacts/coverage/go/shared/coverage.out",
        "artifacts/coverage/rust/",
        "artifacts/coverage/quality-manifest.json",
        "artifacts/coverage/quality-manifest.json.sha256",
        "artifacts/coverage/provenance/aggregate.json",
        "artifacts/coverage/provenance/api-selection.json",
    ):
        assert required in upload_paths

    for workflow_path in (
        BACKEND_WORKFLOW_PATH,
        FRONTEND_WORKFLOW_PATH,
        GO_WORKFLOW_PATH,
        CI_WORKFLOW_PATH,
    ):
        current = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
        for job_config in current.get("jobs", {}).values():
            for step in job_config.get("steps", []):
                if not isinstance(step, dict):
                    continue
                if not str(step.get("uses", "")).startswith("actions/upload-artifact@"):
                    continue
                name = str(step.get("with", {}).get("name", "")).casefold()
                path = str(step.get("with", {}).get("path", "")).casefold()
                if any(
                    token in name + path
                    for token in ("coverage", "manifest", "provenance")
                ):
                    assert step["with"].get("if-no-files-found") == "error"


def test_release_and_deploy_require_the_same_sha_bound_quality_bundle() -> None:
    producer_path = (
        REPOSITORY_ROOT / ".github" / "workflows" / "build-release-images.yml"
    )
    release_path = REPOSITORY_ROOT / ".github" / "workflows" / "release.yml"
    deploy_path = REPOSITORY_ROOT / ".github" / "workflows" / "deploy.yml"
    for workflow_path in (producer_path, deploy_path):
        workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
        dispatch = _workflow_triggers(workflow)["workflow_dispatch"]
        inputs = dispatch["inputs"]
        assert inputs["release-sha"]["required"] is True
        assert inputs["quality-run-id"]["required"] is True
        gate = workflow["jobs"][
            "certify" if workflow_path == producer_path else "validate"
        ]
        text = _run_text(gate)
        assert "quality-evidence-$RELEASE_SHA-attempt-$run_attempt" in text
        assert "quality-manifest.json.sha256" in text
        assert "sha256sum --check" in text
        assert 'test "$(git rev-parse HEAD)" = "$RELEASE_SHA"' in text
        assert "head_sha" in text and "conclusion" in text and "ci.yml" in text
        assert "gh run list" not in text
        assert "find " not in text

        download = _provenance_step(gate, "Download SHA-bound quality evidence")
        assert download["with"]["name"] == (
            "quality-evidence-${{ inputs.release-sha }}-attempt-"
            "${{ steps.quality-run.outputs.run-attempt }}"
        )
        assert download["with"]["run-id"] == "${{ inputs.quality-run-id }}"
        assert download["with"]["github-token"] == "${{ github.token }}"
        assert download["with"]["path"] == "."

        validate = _provenance_step(gate, "Validate SHA-bound quality evidence")
        validate_run = str(validate["run"])
        assert "validate_quality_contract.py" in validate_run
        assert '--expected-commit-sha "$RELEASE_SHA"' in validate_run
        assert '--expected-workflow-run-id "$QUALITY_RUN_ID"' in validate_run
        assert '--expected-workflow-run-attempt "$QUALITY_RUN_ATTEMPT"' in validate_run

    release = yaml.safe_load(release_path.read_text(encoding="utf-8"))
    assert "reusable-build-and-sign.yml" not in release_path.read_text(encoding="utf-8")
    assert release["jobs"]["publish"]["needs"] == ["resolve-images"]


def test_release_uses_actual_image_digest_provenance_after_build() -> None:
    obsolete = REPOSITORY_ROOT / ".github" / "workflows" / "slsa-provenance.yml"
    assert not obsolete.exists(), (
        "release-published provenance cannot run before release images exist"
    )

    reusable_path = (
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-build-and-sign.yml"
    )
    reusable = yaml.safe_load(reusable_path.read_text(encoding="utf-8"))
    steps = reusable["jobs"]["build"]["steps"]
    build = _provenance_step(
        reusable["jobs"]["build"], "Build local image for security scan"
    )
    provenance = _provenance_step(
        reusable["jobs"]["build"],
        "Attest build provenance for the published digest",
    )
    attest = _provenance_step(
        reusable["jobs"]["build"], "Attest SBOM for the built image"
    )
    sign = _provenance_step(reusable["jobs"]["build"], "Sign image (Keyless)")

    assert build["with"]["push"] is False
    assert build["with"]["load"] is True
    assert build["with"]["platforms"] == "linux/amd64"
    assert provenance["with"]["subject-digest"] == (
        "${{ steps.publish.outputs.digest }}"
    )
    assert provenance["with"]["push-to-registry"] is True
    assert str(attest["uses"]).startswith("actions/attest-sbom@")
    assert attest["with"]["subject-digest"] == "${{ steps.publish.outputs.digest }}"
    assert attest["with"]["sbom-path"] == "sbom.json"
    assert "github.sha" not in str(attest)
    assert steps.index(build) < steps.index(attest) < steps.index(sign)


def test_release_installs_checksum_pinned_trivy_before_registry_login() -> None:
    reusable_path = (
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-build-and-sign.yml"
    )
    reusable = yaml.safe_load(reusable_path.read_text(encoding="utf-8"))
    job = reusable["jobs"]["build"]
    steps = job["steps"]
    install = _provenance_step(job, "Install checksum-pinned Trivy")
    login = _provenance_step(job, "Login to GHCR after local security gates")
    scan = _provenance_step(job, "Scan local image before registry access (Trivy)")

    assert steps.index(install) < steps.index(login)
    assert install["env"]["TRIVY_VERSION"] == "0.75.0"
    assert re.fullmatch(r"[0-9a-f]{64}", install["env"]["TRIVY_ARCHIVE_SHA256"])
    install_run = str(install["run"])
    assert "releases/download/v${TRIVY_VERSION}/" in install_run
    assert "sha256sum --check" in install_run
    assert "apt-get" not in install_run
    assert "trivy-repo" not in install_run
    assert scan["with"]["skip-setup-trivy"] is True


def test_canonical_producer_builds_the_validated_source_sha() -> None:
    reusable_path = (
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-build-and-sign.yml"
    )
    reusable = yaml.safe_load(reusable_path.read_text(encoding="utf-8"))
    source_sha = _workflow_triggers(reusable)["workflow_call"]["inputs"]["source-sha"]
    assert source_sha["required"] is True
    job = reusable["jobs"]["build"]
    checkout = _provenance_step(job, "Checkout")
    assert checkout["with"]["ref"] == "${{ github.sha }}"
    assert checkout["with"]["persist-credentials"] is False
    assert job["if"] == "${{ github.ref == 'refs/heads/main' }}"
    verify = _provenance_step(job, "Verify source checkout")
    verify_run = str(verify["run"])
    assert verify["env"]["SOURCE_SHA"] == "${{ inputs.source-sha }}"
    for fragment in (
        '[[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ ]]',
        'test "$GITHUB_REF" = "refs/heads/main"',
        'test "$SOURCE_SHA" = "$GITHUB_SHA"',
        'test "$SOURCE_SHA" = "$GITHUB_WORKFLOW_SHA"',
        'test "$(git rev-parse HEAD)" = "$SOURCE_SHA"',
        "git fetch origin refs/heads/main:refs/remotes/origin/main --depth=1",
        'test "$(git rev-parse origin/main)" = "$SOURCE_SHA"',
    ):
        assert fragment in verify_run
    assert job["steps"].index(verify) == job["steps"].index(checkout) + 1

    producer = yaml.safe_load(
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "build-release-images.yml"
        ).read_text(encoding="utf-8")
    )
    assert producer["jobs"]["build"]["with"]["source-sha"] == (
        "${{ inputs.release-sha }}"
    )

    for consumer_name in ("deploy.yml", "release.yml"):
        consumer = yaml.safe_load(
            (REPOSITORY_ROOT / ".github" / "workflows" / consumer_name).read_text(
                encoding="utf-8"
            )
        )
        assert "reusable-build-and-sign.yml" not in str(consumer)


def test_canonical_producer_matrix_uses_repository_root_docker_build_context() -> None:
    producer = yaml.safe_load(
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "build-release-images.yml"
        ).read_text(encoding="utf-8")
    )
    include = producer["jobs"]["build"]["strategy"]["matrix"]["include"]
    matrix = {entry["image_name"]: entry for entry in include}

    assert set(matrix) == {
        "backend",
        "caddy",
        "frontend",
        "ws-hub",
        "gateway",
        "file-processor",
    }
    # Every app Dockerfile copies repository-root inputs. In particular, each Go
    # service copies the shared root module, generated clients and shared SPIFFE
    # package before its own source, so a service-directory context cannot build.
    assert {entry["context"] for name, entry in matrix.items() if name != "caddy"} == {
        "."
    }
    assert matrix["caddy"] == {
        "image_name": "caddy",
        "file": "services/caddy/Dockerfile",
        "context": "services/caddy",
    }
    assert matrix["gateway"]["file"] == "services/gateway/Dockerfile"
    assert matrix["ws-hub"]["file"] == "services/ws-hub/Dockerfile"
    assert matrix["file-processor"]["file"] == ("services/file-processor/Dockerfile")

    assert producer["jobs"]["build"]["with"]["canonical_frontend"] == (
        "${{ matrix.image_name == 'frontend' }}"
    )

    reusable = yaml.safe_load(
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "reusable-build-and-sign.yml"
        ).read_text(encoding="utf-8")
    )
    build = _provenance_step(
        reusable["jobs"]["build"], "Build local image for security scan"
    )
    build_args = str(build["with"]["build-args"])
    assert "VITE_APP_RELEASE={0}" in build_args
    assert "VITE_ENABLE_WEB_VITALS=false" in build_args
    assert "VITE_CWV_TRUSTED_RUM=false" in build_args
    assert "VITE_WEB_VITALS_ENDPOINT=/api/v1/cwv" in build_args
    assert "VITE_ENABLE_WEB_VITALS=true" not in build_args
    assert "VITE_CWV_TRUSTED_RUM=true" not in build_args
    labels = str(build["with"]["labels"]).splitlines()
    assert labels == [
        "org.opencontainers.image.source=https://github.com/${{ github.repository }}",
        "org.opencontainers.image.revision=${{ inputs.source-sha }}",
    ]


def test_canonical_producer_publishes_only_the_immutable_sha_tag() -> None:
    producer = yaml.safe_load(
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "build-release-images.yml"
        ).read_text(encoding="utf-8")
    )

    build = producer["jobs"]["build"]
    assert build["permissions"] == {
        "contents": "read",
        "packages": "write",
        "id-token": "write",
        "attestations": "write",
    }
    tags = str(build["with"]["tags"]).splitlines()
    assert tags == [
        "ghcr.io/${{ github.repository }}/${{ matrix.image_name }}:${{ inputs.release-sha }}"
    ]
    assert not any(tag.endswith(":latest") for tag in tags)

    release = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "release.yml").read_text(
            encoding="utf-8"
        )
    )
    publish = release["jobs"]["publish"]
    release_step = _provenance_step(publish, "Release")
    release_run = str(release_step["run"])
    assert "git fetch origin refs/heads/main:refs/remotes/origin/main --depth=1" in (
        release_run
    )
    assert 'test "$(git rev-parse origin/main)" = "$RELEASE_SHA"' in release_run


def test_release_scans_local_image_before_any_registry_publication() -> None:
    reusable_path = (
        REPOSITORY_ROOT / ".github" / "workflows" / "reusable-build-and-sign.yml"
    )
    reusable = yaml.safe_load(reusable_path.read_text(encoding="utf-8"))
    job = reusable["jobs"]["build"]
    steps = job["steps"]
    build = _provenance_step(job, "Build local image for security scan")
    scan = _provenance_step(job, "Scan local image before registry access (Trivy)")
    sbom = _provenance_step(job, "Generate SBOM (CycloneDX)")
    login = _provenance_step(job, "Login to GHCR after local security gates")
    publish = _provenance_step(job, "Publish or reuse scanned immutable image")
    attest = _provenance_step(job, "Attest SBOM for the built image")
    sign = _provenance_step(job, "Sign image (Keyless)")
    verify = _provenance_step(job, "Verify final signature and attestation")

    assert build["with"]["push"] is False
    assert build["with"]["load"] is True
    assert scan["with"]["image-ref"] == "${{ steps.references.outputs.local_ref }}"
    assert "quarantine" not in reusable_path.read_text(encoding="utf-8").lower()
    assert steps.index(build) < steps.index(scan) < steps.index(sbom)
    assert steps.index(sbom) < steps.index(login)
    assert steps.index(login) < steps.index(publish) < steps.index(attest)
    assert steps.index(attest) < steps.index(sign) < steps.index(verify)
    publish_run = str(publish["run"])
    assert "publish_immutable_image.py" in publish_run
    assert '--final-ref "$FINAL_REF"' in publish_run
    assert '--local-ref "$LOCAL_REF"' in publish_run
    assert '--subject-name "$SUBJECT_NAME"' in publish_run
    assert "steps.publish.outputs.digest" in str(attest)


def test_release_keeps_global_serialization_for_immutable_tag_creation() -> None:
    release = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "release.yml").read_text(
            encoding="utf-8"
        )
    )

    assert release["concurrency"] == {
        "group": "release-main",
        "cancel-in-progress": False,
    }


def test_canonical_producer_aggregates_exact_digest_inventory() -> None:
    producer = yaml.safe_load(
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "build-release-images.yml"
        ).read_text(encoding="utf-8")
    )

    aggregate = producer["jobs"]["aggregate-image-provenance"]
    assert aggregate["needs"] == ["certify", "build"]
    select_cohort = _provenance_step(
        aggregate, "Select retry-safe release artifact cohort"
    )
    download_images = _provenance_step(
        aggregate, "Download selected verified image digest evidence"
    )
    download_certification = _provenance_step(
        aggregate, "Download selected signed certification"
    )
    verify_certification = _provenance_step(
        aggregate, "Verify selected signed certification"
    )
    aggregate_inventory = _provenance_step(
        aggregate, "Aggregate selected release image inventory"
    )
    install_cosign = _provenance_step(aggregate, "Install cosign")
    registry_login = _provenance_step(
        aggregate, "Login to GHCR for private image verification"
    )
    reverify = _provenance_step(aggregate, "Reverify every immutable image subject")
    aggregate_steps = aggregate["steps"]
    assert aggregate_steps.index(select_cohort) < aggregate_steps.index(download_images)
    assert aggregate_steps.index(download_images) < aggregate_steps.index(
        download_certification
    )
    assert aggregate_steps.index(download_certification) < aggregate_steps.index(
        verify_certification
    )
    assert aggregate_steps.index(verify_certification) < aggregate_steps.index(
        aggregate_inventory
    )
    assert aggregate_steps.index(aggregate_inventory) < aggregate_steps.index(
        install_cosign
    )
    assert aggregate_steps.index(install_cosign) < aggregate_steps.index(registry_login)
    assert aggregate_steps.index(registry_login) < aggregate_steps.index(reverify)
    select_cohort_run = str(select_cohort["run"])
    assert "--select-release-cohort" in select_cohort_run
    assert "--consumer-run-attempt" in select_cohort_run
    assert "selected-release-artifact-cohort.json" in select_cohort_run
    assert download_images["with"]["artifact-ids"] == (
        "${{ steps.select-artifact-cohort.outputs.image-artifact-ids }}"
    )
    assert download_certification["with"]["artifact-ids"] == (
        "${{ steps.select-artifact-cohort.outputs.certification-artifact-id }}"
    )
    assert (
        "--cohort artifacts/image-evidence-provenance/selected-release-artifact-cohort.json"
        in str(aggregate_inventory["run"])
    )
    assert str(registry_login["uses"]).startswith("docker/login-action@")
    assert registry_login["with"] == {
        "registry": "ghcr.io",
        "username": "${{ github.actor }}",
        "password": "${{ github.token }}",
    }
    steps_after_login = aggregate_steps[aggregate_steps.index(registry_login) + 1 :]
    assert [step["name"] for step in steps_after_login] == [
        "Reverify every immutable image subject",
        "Attest canonical image digest manifest",
        "Upload canonical image provenance",
    ]
    aggregate_text = _run_text(aggregate)
    assert "aggregate_release_image_evidence.py" in aggregate_text
    assert "cosign verify" in aggregate_text
    assert "gh attestation verify" in aggregate_text
    assert "sha256sum --check" in aggregate_text
    assert any(
        str(step.get("uses", "")).startswith("actions/attest-build-provenance@")
        for step in aggregate["steps"]
    )
    assert any(
        str(step.get("uses", "")).startswith("actions/upload-artifact@")
        and step.get("with", {}).get("name")
        == "release-image-provenance-${{ inputs.release-sha }}-attempt-${{ github.run_attempt }}"
        for step in aggregate["steps"]
    )

    release = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "release.yml").read_text(
            encoding="utf-8"
        )
    )
    publish = release["jobs"]["publish"]
    assert publish["needs"] == ["resolve-images"]
    publish_text = _run_text(publish)
    assert "release-image-manifest.json.sha256" in publish_text
    assert "gh attestation verify" in publish_text


def test_deploy_never_checks_out_untrusted_release_input() -> None:
    workflow = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "deploy.yml").read_text(
            encoding="utf-8"
        )
    )

    for job_name in ("validate", "deploy", "rollback"):
        steps = workflow["jobs"][job_name]["steps"]
        checkout_index = next(
            index
            for index, step in enumerate(steps)
            if str(step.get("uses", "")).startswith("actions/checkout@")
        )
        checkout = steps[checkout_index]
        assert checkout["with"]["ref"] == "${{ github.sha }}"
        assert checkout["with"]["persist-credentials"] is False
        assert "inputs.release-sha" not in str(checkout)

        verify = steps[checkout_index + 1]
        assert verify["name"].startswith("Verify trusted release checkout")
        assert verify["env"]["RELEASE_SHA"] == "${{ inputs.release-sha }}"
        run = str(verify["run"])
        assert '[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]]' in run
        assert 'test "$(git rev-parse HEAD)" = "$RELEASE_SHA"' in run
        assert (
            "git fetch origin refs/heads/main:refs/remotes/origin/main --depth=1" in run
        )
        assert 'test "$(git rev-parse origin/main)" = "$RELEASE_SHA"' in run


def test_deploy_reverifies_trusted_sha_immediately_before_oidc() -> None:
    """OIDC must be requested only after a fresh immutable-source proof.

    The initial checkout proof is separated from the privileged deployment
    step by tool setup and contract validation.  A later checkout/ref race or
    workflow-context mismatch must therefore fail closed at the trust-boundary
    immediately before AWS receives an OIDC token.
    """
    workflow = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "deploy.yml").read_text(
            encoding="utf-8"
        )
    )
    steps = workflow["jobs"]["deploy"]["steps"]
    oidc_index = next(
        index
        for index, step in enumerate(steps)
        if str(step.get("uses", "")).startswith(
            "aws-actions/configure-aws-credentials@"
        )
    )
    assert oidc_index > 0
    verify = steps[oidc_index - 1]
    assert verify["name"] == "Reverify trusted release source before OIDC"
    assert verify["env"] == {
        "RELEASE_SHA": "${{ inputs.release-sha }}",
        "GITHUB_REF": "${{ github.ref }}",
        "GITHUB_SHA": "${{ github.sha }}",
        "GITHUB_WORKFLOW_SHA": "${{ github.workflow_sha }}",
    }
    run = str(verify["run"])
    assert 'test "$GITHUB_REF" = "refs/heads/main"' in run
    assert 'test "$GITHUB_SHA" = "$RELEASE_SHA"' in run
    assert 'test "$GITHUB_WORKFLOW_SHA" = "$RELEASE_SHA"' in run
    assert 'test "$(git rev-parse HEAD)" = "$RELEASE_SHA"' in run
    assert 'test "$(git rev-parse origin/main)" = "$RELEASE_SHA"' in run


def test_contract_drift_serializes_openapi_deterministically() -> None:
    workflow = yaml.safe_load(
        CONTRACT_VALIDATION_WORKFLOW_PATH.read_text(encoding="utf-8")
    )
    step = _provenance_step(
        workflow["jobs"]["openapi-typescript-drift"],
        "Generate current OpenAPI spec",
    )

    assert "json.dumps(spec, indent=2, sort_keys=True) + '\\n'" in str(step["run"])


def test_hosted_browser_smokes_bound_frontend_build_memory() -> None:
    workflow_jobs = (
        ("unauthenticated-routes-smoke.yml", "unauthed-smoke"),
        ("admin-smoke-monitoring.yml", "admin-smoke"),
        ("visual-audit.yml", "visual-audit"),
    )

    for workflow_name, job_name in workflow_jobs:
        workflow = yaml.safe_load(
            (REPOSITORY_ROOT / ".github" / "workflows" / workflow_name).read_text(
                encoding="utf-8"
            )
        )
        build = next(
            step
            for step in workflow["jobs"][job_name]["steps"]
            if str(step.get("name", "")).startswith("Build frontend")
        )
        assert build["env"]["FRONTEND_BUILD_MAX_RSS_MB"] == "2048"
        assert build["env"]["FRONTEND_BUILD_MAX_OLD_SPACE_MB"] == "1536"


def test_frontend_provenance_version_queries_are_shell_safe() -> None:
    source = FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8")
    safe_query = (
        'vitest_version="$(node -p '
        '\'require("./frontend/node_modules/vitest/package.json").version\')"'
    )

    assert source.count(safe_query) == 2
    assert 'node -p \\"require(' not in source


def test_backend_shards_publish_and_aggregate_current_attempt_lineage() -> None:
    backend = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    unit_job = backend["jobs"]["unit-tests"]
    provenance = _provenance_step(unit_job, "Write backend shard coverage provenance")
    provenance_run = str(provenance["run"])
    assert "coverage_provenance.py write" in provenance_run
    assert "coverage-provenance-shard-$SHARD_ID.json" in provenance_run
    assert provenance["env"]["ARTIFACT_NAME"].endswith(
        "-attempt-${{ github.run_attempt }}"
    )
    assert "python-shard|coverage-py-data" in provenance_run
    assert "python-shard|pytest-node-manifest" in provenance_run
    upload = _provenance_step(unit_job, "Upload raw coverage data for aggregation")
    assert upload["with"]["name"].endswith("-attempt-${{ github.run_attempt }}")
    assert set(str(upload["with"]["path"]).splitlines()) == {
        "artifacts/coverage/python/producer/.coverage.shard-${{ inputs.shard-id }}",
        "artifacts/coverage/python/producer/pytest-shard-${{ inputs.shard-id }}.json",
        "artifacts/coverage/python/producer/coverage-provenance-shard-${{ inputs.shard-id }}.json",
    }

    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    aggregate = ci["jobs"]["coverage-policy-gate"]
    download = _provenance_step(aggregate, "Download Python shard coverage data")
    _assert_scoped_artifact_download(download)
    verify = _provenance_step(aggregate, "Verify backend shard provenance")
    verify_run = str(verify["run"])
    assert "for shard in 0 1 2 3" in verify_run
    assert "coverage_provenance.py verify" in verify_run
    assert "--expected-job unit-tests" in verify_run
    assert '--expected-artifact "$artifact"' in verify_run
    assert '--expected-run-attempt "$producer_attempt"' in verify_run
    assert "selection_value" in verify_run
    assert "coverage-provenance-shard-${shard}.json" in verify_run
    assert (
        "find artifacts/coverage/python/shards -name '.coverage.shard-*'" in verify_run
    )

    migration_job = ci["jobs"]["db-migration-gate"]
    migration_execution = _provenance_step(
        migration_job, "Run supported migration round-trip and verify boundary"
    )
    migration_run = str(migration_execution["run"])
    assert "coverage run --data-file=.coverage.migration" in migration_run
    assert "--source=alembic/versions" in migration_run
    migration_coverage = _provenance_step(
        migration_job, "Write migration coverage provenance"
    )
    assert "coverage_provenance.py write" in str(migration_coverage["run"])
    migration_upload = _provenance_step(
        migration_job, "Upload migration coverage data for aggregation"
    )
    assert migration_upload["with"]["name"].startswith(
        "python-migration-coverage-attempt-"
    )
    assert migration_upload["with"]["include-hidden-files"] is True
    aggregate = ci["jobs"]["coverage-policy-gate"]
    assert "db-migration-gate" in aggregate["needs"]
    migration_download = _provenance_step(
        aggregate, "Download Python migration coverage data"
    )
    _assert_scoped_artifact_download(migration_download)
    assert "python_migration.artifact_id" in migration_download["with"]["artifact-ids"]
    producer_verification = _provenance_step(
        aggregate, "Verify downloaded coverage artifacts"
    )
    producer_run = " ".join(
        str(producer_verification["run"]).replace("\\\n", " ").split()
    )
    assert (
        "verify_producer artifacts/coverage/python/shards/"
        "coverage-provenance-migration.json db-migration-gate python_migration"
        in producer_run
    )


def test_frontend_shards_are_verified_before_coverage_merge() -> None:
    frontend = yaml.safe_load(FRONTEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    shard_job = frontend["jobs"]["unit-tests-shard"]
    provenance = _provenance_step(shard_job, "Write frontend shard provenance")
    provenance_run = str(provenance["run"])
    assert "coverage_provenance.py write" in provenance_run
    assert "frontend-shard|istanbul-json" in provenance_run
    assert provenance["env"]["ARTIFACT_NAME"] == (
        "frontend-coverage-shard-${{ matrix.shard }}-attempt-${{ github.run_attempt }}"
    )
    upload = _provenance_step(shard_job, "Upload frontend coverage shard")
    assert upload["with"]["name"].endswith("-attempt-${{ github.run_attempt }}")
    assert "coverage-provenance.json" in str(upload["with"]["path"])

    merge_job = frontend["jobs"]["unit-tests"]
    download = _provenance_step(merge_job, "Download frontend coverage shards")
    assert download["with"]["pattern"] == "frontend-coverage-shard-*"
    verify = _provenance_step(merge_job, "Verify frontend shard provenance")
    verify_run = str(verify["run"])
    assert "scripts.quality.select_frontend_shard_artifacts" in verify_run
    assert "--expected-shards 4" in verify_run
    assert '--expected-sha "$EXPECTED_SHA"' in verify_run
    assert '--expected-run-attempt "$RUN_ATTEMPT"' in verify_run
    merge = _provenance_step(merge_job, "Merge frontend coverage shards")
    assert merge_job["steps"].index(verify) < merge_job["steps"].index(merge)
    merged_upload = _provenance_step(merge_job, "Upload coverage artifacts")
    assert merged_upload["with"]["name"] == (
        "frontend-coverage-attempt-${{ github.run_attempt }}"
    )


def test_quality_history_revalidates_exact_sha_bound_run_evidence() -> None:
    workflow = yaml.safe_load(QUALITY_HISTORY_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["archive"]
    collect = _provenance_step(job, "Collect latest successful CI quality manifest")
    text = str(collect["run"])
    assert (
        "gh run list --workflow ci.yml --branch main --event push --status success"
        in text
    )
    for field in (
        "head_sha",
        "conclusion",
        "event",
        "head_branch",
        "path",
        "run_attempt",
    ):
        assert f".{field}" in text
    assert "actions/runs/$run_id" in text
    assert "actions/runs/$run_id/artifacts?per_page=100" in text
    assert "--paginate --slurp" in text
    assert "quality-evidence-$head_sha-attempt-$run_attempt" in text
    assert ".expired == false" in text
    assert "[.[].artifacts[]" in text
    assert "| length'" in text
    assert "git worktree add --detach" in text
    assert "validate_quality_contract.py" in text
    for required in (
        '--artifact-root "$evidence_root"',
        '--schema "$evidence_root/quality/coverage-manifest.schema.json"',
        '--expected-commit-sha "$head_sha"',
        '--expected-workflow-run-id "$run_id"',
        '--expected-workflow-run-attempt "$run_attempt"',
        "--expected-workflow-event push",
        '--expected-workflow-repository "$GITHUB_REPOSITORY"',
        '--expected-workflow-ref "$GITHUB_REPOSITORY/.github/workflows/ci.yml@refs/heads/main"',
        "--expected-workflow-job coverage-policy-gate",
    ):
        assert required in text


def test_rust_branch_reports_bind_the_nightly_rustc_version() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    rust_job = workflow["jobs"]["rust-tests"]
    provenance = _provenance_step(rust_job, "Write Rust coverage provenance")
    provenance_run = str(provenance["run"])
    assert "rustc +nightly --version" in provenance_run
    assert '--tool-version "rustc-nightly=$rustc_nightly_version"' in provenance_run
    normalize = _provenance_step(
        workflow["jobs"]["coverage-policy-gate"], "Normalize coverage evidence"
    )
    normalize_run = str(normalize["run"])
    assert 'rustc_nightly_version="$(read_tool rustc-nightly)"' in normalize_run
    assert '--tool-version "rustc-nightly=$rustc_nightly_version"' in normalize_run


def test_deploy_uses_build_digests_for_all_cluster_image_references() -> None:
    deploy_path = REPOSITORY_ROOT / ".github" / "workflows" / "deploy.yml"
    workflow = yaml.safe_load(deploy_path.read_text(encoding="utf-8"))
    deploy = workflow["jobs"]["deploy"]
    helm = _provenance_step(deploy, "Deploy Helm release atomically")
    helm_run = (REPOSITORY_ROOT / ".github" / "scripts" / "deploy-helm.sh").read_text(
        encoding="utf-8"
    )
    assert "bash .github/scripts/deploy-helm.sh upgrade" in str(helm["run"])
    for setting in (
        "backend.image.digest=$BACKEND_IMAGE_DIGEST",
        "frontend.image.digest=$FRONTEND_IMAGE_DIGEST",
        "wsHub.image.digest=$WS_HUB_IMAGE_DIGEST",
        "gateway.image.digest=$GATEWAY_IMAGE_DIGEST",
        "fileProcessor.image.digest=$FILE_PROCESSOR_IMAGE_DIGEST",
        "outboxWorker.image.digest=$BACKEND_IMAGE_DIGEST",
    ):
        assert setting in helm_run
    assert "global.imageTag=$DEPLOY_VERSION" in helm_run
    assert not any(
        step.get("name") == "Deploy WS Hub image" for step in deploy["steps"]
    )
    verify = _provenance_step(deploy, "Verify Helm-managed rollouts")
    verify_run = str(verify["run"])
    assert "$image_prefix/backend@$BACKEND_IMAGE_DIGEST" in verify_run
    assert "$image_prefix/frontend@$FRONTEND_IMAGE_DIGEST" in verify_run
    assert "$image_prefix/ws-hub@$WS_HUB_IMAGE_DIGEST" in verify_run
    assert "$image_prefix/gateway@$GATEWAY_IMAGE_DIGEST" in verify_run
    assert "$image_prefix/file-processor@$FILE_PROCESSOR_IMAGE_DIGEST" in verify_run
    assert "$image_prefix/backend:$DEPLOY_VERSION" not in verify_run

    reusable = yaml.safe_load(
        (
            REPOSITORY_ROOT / ".github" / "workflows" / "reusable-build-and-sign.yml"
        ).read_text(encoding="utf-8")
    )
    readback = _provenance_step(reusable["jobs"]["build"], "Verify source checkout")
    assert 'test "$(git rev-parse HEAD)" = "$SOURCE_SHA"' in str(readback["run"])

    values = yaml.safe_load(
        (REPOSITORY_ROOT / "charts" / "university-ecosystem" / "values.yaml").read_text(
            encoding="utf-8"
        )
    )
    for component in (
        "backend",
        "frontend",
        "gateway",
        "fileProcessor",
        "outboxWorker",
    ):
        assert values[component]["image"]["digest"] == ""
    helpers = (
        REPOSITORY_ROOT
        / "charts"
        / "university-ecosystem"
        / "templates"
        / "_helpers.tpl"
    ).read_text(encoding="utf-8")
    assert 'define "university-ecosystem.image"' in helpers
    assert 'printf "%s/%s@%s"' in helpers


def test_nightly_chaos_database_is_explicitly_test_owned() -> None:
    workflow = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["load-and-chaos"]
    assert job["env"]["POSTGRES_DB"] == "test_ecosystem"
    assert str(job["env"]["DATABASE_URL"]).endswith("/test_ecosystem")

    prepare = _provenance_step(job, "Prepare full chaos compose environment")
    assert "localhost:54321/test_ecosystem" in str(prepare["run"])
    chaos = _provenance_step(job, "Run chaos and resilience tests")
    assert str(chaos["env"]["DATABASE_URL"]).endswith("/test_ecosystem")


def test_asan_pytest_disables_schemathesis_autoload_without_disabling_lsan() -> None:
    script = (REPOSITORY_ROOT / "scripts" / "run_asan_tests.sh").read_text(
        encoding="utf-8"
    )
    invocation_start = script.index("  uv run pytest \\")
    invocation = script[invocation_start:].split("\n\n# echo", maxsplit=1)[0]
    environment = script[:invocation_start]

    assert "-p no:schemathesis" in invocation
    assert (
        'ASAN_OPTIONS="${ASAN_LOG_OPT}detect_leaks=1:detect_odr_violation=0:abort_on_error=1"'
        in environment
    )
    assert (
        'LSAN_OPTIONS="suppressions=${REPO_ROOT}/tests/lsan_suppressions.txt"'
        in environment
    )
    for smoke_test in (
        "tests/test_smoke_rust_audit.py",
        "tests/test_smoke_rust_partitions.py",
        "tests/test_property_based.py",
        "tests/test_smoke_pyo3_ext.py",
    ):
        assert smoke_test in invocation


def test_persistent_pytest_reset_jobs_use_explicit_narrow_opt_in() -> None:
    marker = "UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET"
    reusable = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    assert reusable["jobs"]["integration-tests"]["env"][marker] == "1"

    db_perf = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "db-perf-gate.yml").read_text(
            encoding="utf-8"
        )
    )
    pytest_step = _provenance_step(
        db_perf["jobs"]["explain-check"], "Run Pytest to capture query logs"
    )
    assert pytest_step["env"][marker] == "1"

    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    nightly = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    schemathesis = _provenance_step(
        nightly["jobs"]["schemathesis-api-tests-shard"],
        "Run Schemathesis conformance tests",
    )
    chaos = _provenance_step(nightly["jobs"]["chaos-tests"], "Run chaos tests")
    asan = _provenance_step(
        ci["jobs"]["rust-ffi-asan"], "Run FFI tests under ASan / LSan"
    )
    tsan = _provenance_step(ci["jobs"]["rust-ffi-tsan"], "Run FFI tests under TSan")
    assert schemathesis["env"][marker] == "1"
    assert schemathesis["env"]["REVOCATION_REDIS_URL"] == ("redis://localhost:6380/0")
    assert chaos["env"][marker] == "1"
    assert asan["env"][marker] == "1"
    assert tsan["env"][marker] == "1"

    nightly = yaml.safe_load(NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8"))
    assert nightly["jobs"]["container-integration-cells"]["env"][marker] == "1"
    nightly_chaos = _provenance_step(
        nightly["jobs"]["load-and-chaos"], "Run chaos and resilience tests"
    )
    assert nightly_chaos["env"][marker] == "1"

    assert CI_WORKFLOW_PATH.read_text(encoding="utf-8").count(marker) == 2
    assert NIGHTLY_FULL_WORKFLOW_PATH.read_text(encoding="utf-8").count(marker) == 5
    assert BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8").count(marker) == 1
    db_perf_path = REPOSITORY_ROOT / ".github" / "workflows" / "db-perf-gate.yml"
    assert db_perf_path.read_text(encoding="utf-8").count(marker) == 1

    contract_tests = REPOSITORY_ROOT / ".github" / "workflows" / "contract-tests.yml"
    assert marker not in contract_tests.read_text(encoding="utf-8")

    deploy = REPOSITORY_ROOT / ".github" / "workflows" / "deploy.yml"
    assert marker not in deploy.read_text(encoding="utf-8")


def test_local_infra_sandbox_scopes_database_reset_opt_in_to_pytest() -> None:
    marker = "UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET"
    script = (REPOSITORY_ROOT / "scripts" / "run-test-sandbox.ps1").read_text(
        encoding="utf-8"
    )
    backend = script.split('Invoke-Step "Backend pytest + coverage"', maxsplit=1)[1]
    backend = backend.split('if ($Filter -in @("all", "rust"))', maxsplit=1)[0]
    assert "$previousDatabaseResetOptIn = $env:" + marker in backend
    assert "if ($useInfra)" in backend
    assert "$env:" + marker + ' = "1"' in backend
    assert "uv run pytest tests/" in backend
    assert "finally" in backend
    assert "Remove-Item Env:\\" + marker in backend
    assert "$env:" + marker + " = $previousDatabaseResetOptIn" in backend


def test_release_evidence_workflows_pin_current_node_lts() -> None:
    # Only the owner edits the nightly workflow: its patch moves those four pins.
    expected_node_pins = {
        "nightly-full-gate.yml": ("24.21.0", 4),
        "release.yml": ("24.24.0", 1),
        "manual-mutation-evidence.yml": ("24.24.0", 4),
    }
    for workflow_name, (version, expected_count) in expected_node_pins.items():
        workflow = yaml.safe_load(
            (REPOSITORY_ROOT / ".github" / "workflows" / workflow_name).read_text(
                encoding="utf-8"
            )
        )
        node_versions = [
            step.get("with", {}).get("node-version")
            for job in workflow["jobs"].values()
            for step in (job.get("steps") or [])
            if isinstance(step, dict)
            and str(step.get("uses", "")).startswith("actions/setup-node@")
        ]
        assert node_versions.count(version) == expected_count
        assert "24.15.0" not in node_versions


def test_frontend_npm_installs_require_node_24_and_npm_11() -> None:
    workflow_sources = "\n".join(
        path.read_text(encoding="utf-8")
        for path in sorted((REPOSITORY_ROOT / ".github" / "workflows").glob("*.yml"))
    )
    package = json.loads(
        (REPOSITORY_ROOT / "frontend" / "package.json").read_text(encoding="utf-8")
    )
    npmrc = (REPOSITORY_ROOT / "frontend" / ".npmrc").read_text(encoding="utf-8")

    assert 'node-version: "22"' not in workflow_sources
    assert 'default: "20"' not in workflow_sources
    assert 'default: "22"' not in workflow_sources
    assert package["engines"] == {
        "node": "^24.15.0 || >=26.0.0",
        "npm": ">=11.0.0",
    }
    assert package["packageManager"] == "npm@11.17.0"
    assert "engine-strict=true" in npmrc.splitlines()
    assert "strict-allow-scripts=true" in npmrc.splitlines()


_FOCUSED_BASELINE_SELECTORS = (
    "tests/test_mvp_baseline_migration.py::test_baseline_revision_is_the_root_of_the_squashed_chain",
    "tests/test_mvp_baseline_migration.py::test_downgrade_is_irreversible_and_refuses_before_changing_schema",
    "tests/test_mvp_baseline_migration.py::test_upgrade_requires_postgresql_and_executes_nothing_elsewhere",
    "tests/test_mvp_baseline_migration.py::test_upgrade_creates_the_restored_and_delivery_once_objects",
    "tests/test_mvp_baseline_migration.py::test_upgrade_omits_the_redundant_attempt_keyed_delivery_constraint",
    "tests/test_mvp_baseline_migration.py::test_upgrade_schedules_pg_cron_jobs_only_when_the_extension_is_available",
    "tests/test_user_quiet_hours_retained.py",
    "tests/test_events_search_index_kept.py",
    "tests/test_seed_demo_ownership.py::test_seed_key_baseline_is_nullable_unique_and_does_not_adopt_rows",
    "tests/test_seed_demo_ownership.py::test_seed_key_baseline_downgrade_refuses_before_changing_ownership",
    "tests/test_seed_demo_ownership.py::test_seed_key_baseline_contract_rejects_ownership_drift",
)


def _assert_focused_baseline_coverage(workflow: dict) -> None:
    job = workflow["jobs"]["db-migration-gate"]
    steps = job["steps"]
    roundtrip = _provenance_step(
        job, "Run supported migration round-trip and verify boundary"
    )
    focused = _provenance_step(job, "Append focused baseline tests to coverage")
    image_build = _provenance_step(job, "Build backend image for password preflight")
    provenance = _provenance_step(job, "Write migration coverage provenance")
    upload = _provenance_step(job, "Upload migration coverage data for aggregation")
    assert steps.index(roundtrip) < steps.index(focused) < steps.index(image_build)
    assert steps.index(image_build) < steps.index(provenance) < steps.index(upload)
    for step in (roundtrip, focused, provenance, upload):
        assert "if" not in step
        assert "continue-on-error" not in step
    assert "continue-on-error" not in job
    assert (
        roundtrip["env"]["DATABASE_URL"]
        == "postgresql+asyncpg://test@localhost:5433/test_migration"
    )
    assert focused["env"] == {
        "DATABASE_URL": "sqlite+aiosqlite:///:memory:",
        "ENVIRONMENT": roundtrip["env"]["ENVIRONMENT"],
        "SECRET_KEY": roundtrip["env"]["SECRET_KEY"],
    }
    reset_opt_in = "UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET"
    for environment in (workflow.get("env", {}), job.get("env", {}), focused["env"]):
        assert reset_opt_in not in environment
    lines = str(focused["run"]).replace("\\\n", " ").splitlines()
    commands = [shlex.split(line) for line in lines if line.strip()]
    assert commands == [
        ["set", "-euo", "pipefail"],
        [
            "uv",
            "run",
            "--frozen",
            "--no-sync",
            "coverage",
            "run",
            "--append",
            "--data-file=.coverage.migration",
            "--source=alembic/versions",
            "-m",
            "pytest",
            "-n",
            "0",
            "--no-cov",
            *_FOCUSED_BASELINE_SELECTORS,
        ],
        [
            "uv",
            "run",
            "--frozen",
            "--no-sync",
            "coverage",
            "report",
            "--data-file=.coverage.migration",
            "--include=alembic/versions/202611020000_mvp_baseline.py",
            "--fail-under=100",
        ],
    ]
    assert (
        provenance["env"]["ARTIFACT_NAME"]
        == "python-migration-coverage-attempt-${{ github.run_attempt }}"
    )
    assert upload["with"]["name"] == provenance["env"]["ARTIFACT_NAME"]
    assert "artifacts/coverage/python/producer/.coverage.migration" in str(
        upload["with"]["path"]
    )
    assert (
        "artifacts/coverage/python/producer/coverage-provenance-migration.json"
        in str(upload["with"]["path"])
    )


def test_focused_baseline_tests_append_to_existing_coverage_producer() -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    _assert_focused_baseline_coverage(workflow)


@pytest.mark.parametrize(
    "mutation",
    (
        "missing-selector",
        "changed-selector",
        "no-append",
        "wrong-source",
        "conditional",
        "nonblocking",
        "lower-threshold",
        "reset",
        "postgres-unit-reset",
        "reordered",
        "wrong-artifact",
    ),
)
def test_focused_baseline_coverage_rejects_population_and_producer_drift(
    mutation: str,
) -> None:
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["db-migration-gate"]
    step = _provenance_step(job, "Append focused baseline tests to coverage")
    if mutation == "missing-selector":
        step["run"] = step["run"].replace(_FOCUSED_BASELINE_SELECTORS[0], "")
    elif mutation == "changed-selector":
        step["run"] = step["run"].replace(
            _FOCUSED_BASELINE_SELECTORS[0], "tests/test_unreviewed.py"
        )
    elif mutation == "no-append":
        step["run"] = step["run"].replace("--append", "")
    elif mutation == "wrong-source":
        step["run"] = step["run"].replace("--source=alembic/versions", "--source=app")
    elif mutation == "conditional":
        step["if"] = "false"
    elif mutation == "nonblocking":
        step["continue-on-error"] = True
    elif mutation == "lower-threshold":
        step["run"] = step["run"].replace("--fail-under=100", "--fail-under=99")
    elif mutation == "reset":
        step["env"]["UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET"] = "1"
    elif mutation == "postgres-unit-reset":
        step["env"]["DATABASE_URL"] = (
            "postgresql+asyncpg://test@localhost:5433/test_migration"
        )
    elif mutation == "reordered":
        job["steps"].remove(step)
        job["steps"].append(step)
    else:
        upload = _provenance_step(job, "Upload migration coverage data for aggregation")
        upload["with"]["path"] = "unreviewed-coverage"
    with pytest.raises(AssertionError):
        _assert_focused_baseline_coverage(workflow)


def _backend_integration_helper_source() -> str:
    return BACKEND_INTEGRATION_HELPER_PATH.read_text(encoding="utf-8")


def _assert_backend_integration_helper(
    step: dict, helper_source: str, workflow: dict
) -> None:
    assert step["shell"] == "pwsh"
    assert step["run"] == ". ./scripts/ci/backend-run-integration-tests.ps1\n"
    job = workflow["jobs"]["integration-tests"]
    workflow_run_defaults = (workflow.get("defaults") or {}).get("run") or {}
    job_run_defaults = (job.get("defaults") or {}).get("run") or {}
    assert "working-directory" not in workflow_run_defaults
    assert "working-directory" not in job_run_defaults
    assert "working-directory" not in step
    assert step["env"] == {
        "AUD350_POSTGRES_DATABASE_URL": "${{ env.DATABASE_URL }}",
        "AUD447_POSTGRES_DATABASE_URL": (
            "postgresql+psycopg://test:test@127.0.0.1:5432/test"
        ),
        "INTEGRATION_SHARD_ID": "${{ inputs.integration-shard-id }}",
        "INTEGRATION_NUM_SHARDS": "${{ inputs.integration-num-shards }}",
        "INTEGRATION_TEST_PATTERN": "${{ inputs.integration-test-pattern }}",
        "AUD428_CACHE_CONTAINER_ID": "${{ job.services.redis.id }}",
        "AUD428_REVOCATION_CONTAINER_ID": (
            "${{ job.services['revocation-redis'].id }}"
        ),
    }
    pytest_args_match = re.search(
        r"\$pytestArgs = @\(\n(?P<args>.*?)\n\)", helper_source, re.DOTALL
    )
    assert pytest_args_match is not None
    pytest_args = pytest_args_match.group("args")
    assert "$env:INTEGRATION_TEST_PATTERN" in pytest_args
    assert "tests/test_events_localization.py" in pytest_args
    assert "tests/test_user_analytics_window_contracts.py" in pytest_args
    assert "tests/test_migrations_runtime.py" in pytest_args
    assert "tests/test_query_plans.py" in pytest_args
    assert (
        "tests/test_backend_p2_correctness_regressions.py::test_chat_list_cursor_uses_the_same_ordering_key_as_the_page"
        in pytest_args
    )
    assert (
        "tests/test_backend_p2_correctness_regressions.py::test_chat_and_message_pages_follow_complete_ordering_keys"
        in pytest_args
    )
    assert (
        "tests/test_news_repository_db.py::test_comment_service_commits_create_and_edit_across_sessions"
        in pytest_args
    )
    assert (
        "tests/test_news_repository_db.py::test_comment_delete_commits_across_sessions_and_preserves_creation_outbox"
        in pytest_args
    )
    assert '"--ignore=tests/performance"' in helper_source
    assert '"--ignore=tests/test_schemathesis_api.py"' in helper_source
    assert "--ignore=tests/integration" not in helper_source

    assert "$integrationShardId = [int]$env:INTEGRATION_SHARD_ID" in helper_source
    assert "$integrationNumShards = [int]$env:INTEGRATION_NUM_SHARDS" in helper_source
    assert '"--shard-id=$integrationShardId"' in helper_source
    assert '"--num-shards=$integrationNumShards"' in helper_source
    assert "Invalid integration shard configuration:" in helper_source
    pytest_invocation = (
        "uv run python scripts/quality/run_owned_redis_contracts.py @pytestArgs"
    )
    failure_gate = "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }"
    validator_assignment = "$receiptValidator = @'"
    receipt_validation = (
        "uv run --frozen --no-sync python -c $receiptValidator $baselineReceipt"
    )
    assert helper_source.count(pytest_invocation) == 1
    assert helper_source.count(failure_gate) == 2
    pytest_position = helper_source.index(pytest_invocation)
    gate_positions = [
        match.start() for match in re.finditer(re.escape(failure_gate), helper_source)
    ]
    validator_assignment_position = helper_source.index(validator_assignment)
    receipt_validation_position = helper_source.index(receipt_validation)
    assert (
        pytest_position
        < gate_positions[0]
        < validator_assignment_position
        < receipt_validation_position
        < gate_positions[1]
    )
    assert (
        re.search(r"(?im)^\s*(?:exit\s+0\b|return\b)", helper_source[:pytest_position])
        is None
    )

    receipt_guard = (
        "$requireBaselineReceipt = $integrationNumShards -eq 1 -and "
        '$env:INTEGRATION_TEST_PATTERN -eq "tests/integration/"'
    )
    assert helper_source.count(receipt_guard) == 1
    assert "if ($requireBaselineReceipt) {" in helper_source
    assert "$baselineReceipt = Join-Path $env:RUNNER_TEMP $receiptName" in helper_source
    assert receipt_validation in helper_source

    validator_match = re.search(
        r"\$receiptValidator = @'\n(?P<validator>.*?)\n'@",
        helper_source,
        re.DOTALL,
    )
    assert validator_match is not None
    validator_source = validator_match.group("validator")
    validator = ast.parse(validator_source)
    expected_node = next(
        node.value
        for node in ast.walk(validator)
        if isinstance(node, ast.Assign)
        and any(
            isinstance(target, ast.Name) and target.id == "expected"
            for target in node.targets
        )
    )
    expected = ast.literal_eval(expected_node)
    assert {name: len(cases) for name, cases in expected.items()} == {
        "tests.integration.test_mvp_baseline_schema_equivalence": 10,
        "tests.integration.test_tenant_rls_postgres": 49,
        "tests.integration.test_receipt_schema_postgres": 15,
        "tests.integration.test_group_list_tenant_http_postgres": 10,
        "tests.integration.test_dlq_retry_postgres": 2,
    }
    assert sum(map(len, expected.values())) == 86
    assert (
        "test_room_membership_callback_obeys_parent_tenant_rls"
        in expected["tests.integration.test_tenant_rls_postgres"]
    )
    assert (
        "test_schedule_query_ignores_shared_cache_across_tenant_rls"
        in expected["tests.integration.test_tenant_rls_postgres"]
    )
    assert (
        "test_notification_cleanup_preserves_claims_under_active_rls"
        in expected["tests.integration.test_tenant_rls_postgres"]
    )
    assert (
        "test_event_image_cleanup_retains_rls_hidden_legacy_reference"
        in expected["tests.integration.test_tenant_rls_postgres"]
    )
    assert (
        "test_dedup_waits_for_worker_refreshes_and_leaves_commit_to_caller"
        in expected["tests.integration.test_dlq_retry_postgres"]
    )
    assert "case.find(status)" in validator_source
    assert '("skipped", "failure", "error")' in validator_source
    assert "set(observed) != set(names)" in validator_source
    assert "len(cases) != len(names)" in validator_source


def test_postgres_regression_has_explicit_pg_routing() -> None:
    relative = "tests/integration/test_vector_service_postgres.py"
    source = (REPOSITORY_ROOT / relative).read_text(encoding="utf-8")
    module = ast.parse(source)
    skip_conditions = [
        node.args[0]
        for node in ast.walk(module)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "skipif"
    ]
    assert len(skip_conditions) == 1
    expected = ast.parse('os.getenv("RUN_INTEGRATION_TESTS") != "1"', mode="eval").body
    assert ast.dump(skip_conditions[0]) == ast.dump(expected)
    assert "pytest.mark.integration" in source
    assert 'assert db_session.get_bind().dialect.name == "postgresql"' in source
    assert not any(
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "pytest"
        and node.func.attr in {"skip", "importorskip"}
        for node in ast.walk(module)
    )

    reusable = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    unit_scripts = "\n".join(
        str(step.get("run", "")) for step in reusable["jobs"]["unit-tests"]["steps"]
    )
    assert relative not in re.findall(r'--ignore=([^"\s]+)', unit_scripts)
    integration = reusable["jobs"]["integration-tests"]
    assert integration["env"]["RUN_INTEGRATION_TESTS"] == "1"
    assert integration["env"]["DATABASE_URL"].startswith("postgresql+asyncpg://")
    assert integration["services"]["postgres"]["image"].startswith(
        "pgvector/pgvector:pg17@sha256:"
    )
    step = _provenance_step(integration, "Run integration tests")
    assert step["env"]["INTEGRATION_TEST_PATTERN"] == (
        "${{ inputs.integration-test-pattern }}"
    )
    helper_source = _backend_integration_helper_source()
    _assert_backend_integration_helper(step, helper_source, reusable)
    assert f"--ignore={relative}" not in helper_source
    assert "--ignore=tests/integration" not in helper_source

    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    caller = ci["jobs"]["backend-tests"]
    assert caller["with"]["integration-test-pattern"] == "tests/integration/"
    assert caller["with"]["run-integration-tests"] == "${{ matrix.run-integration }}"
    assert any(
        leg.get("run-integration") is True
        for leg in caller["strategy"]["matrix"]["include"]
    )


def test_frozen_rc_preflight_uses_bounded_parallel_merged_coverage() -> None:
    workflow = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    step = _provenance_step(
        workflow["jobs"]["unit-tests"],
        "Verify frozen-RC contracts and complete validator coverage",
    )
    assert step["if"] == "${{ inputs.shard-id == 0 }}"
    assert step["timeout-minutes"] == 5
    assert step["shell"] == "bash"
    script = str(step["run"])
    assert (
        'focused_dir="$(mktemp -d "$RUNNER_TEMP/frozen-rc-coverage.XXXXXX")"' in script
    )
    assert "trap 'rm -rf -- \"$focused_dir\"' EXIT" in script
    assert 'rcfile="$focused_dir/coverage.ini"' in script
    assert 'datafile="$focused_dir/.coverage"' in script
    assert (
        'target="$GITHUB_WORKSPACE/scripts/quality/resolve_frozen_rc_manifest.py"'
        in script
    )
    assert (
        'printf \'[run]\\nbranch = True\\ninclude = %s\\n\' "$target" > "$rcfile"'
        in script
    )
    commands = script.replace("\\\n", " ").splitlines()
    pytest_commands = [
        shlex.split(line)
        for line in commands
        if "uv run --frozen --no-sync pytest" in line
    ]
    assert len(pytest_commands) == 1
    command = pytest_commands[0]
    assert command[:6] == [
        "COVERAGE_FILE=$datafile",
        "uv",
        "run",
        "--frozen",
        "--no-sync",
        "pytest",
    ]
    assert command[6:12] == [
        "--cov",
        "--cov-branch",
        "--cov-config=$rcfile",
        "--cov-report=",
        "-n",
        "2",
    ]
    assert command.count("-n") == 1
    selectors = [argument for argument in command if argument.startswith("tests/")]
    assert len(selectors) == 93
    assert selectors[0] == "tests/test_frozen_rc_manifest.py"
    assert not any(
        argument in {"-k", "-m", "-x", "--lf", "--last-failed", "--no-cov"}
        or argument.startswith(
            ("--ignore", "--deselect", "--maxfail", "--cov-fail-under")
        )
        for argument in command
    )
    reports = [shlex.split(line) for line in commands if "coverage report" in line]
    assert reports == [
        [
            "uv",
            "run",
            "--frozen",
            "--no-sync",
            "coverage",
            "report",
            "--rcfile=$rcfile",
            "--data-file=$datafile",
            "--include=$target",
            "--fail-under=100",
        ]
    ]
    assert "coverage run" not in script


# Private candidate: PR scans cover every release image besides the
# backend image already covered by the stable required Trivy job.
def _gh(expression: str) -> str:
    return "$" + "{{ " + expression + " }}"


def _assert_matrix_contract(
    ci_workflow: dict[str, object],
    release_workflow: dict[str, object],
    catalog: dict[str, object],
) -> None:
    jobs = ci_workflow["jobs"]
    job_id = "docker-security-scan-additional"
    assert job_id in jobs, "Additional image scan matrix is missing"
    job = jobs[job_id]
    assert job["name"] == f"Trivy Image Scan - {_gh('matrix.image_name')}"
    assert job["runs-on"] == "ubuntu-24.04"
    assert job["timeout-minutes"] == 15
    assert job["needs"] == "pre-commit-check"
    assert job["permissions"] == {"security-events": "write", "contents": "read"}
    strategy = job["strategy"]
    assert strategy["fail-fast"] is False
    assert strategy["max-parallel"] == 3
    entries = strategy["matrix"]["include"]
    actual = {
        entry["image_name"]: (entry["file"], entry["context"]) for entry in entries
    }
    assert len(actual) == len(entries) == 5

    release_build = release_workflow["jobs"]["build"]
    release_entries = release_build["strategy"]["matrix"]["include"]
    expected = {
        entry["image_name"]: (entry["file"], entry["context"])
        for entry in release_entries
        if entry["image_name"] != "backend"
    }
    assert actual == expected
    assert "backend" not in actual
    assert {entry["category"] for entry in entries} == {
        f"trivy-image-{name}" for name in actual
    }

    steps = job["steps"]
    buildx_steps = [
        step for step in steps if step.get("name") == "Set up Docker Buildx"
    ]
    assert len(buildx_steps) == 1
    buildx = buildx_steps[0]
    assert (
        buildx["uses"]
        == "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069"
    )
    build = next(
        step
        for step in steps
        if step.get("name") == "Build local runtime image for scanning"
    )
    assert steps.index(buildx) < steps.index(build)
    assert (
        build["uses"]
        == "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc"
    )
    assert build["with"]["context"] == _gh("matrix.context")
    assert build["with"]["file"] == _gh("matrix.file")
    assert build["with"]["push"] is False
    assert build["with"]["load"] is True
    assert build["with"]["platforms"] == "linux/amd64"
    image_ref = f"university-ecosystem/{_gh('matrix.image_name')}:{_gh('github.sha')}"
    assert build["with"]["tags"] == image_ref
    assert build["with"]["labels"] == (
        f"org.opencontainers.image.source=https://github.com/{_gh('github.repository')}\n"
        f"org.opencontainers.image.revision={_gh('github.sha')}\n"
    )
    build_args = build["with"]["build-args"]
    assert (
        _gh(
            "matrix.image_name == 'frontend' && format('VITE_APP_RELEASE={0}', github.sha) || ''"
        )
        in build_args
    )
    assert (
        _gh("matrix.image_name == 'frontend' && 'VITE_ENABLE_WEB_VITALS=false' || ''")
        in build_args
    )
    assert (
        _gh("matrix.image_name == 'frontend' && 'VITE_CWV_TRUSTED_RUM=false' || ''")
        in build_args
    )
    assert (
        _gh(
            "matrix.image_name == 'frontend' && 'VITE_WEB_VITALS_ENDPOINT=/api/v1/cwv' || ''"
        )
        in build_args
    )
    assert ci_workflow.get("cache-mode") == "none", "Shared-cache policy"
    assert "cache-from" not in build["with"], "Shared-cache policy"
    assert "cache-to" not in build["with"], "Shared-cache policy"
    assert build["with"]["provenance"] is False
    assert build["with"]["sbom"] is False

    scanners = [
        step
        for step in steps
        if step.get("uses", "").startswith("aquasecurity/trivy-action@")
    ]
    assert len(scanners) == 1
    scanner = scanners[0]
    assert (
        scanner["uses"]
        == "aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25"
    )
    assert scanner["id"] == "trivy_scan"
    assert "continue-on-error" not in scanner
    assert scanner["with"]["version"] == "v0.75.0"
    assert scanner["with"]["image-ref"] == image_ref
    assert scanner["with"]["format"] == "sarif"
    sarif = f"trivy-{_gh('matrix.image_name')}.sarif"
    assert scanner["with"]["output"] == sarif
    assert scanner["with"]["severity"] == "CRITICAL,HIGH"
    assert scanner["with"]["limit-severities-for-sarif"] is True
    assert scanner["with"]["exit-code"] == "1"
    assert scanner["with"]["ignore-unfixed"] is True
    assert scanner["env"]["TRIVY_DB_REPOSITORY"] == "ghcr.io/aquasecurity/trivy-db:2"

    uploads = [
        step
        for step in steps
        if step.get("uses", "").startswith("github/codeql-action/upload-sarif@")
    ]
    assert len(uploads) == 1
    upload = uploads[0]
    assert upload["uses"] == CODEQL_UPLOAD_SARIF_ACTION_PIN
    assert (
        upload["if"]
        == "always() && hashFiles(format('trivy-{0}.sarif', matrix.image_name)) != ''"
    )
    assert upload["with"]["sarif_file"] == sarif
    assert upload["with"]["category"] == _gh("matrix.category")
    assert upload["continue-on-error"] is True

    backend_job = jobs["docker-security-scan"]
    assert backend_job["name"] == "Trivy Image Scan"
    assert "docker-security-scan" in jobs["ci-success"]["needs"]
    assert job_id in jobs["ci-success"]["needs"]
    gate = next(
        step
        for step in jobs["ci-success"]["steps"]
        if step.get("name") == "Check all jobs passed"
    )
    assert f"'{job_id}|{_gh(f'needs.{job_id}.result')}'" in gate["run"]

    ci_entry = next(
        item
        for item in catalog["workflows"]
        if item["path"] == ".github/workflows/ci.yml"
    )
    matrix_catalog = ci_entry["jobs"][job_id]
    assert matrix_catalog["profile"] == "internal"
    assert matrix_catalog["check_name_template"] == job["name"]
    assert matrix_catalog["expected_timeout_minutes"] == 15
    assert matrix_catalog["expected_duration_seconds"] == 900
    assert matrix_catalog["matrix_governance"] == {"max_parallel": 3}
    assert matrix_catalog["needs"] == ["pre-commit-check"]
    assert ci_entry["jobs"]["ci-success"]["needs"] == jobs["ci-success"]["needs"]
    assert ci_entry["jobs"]["docker-security-scan"]["profile"] == "required-pr-main"


def test_pr_image_scan_coverage_matches_release_image_inventory() -> None:
    candidate_root = Path(__file__).resolve().parents[1]
    ci_workflow = yaml.safe_load(
        (candidate_root / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    )
    release_workflow = yaml.safe_load(
        (candidate_root / ".github/workflows/build-release-images.yml").read_text(
            encoding="utf-8"
        )
    )
    catalog = json.loads(
        (candidate_root / "quality/ci-check-catalog.json").read_text(encoding="utf-8")
    )
    _assert_matrix_contract(ci_workflow, release_workflow, catalog)


def test_counterfactuals_reject_missing_image_and_nonblocking_scan() -> None:
    candidate_root = Path(__file__).resolve().parents[1]
    ci_workflow = yaml.safe_load(
        (candidate_root / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    )
    release_workflow = yaml.safe_load(
        (candidate_root / ".github/workflows/build-release-images.yml").read_text(
            encoding="utf-8"
        )
    )
    catalog = json.loads(
        (candidate_root / "quality/ci-check-catalog.json").read_text(encoding="utf-8")
    )

    if "docker-security-scan-additional" not in ci_workflow["jobs"]:
        with pytest.raises(AssertionError):
            _assert_matrix_contract(ci_workflow, release_workflow, catalog)
        return

    _assert_matrix_contract(ci_workflow, release_workflow, catalog)

    missing_image = deepcopy(ci_workflow)
    include = missing_image["jobs"]["docker-security-scan-additional"]["strategy"][
        "matrix"
    ]["include"]
    include[:] = [entry for entry in include if entry["image_name"] != "caddy"]
    with pytest.raises(AssertionError):
        _assert_matrix_contract(missing_image, release_workflow, catalog)

    nonblocking_scan = deepcopy(ci_workflow)
    scanner = next(
        step
        for step in nonblocking_scan["jobs"]["docker-security-scan-additional"]["steps"]
        if step.get("uses", "").startswith("aquasecurity/trivy-action@")
    )
    scanner["with"]["exit-code"] = "0"
    with pytest.raises(AssertionError):
        _assert_matrix_contract(nonblocking_scan, release_workflow, catalog)

    for mutation in (
        "missing-cache-mode",
        "enabled-cache-mode",
        "cache-from",
        "cache-to",
    ):
        shared_cache = deepcopy(ci_workflow)
        if mutation == "missing-cache-mode":
            shared_cache.pop("cache-mode")
        elif mutation == "enabled-cache-mode":
            shared_cache["cache-mode"] = "read-write"
        else:
            build = next(
                step
                for step in shared_cache["jobs"]["docker-security-scan-additional"][
                    "steps"
                ]
                if step.get("name") == "Build local runtime image for scanning"
            )
            build["with"][mutation] = "type=gha"
        with pytest.raises(AssertionError, match="Shared-cache policy"):
            _assert_matrix_contract(shared_cache, release_workflow, catalog)


def test_retired_producer_does_not_replace_current_baseline_coverage() -> None:
    # The timestamp upgrade was removed by the owner-approved fresh-only squash.
    # Its schema-equivalence proof is separate from this raw coverage producer.
    workflow = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    _assert_focused_baseline_coverage(workflow)
    job = workflow["jobs"]["db-migration-gate"]
    names = {step.get("name") for step in job["steps"]}
    assert "Append focused migration tests to coverage" not in names
    assert (
        "Append PostgreSQL timestamp counterfactual to migration coverage" not in names
    )
    assert job["timeout-minutes"] == 20
    assert job["services"]["postgres"]["image"].startswith(
        "pgvector/pgvector:pg17@sha256:"
    )
    for retired in (
        "tests/test_aud350_reconcile_migration_coverage.py",
        "tests/integration/test_aud350_stored_event_timestamp_migration.py",
    ):
        assert not (REPOSITORY_ROOT / retired).exists()
        assert retired not in str(job)


def test_integration_caller_passes_its_owned_postgres_target() -> None:
    workflow = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["integration-tests"]
    step = _provenance_step(job, "Run integration tests")

    assert job["env"]["RUN_INTEGRATION_TESTS"] == "1"
    assert job["env"]["DATABASE_URL"].startswith("postgresql+asyncpg://")
    assert step["env"]["AUD350_POSTGRES_DATABASE_URL"] == "${{ env.DATABASE_URL }}"
    assert "DATABASE_URL" not in step["env"]
    assert "AUD350_POSTGRES_DATABASE_URL" not in workflow.get("env", {})
    assert "AUD350_POSTGRES_DATABASE_URL" not in job["env"]
    assert "AUD350_POSTGRES_DATABASE_URL" not in (
        workflow["jobs"]["unit-tests"].get("env", {})
    )
    assert "if" not in step
    assert "continue-on-error" not in step


def _assert_owned_postgres_allocation(workflow: dict, helper_source: str) -> None:
    job = workflow["jobs"]["integration-tests"]
    step = _provenance_step(job, "Run integration tests")
    _assert_backend_integration_helper(step, helper_source, workflow)
    variable = "AUD447_POSTGRES_DATABASE_URL"
    assert step["env"][variable] == "postgresql+psycopg://test:test@127.0.0.1:5432/test"
    assert job["env"]["ENVIRONMENT"] == "testing"
    assert job["env"]["RUN_INTEGRATION_TESTS"] == "1"
    assert job["env"]["UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET"] == "1"
    assert job["env"]["DATABASE_URL"] == (
        "postgresql+asyncpg://test:test@localhost:5432/test"
    )
    assert variable not in workflow.get("env", {})
    assert variable not in job["env"]
    assert variable not in workflow["jobs"]["unit-tests"].get("env", {})
    service = job["services"]["postgres"]
    assert service["image"].startswith("pgvector/pgvector:pg17@sha256:")
    assert service["env"] == {
        "POSTGRES_USER": "test",
        "POSTGRES_PASSWORD": "test",
        "POSTGRES_DB": "test",
    }
    assert service["ports"] == ["5432:5432"]
    assert "if" not in step
    assert "continue-on-error" not in step
    assert step["env"]["INTEGRATION_TEST_PATTERN"] == (
        "${{ inputs.integration-test-pattern }}"
    )
    assert (
        "--ignore=tests/integration/test_aud447_dlq_auth_scrub_postgres.py"
        not in helper_source
    )


def test_postgres_regressions_use_the_explicit_owned_service() -> None:
    workflow = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))

    _assert_owned_postgres_allocation(workflow, _backend_integration_helper_source())


@pytest.mark.parametrize(
    "case",
    [
        "missing-url",
        "generic-url",
        "global-url",
        "job-url",
        "unit-url",
        "integration-disabled",
        "reset-unacknowledged",
        "production-environment",
        "different-service-credentials",
        "different-service-port",
        "conditional-step",
        "nonblocking-step",
        "step-working-directory",
        "job-working-directory",
        "workflow-working-directory",
        "early-success-exit",
        "early-return",
    ],
)
def test_postgres_allocation_rejects_unsafe_workflow_mutations(
    case: str,
) -> None:
    workflow = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    helper_source = _backend_integration_helper_source()
    _assert_owned_postgres_allocation(workflow, helper_source)
    candidate = deepcopy(workflow)
    job = candidate["jobs"]["integration-tests"]
    step = _provenance_step(job, "Run integration tests")
    variable = "AUD447_POSTGRES_DATABASE_URL"
    target = step["env"][variable]

    if case == "missing-url":
        del step["env"][variable]
    elif case == "generic-url":
        step["env"][variable] = "${{ env.DATABASE_URL }}"
    elif case == "global-url":
        candidate.setdefault("env", {})[variable] = target
    elif case == "job-url":
        job["env"][variable] = target
    elif case == "unit-url":
        candidate["jobs"]["unit-tests"].setdefault("env", {})[variable] = target
    elif case == "integration-disabled":
        job["env"]["RUN_INTEGRATION_TESTS"] = "0"
    elif case == "reset-unacknowledged":
        job["env"]["UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET"] = "0"
    elif case == "production-environment":
        job["env"]["ENVIRONMENT"] = "production"
    elif case == "different-service-credentials":
        job["services"]["postgres"]["env"]["POSTGRES_DB"] = "other"
    elif case == "different-service-port":
        job["services"]["postgres"]["ports"] = ["5433:5432"]
    elif case == "conditional-step":
        step["if"] = "false"
    elif case == "nonblocking-step":
        step["continue-on-error"] = True
    elif case == "step-working-directory":
        step["working-directory"] = "frontend"
    elif case == "job-working-directory":
        job.setdefault("defaults", {}).setdefault("run", {})["working-directory"] = (
            "frontend"
        )
    elif case == "workflow-working-directory":
        candidate.setdefault("defaults", {}).setdefault("run", {})[
            "working-directory"
        ] = "frontend"
    elif case == "early-success-exit":
        helper_source = "exit 0\n" + helper_source
    else:
        assert case == "early-return"
        helper_source = "return\n" + helper_source

    with pytest.raises((AssertionError, KeyError)):
        _assert_owned_postgres_allocation(candidate, helper_source)


def _assert_pr_postgres_receipt_route(
    ci: dict, reusable: dict, helper_source: str
) -> None:
    caller = ci["jobs"]["backend-tests"]
    inputs = reusable[True]["workflow_call"]["inputs"]
    selected = caller["with"]
    assert selected["integration-test-pattern"] == "tests/integration/"
    assert selected["run-integration-tests"] == "${{ matrix.run-integration }}"
    assert any(
        leg.get("run-integration") is True
        for leg in caller["strategy"]["matrix"]["include"]
    )
    assert (
        selected.get("integration-shard-id", inputs["integration-shard-id"]["default"])
        == -1
    )
    assert (
        selected.get(
            "integration-num-shards", inputs["integration-num-shards"]["default"]
        )
        == 1
    )
    job = reusable["jobs"]["integration-tests"]
    step = _provenance_step(job, "Run integration tests")
    _assert_backend_integration_helper(step, helper_source, reusable)
    guard = (
        "$requireBaselineReceipt = $integrationNumShards -eq 1 -and "
        '$env:INTEGRATION_TEST_PATTERN -eq "tests/integration/"'
    )
    assert helper_source.count(guard) == 1


@pytest.mark.parametrize(
    "mutation",
    [
        "valid",
        "changed-pattern",
        "explicit-shard-count",
        "explicit-shard-id",
        "default-shard-count",
        "default-shard-id",
        "disabled-integration",
        "unlinked-integration",
        "removed-receipt-guard",
    ],
)
def test_pr_postgres_receipt_route_rejects_disabled_proofs(mutation: str) -> None:
    ci = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    reusable = yaml.safe_load(BACKEND_WORKFLOW_PATH.read_text(encoding="utf-8"))
    helper_source = _backend_integration_helper_source()
    caller = ci["jobs"]["backend-tests"]
    selected = caller["with"]
    inputs = reusable[True]["workflow_call"]["inputs"]
    if mutation == "changed-pattern":
        selected["integration-test-pattern"] = "tests/other/"
    elif mutation == "explicit-shard-count":
        selected["integration-num-shards"] = 4
    elif mutation == "explicit-shard-id":
        selected["integration-shard-id"] = 0
    elif mutation == "default-shard-count":
        inputs["integration-num-shards"]["default"] = 4
    elif mutation == "default-shard-id":
        inputs["integration-shard-id"]["default"] = 0
    elif mutation == "disabled-integration":
        for leg in caller["strategy"]["matrix"]["include"]:
            leg["run-integration"] = False
    elif mutation == "unlinked-integration":
        selected["run-integration-tests"] = False
    elif mutation == "removed-receipt-guard":
        guard = (
            "$requireBaselineReceipt = $integrationNumShards -eq 1 -and "
            '$env:INTEGRATION_TEST_PATTERN -eq "tests/integration/"'
        )
        assert helper_source.count(guard) == 1
        helper_source = helper_source.replace(
            guard, guard.replace("$requireBaselineReceipt", "$disabledReceipt"), 1
        )
    else:
        assert mutation == "valid"
    if mutation == "valid":
        _assert_pr_postgres_receipt_route(ci, reusable, helper_source)
    else:
        with pytest.raises(AssertionError):
            _assert_pr_postgres_receipt_route(ci, reusable, helper_source)


@pytest.mark.parametrize("service", ["ws-hub", "file-processor", "gateway"])
@pytest.mark.parametrize("syft_status", [0, 23])
def test_go_sbom_step_preserves_arguments_and_failure(
    tmp_path: Path, service: str, syft_status: int
) -> None:
    workflow = yaml.safe_load(GO_LINT_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["go-sbom"]
    matrix_expression = "${{ matrix.service }}"
    assert job["strategy"]["matrix"]["service"] == [
        "ws-hub",
        "file-processor",
        "gateway",
    ]
    step = _step_named(job, "Generate SPDX-JSON SBOM for " + matrix_expression)
    assert step["env"]["SERVICE"] == matrix_expression
    upload = _step_named(job, "Upload SBOM artifact")
    assert upload["with"]["path"] == "sbom-" + matrix_expression + ".spdx.json"
    script = (
        f"export SERVICE={shlex.quote(service)}\n"
        f"export SYFT_EXIT={syft_status}\n"
        'syft() { printf \'%s\\0\' "$@" > trace; return "$SYFT_EXIT"; }\n' + step["run"]
    )
    result = _run_coverage_shape_checks(script, tmp_path)
    assert (tmp_path / "trace").read_bytes().split(b"\0") == [
        f"dir:services/{service}".encode(),
        b"--output",
        f"spdx-json=sbom-{service}.spdx.json".encode(),
        b"--scope",
        b"all-layers",
        b"",
    ]
    assert result.returncode == syft_status
    assert result.stdout == (
        f"Generated SBOM for {service}\n" if syft_status == 0 else ""
    )
    assert result.stderr == ""


def test_go_sbom_service_is_literal_shell_data(tmp_path: Path) -> None:
    workflow = yaml.safe_load(GO_LINT_WORKFLOW_PATH.read_text(encoding="utf-8"))
    job = workflow["jobs"]["go-sbom"]
    expression = "${{ matrix.service }}"
    step = _step_named(job, "Generate SPDX-JSON SBOM for " + expression)
    assert step["env"]["SERVICE"] == expression
    service = "$(touch marker)"
    script = (
        f"export SERVICE={shlex.quote(service)}\n"
        "export SYFT_EXIT=0\n"
        'syft() { printf \'%s\\0\' "$@" > trace; return "$SYFT_EXIT"; }\n' + step["run"]
    )
    result = _run_coverage_shape_checks(script, tmp_path)
    assert result.returncode == 0
    assert result.stdout == f"Generated SBOM for {service}\n"
    assert result.stderr == ""
    assert (tmp_path / "trace").read_bytes().split(b"\0") == [
        b"dir:services/$(touch marker)",
        b"--output",
        b"spdx-json=sbom-$(touch marker).spdx.json",
        b"--scope",
        b"all-layers",
        b"",
    ]
    assert not (tmp_path / "marker").exists()


@pytest.mark.parametrize("theme", ["light", "dark", "$(touch marker)"])
def test_unauthenticated_smoke_result_preserves_failure_annotation(
    tmp_path: Path, theme: str
) -> None:
    workflow_path = (
        REPOSITORY_ROOT / ".github" / "workflows" / "unauthenticated-routes-smoke.yml"
    )
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    job = workflow["jobs"]["unauthed-smoke"]
    assert job["strategy"]["matrix"]["theme"] == ["light", "dark"]
    smoke = _step_named(job, "Run unauthenticated routes smoke script")
    upload = _step_named(job, "Upload smoke reports")
    gate = _step_named(job, "Re-assert smoke result")
    matrix_theme = "${{ matrix.theme }}"
    assert smoke["continue-on-error"] is True
    assert upload["if"] == "always()"
    assert upload["with"]["name"] == "unauthenticated-routes-smoke-" + matrix_theme
    assert upload["with"]["path"] == (
        "frontend/.screenshots/unauthenticated-routes-smoke-" + matrix_theme
    )
    assert gate["if"] == "always() && steps.smoke.outcome == 'failure'"
    assert gate["env"]["THEME"] == matrix_theme

    script = (
        f"export THEME={shlex.quote(theme)}\n"
        "exec > smoke-annotation.txt\n" + gate["run"]
    )
    result = _run_coverage_shape_checks(script, tmp_path)
    expected = (
        f"::error::Unauthenticated routes smoke FAILED (theme={theme}) — see artifact "
        f"frontend/.screenshots/unauthenticated-routes-smoke-{theme}/ for sidecar JSONs\n"
    )
    assert result.returncode == 1
    assert result.stdout == result.stderr == ""
    assert (tmp_path / "smoke-annotation.txt").read_bytes() == expected.encode("utf-8")
    assert not (tmp_path / "marker").exists()


@pytest.mark.parametrize(
    ("filename", "job_id"),
    [
        ("benchmark.yml", "ws-hub-regression"),
        ("benchmark.yml", "rust-native-regression"),
        ("manual-performance-evidence.yml", "ws-hub-regression"),
        ("manual-performance-evidence.yml", "rust-native-regression"),
    ],
)
@pytest.mark.parametrize(
    "mutation",
    [
        "ARTIFACT_ROOT",
        "CAPTURED_BASE_COMPARATOR",
        "CAPTURED_PYTHON_BIN",
        "CAPTURED_COMPARATOR_SHA256",
        "CAPTURED_BASE_SHA",
        "CAPTURED_CANDIDATE_SHA",
        "export-inputs",
        "reassign-input",
        "change-base-revision",
    ],
)
def test_comparator_output_binding_rejects_mutations(
    filename: str, job_id: str, mutation: str
) -> None:
    workflow_path = REPOSITORY_ROOT / ".github" / "workflows" / filename
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    job = workflow["jobs"][job_id]
    comparator = _step_named(job, "Compare paired benchmark evidence")
    if mutation in comparator["env"]:
        comparator["env"][mutation] = "untrusted"
    elif mutation == "export-inputs":
        comparator["run"] = comparator["run"].replace("export -n ", "export ", 1)
    elif mutation == "reassign-input":
        comparator["run"] += "\nCAPTURED_BASE_SHA=untrusted\n"
    else:
        assert mutation == "change-base-revision"
        comparator["run"] = comparator["run"].replace(
            '--base-revision "$CAPTURED_BASE_SHA"', "--base-revision untrusted", 1
        )
    with pytest.raises(AssertionError):
        _assert_paired_gate_variant(
            workflow, workflow_path=workflow_path, job_id=job_id
        )
