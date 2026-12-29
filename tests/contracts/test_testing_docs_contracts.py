"""Source-bound checks for testing documentation contracts."""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[2]


def _read(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def _load_yaml(relative_path: str) -> dict[str, Any]:
    parsed = yaml.safe_load(_read(relative_path))
    assert isinstance(parsed, dict), relative_path
    return parsed


def _normalize_whitespace(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _markdown_section(document: str, heading: str) -> str:
    pattern = re.compile(rf"^{re.escape(heading)}\s*$", re.MULTILINE)
    match = pattern.search(document)
    assert match is not None, f"Missing heading: {heading}"
    tail = document[match.end() :]
    next_heading = re.search(r"^#{1,3} ", tail, re.MULTILINE)
    return tail[: next_heading.start()] if next_heading else tail


def _find_paragraph(document: str, marker: str) -> str:
    for paragraph in re.split(r"\n\s*\n", document):
        if marker in paragraph:
            return _normalize_whitespace(paragraph)
    raise AssertionError(f"Missing paragraph containing: {marker}")


def _needs_list(job: dict[str, Any]) -> list[str]:
    needs = job.get("needs", [])
    if isinstance(needs, str):
        return [needs]
    assert isinstance(needs, list)
    return [str(item) for item in needs]


def _defined_test_functions(relative_path: str) -> set[str]:
    tree = ast.parse(_read(relative_path), filename=relative_path)
    return {
        node.name
        for node in ast.walk(tree)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    }


def _js_string_set(source: str, const_name: str) -> set[str]:
    match = re.search(
        rf"const\s+{re.escape(const_name)}\s*=\s*new Set\(\[(.*?)\]\)",
        source,
        re.DOTALL,
    )
    assert match is not None, f"Missing JS Set constant: {const_name}"
    return set(re.findall(r'"([^"]+)"', match.group(1)))


def _go_write_deadlines(source: str) -> dict[str, set[str]]:
    deadlines: dict[str, set[str]] = {}
    current_func: str | None = None
    for line in source.splitlines():
        header = re.match(r"^func\s+\([^)]+\)\s+(\w+)\s*\(", line)
        if header is not None:
            current_func = header.group(1)
            continue
        if current_func is None:
            continue
        deadline = re.search(r"SetWriteDeadline\(time\.Now\(\)\.Add\(([^)]+)\)\)", line)
        if deadline is not None:
            deadlines.setdefault(current_func, set()).add(deadline.group(1).strip())
    return deadlines


def test_ci_catalog_runbook_does_not_claim_reusable_security_has_semgrep_job() -> None:
    security_workflow = _load_yaml(".github/workflows/reusable-security-audit.yml")
    security_jobs = security_workflow["jobs"]
    assert "policy-integrity" in security_jobs
    for job_id, job in security_jobs.items():
        if job_id == "policy-integrity":
            continue
        assert "policy-integrity" in _needs_list(job), job_id
        assert "semgrep" not in job_id.lower()
        assert "semgrep" not in str(job.get("name", "")).lower()

    ci_workflow = _load_yaml(".github/workflows/ci.yml")
    assert "semgrep-sast" in ci_workflow["jobs"]
    assert _needs_list(ci_workflow["jobs"]["semgrep-sast"]) == ["pre-commit-check"]

    paragraph = _find_paragraph(
        _read("docs/testing/ci-check-catalog-runbook.md"),
        "The reusable security workflow starts with",
    )
    sentences = [
        _normalize_whitespace(part)
        for part in re.split(r"(?<=[.;])\s+", paragraph)
        if part.strip()
    ]
    needs_sentence = next(s for s in sentences if "declare that job in" in s.lower())
    assert "semgrep" not in needs_sentence.lower()
    assert re.search(r"semgrep\s+consumers", paragraph, re.IGNORECASE) is None


def test_ci_catalog_runbook_notes_duration_budget_exceptions() -> None:
    catalog = json.loads(_read("quality/ci-check-catalog.json"))
    exceptions: set[tuple[str, str, int, int]] = set()
    for workflow in catalog["workflows"]:
        path = workflow["path"]
        for job_id, job in workflow["jobs"].items():
            duration = job["expected_duration_seconds"]
            timeout_minutes = job["expected_timeout_minutes"]
            assert duration >= timeout_minutes * 60, (path, job_id)
            if duration != timeout_minutes * 60:
                exceptions.add((path, job_id, duration, timeout_minutes))

    assert exceptions == {
        (
            ".github/workflows/manual-mutation-evidence.yml",
            "manual-mutation-stats",
            1800,
            25,
        ),
        (
            ".github/workflows/reusable-security-audit.yml",
            "npm-audit",
            1800,
            25,
        ),
    }

    paragraph = _find_paragraph(
        _read("docs/testing/ci-check-catalog-runbook.md"),
        "`expected_duration_seconds` is currently",
    )
    assert "placeholder (`expected_timeout_minutes * 60`)" not in paragraph
    assert "at least" in paragraph.lower()
    assert "manual-mutation-stats" in paragraph
    assert "npm-audit" in paragraph
    assert "1800" in paragraph
    assert "25" in paragraph


def test_ci_catalog_runbook_cites_only_existing_cache_contract_test() -> None:
    missing_name = "test_precommit_cache_cannot_cross_into_privileged_workflows"
    existing_name = "test_reusable_node_cache_never_restores_stale_node_modules"

    for path in (ROOT / "tests").rglob("*.py"):
        relative = path.relative_to(ROOT).as_posix()
        assert missing_name not in _defined_test_functions(relative), relative
    assert existing_name in _defined_test_functions(
        "tests/test_quality_workflow_contract.py"
    )

    runbook = _read("docs/testing/ci-check-catalog-runbook.md")
    assert missing_name not in runbook
    assert existing_name in runbook


def test_ci_catalog_runbook_matches_password_migration_image_gate_sequence() -> None:
    gate_source = _read("scripts/quality/migrate_passwords_image_gate.py")
    expected_steps = (
        "LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT",
        "exit_code=2",
        "GRANT ue_rls_bypass TO migration_password_preflight_reader",
        "exit_code=0",
        'synthetic_hash = f"$2b$ci-{uuid.uuid4().hex}"',
        "exit_code=1",
        "delete(User).where(User.id == seeded_user_id)",
        "exit_code=0",
    )
    cursor = 0
    for token in expected_steps:
        position = gate_source.find(token, cursor)
        assert position != -1, f"Missing or out-of-order token in gate: {token}"
        cursor = position + len(token)

    section = _normalize_whitespace(
        _markdown_section(
            _read("docs/testing/ci-check-catalog-runbook.md"),
            "## Password migration CI image preflight",
        )
    )
    doc_patterns = (
        r"\bNOINHERIT\b",
        r"\bexit(?:\s+code)?\s+`?2`?\b",
        r"GRANT ue_rls_bypass",
        r"\bexit(?:\s+code)?\s+`?0`?\b",
        r"synthetic",
        r"\bexit(?:\s+code)?\s+`?1`?\b",
        r"\bremov(?:e|es|ed|ing)\b",
        r"\bexit(?:\s+code)?\s+`?0`?\b",
    )
    cursor = 0
    for pattern in doc_patterns:
        match = re.search(pattern, section[cursor:], re.IGNORECASE)
        assert match is not None, f"Missing or out-of-order pattern in doc: {pattern}"
        cursor += match.end()


def test_ci_catalog_runbook_uses_artifact_timing_bucket_name() -> None:
    tree = ast.parse(
        _read("scripts/quality/render_ci_health_report.py"),
        filename="scripts/quality/render_ci_health_report.py",
    )
    buckets: tuple[str, ...] | None = None
    for node in tree.body:
        if (
            isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
            and node.targets[0].id == "TIMING_BUCKETS"
            and isinstance(node.value, ast.Tuple)
            and all(
                isinstance(elt, ast.Constant) and isinstance(elt.value, str)
                for elt in node.value.elts
            )
        ):
            buckets = tuple(
                elt.value
                for elt in node.value.elts
                if isinstance(elt, ast.Constant) and isinstance(elt.value, str)
            )
    assert buckets == ("queue", "setup", "test", "artifact")

    runbook = _read("docs/testing/ci-check-catalog-runbook.md")
    assert "queue/setup/test/upload" not in runbook
    assert "/".join(buckets) in runbook


def test_dashboard_doc_matches_mutation_baseline_and_cli_contract() -> None:
    regression_source = _read("scripts/quality/mutation_regression.py")
    selector_source = _read("scripts/quality/select_mutation_baseline_cli.py")

    assert "last passing complete" in regression_source.lower()
    assert "byte-identical" in regression_source.lower()
    assert "last *passing complete* run" in selector_source.lower()
    assert "group = compare.add_mutually_exclusive_group()" in regression_source
    assert 'group.add_argument("--baseline-dir", type=Path)' in regression_source
    assert "--baseline-dir" not in selector_source

    section = _markdown_section(
        _read("docs/testing/dashboard.md"),
        "## Mutation score trend (ADR-047 stage Q2)",
    )
    assert "previous complete run" not in section.lower()
    assert "last passing complete run" in section.lower()
    assert "byte-identical" in section.lower()

    clauses = [
        _normalize_whitespace(part)
        for part in re.split(r"(?:\.\s+|;\s+|,\s+or\s+)", section)
        if part.strip()
    ]
    baseline_dir_clauses = [clause for clause in clauses if "--baseline-dir" in clause]
    assert baseline_dir_clauses
    for clause in baseline_dir_clauses:
        assert "select_mutation_baseline_cli.py" not in clause
        assert "mutation_regression.py" in clause
        assert "compare" in clause


def test_i18n_gate_doc_distinguishes_scope_and_directory_walk_exclusions() -> None:
    scanner = _read("frontend/scripts/i18n-scanner.mjs")
    scope_excluded = _js_string_set(scanner, "SCOPE_EXCLUDED_DIRECTORIES")
    walk_omitted = _js_string_set(scanner, "SKIPPED_DIRECTORIES")

    assert "excludedDirectories: [...SCOPE_EXCLUDED_DIRECTORIES].sort()" in scanner
    assert scope_excluded == {
        "test",
        "tests",
        "__tests__",
        "generated",
        "vendor",
        "coverage",
        "dist",
        "node_modules",
    }
    assert walk_omitted - scope_excluded == {".git", ".next", "__pycache__"}

    paragraph = _find_paragraph(_read("docs/testing/i18n-gate.md"), "scope.excluded")
    clauses = [
        _normalize_whitespace(part)
        for part in re.split(r"(?<=[.;])\s+", paragraph)
        if part.strip()
    ]
    for clause in clauses:
        lowered = clause.lower()
        if (
            "product scan deliberately excludes" in lowered
            or "excludeddirectories" in lowered
        ):
            assert "python bytecode" not in lowered
            assert "__pycache__" not in lowered
            assert ".git" not in lowered
            assert ".next" not in lowered
    assert "scope.excludedDirectories" in paragraph
    assert "SCOPE_EXCLUDED_DIRECTORIES" in paragraph
    assert "SKIPPED_DIRECTORIES" in paragraph


def test_performance_lab_protocol_names_ci_k6_inspect_script() -> None:
    ci_workflow = _load_yaml(".github/workflows/ci.yml")
    inspect_lines = [
        line.strip()
        for job in ci_workflow["jobs"].values()
        for step in job.get("steps", [])
        if isinstance(step, dict)
        for line in str(step.get("run", "")).splitlines()
        if line.strip().startswith("k6 inspect ")
    ]
    assert inspect_lines == ["k6 inspect tests/performance/ws_hub_mvp_load_test.js"]

    section = _markdown_section(
        _read("docs/testing/performance-lab-protocol.md"),
        "## 2. What already exists",
    )
    bullets = [_normalize_whitespace(part) for part in re.split(r"\n- ", section)[1:]]
    k6_bullet = next(bullet for bullet in bullets if "k6 inspect" in bullet)
    assert "on the scripts" not in k6_bullet
    assert "tests/performance/ws_hub_mvp_load_test.js" in k6_bullet
    assert "ws_load.js" not in k6_bullet


def test_performance_lab_protocol_scopes_nightly_file_modes_to_secrets() -> None:
    nightly = _load_yaml(".github/workflows/nightly-full-gate.yml")
    prepare_step = next(
        step
        for step in nightly["jobs"]["load-and-chaos"]["steps"]
        if step.get("name") == "Prepare full chaos compose environment"
    )
    chmod_lines = [
        line.strip()
        for line in str(prepare_step["run"]).splitlines()
        if line.strip().startswith("chmod ")
    ]
    assert chmod_lines == [
        "chmod 644 .secrets/jwt_rs256.pem",
        "chmod 644 .secrets/jwt_rs256.pub.pem .secrets/temporal_api_key",
    ]

    preflight_tree = ast.parse(
        _read("scripts/loadtest/preflight.py"),
        filename="scripts/loadtest/preflight.py",
    )
    prepare_func = next(
        node
        for node in preflight_tree.body
        if isinstance(node, ast.FunctionDef) and node.name == "prepare_lab_files"
    )
    secrets_dir_modes: set[int] = set()
    file_modes: dict[str, int] = {}
    for node in ast.walk(prepare_func):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "chmod"
            and len(node.args) == 2
            and isinstance(node.args[0], ast.Name)
            and node.args[0].id == "secrets_dir"
            and isinstance(node.args[1], ast.Constant)
            and isinstance(node.args[1].value, int)
        ):
            secrets_dir_modes.add(node.args[1].value)
        elif (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "_write_file_exclusive"
            and len(node.args) >= 3
            and isinstance(node.args[0], ast.Name)
            and isinstance(node.args[2], ast.Constant)
            and isinstance(node.args[2].value, int)
        ):
            file_modes[node.args[0].id] = node.args[2].value

    assert secrets_dir_modes == {0o755}
    assert file_modes == {
        "env_path": 0o600,
        "priv_path": 0o644,
        "pub_path": 0o644,
        "jwt_path": 0o644,
    }

    paragraph = _find_paragraph(
        _read("docs/testing/performance-lab-protocol.md"),
        "0600",
    )
    assert (
        re.search(
            r"File modes match `\.github/workflows/nightly-full-gate\.yml`",
            paragraph,
        )
        is None
    )
    clauses = [
        _normalize_whitespace(part)
        for part in re.split(r"(?<=[.;])\s+", paragraph)
        if part.strip()
    ]
    assert any(
        "preflight.py" in clause and "0600" in clause and "0755" in clause
        for clause in clauses
    )
    nightly_clauses = [
        clause
        for clause in clauses
        if "nightly-full-gate.yml" in clause and "file modes" in clause.lower()
    ]
    assert nightly_clauses
    for clause in nightly_clauses:
        assert "0644" in clause
        assert "0600" not in clause
        assert "0755" not in clause


def test_performance_lab_protocol_notes_close_control_frame_write_deadline() -> None:
    deadlines = _go_write_deadlines(_read("services/ws-hub/pkg/hub/client.go"))
    assert deadlines["writePing"] == {"10 * time.Second"}
    assert deadlines["writeQueuedFrame"] == {"10 * time.Second"}
    assert deadlines["closeTransportWithControlFrame"] == {"5 * time.Second"}

    section = _markdown_section(
        _read("docs/testing/performance-lab-protocol.md"),
        "## 2. What already exists",
    )
    bullets = [_normalize_whitespace(part) for part in re.split(r"\n- ", section)[1:]]
    limits_bullet = next(
        bullet for bullet in bullets if "Hub limits that shape a run" in bullet
    )
    assert "10 s write deadline" in limits_bullet
    clauses = [_normalize_whitespace(part) for part in re.split(r"[,;]", limits_bullet)]
    assert any(
        re.search(r"\b5\s*s\b", clause)
        and re.search(r"\bclose(?:\s+control)?\s+frames?\b", clause, re.IGNORECASE)
        for clause in clauses
    )
