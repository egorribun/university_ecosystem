"""Contract tests for mixed-attempt mutmut shard evidence selection."""

from __future__ import annotations

import dataclasses
import hashlib
import json
import os
import re
import runpy
import shutil
import sys
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import yaml

import scripts.quality.coverage_provenance as coverage_provenance
import scripts.quality.mutation_equivalents as mutation_equivalents
import scripts.quality.select_mutation_shard_artifacts as selector
from scripts import check_mutation_score, merge_mutmut_cicd_stats
from scripts.quality import mutation_regression
from scripts.quality.select_frontend_shard_artifacts import ShardSelectionError

SHA = "a" * 40
WORKFLOW_SHA = "b" * 40
REPOSITORY = "example/university-ecosystem"
RUN_ID = "50899293613"
EVENT = "workflow_dispatch"
WORKFLOW_REF = (
    "example/university-ecosystem/.github/workflows/"
    "manual-mutation-evidence.yml@refs/heads/main"
)
NAMESPACE = "manual-full"
ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / ".github/workflows/reusable-full-backend-mutation.yml"
MANUAL = ROOT / ".github/workflows/manual-mutation-evidence.yml"
NS_EXPRESSION = (
    "${{ needs.verify-full-mutation-provenance.outputs.artifact_namespace }}"
)
RUN_EXPRESSION = "${{ github.run_id }}"
ATTEMPT_EXPRESSION = "${{ github.run_attempt }}"
pytest_plugins = ("pytester",)


@pytest.fixture
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "workspace"
    root.mkdir()
    monkeypatch.setattr(coverage_provenance, "_git_head", lambda _root: SHA)
    return root


@pytest.fixture
def three_shards(monkeypatch: pytest.MonkeyPatch) -> None:
    """Shrink the consumed execution matrix; the workflow tests keep all 128."""

    monkeypatch.setattr(
        selector,
        "FULL_EXECUTION",
        dataclasses.replace(selector.FULL_EXECUTION, shards=range(1, 4)),
    )


def _environment(attempt: int) -> dict[str, str]:
    return {
        "GITHUB_SHA": SHA,
        "GITHUB_REPOSITORY": REPOSITORY,
        "GITHUB_RUN_ID": RUN_ID,
        "GITHUB_RUN_ATTEMPT": str(attempt),
        "GITHUB_WORKFLOW_REF": WORKFLOW_REF,
        "GITHUB_WORKFLOW_SHA": WORKFLOW_SHA,
        "GITHUB_EVENT_NAME": EVENT,
    }


def _stats_name(shard: int, attempt: int, namespace: str = NAMESPACE) -> str:
    return f"{namespace}-mutmut-stats-{RUN_ID}-{attempt}-{shard}"


def _plan_name(attempt: int) -> str:
    return f"{NAMESPACE}-mutmut-plan-{RUN_ID}-{attempt}"


def _shard_name(shard: int, attempt: int) -> str:
    return f"{NAMESPACE}-mutmut-shard-{RUN_ID}-{attempt}-{shard}"


def _mutants(shard: int) -> list[str]:
    return [f"app.module_{shard}__mutmut_1"]


def _upload(
    root: Path,
    candidates: str,
    family: selector.Family,
    artifact: str,
    attempt: int,
    files: Mapping[str, bytes],
) -> Path:
    """Run one producer job and publish its mutmut tree as an artifact."""

    producer = root.parent / "producers" / artifact
    for member, content in files.items():
        target = producer / "mutants" / member
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    selector.write_sidecar(
        repository_root=producer,
        family=family,
        artifact=artifact,
        environment=_environment(attempt),
    )
    published = root / candidates / artifact
    shutil.copytree(producer / "mutants", published)
    shutil.rmtree(producer)
    return published


def _upload_stats(
    root: Path,
    shard: int,
    attempt: int,
    *,
    family: selector.Family = selector.FULL_STATS,
    namespace: str = NAMESPACE,
    candidates: str = "stats-candidates",
) -> Path:
    payload = f'{{"shard": {shard}, "attempt": {attempt}}}\n'.encode()
    return _upload(
        root,
        candidates,
        family,
        _stats_name(shard, attempt, namespace),
        attempt,
        {"mutmut-stats.json": payload},
    )


def _upload_plan(
    root: Path,
    attempt: int,
    *,
    mutants: Mapping[int, Sequence[str]] | None = None,
    candidates: str = "shard-candidates",
) -> Path:
    files = {
        member: f"{member} of plan attempt {attempt}\n".encode()
        for member in selector.FULL_PLAN.members
    }
    for shard in range(1, selector.EXECUTION_SHARDS + 1):
        names = (mutants or {}).get(shard, _mutants(shard))
        files[f"mutmut-full-plan/shard-{shard:02d}.txt"] = "".join(
            f"{name}\n" for name in names
        ).encode()
    return _upload(
        root, candidates, selector.FULL_PLAN, _plan_name(attempt), attempt, files
    )


def _evidence(
    shard: int, mutants: Sequence[str], status: str = "killed"
) -> dict[str, bytes]:
    """Return evidence the real merge script accepts for one exact shard."""

    names = sorted(mutants)
    universe = sorted(name for other in range(1, 4) for name in _mutants(other))
    records = [
        {"mutant_name": name, "exit_code": 1, "status": status} for name in names
    ]
    selection = hashlib.sha256("\n".join(names).encode()).hexdigest()
    stats = dict.fromkeys(
        (
            "killed",
            "survived",
            "no_tests",
            "skipped",
            "suspicious",
            "timeout",
            "check_was_interrupted_by_user",
            "segfault",
            "caught_by_type_check",
        ),
        0,
    )
    documents: dict[str, object] = {
        "mutmut-cicd-stats.json": {
            **stats,
            status: len(names),
            "total": len(names),
        },
        "mutmut-exact-evidence/selected-mutants.json": {
            "schema_version": 1,
            "selection_sha256": selection,
            "selected_count": len(names),
            "selected_mutants": names,
        },
        "mutmut-exact-evidence/selected-results.json": {
            "schema_version": 1,
            "selection_sha256": selection,
            "selected_count": len(names),
            "selected_results_sha256": hashlib.sha256(
                "\n".join(f"{name}\t1\t{status}" for name in names).encode()
            ).hexdigest(),
            "selected_results": records,
        },
        "mutmut-exact-evidence/execution-proof.json": {
            "schema_version": 1,
            "selection_sha256": selection,
            "selected_count": len(names),
            "universe_sha256": hashlib.sha256("\n".join(universe).encode()).hexdigest(),
            "universe_count": len(universe),
            "completed_selected_count": len(names),
            "completed_unselected_count": 0,
        },
    }
    assert shard >= 1
    return {
        member: json.dumps(document).encode() for member, document in documents.items()
    }


def _upload_shard(
    root: Path,
    shard: int,
    attempt: int,
    plan: Path,
    *,
    mutants: Sequence[str] | None = None,
) -> Path:
    files = _evidence(shard, _mutants(shard) if mutants is None else mutants)
    files[selector.PLAN_SIDECAR] = (plan / selector.PLAN_SIDECAR).read_bytes()
    return _upload(
        root,
        "shard-candidates",
        selector.FULL_EXECUTION,
        _shard_name(shard, attempt),
        attempt,
        files,
    )


def _select_stats(
    root: Path,
    attempt: int = 2,
    family: selector.Family = selector.FULL_STATS,
    namespace: str = NAMESPACE,
) -> list[selector.Selection]:
    return selector.select_stats(
        repository_root=root,
        family=family,
        candidates=Path("stats-candidates"),
        namespace=namespace,
        environment=_environment(attempt),
    )


def _select_plan(root: Path, attempt: int = 2) -> selector.Selection:
    return selector.select_plan(
        repository_root=root,
        candidates=Path("shard-candidates"),
        namespace=NAMESPACE,
        environment=_environment(attempt),
    )


def _aggregate(
    root: Path, attempt: int = 2
) -> tuple[selector.Selection, list[selector.Selection]]:
    return selector.select_aggregate(
        repository_root=root,
        candidates=Path("shard-candidates"),
        namespace=NAMESPACE,
        environment=_environment(attempt),
    )


def _rewrite_sidecar(artifact: Path, sidecar: str, key: str, value: str) -> None:
    path = artifact / sidecar
    document = json.loads(path.read_bytes())
    if key == "commit_sha":
        document[key] = value
    else:
        document["producer"][key] = value
    path.write_text(json.dumps(document), encoding="utf-8")


def test_families_cover_the_consumed_evidence() -> None:
    assert selector.STATS_SHARDS == 8
    assert selector.EXECUTION_SHARDS == 128
    assert len(selector.FULL_PLAN.members) == len(set(selector.FULL_PLAN.members))
    for name in (
        "mutmut-full-plan/shard-01.txt",
        "mutmut-full-plan/shard-128.txt",
        "mutmut-full-plan/budget-shard-01.json",
        "mutmut-full-plan/plan-manifest.json",
    ):
        assert name in selector.FULL_PLAN.members
    assert selector.PLAN_SIDECAR in selector.FULL_EXECUTION.members


def test_write_binds_the_payload_to_the_job_attempt(workspace: Path) -> None:
    artifact = _upload_stats(workspace, 3, 2)

    document = json.loads((artifact / selector.STATS_SIDECAR).read_bytes())
    producer = document["producer"]
    assert producer["job"] == "mutation-tests-full-stats"
    assert producer["artifact"] == _stats_name(3, 2)
    assert (producer["run_id"], producer["run_attempt"]) == (RUN_ID, "2")
    assert document["commit_sha"] == SHA
    assert [report["path"] for report in document["reports"]] == [
        f"mutmut-stats/{_stats_name(3, 2)}/mutmut-stats.json"
    ]
    assert set(document["tool_versions"]) == {"mutmut", "python"}


@pytest.mark.parametrize(
    ("family", "artifact"),
    [
        (selector.FULL_STATS, _stats_name(0, 1)),
        (selector.FULL_STATS, _stats_name(8, 2)),
        (selector.FULL_STATS, f"{NAMESPACE}-mutmut-stats-{RUN_ID}-2"),
        (selector.FULL_STATS, f"{NAMESPACE}-mutmut-stats-1-2-0"),
        (selector.FULL_STATS, _plan_name(2)),
        (selector.FULL_PLAN, f"{_plan_name(2)}-1"),
        (selector.FULL_EXECUTION, _shard_name(129, 2)),
        (selector.FULL_EXECUTION, _shard_name(0, 2)),
    ],
)
def test_write_rejects_a_name_of_another_job_attempt(
    workspace: Path, family: selector.Family, artifact: str
) -> None:
    with pytest.raises(ShardSelectionError, match="does not belong"):
        selector.write_sidecar(
            repository_root=workspace,
            family=family,
            artifact=artifact,
            environment=_environment(2),
        )


@pytest.mark.parametrize("variable", sorted(_environment(1)))
def test_every_identity_variable_is_required(workspace: Path, variable: str) -> None:
    environment = _environment(1)
    del environment[variable]
    with pytest.raises(ShardSelectionError, match=f"{variable} is not set"):
        selector.write_sidecar(
            repository_root=workspace,
            family=selector.FULL_STATS,
            artifact=_stats_name(0, 1),
            environment=environment,
        )


def test_a_malformed_run_id_is_rejected(workspace: Path) -> None:
    with pytest.raises(ShardSelectionError, match="GITHUB_RUN_ID"):
        selector.write_sidecar(
            repository_root=workspace,
            family=selector.FULL_STATS,
            artifact=_stats_name(0, 1),
            environment={**_environment(1), "GITHUB_RUN_ID": "7*"},
        )


def test_a_partial_rerun_selects_the_newest_attempt_of_each_stats_shard(
    workspace: Path,
) -> None:
    for shard in range(8):
        _upload_stats(workspace, shard, 1)
    _upload_stats(workspace, 5, 2)

    selections = _select_stats(workspace)

    assert [(item.shard, item.attempt) for item in selections] == [
        (shard, 2 if shard == 5 else 1) for shard in range(8)
    ]
    merged = sorted((workspace / "mutmut-stats").rglob("mutmut-stats.json"))
    assert [path.parent.name for path in merged] == sorted(
        _stats_name(item.shard, item.attempt) for item in selections
    )
    assert (
        b'"attempt": 2'
        in (
            workspace / "mutmut-stats" / _stats_name(5, 2) / "mutmut-stats.json"
        ).read_bytes()
    )


def _later_attempt(root: Path) -> None:
    _upload_stats(root, 2, 3)


def _foreign_run(root: Path) -> None:
    artifact = root / "stats-candidates" / _stats_name(2, 1)
    artifact.rename(artifact.with_name(f"{NAMESPACE}-mutmut-stats-7-1-2"))


def _foreign_namespace(root: Path) -> None:
    _upload_stats(root, 2, 2, namespace="nightly")


def _unknown_shard(root: Path) -> None:
    (root / "stats-candidates" / _stats_name(8, 1)).mkdir()


def _non_canonical_name(root: Path) -> None:
    (root / "stats-candidates" / f"{_stats_name(2, 1)}0x").mkdir()


def _missing_shard(root: Path) -> None:
    shutil.rmtree(root / "stats-candidates" / _stats_name(2, 1))


def _tampered_newest(root: Path) -> None:
    newest = _upload_stats(root, 2, 2)
    (newest / "mutmut-stats.json").write_bytes(b'{"tampered": true}\n')


def _incomplete_newest(root: Path) -> None:
    newest = _upload_stats(root, 2, 2)
    (newest / selector.STATS_SIDECAR).unlink()


def _foreign_commit(root: Path) -> None:
    _rewrite_sidecar(
        root / "stats-candidates" / _stats_name(2, 1),
        selector.STATS_SIDECAR,
        "commit_sha",
        "c" * 40,
    )


def _foreign_workflow(root: Path) -> None:
    _rewrite_sidecar(
        root / "stats-candidates" / _stats_name(2, 1),
        selector.STATS_SIDECAR,
        "workflow_sha",
        "c" * 40,
    )


def _duplicated_shard(root: Path) -> None:
    candidates = root / "stats-candidates"
    shutil.rmtree(candidates / _stats_name(2, 1))
    shutil.copytree(candidates / _stats_name(1, 1), candidates / _stats_name(2, 1))


@pytest.mark.parametrize(
    ("defect", "message"),
    [
        (_later_attempt, "newer than the current run attempt 2"),
        (_foreign_run, "unexpected entry"),
        (_foreign_namespace, "unexpected entry"),
        (_unknown_shard, "unexpected shard"),
        (_non_canonical_name, "unexpected entry"),
        (_missing_shard, "missing full-stats artifact for shard 2"),
        (_tampered_newest, "mismatch"),
        (_incomplete_newest, "member must be a regular file"),
        (_foreign_commit, "commit_sha mismatch"),
        (_foreign_workflow, "workflow_sha mismatch"),
        (_duplicated_shard, "producer.artifact mismatch"),
    ],
)
def test_stats_selection_fails_closed(
    workspace: Path, defect: Any, message: str
) -> None:
    for shard in range(8):
        _upload_stats(workspace, shard, 1)
    defect(workspace)

    with pytest.raises(ShardSelectionError, match=message):
        _select_stats(workspace)
    assert not (workspace / "mutmut-stats").exists()


def test_a_lone_downloaded_artifact_is_named_by_its_sidecar(
    workspace: Path,
) -> None:
    """download-artifact unpacks a single match without its own directory."""

    artifact = _upload_stats(workspace, 0, 1)
    for member in artifact.iterdir():
        member.rename(workspace / "stats-candidates" / member.name)
    artifact.rmdir()

    with pytest.raises(ShardSelectionError, match="for shard 1"):
        _select_stats(workspace)


@pytest.mark.parametrize("producer", [[], {"artifact": 7}])
def test_a_lone_artifact_must_name_itself(workspace: Path, producer: object) -> None:
    candidates = workspace / "stats-candidates"
    candidates.mkdir()
    (candidates / selector.STATS_SIDECAR).write_text(
        json.dumps({"producer": producer}), encoding="utf-8"
    )

    with pytest.raises(ShardSelectionError, match="does not name its artifact"):
        _select_stats(workspace)


@pytest.mark.parametrize("content", [b"{", b"[]"])
def test_an_unreadable_sidecar_of_a_lone_artifact_is_rejected(
    workspace: Path, content: bytes
) -> None:
    candidates = workspace / "stats-candidates"
    candidates.mkdir()
    (candidates / selector.STATS_SIDECAR).write_bytes(content)

    with pytest.raises(ShardSelectionError, match=selector.STATS_SIDECAR):
        _select_stats(workspace)


def test_an_existing_destination_is_never_merged_into(workspace: Path) -> None:
    for shard in range(8):
        _upload_stats(workspace, shard, 1)
    (workspace / "mutmut-stats").mkdir()

    with pytest.raises(ShardSelectionError, match="must not already exist"):
        _select_stats(workspace)


def test_an_invalid_namespace_is_rejected(workspace: Path) -> None:
    (workspace / "stats-candidates").mkdir()

    with pytest.raises(ShardSelectionError, match="invalid artifact namespace"):
        _select_stats(workspace, namespace="manual/../x")


def test_manual_stats_accept_only_the_manual_producer_job(
    workspace: Path,
) -> None:
    for shard in range(8):
        _upload_stats(
            workspace,
            shard,
            1,
            family=selector.MANUAL_STATS,
            namespace="manual",
        )

    selections = _select_stats(
        workspace, family=selector.MANUAL_STATS, namespace="manual"
    )
    assert len(selections) == 8

    shutil.rmtree(workspace / "mutmut-stats")
    with pytest.raises(ShardSelectionError, match=r"producer\.job mismatch"):
        _select_stats(workspace, family=selector.FULL_STATS, namespace="manual")


@pytest.mark.parametrize(
    "attempts", [(1,), (1, 2)], ids=["lone-artifact", "rerun-plan"]
)
def test_the_newest_plan_is_unpacked_into_the_mutmut_tree(
    workspace: Path, attempts: tuple[int, ...]
) -> None:
    published = [_upload_plan(workspace, attempt) for attempt in attempts]
    if len(published) == 1:
        # The single match arrives without a directory of its own.
        for member in published[0].iterdir():
            member.rename(published[0].parent / member.name)
        published[0].rmdir()
    stale = workspace / "mutants" / "mutmut-stats.json"
    stale.parent.mkdir()
    stale.write_bytes(b"generation base")

    selection = _select_plan(workspace)

    assert (selection.attempt, selection.artifact) == (
        attempts[-1],
        _plan_name(attempts[-1]),
    )
    assert stale.read_bytes() == (
        f"mutmut-stats.json of plan attempt {attempts[-1]}\n".encode()
    )
    assert (workspace / "mutants" / selector.PLAN_SIDECAR).is_file()
    assert (workspace / "mutants/mutmut-full-plan/shard-128.txt").is_file()


@pytest.mark.parametrize(
    ("member", "message"),
    [
        ("mutmut-full-plan/shard-07.txt", "mismatch"),
        ("mutmut-universe.json", "mismatch"),
    ],
)
def test_a_tampered_plan_leaves_nothing_unverified_behind(
    workspace: Path, member: str, message: str
) -> None:
    plan = _upload_plan(workspace, 1)
    _upload_plan(workspace, 2)
    newest = plan.with_name(_plan_name(2))
    (newest / member).write_bytes(b"tampered\n")

    with pytest.raises(ShardSelectionError, match=message):
        _select_plan(workspace)
    assert [path for path in (workspace / "mutants").rglob("*") if path.is_file()] == []


def test_a_plan_of_a_later_attempt_or_no_plan_is_rejected(
    workspace: Path,
) -> None:
    (workspace / "shard-candidates").mkdir()
    with pytest.raises(ShardSelectionError, match="missing full-plan artifact"):
        _select_plan(workspace)

    _upload_plan(workspace, 3)
    with pytest.raises(ShardSelectionError, match="newer than"):
        _select_plan(workspace)


@pytest.mark.usefixtures("three_shards")
def test_a_partial_rerun_aggregates_shards_of_both_attempts(
    workspace: Path,
) -> None:
    plan = _upload_plan(workspace, 1)
    for shard in (1, 2, 3):
        _upload_shard(workspace, shard, 1, plan)
    _upload_shard(workspace, 2, 2, plan)

    selected_plan, shards = _aggregate(workspace)

    assert selected_plan.attempt == 1
    assert [(item.shard, item.attempt) for item in shards] == [
        (1, 1),
        (2, 2),
        (3, 1),
    ]
    evidence = sorted((workspace / "mutmut-shards").rglob("mutmut-cicd-stats.json"))
    merged = merge_mutmut_cicd_stats.merge_stats(evidence, expected_shards=3)
    assert (merged["killed"], merged["total"]) == (3, 3)


SURVIVOR = "app.services.example.x_total__mutmut_1"
SURVIVOR_SOURCE = "def total(value: int) -> int:\n    return value + 0\n"


def _register_equivalent(checkout: Path) -> Path:
    """Write the mutated source and a registry that accepts the survivor."""

    source = checkout / "app" / "services" / "example.py"
    source.parent.mkdir(parents=True)
    source.write_text(SURVIVOR_SOURCE, encoding="utf-8")
    version = mutation_equivalents.installed_mutmut_version()
    today = datetime.now(UTC).date()
    record = {
        "lane": "backend",
        "path": "app/services/example.py",
        "status": "survived",
        "mutant": SURVIVOR,
        "mutmut_version": version,
        "fingerprint": mutation_equivalents.backend_fingerprint(
            path="app/services/example.py",
            mutant=SURVIVOR,
            mutmut_version=version,
            function_source=mutation_equivalents.backend_function_source(
                SURVIVOR_SOURCE, SURVIVOR
            ),
        ),
        "reason": "Adding zero returns the same value.",
        "evidence": "tests/test_example.py::test_total",
        "approved_by": "claude-orchestrator",
        "approved_on": today.isoformat(),
        "expires_on": (today + timedelta(days=30)).isoformat(),
    }
    registry = checkout / "registry.json"
    registry.write_text(
        json.dumps({"version": 2, "equivalent_mutants": [record]}), encoding="utf-8"
    )
    return registry


@pytest.mark.parametrize(
    ("run_tests", "refusal"),
    [(3, None), (2, "gate"), (None, "merge")],
    ids=["whole map", "cut map", "no confirmation report"],
)
@pytest.mark.usefixtures("three_shards")
def test_only_a_whole_map_survivor_passes_the_aggregate_gate(
    workspace: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    run_tests: int | None,
    refusal: str | None,
) -> None:
    checkout = tmp_path / "checkout"
    registry = _register_equivalent(checkout)
    plan = _upload_plan(
        workspace, 1, mutants={1: [SURVIVOR], 2: _mutants(2), 3: _mutants(3)}
    )
    files = _evidence(1, [SURVIVOR], "survived")
    files[selector.PLAN_SIDECAR] = (plan / selector.PLAN_SIDECAR).read_bytes()
    if run_tests is not None:
        files["mutmut-exact-evidence/confirmation.json"] = json.dumps(
            {"rounds": {SURVIVOR: {"run_tests": run_tests, "mapped_tests": 3}}}
        ).encode()
    _upload(
        workspace,
        "shard-candidates",
        selector.FULL_EXECUTION,
        _shard_name(1, 1),
        1,
        files,
    )
    for shard in (2, 3):
        _upload_shard(workspace, shard, 1, plan)
    _aggregate(workspace)
    monkeypatch.chdir(workspace)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "merge",
            "--input-root",
            "mutmut-shards",
            "--expected-shards",
            "3",
            "--registry",
            str(registry),
            "--source-root",
            str(checkout),
        ],
    )
    if refusal == "merge":
        with pytest.raises(ValueError, match="missing, but 1 mutants survived"):
            merge_mutmut_cicd_stats.main()
        assert not (workspace / "mutants" / "mutmut-cicd-stats.json").exists()
        return
    merge_mutmut_cicd_stats.main()
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate",
            "--min-score",
            "100",
            "--registry",
            str(registry),
            "--source-root",
            str(checkout),
        ],
    )

    if refusal is None:
        check_mutation_score.main()
    else:
        with pytest.raises(SystemExit) as stopped:
            check_mutation_score.main()
        assert stopped.value.code == 1


def _shards_of_an_older_plan(root: Path) -> None:
    _upload_plan(root, 2, mutants={1: _mutants(2), 2: _mutants(1)})


def _identical_rerun_plan(root: Path) -> None:
    # Same assignment, but a different plan than the one the shards ran.
    _upload_plan(root, 2)


def _other_assignment(root: Path) -> None:
    candidates = root / "shard-candidates"
    shutil.rmtree(candidates / _shard_name(2, 1))
    _upload_shard(
        root, 2, 1, candidates / _plan_name(1), mutants=["app.other__mutmut_9"]
    )


def _malformed_selection(root: Path) -> None:
    candidates = root / "shard-candidates"
    shutil.rmtree(candidates / _shard_name(2, 1))
    files = _evidence(2, _mutants(2))
    files["mutmut-exact-evidence/selected-mutants.json"] = b"[]"
    files[selector.PLAN_SIDECAR] = (
        candidates / _plan_name(1) / selector.PLAN_SIDECAR
    ).read_bytes()
    _upload(
        root,
        "shard-candidates",
        selector.FULL_EXECUTION,
        _shard_name(2, 1),
        1,
        files,
    )


def _missing_execution_shard(root: Path) -> None:
    shutil.rmtree(root / "shard-candidates" / _shard_name(3, 1))


def _later_shard(root: Path) -> None:
    _upload_shard(root, 3, 3, root / "shard-candidates" / _plan_name(1))


def _no_plan(root: Path) -> None:
    shutil.rmtree(root / "shard-candidates" / _plan_name(1))


def _generation_base(root: Path) -> None:
    name = f"{NAMESPACE}-mutmut-generation-base-{RUN_ID}-1"
    (root / "shard-candidates" / name).mkdir()


def _copied_shard(root: Path) -> None:
    candidates = root / "shard-candidates"
    shutil.rmtree(candidates / _shard_name(3, 1))
    shutil.copytree(candidates / _shard_name(1, 1), candidates / _shard_name(3, 1))


def _failed_newest_shard(root: Path) -> None:
    # An upload of a failed attempt has no sidecar and never falls back.
    partial = root / "shard-candidates" / _shard_name(3, 2)
    partial.mkdir()
    (partial / "mutmut-cicd-stats.json").write_bytes(b"{}")


@pytest.mark.parametrize(
    ("defect", "message"),
    [
        (_shards_of_an_older_plan, r"shard 1 \(attempt 1\) ran against a different"),
        (_identical_rerun_plan, "different plan"),
        (_other_assignment, "planned mutant assignment"),
        (_malformed_selection, "shard 2"),
        (_missing_execution_shard, "missing full-execution artifact for shard 3"),
        (_later_shard, "newer than the current run attempt 2"),
        (_no_plan, "missing full-plan artifact"),
        (_generation_base, "unexpected entry"),
        (_copied_shard, "producer.artifact mismatch"),
        (_failed_newest_shard, "member must be a regular file"),
    ],
)
@pytest.mark.usefixtures("three_shards")
def test_aggregate_selection_fails_closed(
    workspace: Path, defect: Any, message: str
) -> None:
    plan = _upload_plan(workspace, 1)
    for shard in (1, 2, 3):
        _upload_shard(workspace, shard, 1, plan)
    defect(workspace)

    with pytest.raises(ShardSelectionError, match=message):
        _aggregate(workspace)
    assert not (workspace / "mutmut-shards").exists()
    mutants = workspace / "mutants"
    assert not mutants.exists() or [p for p in mutants.rglob("*") if p.is_file()] == []


def test_command_line_writes_selects_and_reports_errors(
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    for name, value in _environment(2).items():
        monkeypatch.setenv(name, value)
    monkeypatch.chdir(workspace)
    (workspace / "mutants").mkdir()
    (workspace / "mutants" / "mutmut-stats.json").write_bytes(b"{}\n")
    assert (
        selector.main(
            ["write", "--family", "full-stats", "--artifact", _stats_name(0, 2)]
        )
        == 0
    )
    shutil.copytree(
        workspace / "mutants", workspace / "stats-candidates" / _stats_name(0, 2)
    )
    for shard in range(1, 8):
        _upload_stats(workspace, shard, 1)
    stats = [
        "stats",
        "--family",
        "full-stats",
        "--artifact-namespace",
        NAMESPACE,
        "--candidates",
        "stats-candidates",
    ]

    assert selector.main(stats) == 0
    summary = json.loads(capsys.readouterr().out)
    assert [item["attempt"] for item in summary["selections"]] == [2, *[1] * 7]

    assert selector.main(stats) == 1
    assert capsys.readouterr().err.startswith("error: destination must not already")


@pytest.mark.usefixtures("three_shards")
def test_command_line_selects_the_plan_and_the_aggregate(
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    for name, value in _environment(2).items():
        monkeypatch.setenv(name, value)
    plan = _upload_plan(workspace, 1)
    for shard in (1, 2, 3):
        _upload_shard(workspace, shard, 1, plan)
    arguments = [
        "--artifact-namespace",
        NAMESPACE,
        "--candidates",
        "shard-candidates",
    ]

    root = ["--repository-root", str(workspace)]
    assert selector.main([*root, "aggregate", *arguments]) == 0
    summary = json.loads(capsys.readouterr().out)
    assert [item["shard"] for item in summary["selections"]] == [None, 1, 2, 3]

    for shard in (1, 2, 3):
        shutil.rmtree(workspace / "shard-candidates" / _shard_name(shard, 1))
    assert selector.main([*root, "plan", *arguments]) == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["selections"] == [
        {"artifact": _plan_name(1), "attempt": 1, "shard": None}
    ]


def test_direct_script_invocation_resolves_the_package(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    script = str(selector.__file__)
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(sys, "argv", [script, "--help"])
    with pytest.raises(SystemExit) as exited:
        runpy.run_path(script, run_name="__main__")
    assert exited.value.code == 0
    assert "aggregate" in capsys.readouterr().out


def _jobs(path: Path) -> dict[str, Any]:
    return dict(yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"])


def _step(path: Path, job: str, name: str) -> dict[str, Any]:
    matches = [s for s in _jobs(path)[job]["steps"] if s.get("name") == name]
    assert len(matches) == 1, name
    return dict(matches[0])


def _step_names(path: Path, job: str) -> list[str]:
    return [step.get("name", "") for step in _jobs(path)[job]["steps"]]


PRODUCERS = [
    (
        BACKEND,
        "mutation-tests-full-stats",
        "Write full mutmut stats shard provenance",
        "Upload full mutmut stats shard",
        selector.FULL_STATS,
    ),
    (
        BACKEND,
        "mutation-tests-full-plan",
        "Write preflighted full mutation plan provenance",
        "Upload preflighted full mutation plan",
        selector.FULL_PLAN,
    ),
    (
        BACKEND,
        "mutation-tests-full",
        "Write full mutation shard provenance",
        "Upload full mutation shard evidence",
        selector.FULL_EXECUTION,
    ),
    (
        MANUAL,
        "manual-mutation-stats",
        "Write manual mutmut stats shard provenance",
        "Upload manual mutmut stats shard",
        selector.MANUAL_STATS,
    ),
]


@pytest.mark.parametrize(
    ("workflow", "job", "writer_name", "upload_name", "family"),
    PRODUCERS,
    ids=[producer[4].key for producer in PRODUCERS],
)
def test_producers_publish_what_their_sidecar_authenticates(
    workflow: Path,
    job: str,
    writer_name: str,
    upload_name: str,
    family: selector.Family,
) -> None:
    assert family.job == job
    names = _step_names(workflow, job)
    assert names.index(writer_name) == names.index(upload_name) - 1
    writer = _step(workflow, job, writer_name)
    upload = _step(workflow, job, upload_name)["with"]
    assert writer["env"] == {"ARTIFACT_NAME": upload["name"]}
    assert f"--family {family.key} " in writer["run"]
    assert f"-{family.stem}-{RUN_EXPRESSION}-{ATTEMPT_EXPRESSION}" in upload["name"]
    assert "${{" not in writer["run"]
    paths = upload["path"].splitlines()
    for member in (family.sidecar, *family.members):
        published = f"mutants/{member}"
        assert any(
            published == path or (path.endswith("/") and published.startswith(path))
            for path in paths
        ), member


@pytest.mark.parametrize(
    ("workflow", "job", "download", "pattern", "candidates", "consumer"),
    [
        (
            BACKEND,
            "mutation-tests-full-plan",
            "Download full mutmut stats shards",
            f"{NS_EXPRESSION}-mutmut-stats-{RUN_EXPRESSION}-*",
            "mutmut-stats-candidates",
            "Require all full mutmut stats shards",
        ),
        (
            BACKEND,
            "mutation-tests-full",
            "Download preflighted full mutation plan",
            f"{NS_EXPRESSION}-mutmut-plan-{RUN_EXPRESSION}-*",
            "mutmut-plan-candidates",
            "Verify preflighted full mutation plan",
        ),
        (
            BACKEND,
            "mutation-tests-full-aggregate",
            "Download full mutation shard evidence",
            f"{NS_EXPRESSION}-mutmut-{{plan,shard}}-{RUN_EXPRESSION}-*",
            "mutmut-shard-candidates",
            "Require all full mutmut execution shards",
        ),
        (
            MANUAL,
            "manual-mutation-tests",
            "Download manual mutmut stats shards",
            f"manual-mutmut-stats-{RUN_EXPRESSION}-*",
            "mutmut-stats-candidates",
            "Require all manual mutmut stats shards",
        ),
    ],
)
def test_consumers_download_every_attempt_of_the_current_run_only(
    workflow: Path,
    job: str,
    download: str,
    pattern: str,
    candidates: str,
    consumer: str,
) -> None:
    step = _step(workflow, job, download)
    assert step["uses"].startswith("actions/download-artifact@")
    # No run-id, repository or token input: only the current run is visible,
    # and a corrupted archive fails the job.
    assert step["with"] == {
        "pattern": pattern,
        "path": candidates,
        "merge-multiple": False,
        "digest-mismatch": "error",
    }
    names = _step_names(workflow, job)
    assert names.index(consumer) == names.index(download) + 1
    run = _step(workflow, job, consumer)["run"]
    assert "-m scripts.quality.select_mutation_shard_artifacts" in run
    assert f"--candidates {candidates}" in run
    assert "${{" not in run


def test_shard_counts_and_destinations_match_the_workflows() -> None:
    backend = _jobs(BACKEND)
    manual = _jobs(MANUAL)
    assert backend["mutation-tests-full-stats"]["strategy"]["matrix"][
        "stats_shard"
    ] == list(selector.FULL_STATS.shards or [])
    assert backend["mutation-tests-full"]["strategy"]["matrix"]["shard"] == list(
        selector.FULL_EXECUTION.shards or []
    )
    assert manual["manual-mutation-stats"]["strategy"]["matrix"]["stats_shard"] == list(
        selector.MANUAL_STATS.shards or []
    )
    for workflow, job, name in (
        (BACKEND, "mutation-tests-full-plan", "Merge full mutmut stats shards"),
        (MANUAL, "manual-mutation-tests", "Merge manual mutmut stats shards"),
    ):
        run = _step(workflow, job, name)["run"]
        assert f"--input-root {selector.FULL_STATS.destination} " in run
    merge = _step(
        BACKEND,
        "mutation-tests-full-aggregate",
        "Merge and gate full mutation evidence",
    )["run"]
    assert f"--input-root {selector.FULL_EXECUTION.destination} " in merge
    assert f"--expected-shards {selector.EXECUTION_SHARDS} " in merge


def test_aggregate_refuses_a_matrix_whose_newest_run_failed() -> None:
    steps = _jobs(BACKEND)["mutation-tests-full-aggregate"]["steps"]
    guard = steps[0]
    assert guard["name"] == "Fail if a full mutation shard failed"
    assert guard["if"] == "${{ needs.mutation-tests-full.result != 'success' }}"
    assert "exit 1" in guard["run"]
    assert "permissions" not in _jobs(BACKEND)["mutation-tests-full-aggregate"]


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


def _run_step(
    pytester: pytest.Pytester,
    monkeypatch: pytest.MonkeyPatch,
    step: Mapping[str, Any],
) -> pytest.RunResult:
    """Execute a workflow step script as the second attempt of the run."""

    assert step["shell"] == "bash"
    assert step["env"] == {"ARTIFACT_NAMESPACE": NS_EXPRESSION}
    for name, value in _environment(2).items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("GITHUB_SHA", SHA)
    monkeypatch.setenv("ARTIFACT_NAMESPACE", NAMESPACE)
    shim = pytester.path / "bin" / "python3"
    shim.parent.mkdir()
    shim.write_text(
        '#!/usr/bin/env bash\nexec "$REAL_PYTHON" "$@"\n',
        encoding="utf-8",
        newline="\n",
    )
    shim.chmod(0o755)
    monkeypatch.setenv("FAKE_BIN", shim.parent.as_posix())
    monkeypatch.setenv("REAL_PYTHON", Path(sys.executable).as_posix())
    monkeypatch.setenv("PYTHONPATH", str(ROOT))
    monkeypatch.delenv("BASH_ENV", raising=False)
    # Git Bash needs the POSIX form of the shim directory on PATH.
    prefix = 'PATH="$(cd "$FAKE_BIN" && pwd):$PATH"\n'
    return pytester.run(
        _bash(),
        "--noprofile",
        "--norc",
        "-e",
        "-o",
        "pipefail",
        "-c",
        prefix + step["run"],
        timeout=120,
    )


@pytest.mark.parametrize("succeeds", [True, False], ids=["partial-rerun", "missing"])
def test_aggregate_step_accepts_a_partial_rerun_of_the_full_matrix(
    pytester: pytest.Pytester,
    monkeypatch: pytest.MonkeyPatch,
    succeeds: bool,
) -> None:
    root = pytester.path
    head = _git_workspace(pytester)
    monkeypatch.setattr(sys.modules[__name__], "SHA", head)
    monkeypatch.setattr(coverage_provenance, "_git_head", lambda _root: head)
    plan = _upload_plan(root, 1, candidates="mutmut-shard-candidates")
    for shard in range(1, 129):
        if shard == 77 and not succeeds:
            continue
        attempt = 2 if shard == 5 else 1
        files = _evidence(shard, _mutants(shard))
        files[selector.PLAN_SIDECAR] = (plan / selector.PLAN_SIDECAR).read_bytes()
        _upload(
            root,
            "mutmut-shard-candidates",
            selector.FULL_EXECUTION,
            _shard_name(shard, attempt),
            attempt,
            files,
        )

    result = _run_step(
        pytester,
        monkeypatch,
        _step(
            BACKEND,
            "mutation-tests-full-aggregate",
            "Require all full mutmut execution shards",
        ),
    )

    if not succeeds:
        assert result.ret == 1
        result.stderr.fnmatch_lines(["*missing full-execution artifact for shard 77"])
        assert not (root / "mutmut-shards").exists()
        return
    assert result.ret == 0, result.stderr.lines
    assert len(list((root / "mutmut-shards").rglob("mutmut-cicd-stats.json"))) == 128
    assert (root / "mutmut-shards" / _shard_name(5, 2)).is_dir()


NIGHTLY_WORKFLOW = ".github/workflows/nightly-full-gate.yml"


@pytest.fixture
def nightly(monkeypatch: pytest.MonkeyPatch, three_shards: None) -> None:
    """Produce the evidence of a scheduled nightly run, then record that run."""

    module = sys.modules[__name__]
    monkeypatch.setattr(module, "NAMESPACE", "nightly")
    monkeypatch.setattr(module, "EVENT", "schedule")
    monkeypatch.setattr(module, "WORKFLOW_SHA", SHA)
    monkeypatch.setattr(
        module, "WORKFLOW_REF", f"{REPOSITORY}/{NIGHTLY_WORKFLOW}@refs/heads/main"
    )
    for name, value in {
        "GITHUB_REPOSITORY": REPOSITORY,
        "NIGHTLY_RUN_ID": RUN_ID,
        "NIGHTLY_RUN_ATTEMPT": "2",
        "NIGHTLY_HEAD_SHA": SHA,
        "NIGHTLY_EVENT": "schedule",
    }.items():
        monkeypatch.setenv(name, value)


def _record(root: Path, monkeypatch: pytest.MonkeyPatch) -> int:
    def not_checked_out(_root: Path) -> str:
        raise AssertionError("the recorder never checks out the nightly commit")

    monkeypatch.setattr(coverage_provenance, "_git_head", not_checked_out)
    return selector.main(
        [
            "--repository-root",
            str(root),
            "record",
            "--artifact-namespace",
            "nightly",
            "--candidates",
            "shard-candidates",
            "--workflow-path",
            NIGHTLY_WORKFLOW,
            "--branch",
            "main",
            "--refusal-output",
            "mutation-record/refusal.json",
        ]
    )


def _nightly_evidence(root: Path) -> Path:
    plan = _upload_plan(root, 1)
    for shard in (1, 2, 3):
        _upload_shard(root, shard, 1, plan)
    return plan


@pytest.mark.usefixtures("nightly")
def test_the_recorder_takes_each_newest_attempt_without_the_nightly_commit(
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    plan = _nightly_evidence(workspace)
    _upload_shard(workspace, 2, 2, plan)

    assert _record(workspace, monkeypatch) == 0

    summary = json.loads(capsys.readouterr().out)
    assert [(item["shard"], item["attempt"]) for item in summary["selections"]] == [
        (None, 1),
        (1, 1),
        (2, 2),
        (3, 1),
    ]
    record = mutation_regression.build_mutmut_record(
        workspace / "mutmut-shards",
        expected_shards=3,
        workflow_run_id=RUN_ID,
        run_attempt=2,
        source_sha=SHA,
        classifier=mutation_regression.load_classifier(ROOT),
        generated_at="2026-12-22T00:00:00Z",
    )
    assert record["complete"], record["incomplete_reasons"]
    assert not (workspace / "mutation-record").exists()


def _other_commit(root: Path) -> None:
    _rewrite_sidecar(
        root / "shard-candidates" / _shard_name(2, 1),
        selector.SHARD_SIDECAR,
        "commit_sha",
        "c" * 40,
    )


def _other_run(root: Path) -> None:
    candidates = root / "shard-candidates"
    (candidates / _shard_name(2, 1)).rename(candidates / "nightly-mutmut-shard-7-1-2")


def _other_workflow(root: Path) -> None:
    _rewrite_sidecar(
        root / "shard-candidates" / _shard_name(2, 1),
        selector.SHARD_SIDECAR,
        "workflow_ref",
        f"{REPOSITORY}/.github/workflows/other.yml@refs/heads/main",
    )


def _no_evidence_at_all(root: Path) -> None:
    shutil.rmtree(root / "shard-candidates")
    (root / "shard-candidates").mkdir()


def _incomplete_universe(root: Path) -> None:
    # Verified files and the right assignment, but the shards do not add up.
    candidates = root / "shard-candidates"
    shutil.rmtree(candidates / _shard_name(2, 1))
    files = _evidence(2, _mutants(2))
    member = "mutmut-exact-evidence/execution-proof.json"
    proof = json.loads(files[member])
    files[member] = json.dumps({**proof, "universe_count": 4}).encode()
    files[selector.PLAN_SIDECAR] = (
        candidates / _plan_name(1) / selector.PLAN_SIDECAR
    ).read_bytes()
    _upload(
        root,
        "shard-candidates",
        selector.FULL_EXECUTION,
        _shard_name(2, 1),
        1,
        files,
    )


@pytest.mark.parametrize(
    ("defect", "reason"),
    [
        (_missing_execution_shard, "missing full-execution artifact for shard 3"),
        (_failed_newest_shard, "member must be a regular file"),
        (_no_evidence_at_all, "missing full-plan artifact"),
        (_other_commit, "commit_sha mismatch"),
        (_other_run, "unexpected entry"),
        (_other_workflow, "workflow_ref mismatch"),
        (_shards_of_an_older_plan, "ran against a different plan"),
        (_later_shard, "newer than the current run attempt 2"),
        (_incomplete_universe, "universe"),
    ],
)
@pytest.mark.usefixtures("nightly")
def test_the_recorder_records_nothing_from_unusable_evidence(
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    defect: Any,
    reason: str,
) -> None:
    _nightly_evidence(workspace)
    defect(workspace)

    assert _record(workspace, monkeypatch) == selector.REFUSED == 3

    refusal = json.loads((workspace / "mutation-record/refusal.json").read_bytes())
    assert (refusal["run_id"], refusal["run_attempt"]) == (RUN_ID, 2)
    assert re.search(reason, refusal["reason"])
    assert capsys.readouterr().out == (
        f"::error::Nothing is recorded for nightly run {RUN_ID} attempt 2: "
        f"{refusal['reason']}\n"
    )
    assert not (workspace / "mutmut-shards").exists()


@pytest.mark.parametrize(
    ("variable", "value"),
    [
        ("NIGHTLY_RUN_ID", "7*"),
        ("NIGHTLY_RUN_ATTEMPT", "0"),
        ("NIGHTLY_HEAD_SHA", "main"),
        ("NIGHTLY_EVENT", ""),
        ("GITHUB_REPOSITORY", ""),
    ],
)
@pytest.mark.usefixtures("nightly")
def test_a_broken_recorder_configuration_is_not_a_refusal(
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    variable: str,
    value: str,
) -> None:
    _nightly_evidence(workspace)
    monkeypatch.setenv(variable, value)

    assert _record(workspace, monkeypatch) == 1

    assert variable in capsys.readouterr().err
    assert not (workspace / "mutation-record").exists()


@pytest.mark.usefixtures("nightly")
def test_an_unreadable_disk_is_not_a_refusal(
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _nightly_evidence(workspace)

    def broken(*_arguments: object, **_options: object) -> None:
        raise OSError("disk is gone")

    monkeypatch.setattr(selector.shutil, "copyfile", broken)

    assert _record(workspace, monkeypatch) == 1

    assert "disk is gone" in capsys.readouterr().err
    assert not (workspace / "mutation-record").exists()
