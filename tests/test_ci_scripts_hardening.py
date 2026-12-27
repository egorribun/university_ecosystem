"""Contract and behavioral tests for CI workflows, scripts, hooks, and skills."""

from __future__ import annotations

import json
import os
import shutil
import sys
import tomllib
from pathlib import Path
from typing import Any

import pytest
import yaml

from scripts import check_mypy_overrides_budget as mypy_budget
from scripts import custom_ast_linter as ast_linter
from scripts import enforce_secret_strength as secret_checker

ROOT = Path(__file__).resolve().parents[1]
pytest_plugins = ("pytester",)


def _read(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def _load_workflow(filename: str) -> dict[str, Any]:
    return yaml.safe_load(_read(f".github/workflows/{filename}"))


def test_merge_as_admin_uses_try_finally_and_regular_merge() -> None:
    script = _read("scripts/merge-as-admin.ps1")
    assert "$PSNativeCommandUseErrorActionPreference = $true" in script
    assert "headRefOid" in script
    assert "--merge --match-head-commit $pr.headRefOid" in script
    assert "--squash" not in script
    assert "$rulesetDisabled = $false" in script
    assert "$classicProtectionWeakened = $false" in script
    assert "finally {" in script
    assert script.index("try {") < script.index("enforcement=disabled")
    assert script.index("enforcement=disabled") < script.index("finally {")
    assert script.index("finally {") < script.index("enforcement=active")


def test_visual_audit_uploads_hidden_screenshots_directory() -> None:
    workflow = _load_workflow("visual-audit.yml")
    steps = workflow["jobs"]["visual-audit"]["steps"]
    upload = next(step for step in steps if step.get("name") == "Upload audit reports")
    assert upload["with"]["include-hidden-files"] is True


def test_workflow_permissions_are_least_privilege_without_read_all() -> None:
    single_scope_workflows = (
        "admin-smoke-monitoring.yml",
        "build-orchestrated-linux.yml",
        "db-perf-gate.yml",
        "generate-openapi.yml",
        "unauthenticated-routes-smoke.yml",
        "visual-audit.yml",
        "weekly-cleanup.yml",
    )
    for name in single_scope_workflows:
        workflow = _load_workflow(name)
        assert workflow["permissions"] == {"contents": "read"}, name

    per_job_workflows = (
        "auto-merge-patches.yml",
        "build-release-images.yml",
        "codeql.yml",
        "contract-validation.yml",
        "dast.yml",
        "release.yml",
        "scorecard.yml",
    )
    for name in per_job_workflows:
        workflow = _load_workflow(name)
        assert workflow["permissions"] == {}, name
        for job_id, job in workflow["jobs"].items():
            assert isinstance(job.get("permissions"), dict) and job["permissions"], (
                f"{name}:{job_id} must declare explicit permissions"
            )


def test_auto_merge_and_renovate_policy_alignment() -> None:
    workflow = _load_workflow("auto-merge-patches.yml")
    steps = workflow["jobs"]["auto-merge"]["steps"]
    assert not any(
        str(step.get("uses", "")).startswith("actions/checkout@") for step in steps
    )

    renovate = json.loads(_read("renovate.json"))
    assert renovate["baseBranchPatterns"] == ["egorribun"]
    assert renovate["automergeStrategy"] == "merge"
    for rule in renovate["packageRules"]:
        if "automergeStrategy" in rule:
            assert rule["automergeStrategy"] == "merge"


def test_secret_strength_checks_yaml_list_syntax_and_unset_directives(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    field = "POSTGRES_" + "PASS" + "WORD"
    weak_val = "pass" + "word"
    compose = tmp_path / "docker-compose.full.yml"
    compose.write_text(
        f"services:\n  db:\n    environment:\n      - {field}={weak_val}\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(secret_checker, "ROOT", tmp_path)
    assert secret_checker._check_lines(compose) == [
        f"{compose}:{field} uses a weak value"
    ]

    prod = tmp_path / "docker-compose.prod.yml"
    prod.write_text(
        "services:\n"
        "  app:\n"
        "    environment:\n"
        f"      {field}: !reset null\n"
        f"      - {field}=${{{field}}}\n",
        encoding="utf-8",
    )
    assert secret_checker._check_lines(prod) == []

    docker_example = tmp_path / ".env.docker.example"
    placeholder = "_".join(("CHANGE", "ME", "AT", "LEAST", "32", "CHARS"))
    docker_example.write_text(f"{field}={placeholder}\n", encoding="utf-8")
    assert secret_checker._check_lines(docker_example) == []

    pre_commit = yaml.safe_load(_read(".pre-commit-config.yaml"))
    secret_hook = next(
        hook
        for repo in pre_commit["repos"]
        for hook in repo["hooks"]
        if hook["id"] == "enforce-secret-strength"
    )
    assert "docker-compose" in secret_hook["files"]
    assert secret_hook["exclude"] == r"^docker-compose\.test\.yml$"


def test_trivy_local_config_matches_ci_ignorefile_and_unfixed_policy() -> None:
    trivy = yaml.safe_load(_read("trivy.yaml"))
    assert trivy["vulnerability"]["ignore-unfixed"] is True
    assert trivy["vulnerability"]["ignorefile"] == ".trivyignore.yaml"

    pre_commit = yaml.safe_load(_read(".pre-commit-config.yaml"))
    trivy_repo = next(
        repo
        for repo in pre_commit["repos"]
        if repo.get("repo") == "https://github.com/mxab/pre-commit-trivy"
    )
    args = trivy_repo["hooks"][0]["args"]
    assert "--ignorefile" in args
    assert ".trivyignore.yaml" in args
    assert "--ignore-unfixed=false" in args


def test_husky_pre_commit_uses_index_scan_and_posix_venv_fallback() -> None:
    hook = _read(".husky/pre-commit")
    assert "while IFS= read -r FILE; do" in hook
    assert 'git show ":$FILE"' in hook
    assert "elif [ -x .venv/bin/pre-commit ]; then" in hook
    assert "  ./.venv/bin/pre-commit run --hook-stage pre-commit" in hook


def test_custom_ast_linter_enforces_notification_service_exclusivity(
    tmp_path: Path,
) -> None:
    bad_import = tmp_path / "app" / "api" / "bad.py"
    bad_import.parent.mkdir(parents=True)
    bad_import.write_text(
        "from app.services.notification_service import NotificationService\n",
        encoding="utf-8",
    )
    violations = ast_linter.check_file(str(bad_import), root=str(tmp_path))
    assert len(violations) == 1
    assert "app.core.di.content" in violations[0]
    assert "app.deps.content" not in violations[0]

    dup_provider = tmp_path / "app" / "core" / "di" / "users.py"
    dup_provider.parent.mkdir(parents=True)
    dup_provider.write_text(
        "from dishka import Provider, Scope, provide\n"
        "from app.services.notification_service import NotificationService\n"
        "class UserProvider(Provider):\n"
        "    @provide(scope=Scope.REQUEST)\n"
        "    def notification_service(self) -> NotificationService:\n"
        "        raise NotImplementedError\n",
        encoding="utf-8",
    )
    provider_violations = ast_linter.check_file(str(dup_provider), root=str(tmp_path))
    assert len(provider_violations) == 1
    assert "Duplicate @provide for NotificationService" in provider_violations[0]

    ok_provider = tmp_path / "app" / "core" / "di" / "content.py"
    ok_provider.write_text(
        "from dishka import Provider, Scope, provide\n"
        "from app.services.notification_service import NotificationService\n"
        "class ContentProvider(Provider):\n"
        "    @provide(scope=Scope.REQUEST)\n"
        "    def notification_service(self) -> NotificationService:\n"
        "        raise NotImplementedError\n",
        encoding="utf-8",
    )
    assert ast_linter.check_file(str(ok_provider), root=str(tmp_path)) == []


def test_custom_ast_linter_main_checks_single_file_and_multiple_arguments(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.chdir(tmp_path)
    clean_dir = tmp_path / "app" / "api"
    clean_dir.mkdir(parents=True)
    good_file = clean_dir / "good.py"
    good_file.write_text(
        "from app.core.di.content import NotificationService\n",
        encoding="utf-8",
    )
    (clean_dir / "notes.txt").write_text("ignored\n", encoding="utf-8")

    bad_dir = tmp_path / "extra"
    bad_dir.mkdir()
    bad_file = bad_dir / "bad.py"
    bad_file.write_text(
        "from app.services.notification_service import NotificationService\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(sys, "argv", ["custom_ast_linter.py", str(bad_file)])
    with pytest.raises(SystemExit) as bad_exit:
        ast_linter.main()
    assert bad_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "extra/bad.py:1:" in captured.err
    assert "Forbidden import of NotificationService" in captured.err

    monkeypatch.setattr(sys, "argv", ["custom_ast_linter.py", str(good_file)])
    with pytest.raises(SystemExit) as good_exit:
        ast_linter.main()
    assert good_exit.value.code == 0
    captured = capsys.readouterr()
    assert captured.out.startswith(
        "AST Linter: All NotificationService imports and providers conform"
    )
    assert captured.err == ""

    monkeypatch.setattr(
        sys,
        "argv",
        ["custom_ast_linter.py", str(good_file), str(bad_file)],
    )
    with pytest.raises(SystemExit) as multi_file_exit:
        ast_linter.main()
    assert multi_file_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "extra/bad.py:1:" in captured.err

    monkeypatch.setattr(
        sys,
        "argv",
        ["custom_ast_linter.py", str(clean_dir), str(bad_file)],
    )
    with pytest.raises(SystemExit) as dir_and_file_exit:
        ast_linter.main()
    assert dir_and_file_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "extra/bad.py:1:" in captured.err


def test_custom_ast_linter_main_fails_for_missing_path_or_no_python_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.chdir(tmp_path)
    good_file = tmp_path / "good.py"
    good_file.write_text("x = 1\n", encoding="utf-8")
    notes_file = tmp_path / "notes.txt"
    notes_file.write_text("not python\n", encoding="utf-8")
    empty_dir = tmp_path / "empty_dir"
    empty_dir.mkdir()

    monkeypatch.setattr(sys, "argv", ["custom_ast_linter.py", "does_not_exist"])
    with pytest.raises(SystemExit) as missing_dir_exit:
        ast_linter.main()
    assert missing_dir_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "does_not_exist" in captured.err

    monkeypatch.setattr(
        sys,
        "argv",
        ["custom_ast_linter.py", str(good_file), "missing.py"],
    )
    with pytest.raises(SystemExit) as mixed_missing_exit:
        ast_linter.main()
    assert mixed_missing_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "missing.py" in captured.err

    monkeypatch.setattr(sys, "argv", ["custom_ast_linter.py"])
    with pytest.raises(SystemExit) as missing_default_exit:
        ast_linter.main()
    assert missing_default_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "app" in captured.err

    monkeypatch.setattr(sys, "argv", ["custom_ast_linter.py", str(empty_dir)])
    with pytest.raises(SystemExit) as empty_dir_exit:
        ast_linter.main()
    assert empty_dir_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "No Python files" in captured.err

    monkeypatch.setattr(sys, "argv", ["custom_ast_linter.py", str(notes_file)])
    with pytest.raises(SystemExit) as non_python_exit:
        ast_linter.main()
    assert non_python_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "No Python files" in captured.err


def test_custom_ast_linter_main_preserves_default_no_arg_run(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.chdir(tmp_path)
    content_provider = tmp_path / "app" / "core" / "di" / "content.py"
    content_provider.parent.mkdir(parents=True)
    content_provider.write_text(
        "from dishka import Provider, Scope, provide\n"
        "from app.services.notification_service import NotificationService\n"
        "class ContentProvider(Provider):\n"
        "    @provide(scope=Scope.REQUEST)\n"
        "    def notification_service(self) -> NotificationService:\n"
        "        raise NotImplementedError\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(sys, "argv", ["custom_ast_linter.py"])
    with pytest.raises(SystemExit) as ok_exit:
        ast_linter.main()
    assert ok_exit.value.code == 0
    captured = capsys.readouterr()
    assert captured.out.startswith(
        "AST Linter: All NotificationService imports and providers conform"
    )
    assert captured.err == ""

    bad_file = tmp_path / "app" / "api" / "bad.py"
    bad_file.parent.mkdir(parents=True)
    bad_file.write_text(
        "from app.services.notification_service import NotificationService\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(sys, "argv", ["custom_ast_linter.py"])
    with pytest.raises(SystemExit) as violation_exit:
        ast_linter.main()
    assert violation_exit.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "AST Linter: Found NotificationService rule violations" in captured.err
    assert "app/api/bad.py:1:" in captured.err
    assert "Forbidden import of NotificationService" in captured.err


@pytest.mark.parametrize(
    ("override", "expected"),
    [
        ({"ignore_errors": True}, True),
        ({"disable_error_code": ["attr-defined"]}, True),
        ({"disable_error_code": "misc"}, True),
        ({"check_untyped_defs": False}, True),
        ({"disallow_any_generics": False}, True),
        ({"warn_return_any": False}, True),
        ({"warn_unreachable": False}, True),
        ({"no_implicit_optional": False}, True),
        ({"strict_equality": False}, True),
        ({"disallow_incomplete_defs": False}, True),
        ({"ignore_missing_imports": True}, False),
        ({"follow_untyped_imports": True}, False),
        ({"disallow_untyped_defs": True, "warn_return_any": True}, False),
    ],
)
def test_mypy_override_budget_detects_all_weakening_flags(
    override: dict[str, Any], expected: bool
) -> None:
    assert mypy_budget.is_relaxed_override(override) is expected


def test_mypy_override_budget_passes_on_repository_pyproject() -> None:
    data = tomllib.loads(_read("pyproject.toml"))
    assert mypy_budget.count_relaxed_overrides(data) <= mypy_budget.OVERRIDE_BUDGET


def test_deploy_helm_uses_dense_egress_cidr_indices() -> None:
    script = _read(".github/scripts/deploy-helm.sh")
    assert "minio_out_idx=0" in script
    assert "egressCIDRs[$minio_out_idx]=$cidr" in script
    assert "es_out_idx=0" in script
    assert "egressCIDRs[$es_out_idx]=$cidr" in script


def test_dc_ps1_reaches_exit_2_without_write_error_termination(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    script = _read("scripts/dc.ps1")
    assert "Write-Error" not in script
    assert "[Console]::Error.WriteLine(" in script

    pwsh = shutil.which("pwsh")
    if pwsh and os.name == "nt" and (ROOT / ".env.docker").exists():
        monkeypatch.chdir(ROOT)
        result = pytester.run(
            pwsh,
            "-NoProfile",
            "-File",
            str(ROOT / "scripts" / "dc.ps1"),
            "down",
            "--volumes",
            timeout=15,
        )
        assert result.ret == 2
        assert "Refusing destructive Compose down --volumes" in "\n".join(
            result.errlines
        )


def test_orphaned_zap_rules_removed_and_makefile_aligned() -> None:
    assert not (ROOT / "security" / "zap-rules.tsv").exists()

    makefile = _read("Makefile")
    assert "bash $(CURDIR)/scripts/dc.sh up -d" in makefile
    assert "bash $(CURDIR)/scripts/dc.sh down" in makefile
    assert "helm lint charts/redis-compat --strict" in makefile
    assert "-coverprofile=coverage.out" in makefile
    assert "coverage.out" in makefile


def test_go_and_python_workflows_and_hygiene_contracts() -> None:
    nilaway = _load_workflow("nilaway.yml")
    nilaway_run = nilaway["jobs"]["nilaway"]["steps"][-1]["run"]
    for mod in (
        "services/ws-hub",
        "services/file-processor",
        "services/gateway",
        "services/pkg/logging",
        "services/pkg/spicedb",
        "services/pkg/spiffe",
        "services/cmd/uni-cli",
        "services/caddy",
    ):
        assert mod in nilaway_run
    assert "GOWORK=off nilaway ./..." in nilaway_run

    go_lint = _load_workflow("go-lint.yml")
    lint_services = go_lint["jobs"]["golangci-lint"]["strategy"]["matrix"]["service"]
    assert {
        "ws-hub",
        "file-processor",
        "gateway",
        "pkg/logging",
        "pkg/spicedb",
        "pkg/spiffe",
        "cmd/uni-cli",
        "caddy",
    } <= set(lint_services)
    assert (
        "${{ github.workspace }}/.golangci.yml"
        in (go_lint["jobs"]["golangci-lint"]["steps"][-1]["with"]["args"])
    )

    py_fuzz = _load_workflow("python-fuzz.yml")
    setup_py = next(
        step
        for step in py_fuzz["jobs"]["fuzz"]["steps"]
        if step.get("name") == "Set up Python"
    )
    assert setup_py["with"]["python-version"] == "3.14"
    run_fuzz = next(
        step
        for step in py_fuzz["jobs"]["fuzz"]["steps"]
        if step.get("name") == "Run Atheris Fuzzer"
    )
    assert (
        "uv run --frozen --no-sync python tests/fuzz/run_atheris.py" in run_fuzz["run"]
    )

    unauthed = _load_workflow("unauthenticated-routes-smoke.yml")
    rust_steps = [
        step
        for step in unauthed["jobs"]["unauthed-smoke"]["steps"]
        if step.get("name") == "Setup Rust toolchain"
    ]
    assert len(rust_steps) == 1

    codeql = _load_workflow("codeql.yml")
    assert codeql["jobs"]["analyze"]["runs-on"] == "ubuntu-24.04"

    codeql_cfg = yaml.safe_load(_read(".github/codeql/codeql-config.yml"))
    assert len(codeql_cfg["query-filters"]) == 1

    pyproject_text = _read("pyproject.toml")
    assert '"bcrypt",' not in pyproject_text
    assert "ignore::DeprecationWarning:passlib" not in pyproject_text
    assert "Q2 2026" not in pyproject_text

    dependabot_text = _read(".github/dependabot.yml")
    assert "semgrep" not in dependabot_text.lower()

    lhci_text = _read(".github/workflows/lhci-linux.yml")
    assert "Pinned rustwasm" not in lhci_text


def _read_agent_document(relative_path: str) -> str:
    """Read an agent document from the checkout that owns the skill catalog.

    mutmut's isolated tree deliberately omits the skill catalog, which the full
    suite validates, and sits inside the checkout that holds it. Walk up from the
    test tree to the first directory with the catalog; in a regular checkout that
    is ``ROOT`` itself.
    """
    owner = next(
        (
            directory
            for directory in (ROOT, *ROOT.parents)
            if (directory / ".agents" / "skills").is_dir()
        ),
        None,
    )
    assert owner is not None, f"no .agents/skills directory at or above {ROOT}"
    return (owner / relative_path).read_text(encoding="utf-8")


def test_agent_skills_align_with_repository_invariants() -> None:
    api_sec = _read_agent_document(
        ".agents/skills/api-security-best-practices/SKILL.md"
    )
    assert "Valibot" in api_sec and "Argon2id" in api_sec
    backend_sec = _read_agent_document(".agents/skills/backend-security-coder/SKILL.md")
    assert "never bcrypt" in backend_sec
    docker_skill = _read_agent_document(".agents/skills/docker-expert/SKILL.md")
    assert "myapp:latest" not in docker_skill
    fastapi_skill = _read_agent_document(".agents/skills/fastapi-pro/SKILL.md")
    assert "ADR-046" in fastapi_skill
    ui_a11y = _read_agent_document(".agents/skills/ui-a11y/SKILL.md")
    assert "React 19" in ui_a11y
    k8s_skill = _read_agent_document(
        ".agents/plugins/university-ecosystem/skills/k8s-helm-safe-deploy/SKILL.md"
    )
    assert "charts/redis-compat" in k8s_skill
    go_skill = _read_agent_document(
        ".agents/plugins/university-ecosystem/skills/go-and-docker-stack/SKILL.md"
    )
    assert "scripts/dc.sh" in go_skill and "scripts/dc.ps1" in go_skill


def test_standalone_ci_powershell_scripts_enable_strict_mode_and_stop() -> None:
    ps1_files = (
        "scripts/go-coverage-report.ps1",
        ".github/scripts/ci/verify_generated_api_types.ps1",
        ".github/scripts/ci/wait_for_postgres.ps1",
        "scripts/ci/backend-prepull-owned-postgres.ps1",
        "scripts/ci/backend-prepull-testcontainers.ps1",
        "scripts/ci/backend-run-integration-tests.ps1",
        "scripts/ci/backend-run-pytest.ps1",
        "scripts/ci/backend-wait-postgres.ps1",
    )
    for rel in ps1_files:
        text = _read(rel)
        assert "Set-StrictMode -Version Latest" in text, rel
        assert "$ErrorActionPreference = 'Stop'" in text, rel
