"""Contract tests for mixed-attempt frontend shard evidence selection."""

from __future__ import annotations

import json
import os
import runpy
import shutil
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, NoReturn

import pytest
import yaml

import scripts.quality.coverage_provenance as coverage_provenance
import scripts.quality.select_frontend_shard_artifacts as shard_selector
from scripts.quality.coverage_provenance import write_metadata
from scripts.quality.select_frontend_shard_artifacts import (
    COVERAGE_ARTIFACT_PREFIX,
    PRODUCER_JOB,
    REPORT_ARTIFACT_PREFIX,
    ShardSelection,
    ShardSelectionError,
    main,
    select_shard_artifacts,
)

SHA = "a" * 40
WORKFLOW_SHA = "b" * 40
REPOSITORY = "example/university-ecosystem"
RUN_ID = "50899293613"
EVENT = "pull_request"
WORKFLOW_REF = (
    "example/university-ecosystem/.github/workflows/ci.yml@refs/pull/1876/merge"
)
COVERAGE_CANDIDATES = "frontend/.coverage-shard-candidates"
REPORT_CANDIDATES = "frontend/.vitest-report-candidates"
COVERAGE_DESTINATION = "frontend/.coverage-shards"
REPORT_DESTINATION = "frontend/.vitest-reports"
COLLECTED_AT = "2026-12-21T10:00:00Z"
ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/reusable-frontend-tests.yml"
pytest_plugins = ("pytester",)

ReportRecord = tuple[str, str, str, str]


@pytest.fixture
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "workspace"
    (root / COVERAGE_CANDIDATES).mkdir(parents=True)
    (root / REPORT_CANDIDATES).mkdir(parents=True)
    monkeypatch.setattr(coverage_provenance, "_git_head", lambda _root: SHA)
    return root


def _coverage_name(shard: int, attempt: int) -> str:
    return f"{COVERAGE_ARTIFACT_PREFIX}{shard}-attempt-{attempt}"


def _report_name(shard: int, attempt: int) -> str:
    return f"{REPORT_ARTIFACT_PREFIX}{shard}-attempt-{attempt}"


def _payload(shard: int, attempt: int) -> bytes:
    return f'{{"shard": {shard}, "attempt": {attempt}}}\n'.encode()


def _canonical_report(name: str) -> ReportRecord:
    return (
        "frontend-shard",
        "istanbul-json",
        f"{COVERAGE_CANDIDATES}/{name}/coverage-final.json",
        f"{COVERAGE_DESTINATION}/{name}/coverage-final.json",
    )


def _write_sidecar(
    root: Path,
    directory: Path,
    *,
    attempt: int,
    name: str,
    reports: Sequence[ReportRecord],
    fields: Mapping[str, str] | None = None,
) -> None:
    values = {
        "repository": REPOSITORY,
        "run_id": RUN_ID,
        "event": EVENT,
        "workflow_ref": WORKFLOW_REF,
        "workflow_sha": WORKFLOW_SHA,
        "job": PRODUCER_JOB,
        "artifact": name,
        "run_attempt": str(attempt),
    }
    values.update(fields or {})
    forged_commit = values.pop("sha", None)
    output = directory / "coverage-provenance.json"
    write_metadata(
        repository_root=root,
        output_path=output,
        reports=list(reports),
        tool_versions={"node": "24.0.0", "vitest": "4.0.0"},
        expected_sha=SHA,
        identity_provider="github-actions",
        repository=values["repository"],
        workflow_ref=values["workflow_ref"],
        workflow_sha=values["workflow_sha"],
        run_id=values["run_id"],
        run_attempt=values["run_attempt"],
        event=values["event"],
        job=values["job"],
        artifact=values["artifact"],
        collected_at=COLLECTED_AT,
    )
    if forged_commit is not None:
        # The writer refuses a commit that is not the checked-out HEAD, so a
        # sidecar bound to another commit has to be forged after the fact.
        document = json.loads(output.read_text(encoding="utf-8"))
        document["commit_sha"] = forged_commit
        output.write_text(json.dumps(document, sort_keys=True), encoding="utf-8")


def _write_coverage(
    root: Path,
    shard: int,
    attempt: int,
    *,
    fields: Mapping[str, str] | None = None,
    reports: Sequence[ReportRecord] | None = None,
) -> Path:
    name = _coverage_name(shard, attempt)
    directory = root / COVERAGE_CANDIDATES / name
    directory.mkdir(parents=True)
    (directory / "coverage-final.json").write_bytes(_payload(shard, attempt))
    _write_sidecar(
        root,
        directory,
        attempt=attempt,
        name=name,
        reports=reports if reports is not None else [_canonical_report(name)],
        fields=fields,
    )
    return directory


def _write_report(root: Path, shard: int, attempt: int) -> Path:
    directory = root / REPORT_CANDIDATES / _report_name(shard, attempt)
    directory.mkdir(parents=True)
    (directory / "vitest-report.xml").write_text(
        f"<testsuites shard='{shard}' attempt='{attempt}'/>\n", encoding="utf-8"
    )
    return directory


def _write_shard(root: Path, shard: int, attempt: int) -> Path:
    _write_report(root, shard, attempt)
    return _write_coverage(root, shard, attempt)


def _write_attempts(root: Path, attempts: Mapping[int, tuple[int, ...]]) -> None:
    for shard, shard_attempts in attempts.items():
        for attempt in shard_attempts:
            _write_shard(root, shard, attempt)


def _select(
    root: Path,
    *,
    attempt: str = "2",
    repository_root: Path | None = None,
    expected_shards: int = 4,
    coverage_candidates: Path = Path(COVERAGE_CANDIDATES),
    report_candidates: Path = Path(REPORT_CANDIDATES),
    coverage_destination: Path = Path(COVERAGE_DESTINATION),
    report_destination: Path = Path(REPORT_DESTINATION),
) -> tuple[ShardSelection, ...]:
    return select_shard_artifacts(
        repository_root=repository_root or root,
        coverage_candidates=coverage_candidates,
        report_candidates=report_candidates,
        coverage_destination=coverage_destination,
        report_destination=report_destination,
        expected_shards=expected_shards,
        expected_sha=SHA,
        expected_repository=REPOSITORY,
        expected_run_id=RUN_ID,
        expected_run_attempt=attempt,
        expected_workflow_ref=WORKFLOW_REF,
        expected_workflow_sha=WORKFLOW_SHA,
        expected_event=EVENT,
    )


def _attempts(selections: Sequence[ShardSelection]) -> list[tuple[int, int]]:
    return [(selection.shard, selection.attempt) for selection in selections]


def _listing(root: Path, relative: str) -> list[str]:
    return sorted(path.name for path in (root / relative).iterdir())


def _tamper_same_length(path: Path) -> bytes:
    """Change report bytes without changing the size, so only the digest differs."""

    original = path.read_bytes()
    tampered = original.replace(b"attempt", b"ATTEMPT")
    assert tampered != original
    assert len(tampered) == len(original)
    path.write_bytes(tampered)
    return tampered


def _assert_clean(root: Path) -> None:
    assert not (root / COVERAGE_DESTINATION).exists()
    assert not (root / REPORT_DESTINATION).exists()


def test_all_shards_from_the_first_attempt(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})

    selections = _select(workspace, attempt="1")

    assert _attempts(selections) == [(1, 1), (2, 1), (3, 1), (4, 1)]
    assert _listing(workspace, COVERAGE_DESTINATION) == [
        _coverage_name(shard, 1) for shard in (1, 2, 3, 4)
    ]
    assert _listing(workspace, REPORT_DESTINATION) == [
        _report_name(shard, 1) for shard in (1, 2, 3, 4)
    ]
    copied = workspace / COVERAGE_DESTINATION / _coverage_name(3, 1)
    assert (copied / "coverage-final.json").read_bytes() == _payload(3, 1)
    assert sorted(path.name for path in copied.iterdir()) == [
        "coverage-final.json",
        "coverage-provenance.json",
    ]


def test_partial_rerun_uses_the_artifact_set_of_a_real_failed_shard(
    workspace: Path,
) -> None:
    # Shard 1 failed to upload in attempt 1, so only shards 2-4 have attempt-1
    # evidence; "Re-run failed jobs" then produced shard 1 in attempt 2.
    _write_attempts(workspace, {1: (2,), 2: (1,), 3: (1,), 4: (1,)})

    selections = _select(workspace, attempt="2")

    assert _attempts(selections) == [(1, 2), (2, 1), (3, 1), (4, 1)]
    assert [selection.coverage_artifact for selection in selections] == [
        _coverage_name(1, 2),
        _coverage_name(2, 1),
        _coverage_name(3, 1),
        _coverage_name(4, 1),
    ]
    assert [selection.report_artifact for selection in selections] == [
        _report_name(1, 2),
        _report_name(2, 1),
        _report_name(3, 1),
        _report_name(4, 1),
    ]
    assert _listing(workspace, REPORT_DESTINATION) == [
        _report_name(1, 2),
        _report_name(2, 1),
        _report_name(3, 1),
        _report_name(4, 1),
    ]
    shard_one = workspace / COVERAGE_DESTINATION / _coverage_name(1, 2)
    assert (shard_one / "coverage-final.json").read_bytes() == _payload(1, 2)


def test_newer_attempt_supersedes_an_older_passing_attempt(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1, 2), 2: (1,), 3: (1,), 4: (1,)})

    selections = _select(workspace, attempt="2")

    assert _attempts(selections) == [(1, 2), (2, 1), (3, 1), (4, 1)]
    assert _coverage_name(1, 1) not in _listing(workspace, COVERAGE_DESTINATION)
    assert _report_name(1, 1) not in _listing(workspace, REPORT_DESTINATION)


def test_full_rerun_uses_the_current_attempt_everywhere(workspace: Path) -> None:
    _write_attempts(workspace, {shard: (1, 2) for shard in (1, 2, 3, 4)})

    selections = _select(workspace, attempt="2")

    assert _attempts(selections) == [(1, 2), (2, 2), (3, 2), (4, 2)]
    assert _listing(workspace, COVERAGE_DESTINATION) == [
        _coverage_name(shard, 2) for shard in (1, 2, 3, 4)
    ]


def test_successive_partial_reruns_take_each_shards_latest_attempt(
    workspace: Path,
) -> None:
    _write_attempts(workspace, {1: (3,), 2: (1,), 3: (1, 3), 4: (2,)})

    selections = _select(workspace, attempt="3")

    assert _attempts(selections) == [(1, 3), (2, 1), (3, 3), (4, 2)]


def test_a_single_shard_matrix_is_supported(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1, 2)})

    selections = _select(workspace, attempt="2", expected_shards=1)

    assert _attempts(selections) == [(1, 2)]


def test_superseded_attempts_are_not_inspected_or_copied(workspace: Path) -> None:
    _write_attempts(workspace, {1: (2,), 3: (1,), 4: (1,)})
    _write_shard(workspace, 2, 2)
    superseded = workspace / COVERAGE_CANDIDATES / _coverage_name(2, 1)
    superseded.mkdir()
    (superseded / "unrelated.txt").write_text("partial upload\n", encoding="utf-8")

    selections = _select(workspace, attempt="2")

    assert _attempts(selections) == [(1, 2), (2, 2), (3, 1), (4, 1)]
    assert _coverage_name(2, 1) not in _listing(workspace, COVERAGE_DESTINATION)


def test_missing_shard_is_rejected_and_leaves_no_output(workspace: Path) -> None:
    _write_attempts(workspace, {1: (2,), 2: (1,), 3: (1,)})

    with pytest.raises(
        ShardSelectionError, match="missing coverage artifact for shard 4"
    ):
        _select(workspace)

    _assert_clean(workspace)


def test_missing_report_for_the_selected_attempt_is_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {2: (1,), 3: (1,), 4: (1,)})
    _write_coverage(workspace, 1, 2)
    _write_report(workspace, 1, 1)

    with pytest.raises(
        ShardSelectionError, match="missing Vitest report for shard 1 attempt 2"
    ):
        _select(workspace)

    _assert_clean(workspace)


def test_report_newer_than_coverage_means_the_newer_attempt_did_not_finish(
    workspace: Path,
) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 1, 2)

    with pytest.raises(ShardSelectionError, match="newer attempt did not finish"):
        _select(workspace)

    _assert_clean(workspace)


def test_artifact_name_claiming_a_future_attempt_is_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    _write_shard(workspace, 1, 3)

    with pytest.raises(ShardSelectionError, match="newer than the current run attempt"):
        _select(workspace, attempt="2")

    _assert_clean(workspace)


def test_report_name_claiming_a_future_attempt_is_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 2, 5)

    with pytest.raises(ShardSelectionError, match="newer than the current run attempt"):
        _select(workspace, attempt="2")


def test_provenance_claiming_a_future_attempt_is_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 1, 1)
    _write_coverage(workspace, 1, 1, fields={"run_attempt": "3"})

    with pytest.raises(ShardSelectionError, match=r"shard 1: .*run_attempt mismatch"):
        _select(workspace, attempt="2")

    _assert_clean(workspace)


def test_name_and_provenance_attempts_must_agree(workspace: Path) -> None:
    # A stale attempt-1 sidecar renamed into the attempt-2 slot is a conflict.
    _write_attempts(workspace, {2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 1, 2)
    _write_coverage(workspace, 1, 2, fields={"run_attempt": "1"})

    with pytest.raises(ShardSelectionError, match=r"shard 1: .*run_attempt mismatch"):
        _select(workspace, attempt="2")

    _assert_clean(workspace)


def test_an_invalid_newest_attempt_never_falls_back_to_an_older_one(
    workspace: Path,
) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    newest = _write_shard(workspace, 1, 2)
    _tamper_same_length(newest / "coverage-final.json")

    with pytest.raises(ShardSelectionError, match=r"shard 1: .*sha256 mismatch"):
        _select(workspace, attempt="2")

    _assert_clean(workspace)


@pytest.mark.parametrize(
    ("fields", "message"),
    [
        pytest.param({"sha": "c" * 40}, "commit_sha mismatch", id="other-commit"),
        pytest.param({"run_id": "50899293614"}, "run_id mismatch", id="other-run"),
        pytest.param(
            {"repository": "attacker/university-ecosystem"},
            "repository mismatch",
            id="other-repository",
        ),
        pytest.param({"event": "push"}, "event mismatch", id="other-event"),
        pytest.param(
            {"workflow_ref": "example/other/.github/workflows/ci.yml@refs/heads/x"},
            "workflow_ref mismatch",
            id="other-workflow-ref",
        ),
        pytest.param(
            {"workflow_sha": "d" * 40}, "workflow_sha mismatch", id="other-workflow-sha"
        ),
        pytest.param({"job": "unit-tests"}, "job mismatch", id="other-job"),
        pytest.param(
            {"artifact": _coverage_name(2, 1)},
            "artifact mismatch",
            id="other-artifact",
        ),
    ],
)
def test_provenance_bound_to_another_identity_is_rejected(
    workspace: Path, fields: dict[str, str], message: str
) -> None:
    _write_attempts(workspace, {2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 1, 2)
    _write_coverage(workspace, 1, 2, fields=fields)

    with pytest.raises(ShardSelectionError, match=rf"shard 1: .*{message}"):
        _select(workspace)

    _assert_clean(workspace)


def test_report_bytes_changed_after_provenance_is_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {1: (2,), 2: (1,), 3: (1,), 4: (1,)})
    tampered = workspace / COVERAGE_CANDIDATES / _coverage_name(3, 1)
    _tamper_same_length(tampered / "coverage-final.json")

    with pytest.raises(ShardSelectionError, match=r"shard 3: .*sha256 mismatch"):
        _select(workspace)

    _assert_clean(workspace)


def test_sidecar_that_is_not_json_is_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {1: (2,), 2: (1,), 3: (1,), 4: (1,)})
    sidecar = workspace / COVERAGE_CANDIDATES / _coverage_name(2, 1)
    (sidecar / "coverage-provenance.json").write_text("not json\n", encoding="utf-8")

    with pytest.raises(ShardSelectionError, match="shard 2"):
        _select(workspace)

    _assert_clean(workspace)


def test_sidecar_must_authenticate_the_shards_own_coverage_report(
    workspace: Path,
) -> None:
    # Shard 1's sidecar vouches for shard 2's report, whose bytes it copies, so
    # shard 1's own coverage-final.json would otherwise travel unauthenticated.
    _write_attempts(workspace, {2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 1, 2)
    directory = _write_coverage(
        workspace, 1, 2, reports=[_canonical_report(_coverage_name(2, 1))]
    )
    shard_two = workspace / COVERAGE_CANDIDATES / _coverage_name(2, 1)
    (directory / "coverage-final.json").write_bytes(
        (shard_two / "coverage-final.json").read_bytes()
    )

    with pytest.raises(
        ShardSelectionError, match=r"does not authenticate exactly coverage-final\.json"
    ):
        _select(workspace)

    _assert_clean(workspace)


@pytest.mark.parametrize(
    "report_index",
    [
        pytest.param(0, id="other-component"),
        pytest.param(1, id="other-format"),
    ],
)
def test_report_identity_is_part_of_the_contract(
    workspace: Path, report_index: int
) -> None:
    _write_attempts(workspace, {2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 1, 2)
    component, report_format, source, canonical = _canonical_report(
        _coverage_name(1, 2)
    )
    altered = (
        ("frontend", report_format, source, canonical)
        if report_index == 0
        else (component, "lcov", source, canonical)
    )
    _write_coverage(workspace, 1, 2, reports=[altered])

    with pytest.raises(ShardSelectionError, match="does not authenticate exactly"):
        _select(workspace)

    _assert_clean(workspace)


def test_extra_authenticated_report_is_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 1, 2)
    _write_coverage(
        workspace,
        1,
        2,
        reports=[
            _canonical_report(_coverage_name(1, 2)),
            _canonical_report(_coverage_name(2, 1)),
        ],
    )

    with pytest.raises(ShardSelectionError, match="does not authenticate exactly"):
        _select(workspace)

    _assert_clean(workspace)


def test_provenance_pointing_outside_the_shard_is_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {2: (1,), 3: (1,), 4: (1,)})
    _write_report(workspace, 1, 2)
    name = _coverage_name(1, 2)
    source = _canonical_report(name)[2]
    _write_coverage(
        workspace,
        1,
        2,
        reports=[
            (
                "frontend-shard",
                "istanbul-json",
                source,
                "frontend/.coverage-shards/missing/coverage-final.json",
            )
        ],
    )

    with pytest.raises(ShardSelectionError, match="shard 1"):
        _select(workspace)

    _assert_clean(workspace)


@pytest.mark.parametrize(
    "name",
    [
        pytest.param("notes.txt", id="stray-file"),
        pytest.param(f"{COVERAGE_ARTIFACT_PREFIX}5-attempt-1", id="unknown-shard"),
        pytest.param(f"{COVERAGE_ARTIFACT_PREFIX}0-attempt-1", id="shard-zero"),
        pytest.param(f"{COVERAGE_ARTIFACT_PREFIX}01-attempt-1", id="padded-shard"),
        pytest.param(f"{COVERAGE_ARTIFACT_PREFIX}1-attempt-0", id="attempt-zero"),
        pytest.param(f"{COVERAGE_ARTIFACT_PREFIX}1-attempt-01", id="padded-attempt"),
        pytest.param(f"{COVERAGE_ARTIFACT_PREFIX}1-attempt-1x", id="suffix-junk"),
        pytest.param(f"{COVERAGE_ARTIFACT_PREFIX}1-attempt-", id="no-attempt"),
        pytest.param("1-attempt-1", id="no-prefix"),
        pytest.param(
            f"other-{COVERAGE_ARTIFACT_PREFIX}1-attempt-1", id="foreign-prefix"
        ),
    ],
)
def test_unexpected_candidate_entries_are_rejected(workspace: Path, name: str) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    (workspace / COVERAGE_CANDIDATES / name).mkdir()

    with pytest.raises(ShardSelectionError, match="unexpected"):
        _select(workspace, attempt="1")

    _assert_clean(workspace)


def test_a_file_named_like_an_artifact_is_not_a_candidate(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    (workspace / REPORT_CANDIDATES / _report_name(2, 2)).write_text(
        "x", encoding="utf-8"
    )

    with pytest.raises(ShardSelectionError, match="must be a real directory"):
        _select(workspace)


def test_unexpected_report_entries_are_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    (workspace / REPORT_CANDIDATES / _coverage_name(1, 1)).mkdir()

    with pytest.raises(ShardSelectionError, match="report candidates contains"):
        _select(workspace, attempt="1")


def test_linked_candidate_entries_are_rejected(
    workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    original = shard_selector._is_link_or_junction
    linked = _coverage_name(2, 1)
    monkeypatch.setattr(
        shard_selector,
        "_is_link_or_junction",
        lambda path: path.name == linked or original(path),
    )

    with pytest.raises(ShardSelectionError, match="must be a real directory"):
        _select(workspace, attempt="1")


def test_linked_members_are_rejected(
    workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    original = shard_selector._is_link_or_junction
    monkeypatch.setattr(
        shard_selector,
        "_is_link_or_junction",
        lambda path: path.name == "coverage-final.json" or original(path),
    )

    with pytest.raises(ShardSelectionError, match="must be a regular file"):
        _select(workspace, attempt="1")


def test_junction_probe_is_used_when_the_platform_has_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = tmp_path / "plain"
    directory.mkdir()
    monkeypatch.setattr(os.path, "isjunction", lambda path: True, raising=False)
    assert shard_selector._is_link_or_junction(directory) is True
    monkeypatch.delattr(os.path, "isjunction", raising=False)
    assert shard_selector._is_link_or_junction(directory) is False


@pytest.mark.parametrize(
    "mutation",
    ["extra-file", "missing-sidecar", "missing-report", "empty-report", "subdirectory"],
)
def test_malformed_selected_artifact_contents_are_rejected(
    workspace: Path, mutation: str
) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    directory = workspace / COVERAGE_CANDIDATES / _coverage_name(2, 1)
    if mutation == "extra-file":
        (directory / "extra.json").write_text("{}\n", encoding="utf-8")
    elif mutation == "missing-sidecar":
        (directory / "coverage-provenance.json").unlink()
    elif mutation == "missing-report":
        (directory / "coverage-final.json").unlink()
    elif mutation == "empty-report":
        (directory / "coverage-final.json").write_bytes(b"")
    else:
        (directory / "nested").mkdir()

    with pytest.raises(ShardSelectionError, match="coverage artifact"):
        _select(workspace, attempt="1")

    _assert_clean(workspace)


def test_hard_linked_members_are_rejected(workspace: Path, tmp_path: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    directory = workspace / COVERAGE_CANDIDATES / _coverage_name(2, 1)
    os.link(directory / "coverage-final.json", tmp_path / "alias.json")

    with pytest.raises(ShardSelectionError, match="must not be a hard link"):
        _select(workspace, attempt="1")

    _assert_clean(workspace)


def test_malformed_selected_report_contents_are_rejected(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    directory = workspace / REPORT_CANDIDATES / _report_name(4, 1)
    (directory / "vitest-report.xml").unlink()
    (directory / "other.xml").write_text("<x/>\n", encoding="utf-8")

    with pytest.raises(ShardSelectionError, match=r"report artifact .*missing members"):
        _select(workspace, attempt="1")

    _assert_clean(workspace)


def test_existing_destination_is_refused_and_preserved(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    marker = workspace / COVERAGE_DESTINATION / "keep.txt"
    marker.parent.mkdir(parents=True)
    marker.write_text("owned by someone else\n", encoding="utf-8")

    with pytest.raises(ShardSelectionError, match="must not already exist"):
        _select(workspace, attempt="1")

    assert marker.read_text(encoding="utf-8") == "owned by someone else\n"
    assert not (workspace / REPORT_DESTINATION).exists()


def test_failed_verification_removes_everything_it_copied(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    directory = workspace / COVERAGE_CANDIDATES / _coverage_name(4, 1)
    tampered = _tamper_same_length(directory / "coverage-final.json")

    with pytest.raises(ShardSelectionError, match="shard 4"):
        _select(workspace, attempt="1")

    _assert_clean(workspace)
    assert (directory / "coverage-final.json").read_bytes() == tampered


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        pytest.param(
            {"coverage_destination": Path("../outside")},
            "must stay inside the repository root",
            id="destination-traversal",
        ),
        pytest.param(
            {"report_destination": Path(".git/reports")},
            "not a usable repository path",
            id="destination-in-git-directory",
        ),
        pytest.param(
            {"coverage_destination": Path(".")},
            "not a usable repository path",
            id="destination-is-root",
        ),
        pytest.param(
            {"report_destination": Path(COVERAGE_DESTINATION)},
            "destinations must be distinct",
            id="destinations-collide",
        ),
        pytest.param(
            {"coverage_candidates": Path("frontend/missing")},
            "is not a directory",
            id="candidates-missing",
        ),
        pytest.param(
            {"report_candidates": Path("../elsewhere")},
            "must stay inside the repository root",
            id="candidates-traversal",
        ),
    ],
)
def test_paths_are_confined_to_the_repository(
    workspace: Path, overrides: dict[str, Path], message: str
) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})

    with pytest.raises(ShardSelectionError, match=message):
        _select(workspace, attempt="1", **overrides)


def test_absolute_paths_inside_the_repository_are_accepted(workspace: Path) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})

    selections = _select(
        workspace,
        attempt="1",
        coverage_candidates=workspace / COVERAGE_CANDIDATES,
    )

    assert _attempts(selections) == [(1, 1), (2, 1), (3, 1), (4, 1)]


def test_linked_destination_ancestors_are_rejected(
    workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_attempts(workspace, {1: (1,), 2: (1,), 3: (1,), 4: (1,)})
    original = shard_selector._is_link_or_junction
    monkeypatch.setattr(
        shard_selector,
        "_is_link_or_junction",
        lambda path: path == workspace.resolve() / "frontend" or original(path),
    )

    with pytest.raises(ShardSelectionError, match="traverses a symlink or junction"):
        _select(workspace, attempt="1")


@pytest.mark.parametrize("expected_shards", [0, 65, True, -1])
def test_expected_shard_count_is_bounded(workspace: Path, expected_shards: int) -> None:
    with pytest.raises(ShardSelectionError, match="expected_shards must be"):
        _select(workspace, expected_shards=expected_shards)


@pytest.mark.parametrize("attempt", ["0", "01", "abc", "", "-1", "1.0"])
def test_run_attempt_must_be_a_canonical_positive_integer(
    workspace: Path, attempt: str
) -> None:
    with pytest.raises(ShardSelectionError, match="expected_run_attempt"):
        _select(workspace, attempt=attempt)


def test_repository_root_must_be_an_existing_directory(
    workspace: Path, tmp_path: Path
) -> None:
    with pytest.raises(ShardSelectionError, match="repository root is unavailable"):
        _select(workspace, repository_root=tmp_path / "missing")
    plain_file = tmp_path / "file.txt"
    plain_file.write_text("x", encoding="utf-8")
    with pytest.raises(ShardSelectionError, match="not a directory"):
        _select(workspace, repository_root=plain_file)


def _cli_arguments(root: Path, attempt: str) -> list[str]:
    return [
        "--repository-root",
        str(root),
        "--coverage-candidates",
        COVERAGE_CANDIDATES,
        "--report-candidates",
        REPORT_CANDIDATES,
        "--coverage-destination",
        COVERAGE_DESTINATION,
        "--report-destination",
        REPORT_DESTINATION,
        "--expected-shards",
        "4",
        "--expected-sha",
        SHA,
        "--expected-repository",
        REPOSITORY,
        "--expected-run-id",
        RUN_ID,
        "--expected-run-attempt",
        attempt,
        "--expected-workflow-ref",
        WORKFLOW_REF,
        "--expected-workflow-sha",
        WORKFLOW_SHA,
        "--expected-event",
        EVENT,
    ]


def test_cli_reports_the_selected_attempts(
    workspace: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _write_attempts(workspace, {1: (2,), 2: (1,), 3: (1,), 4: (1,)})

    assert main(_cli_arguments(workspace, "2")) == 0

    captured = capsys.readouterr()
    assert captured.err == ""
    summary = json.loads(captured.out)
    assert [(item["shard"], item["attempt"]) for item in summary["selections"]] == [
        (1, 2),
        (2, 1),
        (3, 1),
        (4, 1),
    ]
    assert summary["selections"][0] == {
        "shard": 1,
        "attempt": 2,
        "coverage_artifact": _coverage_name(1, 2),
        "report_artifact": _report_name(1, 2),
    }


def test_cli_fails_closed_with_a_diagnostic(
    workspace: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _write_attempts(workspace, {1: (2,), 2: (1,), 3: (1,)})

    assert main(_cli_arguments(workspace, "2")) == 1

    captured = capsys.readouterr()
    assert captured.out == ""
    assert "error: missing coverage artifact for shard 4" in captured.err
    _assert_clean(workspace)


def test_cli_reports_operating_system_failures(
    workspace: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(**_arguments: object) -> NoReturn:
        raise PermissionError("denied")

    monkeypatch.setattr(shard_selector, "select_shard_artifacts", fail)

    assert main(_cli_arguments(workspace, "1")) == 1
    assert "error: denied" in capsys.readouterr().err


def test_symlinks_are_recognised_on_every_platform(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Path, "is_symlink", lambda _path: True)

    assert shard_selector._is_link_or_junction(tmp_path) is True


def test_direct_script_invocation_stays_usable(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    script = str(shard_selector.__file__)
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(sys, "argv", [script, "--help"])

    with pytest.raises(SystemExit) as raised:
        runpy.run_path(script, run_name="__main__")

    assert raised.value.code == 0
    assert "--expected-run-attempt" in capsys.readouterr().out
    assert str(ROOT) == sys.path[0]


def _jobs() -> dict[str, Any]:
    return yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"]


def _aggregate_step(name: str) -> dict[str, Any]:
    matches = [s for s in _jobs()["unit-tests"]["steps"] if s.get("name") == name]
    assert len(matches) == 1, name
    return matches[0]


def test_workflow_downloads_every_attempt_of_the_current_run_only() -> None:
    for name, pattern, destination in (
        (
            "Download frontend coverage shards",
            f"{COVERAGE_ARTIFACT_PREFIX}*",
            ".coverage-shard-candidates",
        ),
        (
            "Download Vitest shard reports",
            f"{REPORT_ARTIFACT_PREFIX}*",
            ".vitest-report-candidates",
        ),
    ):
        step = _aggregate_step(name)
        assert step["uses"].startswith("actions/download-artifact@")
        # No run-id, repository or token input: only the current run is visible,
        # and a corrupted archive fails the job.
        assert step["with"] == {
            "pattern": pattern,
            "path": "${{ inputs.working-directory }}/" + destination,
            "merge-multiple": False,
            "digest-mismatch": "error",
        }


def test_workflow_selects_between_the_downloads_and_the_merge() -> None:
    job = _jobs()["unit-tests"]
    names = [step.get("name", "") for step in job["steps"]]
    order = [
        "Fail if a test shard failed",
        "Clean merged frontend coverage outputs",
        "Download frontend coverage shards",
        "Download Vitest shard reports",
        "Verify frontend shard provenance",
        "Merge frontend coverage shards",
        "Upload Vitest report",
    ]
    assert [name for name in names if name in order] == order
    guard = _aggregate_step("Fail if a test shard failed")
    assert guard["if"] == "${{ needs.unit-tests-shard.result != 'success' }}"
    assert "exit 1" in guard["run"]
    cleanup = _aggregate_step("Clean merged frontend coverage outputs")["run"]
    for root in (
        ".coverage-shard-candidates",
        ".vitest-report-candidates",
        ".coverage-shards",
        ".vitest-reports",
        "coverage",
    ):
        assert f"rm -rf -- frontend/{root}\n" in cleanup
    # The aggregate stays on the read-only default token scope.
    assert job["permissions"] == {"contents": "read"}


def test_workflow_identities_match_the_selector_contract() -> None:
    jobs = _jobs()
    shard_job = jobs[PRODUCER_JOB]
    shards = shard_job["strategy"]["matrix"]["shard"]
    assert shards == [1, 2, 3, 4]
    run = _aggregate_step("Verify frontend shard provenance")["run"]
    assert f"--expected-shards {len(shards)} " in run
    merge = _aggregate_step("Merge frontend coverage shards")["run"]
    assert f"--expected-shards={len(shards)}" in merge

    uploads = {
        step["with"]["name"]
        for step in shard_job["steps"]
        if step.get("uses", "").startswith("actions/upload-artifact@")
    }
    suffix = "${{ matrix.shard }}-attempt-${{ github.run_attempt }}"
    assert uploads == {
        COVERAGE_ARTIFACT_PREFIX + suffix,
        REPORT_ARTIFACT_PREFIX + suffix,
    }
    writer = next(
        step["run"]
        for step in shard_job["steps"]
        if step.get("name") == "Write frontend shard provenance"
    )
    assert f"{COVERAGE_DESTINATION}/$ARTIFACT_NAME/coverage-final.json" in writer


def _bash() -> str:
    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    if os.name == "nt" and git_bash.is_file():
        return str(git_bash)
    found = shutil.which("bash")
    assert found, "Bash is required for the workflow execution contract"
    return found


def _git_workspace(pytester: pytest.Pytester) -> str:
    """Turn the pytester directory into a throwaway repository with one commit."""

    git = shutil.which("git")
    assert git, "git is required for the workflow execution contract"
    identity = ["-c", "user.name=ci", "-c", "user.email=ci@example.invalid"]
    for arguments in (
        ["init", "-q"],
        [*identity, "commit", "--allow-empty", "-qm", "source"],
        ["rev-parse", "HEAD"],
    ):
        result = pytester.run(git, *arguments, timeout=30)
        assert result.ret == 0, result.stderr.lines
    return result.stdout.lines[-1].strip()


@pytest.mark.parametrize(
    ("attempts", "succeeds"),
    [
        # Run 50899293613: shard 1 failed in attempt 1 and only it was rerun.
        pytest.param({1: (2,), 2: (1,), 3: (1,), 4: (1,)}, True, id="partial-rerun"),
        pytest.param({1: (2,), 2: (1,), 3: (1,)}, False, id="missing-shard"),
    ],
)
def test_workflow_step_accepts_a_partial_rerun(
    pytester: pytest.Pytester,
    monkeypatch: pytest.MonkeyPatch,
    attempts: dict[int, tuple[int, ...]],
    succeeds: bool,
) -> None:
    root = pytester.path
    (root / COVERAGE_CANDIDATES).mkdir(parents=True)
    (root / REPORT_CANDIDATES).mkdir(parents=True)
    head = _git_workspace(pytester)
    monkeypatch.setattr(sys.modules[__name__], "SHA", head)
    _write_attempts(root, attempts)

    step = _aggregate_step("Verify frontend shard provenance")
    assert step["shell"] == "bash"
    assert step["working-directory"] == "${{ github.workspace }}"
    github = {
        "sha": head,
        "repository": REPOSITORY,
        "workflow_ref": WORKFLOW_REF,
        "workflow_sha": WORKFLOW_SHA,
        "run_id": RUN_ID,
        "run_attempt": "2",
        "event_name": EVENT,
    }
    for key, expression in step["env"].items():
        assert expression.startswith("${{ github.") and expression.endswith(" }}")
        monkeypatch.setenv(key, github[expression[len("${{ github.") : -len(" }}")]])
    shim = root / "bin" / "python3"
    shim.parent.mkdir()
    shim.write_text(
        '#!/usr/bin/env bash\nexec "$REAL_PYTHON" "$@"\n',
        encoding="utf-8",
        newline="\n",
    )
    shim.chmod(0o755)
    monkeypatch.setenv("FAKE_BIN", shim.parent.as_posix())
    monkeypatch.setenv("REAL_PYTHON", Path(sys.executable).as_posix())
    monkeypatch.setenv("GITHUB_WORKSPACE", root.as_posix())
    monkeypatch.setenv("PYTHONPATH", str(ROOT))
    monkeypatch.delenv("BASH_ENV", raising=False)
    # Git Bash needs the POSIX form of the shim directory on PATH.
    prefix = 'PATH="$(cd "$FAKE_BIN" && pwd):$PATH"\n'

    result = pytester.run(
        _bash(),
        "--noprofile",
        "--norc",
        "-e",
        "-o",
        "pipefail",
        "-c",
        prefix + step["run"],
        timeout=60,
    )

    if not succeeds:
        assert result.ret == 1
        result.stderr.fnmatch_lines(["*missing coverage artifact for shard 4"])
        _assert_clean(root)
        return
    assert result.ret == 0, result.stderr.lines
    selected = [(1, 2), (2, 1), (3, 1), (4, 1)]
    summary = json.loads(result.stdout.lines[-1])
    assert [(i["shard"], i["attempt"]) for i in summary["selections"]] == selected
    assert _listing(root, COVERAGE_DESTINATION) == [
        _coverage_name(shard, attempt) for shard, attempt in selected
    ]
    assert _listing(root, REPORT_DESTINATION) == [
        _report_name(shard, attempt) for shard, attempt in selected
    ]
