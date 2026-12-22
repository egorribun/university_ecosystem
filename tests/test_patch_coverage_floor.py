"""Changed lines outside Tier 0 need 90 % coverage (ADR-047 Q3)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest

from scripts.quality import coverage_ratchet as ratchet
from scripts.quality import patch_coverage_floor as floor
from tests.quality_normalizer_v2_testkit import (
    CANONICAL_REPORT_ARGUMENTS,
    TOOL_VERSION_ARGUMENTS,
    write_all_strict_synthetic_contract,
    write_complete_evidence,
)

ROOT = Path(__file__).resolve().parents[1]

PYTHON_REPORT = "artifacts/coverage/python/coverage.json"
LCOV_REPORT = "frontend/coverage/lcov.info"
GO_REPORT = "artifacts/coverage/go/gateway/coverage.out"
GO_SOURCE = "github.com/university-ecosystem/gateway/main.go"


class Repository:
    """A two-commit repository with the line reports and manifest of its head."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.reports: list[dict[str, str]] = []
        self.git("init", "-q")
        self.git("config", "user.email", "test@example.invalid")
        self.git("config", "user.name", "test")
        self.git("config", "core.autocrlf", "false")
        self.git("config", "commit.gpgsign", "false")
        self.write(
            "quality/coverage-source-policy.json",
            json.dumps(
                {
                    "frontend": {
                        "include": ["src/**/*.{ts,tsx}"],
                        "exclude": ["src/**/*.test.{ts,tsx}"],
                    }
                }
            ),
        )
        self.write(
            "quality/ownership-mapping.json",
            json.dumps({"tier0_rules": ["**/auth/**"]}),
        )
        self.base = ""
        self.head = ""

    def git(self, *arguments: str) -> str:
        """Run git in this repository, which the fixture makes the measured one."""
        output = floor.normalizer._git_output(arguments, "prepare the repository")
        return output.decode().strip()

    def write(self, path: str, content: str) -> None:
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content.encode())

    def commit(self) -> str:
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", "change")
        return self.git("rev-parse", "HEAD")

    def report(self, component: str, report_format: str, path: str, text: str) -> None:
        self.write(path, text)
        self.reports.append(
            {
                "component": component,
                "format": report_format,
                "path": path,
                "sha256": hashlib.sha256(text.encode()).hexdigest(),
            }
        )

    def python_report(self, files: dict[str, tuple[list[int], list[int]]]) -> None:
        document = {
            "files": {
                path: {"executed_lines": executed, "missing_lines": missing}
                for path, (executed, missing) in files.items()
            }
        }
        self.report("python", "coverage-py-json", PYTHON_REPORT, json.dumps(document))

    def run(self, **overrides: Any) -> int:
        manifest = {
            "schema_version": 3,
            "commit_sha": self.head,
            "base_sha": self.base,
            "validation": {"valid": True},
            "missing_reports": [],
            "tier0": {"status": "ready"},
            "components": {"python": {}},
            "coverage_scope": {
                name: list(roots)
                for name, roots in floor.normalizer.COVERAGE_SCOPE_ROOTS.items()
            },
            "reports": self.reports,
        } | overrides.pop("manifest", {})
        self.write("artifacts/manifest.json", json.dumps(manifest))
        arguments = {"expected-commit-sha": self.head, "base-sha": self.base}
        arguments |= overrides
        return floor.main(
            [f"--manifest={self.root / 'artifacts/manifest.json'}"]
            + [f"--{name}={value}" for name, value in arguments.items()]
        )


@pytest.fixture
def repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Repository:
    # main() points the shared normalizer module at the repository it measures.
    for name in (
        "COVERAGE_SCOPE_ROOTS",
        "FRONTEND_COVERAGE_EXCLUDE",
        "FRONTEND_COVERAGE_INCLUDE",
        "SOURCE_ROOTS",
    ):
        monkeypatch.setattr(floor.normalizer, name, getattr(floor.normalizer, name))
    monkeypatch.setattr(floor.normalizer, "REPOSITORY_ROOT", tmp_path.resolve())
    return Repository(tmp_path.resolve())


def _lines(count: int, prefix: str = "value") -> str:
    return "".join(f"{prefix}_{number} = {number}\n" for number in range(1, count + 1))


def _python_change(repo: Repository, path: str = "app/service.py") -> None:
    """Add ten lines to one Python module."""
    repo.write(path, "base = 0\n")
    repo.base = repo.commit()
    repo.write(path, "base = 0\n" + _lines(10))
    repo.head = repo.commit()


@pytest.mark.parametrize(("covered", "status"), [(10, 0), (9, 0), (8, 1)])
def test_the_floor_is_ninety_percent_of_the_changed_lines(
    repo: Repository,
    capsys: pytest.CaptureFixture[str],
    covered: int,
    status: int,
) -> None:
    _python_change(repo)
    changed = list(range(2, 12))
    # Line 1 is unchanged, so its missing coverage does not count.
    repo.python_report({"app/service.py": (changed[:covered], [1, *changed[covered:]])})

    assert repo.run() == status
    output = capsys.readouterr().out
    assert f"python {covered}/10 changed lines" in output
    assert output.count("not covered: app/service.py:") == 10 - covered


def test_every_component_has_its_own_floor(
    repo: Repository, capsys: pytest.CaptureFixture[str]
) -> None:
    repo.write("frontend/src/pages/[id].ts", "const a = 1\r\nconst b = 0\r\n")
    repo.base = repo.commit()
    repo.write("app/service.py", _lines(20))
    # CRLF sources and reports, and Windows separators in report paths.
    repo.write("frontend/src/pages/[id].ts", "const a = 1\r\nconst b = 2\r\n")
    repo.write("frontend/src/pages/i.ts", "const other = 1\r\n")
    repo.write("services/gateway/main.go", "package main\nfunc main() {\n}\n")
    repo.head = repo.commit()
    repo.python_report({"app\\service.py": (list(range(1, 21)), [])})
    repo.report(
        "frontend",
        "lcov",
        LCOV_REPORT,
        "SF:src\\pages\\[id].ts\r\nDA:1,1\r\nDA:2,0\r\nend_of_record\r\n"
        "SF:src/pages/i.ts\r\nDA:1,1\r\nend_of_record\r\n",
    )
    repo.report(
        "go-gateway",
        "go-coverprofile",
        GO_REPORT,
        f"mode: set\r\n{GO_SOURCE}:2.13,3.2 1 1\r\n",
    )

    assert repo.run() == 1
    output = capsys.readouterr().out
    assert "python 20/20 changed lines" in output
    assert "go-gateway 2/2 changed lines" in output
    # "[id].ts" read as a pattern would also take the new line 1 of i.ts.
    assert "frontend 1/2 changed lines, below 90 %" in output
    assert "not covered: frontend/src/pages/[id].ts:2" in output


def test_tier0_tests_and_other_files_are_not_counted(
    repo: Repository, capsys: pytest.CaptureFixture[str]
) -> None:
    repo.base = repo.commit()
    repo.write("app/auth/login.py", _lines(3))
    repo.write("frontend/src/view.test.ts", "const a = 1\n")
    repo.write("docs/notes.md", "text\n")
    repo.head = repo.commit()

    assert repo.run() == 0
    assert "no changed executable lines" in capsys.readouterr().out


def test_renames_and_deletions_count_only_new_lines(
    repo: Repository, capsys: pytest.CaptureFixture[str]
) -> None:
    repo.write("app/moved.py", _lines(10, "moved"))
    repo.write("app/edited.py", _lines(10, "edited"))
    repo.write("app/removed.py", _lines(10, "removed"))
    repo.base = repo.commit()
    repo.git("mv", "app/moved.py", "app/moved_to.py")
    repo.git("mv", "app/edited.py", "app/edited_to.py")
    repo.write("app/edited_to.py", _lines(10, "edited") + "added = 1\n")
    repo.git("rm", "-q", "app/removed.py")
    repo.head = repo.commit()
    repo.python_report({"app/edited_to.py": (list(range(1, 11)), [11])})

    assert repo.run() == 1
    assert "python 0/1 changed lines" in capsys.readouterr().out


def test_a_changed_source_absent_from_its_report_fails_closed(
    repo: Repository, capsys: pytest.CaptureFixture[str]
) -> None:
    _python_change(repo)
    repo.python_report({"app/other.py": ([1], [])})

    assert repo.run() == 2
    assert "missing from the python report" in capsys.readouterr().err


@pytest.mark.parametrize(
    "damage", ["no report", "absent", "empty", "altered", "not JSON"]
)
def test_an_unusable_report_fails_closed(repo: Repository, damage: str) -> None:
    _python_change(repo)
    if damage == "not JSON":
        repo.report("python", "coverage-py-json", PYTHON_REPORT, "{")
    elif damage != "no report":
        repo.python_report({"app/service.py": (list(range(1, 12)), [])})
    if damage == "absent":
        (repo.root / PYTHON_REPORT).unlink()
    elif damage == "empty":
        (repo.root / PYTHON_REPORT).write_bytes(b"")
    elif damage == "altered":
        (repo.root / PYTHON_REPORT).write_bytes(b'{"files": {}}')

    assert repo.run() == 2


@pytest.mark.parametrize(
    "overrides",
    [
        {"expected-commit-sha": "c" * 40},
        {"base-sha": "c" * 40},
        # A consistent but unknown base commit cannot be compared.
        {"base-sha": "c" * 40, "manifest": {"base_sha": "c" * 40}},
        {"manifest": {"commit_sha": "c" * 40}},
        {"manifest": {"validation": {"valid": False}}},
        {"manifest": {"coverage_scope": {}}},
    ],
)
def test_wrong_identity_or_manifest_fails_closed(
    repo: Repository, overrides: dict[str, Any]
) -> None:
    _python_change(repo)
    repo.python_report({"app/service.py": (list(range(1, 12)), [])})
    assert repo.run() == 0

    assert repo.run(**overrides) == 2


def test_a_checkout_at_another_commit_fails_closed(repo: Repository) -> None:
    _python_change(repo)
    repo.python_report({"app/service.py": (list(range(1, 12)), [])})
    repo.git("checkout", "-q", repo.base)

    assert repo.run() == 2


def test_the_manifest_of_the_real_normalizer_is_accepted(
    repo: Repository, capsys: pytest.CaptureFixture[str]
) -> None:
    quality = repo.root / "quality"
    write_all_strict_synthetic_contract(
        ROOT / "quality/quality-contract.json", quality / "quality-contract.json"
    )
    for name in (
        "coverage-manifest.schema.json",
        "coverage-source-policy.json",
        "ownership-mapping.json",
    ):
        (quality / name).write_bytes((ROOT / "quality" / name).read_bytes())
    repo.base = repo.commit()
    write_complete_evidence(repo.root)
    repo.head = repo.commit()
    manifest = repo.root / "artifacts/coverage/quality-manifest.json"
    normalized = floor.normalizer.main(
        [
            f"--repository-root={repo.root}",
            f"--contract={quality / 'quality-contract.json'}",
            f"--commit-sha={repo.head}",
            f"--source-head-sha={repo.head}",
            f"--base-sha={repo.base}",
            "--base-ref=main",
            "--generated-at=2026-08-25T12:00:00Z",
            f"--output={manifest}",
            "--provenance-mode=github-actions",
            "--workflow-run-id=1",
            "--workflow-run-attempt=1",
            "--workflow-event=push",
            "--workflow-repository=owner/repo",
            "--workflow-ref=owner/repo/.github/workflows/ci.yml@refs/heads/main",
            "--workflow-job=coverage-policy-gate",
            *TOOL_VERSION_ARGUMENTS,
            *CANONICAL_REPORT_ARGUMENTS,
        ]
    )
    assert normalized == 0, capsys.readouterr()

    assert (
        ratchet.main(
            [
                f"--current={manifest}",
                f"--baseline={manifest}",
                f"--expected-commit-sha={repo.head}",
                f"--expected-baseline-sha={repo.head}",
            ]
        )
        == 0
    )
    assert (
        floor.main(
            [
                f"--manifest={manifest}",
                f"--expected-commit-sha={repo.head}",
                f"--base-sha={repo.base}",
            ]
        )
        == 0
    )
    # The repository's Tier 0 rules cover the Node action, SpiceDB and Rust.
    assert [
        line
        for line in capsys.readouterr().out.splitlines()
        if line.startswith("patch coverage:")
    ] == [
        "patch coverage: frontend 1/1 changed lines",
        "patch coverage: go-file-processor 1/1 changed lines",
        "patch coverage: go-gateway 1/1 changed lines",
        "patch coverage: go-shared 1/1 changed lines",
        "patch coverage: go-ws-hub 1/1 changed lines",
        "patch coverage: python 1/1 changed lines",
    ]
