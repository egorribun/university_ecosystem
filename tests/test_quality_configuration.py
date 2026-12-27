import json
import re
import subprocess
import tomllib
from pathlib import Path, PurePosixPath
from shutil import which
from tempfile import TemporaryDirectory
from urllib.parse import unquote
from xml.etree import ElementTree

import pytest
import yaml
from packaging.requirements import Requirement
from packaging.version import Version

ROOT = Path(__file__).resolve().parents[1]

FORBIDDEN_VITEST_EXCLUSIONS = (
    '"**/routes/**/*"',
    '"**/api/events.ts"',
    '"**/api/stories.ts"',
    '"**/api/news.ts"',
    '"**/config/navigation.ts"',
    '"**/stores/index.ts"',
    '"**/features/index.ts"',
)

EXPECTED_VITEST_INCLUDE = ("src/**/*.{ts,tsx}",)

EXPECTED_VITEST_EXCLUSIONS = (
    "src/tests/**/*",
    "src/**/__tests__/**/*",
    "src/**/*.test.{ts,tsx}",
    "src/setupTests.ts",
    "src/routeTree.gen.ts",
    "src/api/generated/**/*",
    "**/*.d.ts",
    "src/test/**/*",
)

MARKDOWN_LINK_RE = re.compile(
    r"!?\[[^\]]*\]\((?:<(?P<angled>[^>]+)>|(?P<plain>[^\s)]+))"
)
MARKDOWN_REFERENCE_LINK_RE = re.compile(
    r"^\s*\[[^\]]+\]:\s*(?:<(?P<angled>[^>]+)>|(?P<plain>\S+))",
    re.MULTILINE,
)


def _tracked_files(*pathspecs: str) -> list[str]:
    git_executable = which("git")
    assert git_executable is not None, "Git is required for repository contracts"
    return subprocess.run(  # noqa: S603 -- resolved Git executable, fixed operation
        [git_executable, "ls-files", "--", *pathspecs],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.splitlines()


def test_repository_has_one_skill_catalog_without_copies_or_archive() -> None:
    primary_root = ROOT / ".agents" / "plugins"

    # QUALITY-123 @egorribun — mutmut's isolated source copy intentionally
    # contains only the configured mutation sources and ``also_copy`` roots;
    # repository-owned skill catalogs are validated by the normal full-suite
    # inventory job, not by the isolated mutation baseline.
    if not primary_root.is_dir():
        pytest.skip(  # QUALITY-123 @egorribun — isolated mutmut copy
            "repository skill catalogs are unavailable in isolated mutation copy"
        )

    assert _tracked_files(".agents/plugins/university-ecosystem/skills"), (
        "the project plugin must keep its skills"
    )
    # One catalog only, the project plugin. A byte-identical .opencode mirror and a
    # stale archive were removed on 2026-09-29, and the general instruction packs
    # in .agents/skills on 2026-12-26; none of them must return.
    assert _tracked_files(".agents/skills") == []
    assert _tracked_files(".opencode") == []
    assert _tracked_files(".agents/skills_archive") == []


def test_agent_instruction_surface_has_one_canonical_source() -> None:
    # QUALITY-123 @egorribun — mutmut's isolated source copy contains only
    # configured mutation sources, so repository instruction adapters are
    # validated by the normal full-suite inventory job.
    if not (ROOT / "AGENTS.md").is_file() or not (ROOT / "CLAUDE.md").is_file():
        pytest.skip(  # QUALITY-123 @egorribun — isolated mutmut copy
            "repository instruction files are unavailable in isolated mutation copy"
        )

    canonical = (ROOT / "AGENTS.md").read_text(encoding="utf-8")
    claude_adapter = (ROOT / "CLAUDE.md").read_text(encoding="utf-8")

    assert "NEVER include `Co-Authored-By`" in canonical
    assert (
        "`AGENTS.md` is the single canonical repository instruction file"
        in claude_adapter
    )
    assert len(claude_adapter.encode("utf-8")) < 4_096
    assert "docs/audits/AUDIT_WAVE" not in claude_adapter


def _tracked_targets() -> set[str]:
    """Every tracked file plus its parent directories, as POSIX repo paths."""
    targets: set[str] = set()
    for name in _tracked_files():
        path = PurePosixPath(name)
        targets.add(path.as_posix())
        targets.update(parent.as_posix() for parent in path.parents)
    return targets


def test_canonical_markdown_internal_links_resolve() -> None:
    tracked = _tracked_files("*.md")
    # A link must reach a tracked path: an untracked local file (such as a
    # user-owned draft) exists on disk yet is absent from every CI checkout.
    tracked_targets = _tracked_targets()
    repository = ROOT.resolve()
    excluded_prefixes = (
        ".agents/",
        "docs/audits/archive/",
    )
    missing: list[str] = []

    for relative_name in tracked:
        if relative_name.startswith(excluded_prefixes):
            continue
        document = ROOT / relative_name
        if not document.is_file():
            continue
        text = document.read_text(encoding="utf-8")
        for link_pattern in (MARKDOWN_LINK_RE, MARKDOWN_REFERENCE_LINK_RE):
            for match in link_pattern.finditer(text):
                target = match.group("angled") or match.group("plain") or ""
                if not target or target.startswith(
                    (
                        "#",
                        "http://",
                        "https://",
                        "mailto:",
                        "tel:",
                        "data:",
                        "file://",
                    )
                ):
                    continue
                path_text = unquote(target.split("#", maxsplit=1)[0])
                path_text = re.sub(r":\d+(?:-\d+)?$", "", path_text)
                if not path_text:
                    continue
                candidate = (
                    ROOT / path_text.lstrip("/")
                    if path_text.startswith("/")
                    else document.parent / path_text
                )
                resolved = candidate.resolve()
                if not resolved.is_relative_to(repository) or (
                    resolved.relative_to(repository).as_posix() not in tracked_targets
                ):
                    line = text.count("\n", 0, match.start()) + 1
                    missing.append(f"{relative_name}:{line} -> {target}")

    assert not missing, "broken internal Markdown links:\n" + "\n".join(missing)


def _read_contract() -> dict[str, object]:
    return json.loads(
        (ROOT / "quality" / "quality-contract.json").read_text(encoding="utf-8")
    )


def _read_pyproject() -> dict[str, object]:
    return tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))


def _read_text(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def test_deploy_docs_do_not_embed_credential_like_examples() -> None:
    """Deployment docs must keep credential material outside shell history."""

    credential_url = re.compile(
        r"(?i)(?:redis|postgresql(?:\+asyncpg)?|mysql)://[^\s:$]+:[^\s@]+@"
    )
    for relative_path in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        document = _read_text(relative_path)
        assert credential_url.search(document) is None
        assert (
            re.search(r"[A-Z][A-Z0-9_]*_SECRET=\"new_key,old_key\"", document) is None
        )


def _dockerignore_patterns(relative_path: str) -> tuple[str, ...]:
    return tuple(
        line.strip()
        for line in _read_text(relative_path).splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    )


def test_xdist_sqlite_database_artifacts_are_ignored() -> None:
    gitignore_patterns = set(_read_text(".gitignore").splitlines())

    assert {
        "test_gw*.db",
        "test_gw*.db-wal",
        "test_gw*.db-shm",
    }.issubset(gitignore_patterns)


def test_root_pytest_report_artifact_is_ignored() -> None:
    assert "pytest-report.xml" in set(_read_text(".gitignore").splitlines())


def test_backend_test_files_use_domain_oriented_names() -> None:
    forbidden = re.compile(
        r"(?:wave\d+|session\d+|booster|topup|coverage_(?:boost|closure))",
        re.I,
    )
    violations = sorted(
        path.name
        for path in (ROOT / "tests").glob("test_*.py")
        if forbidden.search(path.name)
    )

    assert violations == []


def test_python_coverage_excludes_only_non_runtime_typing_contours() -> None:
    coverage_report = _read_pyproject()["tool"]["coverage"]["report"]

    assert coverage_report["exclude_lines"] == [
        "pragma: no cover",
        "if TYPE_CHECKING:",
    ]


def test_runtime_source_has_no_executable_coverage_pragmas() -> None:
    usages: list[tuple[str, str]] = []
    for path in sorted((ROOT / "app").rglob("*.py")):
        for line in path.read_text(encoding="utf-8").splitlines():
            if "pragma: no cover" in line:
                usages.append((path.relative_to(ROOT).as_posix(), line.strip()))

    assert usages == []


def test_governance_quality_configuration_matches_contract() -> None:
    contract = _read_contract()
    ownership = json.loads(_read_text("quality/ownership-mapping.json"))
    assert set(ownership["teams"].values()) == {"@egorribun"}

    codeowners = _read_text(".github/CODEOWNERS")
    assert "@security-team" not in codeowners
    assert "@devops-team" not in codeowners
    for protected_path in (
        "scripts/quality/check_go_benchmark_budget.py",
        "scripts/quality/compare_paired_benchmarks.py",
        "scripts/quality/capture_isolated_benchmarks.py",
        "containers/quality/Dockerfile.performance-rust",
    ):
        assert f"{protected_path} @egorribun" in codeowners

    # Every scanner input and release-quality policy must remain owner-reviewed
    # and is checked against the immutable pull-request base before execution.
    for protected_path in (
        ".github/CODEOWNERS",
        ".github/actionlint.yaml",
        ".github/codeql/",
        ".github/dependency-review-config.yml",
        ".checkov.yml",
        ".semgrep.yml",
        ".semgrepignore",
        ".trivyignore",
        ".trivyignore.yaml",
        ".zap/rules.tsv",
        "budget.json",
        "quality/",
        "security/audit-allowlist.yaml",
        "security/trivy-*.yaml",
    ):
        assert f"{protected_path} @egorribun" in codeowners

    security_workflow = _read_text(".github/workflows/reusable-security-audit.yml")
    assert "Verify security policy inputs against protected base" in security_workflow
    assert 'git fetch --no-tags --depth=1 origin "$BASE_SHA"' in security_workflow
    assert 'git diff --quiet "$BASE_SHA" -- "$path"' in security_workflow
    assert '"$PR_AUTHOR" != "egorribun"' in security_workflow

    codecov = yaml.safe_load(_read_text("codecov.yml"))
    expected_flags = {
        "python": ["app/"],
        "frontend": ["frontend/src/"],
        "go-gateway": ["services/gateway/"],
        "go-ws-hub": ["services/ws-hub/"],
        "go-file-processor": ["services/file-processor/"],
        "go-shared": [
            "services/pkg/logging/",
            "services/pkg/spiffe/",
            "services/pkg/spicedb/",
        ],
        "rust-native": ["native/rust_ext/"],
        "rust-wasm-sanitizer": ["frontend/wasm-sanitizer/"],
        "rust-crypto": ["frontend/rust-crypto/"],
    }
    assert set(codecov["flags"]) == set(expected_flags)
    assert codecov["coverage"]["status"]["project"]["default"] == {
        "target": "100%",
        "threshold": "0%",
    }
    assert codecov["coverage"]["status"]["patch"]["default"] == {
        "target": "100%",
        "threshold": "0%",
    }
    for flag, paths in expected_flags.items():
        assert codecov["flags"][flag]["paths"] == paths
        coverage = contract["components"][flag]["coverage"]
        floor = next(value for value in coverage.values() if value)
        assert codecov["coverage"]["status"]["project"][flag]["target"] == f"{floor}%"
    assert codecov["comment"]["layout"] == "condensed_header, diff, flags, files"

    checkov = yaml.safe_load(_read_text(".github/workflows/checkov.yml"))
    checkov_step = next(
        step
        for step in checkov["jobs"]["checkov"]["steps"]
        if step.get("id") == "checkov_all"
    )
    checkov_with = checkov_step["with"]
    assert checkov_with.get("soft_fail") is not True
    assert checkov["jobs"]["checkov"]["timeout-minutes"] == 60

    # ADR-061: the per-mutant equivalent registry ships with no record; a
    # record is added only with a proven equivalent mutant and an approver.
    mutation_exclusions = json.loads(_read_text("quality/mutation-exclusions.json"))
    assert mutation_exclusions == {"version": 2, "equivalent_mutants": []}


def test_bandit_scope_is_explicitly_production_code_only() -> None:
    """Keep the required Bandit gate aligned with its deployable source scope."""

    bandit = _read_pyproject()["tool"]["bandit"]

    assert bandit["targets"] == ["app"]
    assert bandit["exclude_dirs"] == ["alembic"]
    assert set(bandit["skips"]) == {"B101", "B104"}


def test_uv_version_is_pinned_for_reproducible_ci_bootstrap() -> None:
    uv_config = _read_pyproject()["tool"]["uv"]

    assert uv_config["required-version"] == "==0.12.23"


def test_backend_dockerfile_uses_the_required_uv_version() -> None:
    dockerfile = (ROOT / "backend.Dockerfile").read_text(encoding="utf-8")

    assert "ghcr.io/astral-sh/uv:0.12.23@sha256:" in dockerfile


def test_test_dockerfile_uses_the_required_uv_version() -> None:
    dockerfile = (ROOT / "Dockerfile.test").read_text(encoding="utf-8")

    assert "ghcr.io/astral-sh/uv:0.12.23@sha256:" in dockerfile


def test_test_image_installs_atheris_toolchain() -> None:
    dockerfile = (ROOT / "Dockerfile.test").read_text(encoding="utf-8")

    package_install = re.search(
        r"apt-get install -y --no-install-recommends \\\n(?P<packages>.*?)\n    &&",
        dockerfile,
        re.DOTALL,
    )

    assert package_install is not None
    package_names = package_install.group("packages").split()
    assert "clang" in package_names
    assert "libclang-rt-14-dev" in package_names


def test_test_image_installs_git_for_openapi_baseline_regressions() -> None:
    dockerfile = (ROOT / "Dockerfile.test").read_text(encoding="utf-8")
    package_install = re.search(
        r"apt-get install -y --no-install-recommends \\\n(?P<packages>.*?)\n    &&",
        dockerfile,
        re.DOTALL,
    )

    assert package_install is not None
    assert "git" in package_install.group("packages").split()


def test_backend_runtime_image_installs_libmagic_for_upload_detection() -> None:
    """Unit tests stub MIME detection, so only the image contract catches its absence."""
    dockerfile = (ROOT / "backend.Dockerfile").read_text(encoding="utf-8")
    runtime = dockerfile.split(" AS runtime", 1)[1]
    package_install = re.search(
        r"apt-get install -y --no-install-recommends (?P<packages>[^\\\n]+)\\", runtime
    )

    assert package_install is not None
    assert "libmagic1" in package_install.group("packages").split()


def test_test_image_copies_rust_benches_declared_in_workspace_manifests() -> None:
    dockerfile = (ROOT / "Dockerfile.test").read_text(encoding="utf-8")

    assert re.search(
        r"^COPY native/rust_ext/benches native/rust_ext/benches$",
        dockerfile,
        re.MULTILINE,
    )


def test_test_docker_context_excludes_recursive_rust_build_artifacts() -> None:
    dockerignore = (ROOT / ".dockerignore").read_text(encoding="utf-8")

    assert "**/target/" in dockerignore
    assert ".pre-commit-trivy-cache/" in dockerignore


def test_docker_context_excludes_local_quality_virtualenv() -> None:
    dockerignore = (ROOT / ".dockerignore").read_text(encoding="utf-8")

    assert ".quality-venv/" in dockerignore.splitlines()
    assert "/.tmp*/" in dockerignore.splitlines()


def test_test_image_context_preserves_required_and_safe_inputs() -> None:
    test_dockerignore = ROOT / "Dockerfile.test.dockerignore"

    assert test_dockerignore.is_file()

    root_patterns = _dockerignore_patterns(".dockerignore")
    test_patterns = _dockerignore_patterns("Dockerfile.test.dockerignore")
    required_docker_config = (
        "!backend.Dockerfile",
        "!Dockerfile.test",
        "!Dockerfile.test.dockerignore",
        "!.gitignore",
    )
    required_safety_exclusions = (
        ".temporal-bootstrap/",
        "**/.temporal-bootstrap/",
        ".secrets/",
        "**/.secrets/",
        ".codex-uv-cache/",
        ".agents/",
        ".superpowers/",
        ".quality-pytest-tmp*/",
        "/.tmp*/",
        ".worktrees/",
        ".pytest_tmp*/",
        ".uv-cache*/",
        ".docker-quality-closure/",
    )
    assert "tests/" in root_patterns
    assert "tests/" not in test_patterns
    assert ".github" in root_patterns
    assert ".github" not in test_patterns
    for safety_exclusion in required_safety_exclusions:
        assert safety_exclusion in root_patterns
        assert safety_exclusion in test_patterns

    expected_test_patterns = tuple(
        pattern for pattern in root_patterns if pattern not in {"tests/", ".github"}
    )
    dockerfile_rule_index = expected_test_patterns.index("Dockerfile*")
    expected_test_patterns = (
        expected_test_patterns[: dockerfile_rule_index + 1]
        + required_docker_config
        + expected_test_patterns[dockerfile_rule_index + 1 :]
    )
    assert test_patterns == expected_test_patterns
    test_dockerfile_rule_index = test_patterns.index("Dockerfile*")
    assert (
        test_patterns[
            test_dockerfile_rule_index + 1 : test_dockerfile_rule_index
            + 1
            + len(required_docker_config)
        ]
        == required_docker_config
    )
    assert 'CMD ["pytest", "tests/",' in _read_text("Dockerfile.test")


def test_mutmut_uses_the_unit_population_instead_of_a_single_probe_file() -> None:
    mutation_config = _read_pyproject()["tool"]["mutmut"]

    assert mutation_config["source_paths"] == ["app/"]
    assert "paths_to_mutate" not in mutation_config
    assert mutation_config["timeout_multiplier"] == 15.0
    assert mutation_config["timeout_constant"] == 6.0
    assert mutation_config["pytest_add_cli_args_test_selection"] == [
        "-m",
        "not integration and not chaos and not performance and not slow",
        "tests/",
    ]
    assert "tests/test_tenant_rls.py" not in mutation_config["pytest_add_cli_args"]
    # The secrets ledger binds repository files to pinned digests that the
    # instrumented mutants/ bytes can never match, so it cannot pass mutmut's
    # clean and stats runs; it imports no application code, so mutmut must not
    # select it and loses no mutation signal by that.
    assert (
        "--ignore=tests/test_verify_secrets_baseline.py"
        in mutation_config["pytest_add_cli_args"]
    )
    required_contract_inputs = {
        ".github",
        "trivy.yaml",
        ".gitignore",
        ".dockerignore",
        "quality",
        "charts/university-ecosystem",
        "charts/revocation-store",
        "scripts",
        "Dockerfile.test",
        "Dockerfile.test.dockerignore",
        "backend.Dockerfile",
        "codecov.yml",
        "uv.lock",
        ".pre-commit-config.yaml",
        "Makefile",
        "docs",
        "containers/quality",
        "k8s/kyverno",
        "k8s/flagd",
        "frontend/scripts",
        "frontend/knip.json",
        "frontend/package.json",
        "frontend/src/hooks",
        "frontend/src/hooks/useChatWebSocket.ts",
        "frontend/stryker.config.mjs",
        "frontend/vitest.config.ts",
        "sonar-project.properties",
    }
    assert required_contract_inputs.issubset(mutation_config["also_copy"])


def test_mutmut_bounds_each_hanging_test_without_weakening_mutation_scope() -> None:
    """A hung mutant must become a killed result, not exhaust the shard watchdog."""

    pyproject = _read_pyproject()
    mutation_config = pyproject["tool"]["mutmut"]
    dev_dependencies = pyproject["dependency-groups"]["dev"]

    assert "pytest-timeout>=2.4.0" in dev_dependencies
    assert "--timeout=120" in mutation_config["pytest_add_cli_args"]
    assert "--timeout-method=signal" in mutation_config["pytest_add_cli_args"]


def test_test_duration_updater_aggregates_junit_cases_and_preserves_schema() -> None:
    from scripts.quality.update_test_durations import build_duration_payload

    with TemporaryDirectory() as temporary_directory:
        report_path = Path(temporary_directory) / "pytest-report.xml"
        report_path.write_text(
            """<?xml version='1.0' encoding='utf-8'?>
            <testsuites>
              <testsuite name='unit'>
                <testcase file='tests/test_alpha.py' time='0.25' />
                <testcase file='tests/test_alpha.py' time='0.75' />
                <testcase classname='tests.test_beta' name='test_value' time='2.0' />
                <testcase file='tests/test_skipped.py' time='0'><skipped /></testcase>
              </testsuite>
            </testsuites>""",
            encoding="utf-8",
        )
        existing = {
            "version": 1,
            "default_duration_seconds": 1.0,
            "durations": {"tests/test_stale.py": 9.0},
        }

        payload = build_duration_payload(report_path, existing=existing)

    assert payload["version"] == 1
    assert payload["durations"] == {
        "tests/test_alpha.py": 1.0,
        "tests/test_beta.py": 2.0,
        "tests/test_stale.py": 9.0,
    }
    assert payload["default_duration_seconds"] == 1.5


def test_test_duration_updater_maps_classified_junit_classnames_to_module_files() -> (
    None
):
    from scripts.quality.update_test_durations import build_duration_payload

    with TemporaryDirectory() as temporary_directory:
        report_path = Path(temporary_directory) / "pytest-report.xml"
        report_path.write_text(
            """<?xml version='1.0' encoding='utf-8'?>
            <testsuite name='unit'>
              <testcase classname='tests.test_auth.TestLogin' time='1.25' />
              <testcase classname='tests.test_auth.TestLogin' time='0.75' />
              <testcase classname='tests.test_plain' time='2.0' />
            </testsuite>""",
            encoding="utf-8",
        )

        payload = build_duration_payload(report_path, existing={}, replace=True)

    assert payload["durations"] == {
        "tests/test_auth.py": 2.0,
        "tests/test_plain.py": 2.0,
    }


def test_test_duration_updater_replace_preserves_positive_estimate_for_skips() -> None:
    from scripts.quality.update_test_durations import build_duration_payload

    with TemporaryDirectory() as temporary_directory:
        report_path = Path(temporary_directory) / "pytest-report.xml"
        report_path.write_text(
            """<?xml version='1.0' encoding='utf-8'?>
            <testsuite name='unit'>
              <testcase file='tests/test_skipped.py' time='0.001'>
                <skipped />
              </testcase>
              <testcase file='tests/test_measured.py' time='1.5' />
            </testsuite>""",
            encoding="utf-8",
        )
        existing = {
            "version": 1,
            "default_duration_seconds": 1.0,
            "durations": {"tests/test_skipped.py": 12.0},
        }

        payload = build_duration_payload(report_path, existing=existing, replace=True)

    assert payload["durations"] == {
        "tests/test_measured.py": 1.5,
        "tests/test_skipped.py": 12.0,
    }


def test_test_duration_updater_partial_refresh_preserves_unmeasured_history() -> None:
    """Weekly's intentionally partial report must retain excluded test files."""

    from scripts.quality.update_test_durations import build_duration_payload

    with TemporaryDirectory() as temporary_directory:
        report_path = Path(temporary_directory) / "pytest-report.xml"
        report_path.write_text(
            """<?xml version='1.0' encoding='utf-8'?>
            <testsuite name='weekly-unit'>
              <testcase file='tests/test_measured.py' time='1.5' />
            </testsuite>""",
            encoding="utf-8",
        )
        existing = {
            "version": 1,
            "default_duration_seconds": 2.0,
            "durations": {
                "tests/chaos/test_resilience.py": 20.0,
                "tests/test_measured.py": 9.0,
            },
        }

        payload = build_duration_payload(report_path, existing=existing)

    assert payload["durations"] == {
        "tests/chaos/test_resilience.py": 20.0,
        "tests/test_measured.py": 1.5,
    }


def test_test_duration_updater_replace_omits_new_all_skipped_file() -> None:
    from scripts.quality.update_test_durations import build_duration_payload

    with TemporaryDirectory() as temporary_directory:
        report_path = Path(temporary_directory) / "pytest-report.xml"
        report_path.write_text(
            """<?xml version='1.0' encoding='utf-8'?>
            <testsuite name='unit'>
              <testcase file='tests/test_skipped.py' time='0.001'>
                <skipped />
              </testcase>
            </testsuite>""",
            encoding="utf-8",
        )

        payload = build_duration_payload(report_path, existing={}, replace=True)

    assert payload["durations"] == {}
    assert payload["default_duration_seconds"] == 1.0


def test_test_duration_updater_replace_uses_measured_total_for_partial_file() -> None:
    """A file with an executed case takes its measured total, skip time included."""

    from scripts.quality.update_test_durations import build_duration_payload

    with TemporaryDirectory() as temporary_directory:
        report_path = Path(temporary_directory) / "pytest-report.xml"
        report_path.write_text(
            """<?xml version='1.0' encoding='utf-8'?>
            <testsuite name='unit'>
              <testcase file='tests/test_partial.py' time='12.5' />
              <testcase file='tests/test_partial.py' time='0.001'>
                <skipped />
              </testcase>
            </testsuite>""",
            encoding="utf-8",
        )

        payload = build_duration_payload(report_path, existing={}, replace=True)

    assert payload["durations"] == {"tests/test_partial.py": 12.501}


def test_test_duration_updater_partial_skip_replaces_stale_estimate() -> None:
    from scripts.quality.update_test_durations import build_duration_payload

    with TemporaryDirectory() as temporary_directory:
        report_path = Path(temporary_directory) / "pytest-report.xml"
        report_path.write_text(
            """<?xml version='1.0' encoding='utf-8'?>
            <testsuite name='unit'>
              <testcase file='tests/test_partial.py' time='1.5' />
              <testcase file='tests/test_partial.py' time='0.001'>
                <skipped />
              </testcase>
            </testsuite>""",
            encoding="utf-8",
        )
        existing = {
            "version": 1,
            "default_duration_seconds": 1.0,
            "durations": {"tests/test_partial.py": 12.0},
        }

        payload = build_duration_payload(report_path, existing=existing, replace=True)

    assert payload["durations"] == {"tests/test_partial.py": 1.501}


def test_test_duration_updater_rejects_negative_or_non_numeric_times() -> None:
    from scripts.quality.update_test_durations import build_duration_payload

    root = ElementTree.Element("testsuite")
    ElementTree.SubElement(root, "testcase", file="tests/test_bad.py", time="-1")
    ElementTree.SubElement(root, "testcase", file="tests/test_worse.py", time="nan")

    with TemporaryDirectory() as temporary_directory:
        report_path = Path(temporary_directory) / "pytest-report.xml"
        ElementTree.ElementTree(root).write(report_path, encoding="utf-8")

        try:
            build_duration_payload(report_path, existing={})
        except ValueError as error:
            assert "time" in str(error)
        else:
            raise AssertionError("invalid JUnit timing data must be rejected")


def _extract_object_body(source: str, property_name: str) -> str:
    match = re.search(rf"\b{re.escape(property_name)}\s*:\s*\{{", source)
    assert match is not None, f"missing {property_name} object"

    start = match.end()
    depth = 1
    for index, character in enumerate(source[start:], start=start):
        if character == "{":
            depth += 1
        elif character == "}":
            depth -= 1
            if depth == 0:
                return source[start:index]

    raise AssertionError(f"unterminated {property_name} object")


def _extract_string_array(source: str, property_name: str) -> tuple[str, ...]:
    match = re.search(
        rf"\b{re.escape(property_name)}\s*:\s*\[(?P<items>.*?)\]",
        source,
        re.DOTALL,
    )
    assert match is not None, f"missing {property_name} array"
    return tuple(re.findall(r'"([^"]+)"', match.group("items")))


def _make_target_body(source: str, target_name: str) -> str:
    match = re.search(
        rf"(?m)^{re.escape(target_name)}:\s*\n(?P<body>(?:\t.*(?:\n|$))*)",
        source,
    )
    assert match is not None, f"missing {target_name} target"
    return match.group("body")


def _sonar_property(source: str, property_name: str) -> str:
    match = re.search(
        rf"(?m)^{re.escape(property_name)}=(?P<value>.+)$",
        source,
    )
    assert match is not None, f"missing {property_name}"
    return match.group("value")


def test_python_coverage_policy_and_output_paths_match_quality_contract() -> None:
    contract = _read_contract()
    coverage = _read_pyproject()["tool"]["coverage"]

    assert coverage["run"]["branch"] is True
    assert coverage["report"]["fail_under"] == contract["coverage_minimums"]["lines"]
    assert coverage["xml"]["output"] == "coverage.xml"
    assert coverage["json"]["output"] == "artifacts/coverage/python/coverage.json"


def test_mypy_excludes_are_valid_regular_expressions() -> None:
    excludes = _read_pyproject()["tool"]["mypy"]["exclude"]

    assert isinstance(excludes, list)
    for pattern in excludes:
        assert isinstance(pattern, str)
        re.compile(pattern)


def test_frontend_coverage_policy_and_source_universe_match_quality_contract() -> None:
    contract = _read_contract()
    coverage = _extract_object_body(_read_text("frontend/vitest.config.ts"), "coverage")
    source_policy = json.loads(_read_text("quality/coverage-source-policy.json"))[
        "frontend"
    ]

    assert _extract_string_array(coverage, "reporter") == (
        "text",
        "json",
        "lcov",
        "html",
    )
    reports_directory = re.search(
        r'\breportsDirectory\s*:\s*"(?P<value>[^"]+)"', coverage
    )
    assert reports_directory is not None, "missing reportsDirectory"
    assert reports_directory.group("value") == "coverage"
    # Vitest 4 removed the experimental AST-remapping option. Its known
    # negative synthetic counters are normalised by the aggregate merger,
    # preserving a fail-closed 100% gate without an unsupported config key.
    merger = _read_text("frontend/scripts/merge-vitest-coverage.mjs")
    assert "normaliseNegativeHitCounts" in merger
    assert source_policy["include"] == list(EXPECTED_VITEST_INCLUDE)
    assert source_policy["exclude"] == list(EXPECTED_VITEST_EXCLUSIONS)
    assert re.search(
        r"\binclude\s*:\s*coverageSourcePolicy\.frontend\.include", coverage
    )
    assert re.search(
        r"\bexclude\s*:\s*coverageSourcePolicy\.frontend\.exclude", coverage
    )

    thresholds = _extract_object_body(coverage, "thresholds")
    for metric in ("statements", "branches", "functions", "lines"):
        value = contract["components"]["frontend"]["coverage"][metric]
        match = re.search(rf"\b{metric}\s*:\s*(\d+)\b", thresholds)
        assert match is not None, f"missing {metric} coverage threshold"
        assert int(match.group(1)) == value

    exclusions = source_policy["exclude"]
    for forbidden_exclusion in FORBIDDEN_VITEST_EXCLUSIONS:
        assert forbidden_exclusion.removeprefix('"').removesuffix('"') not in exclusions


def test_vitest_does_not_discover_stryker_sandbox_tests() -> None:
    config = _read_text("frontend/vitest.config.ts")

    assert '"stryker-tmp/**"' in config
    assert '".stryker-tmp/**"' in config


def test_stryker_does_not_copy_generated_caches_or_sandboxes() -> None:
    config = _read_text("frontend/stryker.config.mjs")
    runner = _read_text("frontend/scripts/run-stryker.mjs")

    assert "process.env.STRYKER_TEMP_DIR ?? path.join(os.tmpdir()" in config
    assert '"university-ecosystem-stryker-unscoped"' in config
    assert "tempDirName: strykerTempRoot" in config
    assert 'cleanTempDir: "always"' in config
    assert '"university-ecosystem-stryker-runs"' in runner
    assert "assertOwnedTemporaryDirectory(temporaryRoot, runId)" in runner
    assert "STRYKER_TEMP_DIR: shardTemp" in runner
    for fragment in (
        '"**/.codex_*/**"',
        '"**/target/**"',
        '"/reports/**"',
        '"/test-results/**"',
        '"/coverage-*/**"',
    ):
        assert fragment in config


def test_stryker_speed_optimisations_preserve_the_complete_viable_gate() -> None:
    """Keep the related-test speed path fail-closed and mutation-complete.

    Stryker's Vitest related mode and runner reuse are the safe performance
    levers for this repository: they reduce redundant test discovery and
    process startup without changing the source denominator.  This contract
    deliberately rejects static-mutant suppression, incremental evidence, or
    a non-per-test coverage mode, all of which could make a fast run look
    green while omitting viable mutations from the release gate.
    """

    config = _read_text("frontend/stryker.config.mjs")

    assert "related: true" in config
    assert 'coverageAnalysis: "perTest"' in config
    assert "incremental: false" in config
    assert "excludedMutations: []" in config
    # ADR-040: one governed presentation ignorer, never an open-ended list.
    assert "ignorers: [PRESENTATION_IGNORER]" in config
    assert '"./scripts/stryker-presentation-ignorer.mjs"' in config
    assert "ignoreStatic" not in config
    assert "STRYKER_MAX_TEST_RUNNER_REUSE" in config
    assert 'cleanTempDir: "always"' in config


def test_coverage_commands_and_sonar_paths_match_quality_contract() -> None:
    makefile = _read_text("Makefile")
    required_fragments = (
        "mkdir -p artifacts/coverage/python",
        "--cov-report=xml:coverage.xml",
        "--cov-report=json:artifacts/coverage/python/coverage.json",
    )
    for target_name in ("backend-test", "coverage"):
        target = _make_target_body(makefile, target_name)
        for fragment in required_fragments:
            assert fragment in target
        assert "--cov-fail-under=" not in target

    testing_guide = _read_text("TESTING.md")
    assert "--cov-fail-under=0" not in testing_guide
    assert "inherits the fail-closed threshold" in testing_guide

    sonar = _read_text("sonar-project.properties")
    assert _sonar_property(sonar, "sonar.python.coverage.reportPaths") == "coverage.xml"
    assert (
        _sonar_property(sonar, "sonar.javascript.lcov.reportPaths")
        == "frontend/coverage/lcov.info"
    )

    package = json.loads(_read_text("frontend/package.json"))
    test_ci = package["scripts"]["test:ci"]
    assert test_ci.startswith("npm run test:wasm && vitest run ")
    assert "--configLoader runner" in test_ci
    assert "--coverage" in test_ci
    assert package["scripts"]["test:watch"] == "vitest --configLoader runner"

    vitest_packages = package["devDependencies"]
    vitest_specs = {vitest_packages[name] for name in ("vitest", "@vitest/coverage-v8")}
    assert len(vitest_specs) == 1


def test_plain_trivyignore_carries_no_unowned_cve_suppressions() -> None:
    """CVE suppressions need an owner and expiry in.trivyignore.yaml."""

    cve_entries = [
        line.strip()
        for line in _read_text(".trivyignore").splitlines()
        if line.strip().startswith("CVE-")
    ]

    assert cve_entries == []


def test_virtualenv_security_floor_is_dev_only_and_locked() -> None:
    """Keep patched launchers in tooling without adding a runtime dependency."""
    project = tomllib.loads(_read_text("pyproject.toml"))
    dev_requirements = [
        Requirement(item)
        for item in project["dependency-groups"]["dev"]
        if isinstance(item, str)
    ]
    virtualenv = [item for item in dev_requirements if item.name == "virtualenv"]
    assert len(virtualenv) == 1
    patched = Version("21.14.9")
    assert any(
        spec.operator == ">=" and Version(spec.version) >= patched
        for spec in virtualenv[0].specifier
    )
    runtime = [Requirement(item) for item in project["project"]["dependencies"]]
    assert all(item.name != "virtualenv" for item in runtime)

    lock = tomllib.loads(_read_text("uv.lock"))
    locked = [item for item in lock["package"] if item["name"] == "virtualenv"]
    assert len(locked) == 1
    assert Version(locked[0]["version"]) >= patched
    assert locked[0]["version"] in virtualenv[0].specifier


def test_developer_migration_target_uses_supported_postgres_validation() -> None:
    makefile = _read_text("Makefile")
    target = re.search(r"^alembic-check:([^\n]*)\n((?:\t[^\n]*\n)*)", makefile, re.M)
    assert target is not None
    assert target.group(1).strip() == "db-validate"
    assert "sqlite" not in target.group(2)
    assert "downgrade" not in target.group(2)


@pytest.mark.parametrize("relative_path", ("Makefile", "AGENTS.md"))
def test_developer_python_coverage_commands_include_all_source_roots(
    relative_path: str,
) -> None:
    source_roots = set(_read_contract()["source_roots"]["python"])
    commands = [
        line for line in _read_text(relative_path).splitlines() if "--cov=" in line
    ]
    assert commands
    for command in commands:
        measured_roots = set(re.findall(r"--cov=([^\s]+)", command))
        assert measured_roots == source_roots, command


def test_go_testing_guide_lists_every_owned_module() -> None:
    contract = _read_contract()
    roots = {
        root
        for component, paths in contract["source_roots"].items()
        if component.startswith("go-")
        for root in paths
    }
    guide = _read_text("TESTING.md")
    for root in roots:
        assert f"Push-Location {root}\n" in guide


def test_pyproject_has_no_pyright_tool_section() -> None:
    pyproject = tomllib.loads(_read_text("pyproject.toml"))
    assert "pyright" not in pyproject.get("tool", {})
