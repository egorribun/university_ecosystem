"""Contracts for the base-branch security policy integrity workflow."""

from __future__ import annotations

import re
import shlex
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "security-policy-integrity.yml"


def _workflow() -> dict[str, object]:
    loaded = yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))
    assert isinstance(loaded, dict)
    return loaded


def _uses_unsupported_gh_api_option(source: str) -> bool:
    normalized = re.sub(r"\\\r?\n[ \t]*", " ", source)
    lexer = shlex.shlex(
        normalized,
        posix=True,
        punctuation_chars=";&|()\n",
    )
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    lexer.commenters = "#"

    command: list[str] = []
    for token in lexer:
        if token and all(character in ";&|()\n" for character in token):
            if _gh_api_command_has_unsupported_option(command):
                return True
            command = []
        else:
            command.append(token)
    return _gh_api_command_has_unsupported_option(command)


def _gh_api_command_has_unsupported_option(command: list[str]) -> bool:
    for index in range(len(command) - 1):
        if command[index : index + 2] != ["gh", "api"]:
            continue
        if any(
            argument.partition("=")[0] == "--fail-with-body"
            for argument in command[index + 2 :]
        ):
            return True
    return False


def test_policy_integrity_runs_from_trusted_base_without_pr_code_execution() -> None:
    workflow = _workflow()
    triggers = workflow.get("on", workflow.get(True))
    assert isinstance(triggers, dict)
    target = triggers["pull_request_target"]
    assert target["branches"] == ["main"]
    assert set(target["types"]) == {
        "opened",
        "synchronize",
        "reopened",
        "ready_for_review",
        "edited",
    }
    assert workflow["permissions"] == {"contents": "read", "pull-requests": "read"}
    assert workflow["concurrency"] == {
        "group": "security-policy-integrity-${{ github.event.pull_request.number }}",
        "cancel-in-progress": True,
    }

    jobs = workflow["jobs"]
    job = jobs["security-policy-integrity"]
    assert job["permissions"] == {"contents": "read", "pull-requests": "read"}
    assert job["timeout-minutes"] == 5
    assert all("uses" not in step for step in job["steps"])

    source = WORKFLOW_PATH.read_text(encoding="utf-8")
    assert "github.workflow_sha" in source
    assert '[[ "$WORKFLOW_SHA" == "$BASE_SHA" ]]' in source
    assert "gh api --paginate --slurp" in source
    assert "pulls/$PR_NUMBER/files?per_page=100" in source
    assert "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" in source
    assert ".base.sha == $base_sha" in source
    assert ".head.sha == $head_sha" in source
    assert "expected_changed_files" in source
    assert "enumerated_changed_files" in source
    assert "exceeds the GitHub API safety limit" in source
    assert ".previous_filename" in source
    assert "jq -e" in source
    assert "git checkout" not in source
    assert "actions/checkout" not in source
    assert "pull_request_target" in source


def test_policy_integrity_rechecks_when_pull_request_metadata_is_edited() -> None:
    workflow = _workflow()
    triggers = workflow.get("on", workflow.get(True))
    assert isinstance(triggers, dict)
    target = triggers["pull_request_target"]
    assert set(target["types"]) == {
        "opened",
        "synchronize",
        "reopened",
        "ready_for_review",
        "edited",
    }


def test_policy_integrity_uses_supported_gh_api_options() -> None:
    source = WORKFLOW_PATH.read_text(encoding="utf-8")

    # `--fail-with-body` belongs to curl, not `gh api`; an unsupported flag
    # prevents this trusted-base security gate from reaching its policy checks.
    # Without `gh api`'s own nonzero failure status, strict mode is what keeps
    # an API error from being treated as an empty or incomplete policy result.
    assert "set -euo pipefail" in source
    assert not _uses_unsupported_gh_api_option(source)

    multiline_fixture = (
        "gh api \\\n  --paginate \\\n  --fail-with-body \\\n  /repos/example/repository"
    )
    assert _uses_unsupported_gh_api_option(multiline_fixture)
    assert not _uses_unsupported_gh_api_option(
        "curl --fail-with-body /repos/example/repository"
    )


def test_policy_integrity_protects_workflows_and_scanner_adapters() -> None:
    source = WORKFLOW_PATH.read_text(encoding="utf-8")
    protected_case = source.split('case "$path" in', 1)[1].split(
        'protected_paths+=("$path")', 1
    )[0]
    protected_patterns = {
        pattern.strip()
        for pattern in re.sub(
            r"\\\r?\n[ \t]*", "", protected_case.split(")", 1)[0]
        ).split("|")
    }
    for protected_path in (
        ".github/workflows/*",
        ".github/scripts/*",
        "quality/*",
        "security/*",
        "scripts/osv_batch_audit.py",
        "scripts/check_dependency_audit_report.py",
        "scripts/quality/select_semgrep_rules.py",
        "scripts/quality/semgrep_dispositions_gate.py",
        "scripts/quality/run_semgrep_gate.py",
        "scripts/quality/helm_rendered_target_overlay.py",
        "scripts/quality/helm_semgrep_profile_registry.json",
        "scripts/quality/coverage_provenance.py",
        "scripts/quality/verify_frontend_diff_coverage.mjs",
        "scripts/quality/pytest_shard_manifest.py",
        "scripts/quality/normalize_coverage_reports.py",
        "scripts/quality/validate_quality_contract.py",
        "scripts/quality/migration_downgrade_policy.py",
        "scripts/quality/validate_ci_check_catalog.py",
        "scripts/run_detect_secrets.py",
        "scripts/secrets_baseline.py",
        "tests/test_immutable_policy_integrity_workflow.py",
        "tests/test_security_policy_integrity_snapshot_contract.py",
        "frontend/package-lock.json",
        "uv.lock",
        "native/rust_ext/deny.toml",
        # Inputs that required gates execute or read from the PR must be
        # owner-reviewed against the immutable base like the other verifiers.
        ".secrets.baseline",
        ".agents/hooks/*",
        ".github/scripts/deploy-helm.sh",
        ".github/scripts/deploy-revocation-store.sh",
        ".github/scripts/validate_mfa_smoke_path.py",
        ".github/scripts/verify_mfa_key_rotation.py",
        "frontend/scripts/admin-visual-smoke.mjs",
        "frontend/scripts/authenticated-visual-audit.mjs",
        "frontend/scripts/build-orchestrated.mjs",
        "frontend/scripts/run-lhci.mjs",
    ):
        assert protected_path in protected_patterns
    assert "app/main.py" not in protected_patterns
    assert "scripts/*" not in protected_patterns
    assert "tests/*" not in protected_patterns
    assert '"$PR_AUTHOR" != "egorribun"' in source
    assert "owner-authored" in source


def test_semgrep_security_inputs_require_owner_review() -> None:
    owners = (ROOT / ".github" / "CODEOWNERS").read_text(encoding="utf-8")
    entries = {
        tuple(line.split())
        for line in owners.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }
    for path in (
        "/.semgrep.yml",
        "/.semgrepignore",
        "/.pre-commit-config.yaml",
        "quality/",
        "scripts/quality/select_semgrep_rules.py",
        "scripts/quality/semgrep_dispositions_gate.py",
        "scripts/quality/run_semgrep_gate.py",
        "scripts/quality/helm_rendered_target_overlay.py",
        "scripts/quality/helm_semgrep_profile_registry.json",
    ):
        assert (path, "@egorribun") in entries


def test_policy_integrity_protects_npm_lifecycle_inputs() -> None:
    """Package manifests and referenced install hooks are trusted inputs."""

    source = WORKFLOW_PATH.read_text(encoding="utf-8")
    for protected_path in (
        "frontend/package.json",
        "frontend/.npmrc",
        "frontend/scripts/ensure-wasm.mjs",
        "frontend/scripts/setup-husky.cjs",
        "frontend/scripts/setup-lhci-binaries.cjs",
    ):
        assert protected_path in source


def test_gate_scripts_are_owner_protected() -> None:
    owners = (ROOT / ".github" / "CODEOWNERS").read_text(encoding="utf-8")
    source = WORKFLOW_PATH.read_text(encoding="utf-8")
    protected_case = source.split('case "$path" in', 1)[1].split(
        'protected_paths+=("$path")', 1
    )[0]
    for path in (
        "scripts/quality/dast_privacy.py",
        "scripts/quality/nuclei_findings_gate.py",
        "scripts/quality/zap_findings_gate.py",
        "scripts/quality/sqlmap_scan_gate.py",
        "scripts/quality/scorecard_floors_gate.py",
    ):
        assert f"{path} @egorribun" in owners.splitlines()
        assert path in protected_case
    assert "quality/ @egorribun" in owners.splitlines()
    assert "quality/*" in protected_case


def test_ci001_extended_security_policy_boundaries_are_protected() -> None:
    """Active local actions, scanner/hook configs, and gate helpers are owner-protected."""

    source = WORKFLOW_PATH.read_text(encoding="utf-8")
    protected_case = source.split('case "$path" in', 1)[1].split(
        'protected_paths+=("$path")', 1
    )[0]
    protected_patterns = {
        pattern.strip()
        for pattern in re.sub(
            r"\\\r?\n[ \t]*", "", protected_case.split(")", 1)[0]
        ).split("|")
    }
    owners = (ROOT / ".github" / "CODEOWNERS").read_text(encoding="utf-8")
    owner_entries = {
        tuple(line.split())
        for line in owners.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }

    expected_pairs = (
        (".github/actions/*", "/.github/actions/"),
        (".agents/hooks.json", "/.agents/hooks.json"),
        (".gitleaksignore", "/.gitleaksignore"),
        (".zap/image.txt", "/.zap/image.txt"),
        (".squawk.toml", "/.squawk.toml"),
        (".husky/*", "/.husky/"),
        ("package.json", "/package.json"),
        ("package-lock.json", "/package-lock.json"),
        ("tools/*", "/tools/"),
        ("scripts/quality/zap_workflow.py", "scripts/quality/zap_workflow.py"),
        (
            "scripts/quality/zap_evidence_pipeline.py",
            "scripts/quality/zap_evidence_pipeline.py",
        ),
        (
            "scripts/quality/zap_origin_evidence.py",
            "scripts/quality/zap_origin_evidence.py",
        ),
        (
            "scripts/quality/zap_report_binding.py",
            "scripts/quality/zap_report_binding.py",
        ),
        (
            "scripts/quality/zap_run_provenance.py",
            "scripts/quality/zap_run_provenance.py",
        ),
        ("scripts/quality/zap_runner.py", "scripts/quality/zap_runner.py"),
        (
            "scripts/quality/zap_sarif_producer.py",
            "scripts/quality/zap_sarif_producer.py",
        ),
        (
            "scripts/quality/select_coverage_producer_artifacts.py",
            "scripts/quality/select_coverage_producer_artifacts.py",
        ),
        (
            "scripts/quality/select_frontend_shard_artifacts.py",
            "scripts/quality/select_frontend_shard_artifacts.py",
        ),
        (
            "scripts/quality/select_mutation_shard_artifacts.py",
            "scripts/quality/select_mutation_shard_artifacts.py",
        ),
        (
            "scripts/quality/select_same_run_artifact_cli.py",
            "scripts/quality/select_same_run_artifact_cli.py",
        ),
        (
            "scripts/quality/verify_dependency_review_scope.py",
            "scripts/quality/verify_dependency_review_scope.py",
        ),
    )
    for workflow_pattern, codeowners_pattern in expected_pairs:
        assert workflow_pattern in protected_patterns
        assert (codeowners_pattern, "@egorribun") in owner_entries

    assert "app/main.py" not in protected_patterns
    assert "scripts/*" not in protected_patterns
    assert "tests/*" not in protected_patterns

    dependency_review = (
        ROOT / ".github" / "workflows" / "dependency-review.yml"
    ).read_text(encoding="utf-8")
    assert '".github/actions/node-actions-coverage"' in dependency_review

    reusable_security = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "reusable-security-audit.yml").read_text(
            encoding="utf-8"
        )
    )
    for job_name in ("policy-integrity", "pip-audit"):
        policy_step = next(
            step
            for step in reusable_security["jobs"][job_name]["steps"]
            if step.get("name")
            == "Verify security policy inputs against protected base"
        )
        run_script = str(policy_step["run"])
        for protected_path in (
            ".github/actions",
            ".gitleaksignore",
            ".zap/image.txt",
            ".squawk.toml",
            "quality/zap-dispositions.json",
        ):
            assert f'"{protected_path}"' in run_script
