"""The coverage ratchet compares a run with the last certified main run (ADR-047 Q3)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from scripts.quality import coverage_ratchet as ratchet
from tests.quality_normalizer_v2_testkit import (
    CANONICAL_REPORT_ARGUMENTS,
    TOOL_VERSION_ARGUMENTS,
    write_all_strict_synthetic_contract,
    write_complete_evidence,
)

ROOT = Path(__file__).resolve().parents[1]

HEAD = "a" * 40
MAIN = "b" * 40
MAIN_REF = "owner/repo/.github/workflows/ci.yml@refs/heads/main"


def _metric(value: tuple[int, int] | None) -> dict[str, Any]:
    if value is None:
        return {"status": "unsupported", "covered": None, "total": None}
    return {"status": "native", "covered": value[0], "total": value[1]}


def _manifest(
    commit_sha: str,
    components: dict[str, tuple[int, int] | None],
    **provenance: str,
) -> dict[str, Any]:
    """Build a passing manifest whose every metric of a component has one value."""
    return {
        "schema_version": 3,
        "commit_sha": commit_sha,
        "validation": {"valid": True},
        "missing_reports": [],
        "tier0": {"status": "ready"},
        "provenance": {
            "mode": "github-actions",
            "workflow_event": "push",
            "workflow_ref": MAIN_REF,
            "workflow_repository": "owner/repo",
        }
        | provenance,
        "components": {
            name: {"metrics": {metric: _metric(value) for metric in ratchet.METRICS}}
            for name, value in components.items()
        },
    }


def _violations(
    current: tuple[int, int] | None, main: tuple[int, int] | None
) -> list[str]:
    return ratchet.ratchet_violations(
        _manifest(HEAD, {"python": current}), _manifest(MAIN, {"python": main})
    )


@pytest.mark.parametrize(
    ("current", "main"),
    [
        # The floor is the main value rounded down to one decimal: 99.99 -> 99.9.
        ((9990, 10000), (9999, 10000)),
        ((10000, 10000), (9999, 10000)),
        ((999, 1000), (999, 1000)),
        ((10, 10), None),
        (None, None),
        ((0, 0), (0, 0)),
    ],
)
def test_a_value_at_or_above_the_floor_passes(
    current: tuple[int, int] | None, main: tuple[int, int] | None
) -> None:
    assert _violations(current, main) == []


@pytest.mark.parametrize(
    ("current", "main", "reason"),
    [
        ((9989, 10000), (9999, 10000), "below the main floor of 99.9 %"),
        ((899, 1000), (9, 10), "below the main floor of 90.0 %"),
        ((9, 10), None, "so its floor stays 100 %"),
        ((9, 10), (0, 0), "so its floor stays 100 %"),
        (None, (9, 10), "main measures it, this run does not"),
        ((0, 0), (9, 10), "main measures it, this run does not"),
    ],
)
def test_a_value_below_the_floor_is_reported_for_every_metric(
    current: tuple[int, int] | None, main: tuple[int, int] | None, reason: str
) -> None:
    violations = _violations(current, main)

    assert len(violations) == len(ratchet.METRICS)
    assert all(reason in violation for violation in violations)


def test_a_component_that_disappears_is_reported() -> None:
    violations = ratchet.ratchet_violations(
        _manifest(HEAD, {"python": (1, 1)}),
        _manifest(MAIN, {"python": (1, 1), "frontend": (1, 1)}),
    )

    assert violations == [
        f"frontend {metric}: main measures it, this run does not"
        for metric in ratchet.METRICS
    ]


def _run(
    tmp_path: Path,
    current: dict[str, Any] | str | None,
    baseline: dict[str, Any] | str | None,
    *,
    head: str = HEAD,
    main: str = MAIN,
) -> int:
    paths = {}
    for name, document in (("current", current), ("baseline", baseline)):
        paths[name] = tmp_path / f"{name}.json"
        if document is not None:
            text = document if isinstance(document, str) else json.dumps(document)
            paths[name].write_text(text, encoding="utf-8", newline="\r\n")
    return ratchet.main(
        [
            f"--current={paths['current']}",
            f"--baseline={paths['baseline']}",
            f"--expected-commit-sha={head}",
            f"--expected-baseline-sha={main}",
        ]
    )


def test_the_command_passes_and_fails_on_the_floor(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    baseline = _manifest(MAIN, {"python": (9, 10)})

    assert _run(tmp_path, _manifest(HEAD, {"python": (9, 10)}), baseline) == 0
    assert _run(tmp_path, _manifest(HEAD, {"python": (8, 10)}), baseline) == 1
    assert "python lines: 8/10 is below the main floor" in capsys.readouterr().out


@pytest.mark.parametrize(
    "change",
    [
        {"commit_sha": "c" * 40},
        {"schema_version": 2},
        {"validation": {"valid": False}},
        {"missing_reports": [{"component": "python"}]},
        {"tier0": {"status": "failed"}},
        {"components": {}},
        {"components": {"python": {"metrics": {}}}},
        {"provenance": None},
    ],
)
@pytest.mark.parametrize("broken", ["current", "baseline"])
def test_an_unusable_manifest_fails_closed(
    tmp_path: Path, broken: str, change: dict[str, Any]
) -> None:
    documents = {
        "current": _manifest(HEAD, {"python": (1, 1)}),
        "baseline": _manifest(MAIN, {"python": (1, 1)}),
    }
    documents[broken] |= change

    assert _run(tmp_path, documents["current"], documents["baseline"]) == 2


@pytest.mark.parametrize("content", [None, "", "{", "[]"])
def test_a_missing_or_unreadable_manifest_fails_closed(
    tmp_path: Path, content: str | None
) -> None:
    good = _manifest(HEAD, {"python": (1, 1)})

    assert _run(tmp_path, content, _manifest(MAIN, {"python": (1, 1)})) == 2
    (tmp_path / "current.json").unlink(missing_ok=True)
    (tmp_path / "baseline.json").unlink(missing_ok=True)
    assert _run(tmp_path, good, content) == 2


@pytest.mark.parametrize("sha", ["", "HEAD", "A" * 40, "a" * 39])
def test_only_a_full_commit_sha_is_accepted(tmp_path: Path, sha: str) -> None:
    current = _manifest(sha, {"python": (1, 1)})

    assert _run(tmp_path, current, _manifest(MAIN, {"python": (1, 1)}), head=sha) == 2


@pytest.mark.parametrize(
    "provenance",
    [
        {"mode": "local"},
        {"workflow_event": "pull_request"},
        {"workflow_ref": "owner/repo/.github/workflows/ci.yml@refs/heads/dev"},
        {"workflow_ref": "owner/repo/.github/workflows/other.yml@refs/heads/main"},
        {"workflow_repository": "fork/repo"},
    ],
)
def test_a_baseline_that_is_not_a_main_push_run_is_refused(
    tmp_path: Path, provenance: dict[str, str]
) -> None:
    current = _manifest(HEAD, {"python": (1, 1)})
    baseline = _manifest(MAIN, {"python": (1, 1)}, **provenance)

    assert _run(tmp_path, current, baseline) == 2


def test_the_manifest_of_the_real_normalizer_is_accepted(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.syspath_prepend(str(ROOT / "scripts" / "quality"))
    import normalize_coverage_reports as normalizer

    repository = tmp_path.resolve()
    # main() points the shared normalizer module at the repository it measures.
    for name in (
        "COVERAGE_SCOPE_ROOTS",
        "FRONTEND_COVERAGE_EXCLUDE",
        "FRONTEND_COVERAGE_INCLUDE",
        "SOURCE_ROOTS",
    ):
        monkeypatch.setattr(normalizer, name, getattr(normalizer, name))
    monkeypatch.setattr(normalizer, "REPOSITORY_ROOT", repository)
    quality = repository / "quality"
    quality.mkdir()
    write_all_strict_synthetic_contract(
        ROOT / "quality/quality-contract.json", quality / "quality-contract.json"
    )
    for name in (
        "coverage-manifest.schema.json",
        "coverage-source-policy.json",
        "ownership-mapping.json",
    ):
        (quality / name).write_bytes((ROOT / "quality" / name).read_bytes())
    write_complete_evidence(repository)
    for arguments in (
        ["init", "-q"],
        ["config", "user.email", "test@example.invalid"],
        ["config", "user.name", "test"],
        ["config", "commit.gpgsign", "false"],
        ["add", "-A"],
        ["commit", "-q", "-m", "evidence"],
    ):
        normalizer._git_output(arguments, "prepare the repository")
    head = normalizer._current_git_head()
    manifest = repository / "artifacts/coverage/quality-manifest.json"

    normalized = normalizer.main(
        [
            f"--repository-root={repository}",
            f"--contract={quality / 'quality-contract.json'}",
            f"--commit-sha={head}",
            f"--source-head-sha={head}",
            f"--base-sha={head}",
            "--base-ref=main",
            "--generated-at=2026-08-25T12:00:00Z",
            f"--output={manifest}",
            "--provenance-mode=github-actions",
            "--workflow-run-id=1",
            "--workflow-run-attempt=1",
            "--workflow-event=push",
            "--workflow-repository=owner/repo",
            f"--workflow-ref={MAIN_REF}",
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
                f"--expected-commit-sha={head}",
                f"--expected-baseline-sha={head}",
            ]
        )
        == 0
    )
