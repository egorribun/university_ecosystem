"""Nightly mutation-score records and the ADR-047 Q2 regression check."""

from __future__ import annotations

import hashlib
import json
import runpy
import shutil
import sys
from copy import deepcopy
from fractions import Fraction
from pathlib import Path
from typing import Any

import pytest

from scripts import merge_mutmut_cicd_stats as merge
from scripts.quality import mutation_equivalents as equivalents
from scripts.quality import mutation_regression as mr

ROOT = Path(__file__).resolve().parents[1]
RUN_ID = "200"
SHA = "a" * 40
NOW = "2026-12-16T01:00:00Z"
CLASSIFIER = mr.Classifier(
    component_roots=(("frontend/src", "frontend"), ("app", "python")),
    tier0_rules=("**/auth/**", "**/crypto.ts", "app/core/security.py"),
)


# ---------------------------------------------------------------------------
# Fixtures that mimic the Stryker and mutmut shard evidence
# ---------------------------------------------------------------------------


def _mutant(line: int, status: str, *, name: str = "StringLiteral") -> dict[str, Any]:
    point = {"line": line, "column": 1}
    return {
        "id": str(line),
        "mutatorName": name,
        "replacement": '""',
        "location": {"start": point, "end": {"line": line, "column": 9}},
        "status": status,
    }


def _write_stryker_shard(
    root: Path,
    index: int,
    files: dict[str, list[dict[str, Any]]],
    *,
    shard_count: int,
    attempt: int = 1,
    run_id: str = RUN_ID,
    sha: str = SHA,
    preflight: str = "b" * 64,
    mutant_count: int | None = None,
    evidence_patch: dict[str, Any] | None = None,
    report_patch: dict[str, Any] | None = None,
    directory: str | None = None,
) -> Path:
    report: dict[str, Any] = {
        "schemaVersion": "1.0",
        "files": {
            path: {"language": "typescript", "source": "x", "mutants": mutants}
            for path, mutants in files.items()
        },
    }
    report.update(report_patch or {})
    report_text = json.dumps(report)
    evidence: dict[str, Any] = {
        "schemaVersion": "1.0",
        "runId": "producer",
        "shardId": f"shard-{index:03d}",
        "shardIndex": index,
        "shardCount": shard_count,
        "revision": "r" * 40,
        "sourceHeadSha": sha,
        "preflightDigest": preflight,
        "workflowRunId": run_id,
        "workflowRunAttempt": str(attempt),
        "files": list(files),
        "mutantCount": (
            sum(len(mutants) for mutants in files.values())
            if mutant_count is None
            else mutant_count
        ),
        "reportSha256": hashlib.sha256(report_text.encode()).hexdigest(),
    }
    evidence.update(evidence_patch or {})
    folder = (
        root
        / (directory or f"nightly-frontend-mutation-shard-{run_id}-{attempt}-{index}")
        / f"shard-{index:03d}"
    )
    folder.mkdir(parents=True)
    (folder / "mutation.json").write_text(report_text, encoding="utf-8")
    (folder / "SHARD_EVIDENCE.json").write_text(json.dumps(evidence), encoding="utf-8")
    return folder


def _stryker_run(root: Path, **overrides: Any) -> dict[str, Any]:
    """Three shards: a Tier 0 file, an ordinary file and a mixed-status file."""

    shards = {
        0: {
            "src/features/auth/login.ts": [
                _mutant(1, "Killed"),
                _mutant(2, "Killed"),
            ]
        },
        1: {
            "src/api/client.ts": [
                _mutant(1, "Killed"),
                _mutant(2, "Survived"),
                _mutant(3, "CompileError"),
            ]
        },
        2: {
            "src/hooks/useThing.ts": [
                _mutant(1, "Killed"),
                _mutant(2, "Timeout"),
                _mutant(3, "NoCoverage"),
                _mutant(4, "RuntimeError"),
                _mutant(5, "Ignored"),
            ]
        },
    }
    for index, files in shards.items():
        _write_stryker_shard(root, index, files, shard_count=3)
    arguments: dict[str, Any] = {
        "expected_shards": 3,
        "workflow_run_id": RUN_ID,
        "run_attempt": 1,
        "source_sha": SHA,
        "classifier": CLASSIFIER,
        "generated_at": NOW,
    }
    arguments.update(overrides)
    return mr.build_stryker_record(root, **arguments)


def _entry(
    killed: int = 0,
    survived: int = 0,
    *,
    component: str = "frontend",
    tier0: bool = False,
    key: str = "k",
) -> dict[str, Any]:
    counts = dict.fromkeys(mr.COUNT_FIELDS, 0)
    counts["killed"] = killed
    counts["survived"] = survived
    return {
        "component": component,
        "tier0": tier0,
        "counts": counts,
        "universe_sha256": hashlib.sha256(key.encode()).hexdigest(),
    }


def _record(
    files: dict[str, dict[str, Any]],
    *,
    run_id: str = RUN_ID,
    attempt: int = 1,
    tool: str = "stryker",
    reasons: list[str] | None = None,
) -> dict[str, Any]:
    return mr._finish_record(
        tool=tool,
        generated_at=NOW,
        run={
            "workflow_run_id": run_id,
            "run_attempt": attempt,
            "source_sha": SHA,
            "shard_count": 1,
            "shards_present": [0],
        },
        reasons=reasons or [],
        files=files if not reasons else {},
    )


def _write_mutmut_shards(
    root: Path,
    shards: list[list[tuple[str, str]]],
    *,
    universe_extra: int = 0,
) -> list[Path]:
    universe = sum(len(items) for items in shards) + universe_extra
    paths: list[Path] = []
    for position, items in enumerate(shards, start=1):
        folder = root / f"nightly-mutmut-shard-{RUN_ID}-1-{position}"
        evidence = folder / "mutmut-exact-evidence"
        evidence.mkdir(parents=True)
        names = sorted(name for name, _ in items)
        status = dict(items)
        records = [
            {"mutant_name": name, "exit_code": 1, "status": status[name]}
            for name in names
        ]
        selection = merge._digest_names(names)
        counts = dict.fromkeys(merge._REQUIRED_STATS_FIELDS, 0)
        counts["total"] = len(names)
        for record in records:
            counts[merge._STATUS_TO_FIELD[record["status"]]] += 1
        files = {
            "selected-mutants.json": {
                "schema_version": 1,
                "selected_mutants": names,
                "selected_count": len(names),
                "selection_sha256": selection,
            },
            "selected-results.json": {
                "schema_version": 1,
                "execution_complete": True,
                "selected_results": records,
                "selected_count": len(names),
                "selection_sha256": selection,
                "selected_results_sha256": merge._digest_results(records),
            },
            "execution-proof.json": {
                "schema_version": 1,
                "selection_sha256": selection,
                "selected_count": len(names),
                "completed_selected_count": len(names),
                "completed_unselected_count": 0,
                "universe_sha256": "u" * 64,
                "universe_count": universe,
            },
        }
        # Every survivor ran its whole map in the confirmation.
        survivors = [name for name in names if status[name] == "survived"]
        if survivors:
            whole = {"run_tests": 1, "mapped_tests": 1}
            files["confirmation.json"] = {"rounds": dict.fromkeys(survivors, whole)}
        for name, payload in files.items():
            (evidence / name).write_text(json.dumps(payload), encoding="utf-8")
        stats = folder / "mutmut-cicd-stats.json"
        stats.write_text(json.dumps(counts), encoding="utf-8")
        paths.append(stats)
    return paths


MUTMUT_SHARDS = [
    [
        ("app.core.security.xǁSecurityǁhash__mutmut_1", "killed"),
        ("app.core.security.xǁSecurityǁhash__mutmut_2", "caught by type check"),
        ("app.services.news.x_list__mutmut_1", "survived"),
    ],
    [("app.services.news.x_list__mutmut_2", "killed")],
]


def _mutmut_record(root: Path, **overrides: Any) -> dict[str, Any]:
    arguments: dict[str, Any] = {
        "expected_shards": 2,
        "workflow_run_id": RUN_ID,
        "run_attempt": 1,
        "source_sha": None,
        "classifier": CLASSIFIER,
        "generated_at": NOW,
    }
    arguments.update(overrides)
    return mr.build_mutmut_record(root, **arguments)


# ---------------------------------------------------------------------------
# Classification and strict parsing
# ---------------------------------------------------------------------------


def test_repository_policy_classifies_components_and_tier0() -> None:
    classifier = mr.load_classifier(ROOT)

    assert classifier.classify("frontend/src/api/client.ts") == ("frontend", False)
    assert classifier.classify("frontend/src/features/auth/login.ts") == (
        "frontend",
        True,
    )
    assert classifier.classify("app\\services\\news.py") == ("python", False)
    assert classifier.classify("app/core/security.py")[1] is True
    assert classifier.classify("alembic/versions/x.py") == ("python", True)
    assert classifier.classify("docs/readme.md") == ("unmapped", False)
    assert classifier.classify("frontend/rust-crypto/src/lib.rs") == (
        "rust-crypto",
        True,
    )


def test_tier0_matching_is_identical_to_the_coverage_normalizer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.syspath_prepend(str(ROOT / "scripts" / "quality"))
    import normalize_coverage_reports as normalizer

    classifier = mr.load_classifier(ROOT)
    rules, error = normalizer._load_tier0_rules()
    assert error is None
    assert set(rules) == set(classifier.tier0_rules)
    for path in (
        "frontend/src/features/auth/login.ts",
        "frontend/src/stores/sessionEpoch.ts",
        "frontend/src/api/client.ts",
        "app/services/auth_service.py",
        "app/services/news.py",
        "app/core/feature_flags.py",
        "services/gateway/middleware/ratelimit.go",
    ):
        assert classifier.classify(path)[1] == any(
            normalizer._tier0_rule_matches(path, rule) for rule in rules
        )


def _policy(root: Path, contract: object, mapping: object) -> None:
    quality = root / "quality"
    quality.mkdir(parents=True, exist_ok=True)
    (quality / "quality-contract.json").write_text(json.dumps(contract), "utf-8")
    (quality / "ownership-mapping.json").write_text(json.dumps(mapping), "utf-8")


GOOD_CONTRACT = {"source_roots": {"python": ["app"], "frontend": ["frontend/src"]}}
GOOD_MAPPING = {"tier0_rules": ["**/auth/**"]}


def test_load_classifier_reads_and_orders_roots(tmp_path: Path) -> None:
    _policy(
        tmp_path,
        {"source_roots": {"outer": ["a"], "inner": ["a/b/"]}},
        {"tier0_rules": [" **/x/** ", "**/x/**", "y\\z"]},
    )

    classifier = mr.load_classifier(tmp_path)

    assert classifier.component_roots == (("a/b", "inner"), ("a", "outer"))
    assert classifier.tier0_rules == ("**/x/**", "y/z")
    assert classifier.classify("a/b/c.py") == ("inner", False)


@pytest.mark.parametrize(
    ("contract", "mapping", "message"),
    [
        ({"source_roots": {}}, GOOD_MAPPING, "source_roots"),
        ({"source_roots": []}, GOOD_MAPPING, "source_roots"),
        ({"source_roots": {"python": []}}, GOOD_MAPPING, "source_roots"),
        ({"source_roots": {"python": [""]}}, GOOD_MAPPING, "source_roots"),
        ({"source_roots": {"python": [3]}}, GOOD_MAPPING, "source_roots"),
        ({"source_roots": {"python": "app"}}, GOOD_MAPPING, "source_roots"),
        ([], GOOD_MAPPING, "source_roots"),
        (GOOD_CONTRACT, {"tier0_rules": []}, "tier0_rules"),
        (GOOD_CONTRACT, {"tier0_rules": ["  "]}, "tier0_rules"),
        (GOOD_CONTRACT, {"tier0_rules": [1]}, "tier0_rules"),
        (GOOD_CONTRACT, {"tier0_rules": "x"}, "tier0_rules"),
        (GOOD_CONTRACT, [], "tier0_rules"),
    ],
)
def test_load_classifier_rejects_malformed_policy(
    tmp_path: Path, contract: object, mapping: object, message: str
) -> None:
    _policy(tmp_path, contract, mapping)

    with pytest.raises(mr.RecordError, match=message):
        mr.load_classifier(tmp_path)


def test_load_classifier_rejects_unreadable_policy(tmp_path: Path) -> None:
    with pytest.raises(mr.RecordError, match="cannot read the quality policy"):
        mr.load_classifier(tmp_path)
    _policy(tmp_path, GOOD_CONTRACT, GOOD_MAPPING)
    (tmp_path / "quality" / "ownership-mapping.json").write_text("{", "utf-8")
    with pytest.raises(mr.RecordError, match="cannot read the quality policy"):
        mr.load_classifier(tmp_path)


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        (b"", "size is invalid"),
        (b"x" * 11, "size is invalid"),
        (b"\xff", "not valid JSON"),
        (b"{", "not valid JSON"),
        (b"[" * 10000, "not valid JSON"),
        (b"[]", "must be a JSON object"),
        (b'{"a": 1, "a": 2}', "duplicate JSON key"),
        (b'{"a": NaN}', "non-finite"),
    ],
)
def test_parse_json_object_is_strict(raw: bytes, message: str) -> None:
    with pytest.raises(mr.RecordError, match=message):
        mr.parse_json_object(raw, limit=10 if raw == b"x" * 11 else 100_000, what="x")


# ---------------------------------------------------------------------------
# Stryker record construction
# ---------------------------------------------------------------------------


def test_complete_stryker_run_yields_exact_scope_counters(tmp_path: Path) -> None:
    record = _stryker_run(tmp_path)

    assert record["complete"] is True
    assert mr.verify_record(record) is record
    total = record["scopes"]["total"]["counts"]
    assert total == {
        "killed": 4,
        "survived": 1,
        "timeout": 1,
        "no_coverage": 1,
        "runtime_error": 1,
        "compile_error": 1,
        "ignored": 1,
    }
    assert mr.viable_of(total) == 8
    assert mr.score_of(total) == Fraction(1, 2)
    assert set(record["scopes"]) == {"total", "component:frontend", "tier0"}
    assert record["scopes"]["tier0"]["counts"]["killed"] == 2
    assert record["scopes"]["component:frontend"]["counts"] == total
    assert record["files"]["src/features/auth/login.ts"]["tier0"] is True
    assert record["files"]["src/api/client.ts"]["component"] == "frontend"
    assert record["run"]["shards_present"] == [0, 1, 2]


def test_record_is_deterministic_and_content_addressed(tmp_path: Path) -> None:
    first = _stryker_run(tmp_path)
    second = mr.build_stryker_record(
        tmp_path,
        expected_shards=3,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=SHA,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    assert first == second
    tampered = deepcopy(first)
    tampered["generated_at"] = "2026-12-17T01:00:00Z"
    with pytest.raises(mr.RecordError, match="digest does not match"):
        mr.verify_record(tampered)


def test_later_attempt_replaces_an_earlier_one_and_ignores_stale_order(
    tmp_path: Path,
) -> None:
    _write_stryker_shard(
        tmp_path,
        0,
        {"src/a.ts": [_mutant(1, "Survived")]},
        shard_count=1,
        attempt=1,
    )
    _write_stryker_shard(
        tmp_path,
        0,
        {"src/a.ts": [_mutant(1, "Killed")]},
        shard_count=1,
        attempt=2,
    )
    _write_stryker_shard(
        tmp_path,
        0,
        {"src/a.ts": [_mutant(1, "Survived")]},
        shard_count=1,
        attempt=1,
        directory="zz-late-directory-name",
    )

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=1,
        workflow_run_id=RUN_ID,
        run_attempt=2,
        source_sha=None,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    assert record["complete"] is True
    assert record["scopes"]["total"]["counts"]["killed"] == 1
    assert record["scopes"]["total"]["counts"]["survived"] == 0


def _reasons(record: dict[str, Any]) -> str:
    assert record["complete"] is False
    assert record["files"] == {} and record["scopes"] == {}
    mr.verify_record(record)
    return " | ".join(record["incomplete_reasons"])


def test_missing_shards_make_the_record_incomplete_and_name_them(
    tmp_path: Path,
) -> None:
    shutil.rmtree(tmp_path)
    tmp_path.mkdir()
    _write_stryker_shard(
        tmp_path, 1, {"src/a.ts": [_mutant(1, "Killed")]}, shard_count=3
    )

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=3,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=None,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    assert "1/3 shards are present; missing shard-000, shard-002" in _reasons(record)
    assert record["run"]["shards_present"] == [1]


def test_empty_evidence_root_is_incomplete(tmp_path: Path) -> None:
    record = _stryker_run(tmp_path / "missing-root-is-empty", expected_shards=2)

    assert "0/2 shards are present" in _reasons(record)


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"run_id": "999"}, "does not match this run"),
        ({"evidence_patch": {"schemaVersion": "2.0"}}, "does not match this run"),
        ({"evidence_patch": {"shardId": "x-001"}}, "does not match this run"),
        ({"evidence_patch": {"shardIndex": 7}}, "does not match this run"),
        ({"evidence_patch": {"shardCount": 9}}, "does not match this run"),
        ({"evidence_patch": {"workflowRunAttempt": "0"}}, "does not match this run"),
        ({"evidence_patch": {"workflowRunAttempt": 1}}, "does not match this run"),
        ({"evidence_patch": {"mutantCount": -1}}, "does not match this run"),
        ({"evidence_patch": {"preflightDigest": "zz"}}, "does not match this run"),
        ({"evidence_patch": {"sourceHeadSha": 3}}, "does not match this run"),
        ({"evidence_patch": {"reportSha256": 3}}, "does not match this run"),
        ({"evidence_patch": {"reportSha256": "0" * 64}}, "report hash"),
        ({"report_patch": {"files": []}}, "no file table"),
    ],
)
def test_unverifiable_shard_evidence_is_incomplete(
    tmp_path: Path, kwargs: dict[str, Any], message: str
) -> None:
    _write_stryker_shard(
        tmp_path,
        0,
        {"src/a.ts": [_mutant(1, "Killed")]},
        shard_count=1,
        **kwargs,
    )

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=1,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=None,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    assert message in _reasons(record)
    assert "0/1 shards are present" in _reasons(record)


def test_report_without_file_table_is_incomplete(tmp_path: Path) -> None:
    folder = _write_stryker_shard(
        tmp_path, 0, {"src/a.ts": [_mutant(1, "Killed")]}, shard_count=1
    )
    text = json.dumps({"schemaVersion": "1.0", "files": []})
    (folder / "mutation.json").write_text(text, "utf-8")
    evidence = json.loads((folder / "SHARD_EVIDENCE.json").read_text("utf-8"))
    evidence["reportSha256"] = hashlib.sha256(text.encode()).hexdigest()
    (folder / "SHARD_EVIDENCE.json").write_text(json.dumps(evidence), "utf-8")

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=1,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=None,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    assert "no file table" in _reasons(record)


def test_unsafe_report_files_are_incomplete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    folder = _write_stryker_shard(
        tmp_path, 0, {"src/a.ts": [_mutant(1, "Killed")]}, shard_count=1
    )
    arguments: dict[str, Any] = {
        "expected_shards": 1,
        "workflow_run_id": RUN_ID,
        "run_attempt": 1,
        "source_sha": None,
        "classifier": CLASSIFIER,
        "generated_at": NOW,
    }

    monkeypatch.setattr(mr, "MAX_REPORT_BYTES", 5)
    assert "exceeds the size bound" in _reasons(
        mr.build_stryker_record(tmp_path, **arguments)
    )
    monkeypatch.setattr(mr, "MAX_REPORT_BYTES", 10_000_000)

    original = Path.read_bytes

    def refuse(self: Path) -> bytes:
        if self.name == "mutation.json":
            raise PermissionError("denied")
        return original(self)

    monkeypatch.setattr(Path, "read_bytes", refuse)
    assert "cannot be read" in _reasons(mr.build_stryker_record(tmp_path, **arguments))
    monkeypatch.undo()

    report = folder / "mutation.json"
    report.unlink()
    report.mkdir()
    assert "not a regular file" in _reasons(
        mr.build_stryker_record(tmp_path, **arguments)
    )


def test_attempt_rules_reject_future_and_duplicate_shards(tmp_path: Path) -> None:
    _write_stryker_shard(
        tmp_path, 0, {"src/a.ts": [_mutant(1, "Killed")]}, shard_count=2, attempt=3
    )
    _write_stryker_shard(
        tmp_path, 1, {"src/b.ts": [_mutant(1, "Killed")]}, shard_count=2
    )
    _write_stryker_shard(
        tmp_path,
        1,
        {"src/b.ts": [_mutant(1, "Killed")]},
        shard_count=2,
        directory="duplicate",
    )

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=2,
        workflow_run_id=RUN_ID,
        run_attempt=2,
        source_sha=None,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    reasons = _reasons(record)
    assert "shard-000: produced by a later attempt" in reasons
    assert "shard-001: duplicate attempt 1" in reasons
    assert "missing shard-000" in reasons


def test_non_terminal_and_overlapping_mutants_are_incomplete(tmp_path: Path) -> None:
    _write_stryker_shard(
        tmp_path,
        0,
        {"src/a.ts": [_mutant(1, "Killed"), _mutant(2, "Pending"), _mutant(3, None)]},
        shard_count=2,
    )
    _write_stryker_shard(
        tmp_path, 1, {"src/a.ts": [_mutant(1, "Killed")]}, shard_count=2
    )

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=2,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=None,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    reasons = _reasons(record)
    assert "shard-000: mutant status 'Pending' is not terminal" in reasons
    assert "shard-000: mutant status None is not terminal" in reasons
    assert "is assigned to two shards" in reasons
    assert "shard-001: report holds 0 terminal mutants, evidence declares 1" in reasons
    assert "shard-000: report holds 1 terminal mutants, evidence declares 3" in reasons


@pytest.mark.parametrize(
    "files",
    [
        {"src/a.ts": [{"status": "Killed"}]},
        {"src/a.ts": ["not-a-mutant"]},
        {"src/a.ts": [{**_mutant(1, "Killed"), "location": 3}]},
        {"src/a.ts": [{**_mutant(1, "Killed"), "mutatorName": 3}]},
        {"src/a.ts": [{**_mutant(1, "Killed"), "location": {"start": {}, "end": {}}}]},
        {
            "src/a.ts": [
                {
                    **_mutant(1, "Killed"),
                    "location": {
                        "start": {"line": True, "column": 1},
                        "end": {"line": 1, "column": 1},
                    },
                }
            ]
        },
        {"src/a.ts": "not-a-file-report"},
        {"src/a.ts": {"mutants": "not-a-list"}},
    ],
)
def test_malformed_mutants_make_the_record_incomplete(
    tmp_path: Path, files: dict[str, Any]
) -> None:
    _write_stryker_shard(tmp_path, 0, files, shard_count=1, mutant_count=1)

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=1,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=None,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    assert "malformed" in _reasons(record)


def test_shards_must_agree_on_provenance_and_source(tmp_path: Path) -> None:
    _write_stryker_shard(
        tmp_path, 0, {"src/a.ts": [_mutant(1, "Killed")]}, shard_count=2
    )
    _write_stryker_shard(
        tmp_path,
        1,
        {"src/b.ts": [_mutant(1, "Killed")]},
        shard_count=2,
        preflight="c" * 64,
        sha="d" * 40,
    )

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=2,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=SHA,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    reasons = _reasons(record)
    assert "shards disagree on preflightDigest" in reasons
    assert "shards disagree on sourceHeadSha" in reasons
    assert "produced from a different source sha" in reasons


def test_reports_without_mutants_are_incomplete(tmp_path: Path) -> None:
    _write_stryker_shard(tmp_path, 0, {"src/a.ts": []}, shard_count=1, mutant_count=0)

    record = mr.build_stryker_record(
        tmp_path,
        expected_shards=1,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=None,
        classifier=CLASSIFIER,
        generated_at=NOW,
    )

    assert "the reports contain no mutants" in _reasons(record)


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"workflow_run_id": "0"}, "workflow run id"),
        ({"workflow_run_id": "abc"}, "workflow run id"),
        ({"run_attempt": 0}, "run attempt"),
        ({"run_attempt": True}, "run attempt"),
        ({"source_sha": "ABC"}, "source sha"),
        ({"expected_shards": 0}, "expected shard count"),
        ({"expected_shards": True}, "expected shard count"),
    ],
)
def test_build_rejects_invalid_arguments(
    tmp_path: Path, overrides: dict[str, Any], message: str
) -> None:
    arguments: dict[str, Any] = {
        "expected_shards": 1,
        "workflow_run_id": RUN_ID,
        "run_attempt": 1,
        "source_sha": None,
        "classifier": CLASSIFIER,
        "generated_at": NOW,
    }
    arguments.update(overrides)

    with pytest.raises(mr.RecordError, match=message):
        mr.build_stryker_record(tmp_path, **arguments)


def test_incomplete_reasons_are_bounded() -> None:
    record = _record(
        {}, reasons=[f"reason {index} " + "x" * 400 for index in range(25)]
    )

    assert len(record["incomplete_reasons"]) == mr._MAX_REASONS + 1
    assert all(
        len(reason) <= mr._MAX_REASON_CHARS for reason in record["incomplete_reasons"]
    )
    assert record["incomplete_reasons"][-1] == "5 further reasons omitted"
    mr.verify_record(record)


# ---------------------------------------------------------------------------
# mutmut record construction
# ---------------------------------------------------------------------------


def test_complete_mutmut_run_counts_type_check_kills_per_module(tmp_path: Path) -> None:
    _write_mutmut_shards(tmp_path, MUTMUT_SHARDS)

    record = _mutmut_record(tmp_path)

    assert record["complete"] is True
    assert set(record["files"]) == {
        "app/core/security.py",
        "app/services/news.py",
    }
    assert record["files"]["app/core/security.py"]["tier0"] is True
    assert record["scopes"]["total"]["counts"]["killed"] == 3
    assert record["scopes"]["total"]["counts"]["survived"] == 1
    assert record["scopes"]["tier0"]["counts"]["killed"] == 2
    assert record["scopes"]["component:python"]["counts"]["survived"] == 1
    assert record["run"]["shards_present"] == [1, 2]
    mr.verify_record(record)


def test_mutmut_shard_count_mismatch_is_incomplete(tmp_path: Path) -> None:
    _write_mutmut_shards(tmp_path, MUTMUT_SHARDS)

    record = _mutmut_record(tmp_path, expected_shards=3)

    assert "exact shards are not a complete universe" in _reasons(record)
    assert "expected 3 exact mutation shards, found 2" in _reasons(record)
    assert record["run"]["shards_present"] == []


def test_mutmut_universe_gap_is_incomplete(tmp_path: Path) -> None:
    _write_mutmut_shards(tmp_path, MUTMUT_SHARDS, universe_extra=3)

    assert "do not cover the complete universe" in _reasons(_mutmut_record(tmp_path))


def test_mutmut_non_terminal_statuses_make_the_run_incomplete(tmp_path: Path) -> None:
    shards = [
        [
            ("app.a.x_f__mutmut_1", "killed"),
            ("app.a.x_f__mutmut_2", "timeout"),
            ("app.a.x_f__mutmut_3", "no tests"),
        ]
    ]
    _write_mutmut_shards(tmp_path, shards)

    record = _mutmut_record(tmp_path, expected_shards=1)

    assert "incomplete mutmut statuses: timeout=1, no_tests=1" in _reasons(record)


def test_mutmut_results_must_parse_strictly_and_match_the_merge(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    paths = _write_mutmut_shards(tmp_path, MUTMUT_SHARDS)
    results = paths[0].parent / "mutmut-exact-evidence" / "selected-results.json"
    original = results.read_text("utf-8")
    results.write_text(
        original.replace(
            '"schema_version": 1', '"schema_version": 1, "schema_version": 1', 1
        ),
        "utf-8",
    )

    assert "duplicate JSON key" in _reasons(_mutmut_record(tmp_path))

    results.write_text(original, "utf-8")
    monkeypatch.setattr(mr, "_MUTMUT_STATUS_FIELDS", {"survived": "survived"})
    assert "disagree with the merged statistics" in _reasons(_mutmut_record(tmp_path))


def test_mutmut_arguments_are_validated(tmp_path: Path) -> None:
    with pytest.raises(mr.RecordError, match="workflow run id"):
        _mutmut_record(tmp_path, workflow_run_id="x")


# ---------------------------------------------------------------------------
# Record verification
# ---------------------------------------------------------------------------


def _good() -> dict[str, Any]:
    return _record(
        {
            "src/a.ts": _entry(9, 1, tier0=True, key="a"),
            "src/b.ts": _entry(5, 0, key="b"),
        }
    )


def _resign(record: dict[str, Any]) -> dict[str, Any]:
    unsigned = {k: v for k, v in record.items() if k != "record_sha256"}
    record["record_sha256"] = mr._sha256(mr._canonical(unsigned))
    return record


def _mutate(path: list[Any], value: Any) -> Any:
    def apply(record: dict[str, Any]) -> None:
        target: Any = record
        for step in path[:-1]:
            target = target[step]
        if value is KeyError:
            del target[path[-1]]
        else:
            target[path[-1]] = value

    return apply


@pytest.mark.parametrize(
    "mutation",
    [
        _mutate(["extra"], 1),
        _mutate(["schema_version"], 2),
        _mutate(["tool"], "pytest"),
        _mutate(["generated_at"], "yesterday"),
        _mutate(["generated_at"], 5),
        _mutate(["run"], []),
        _mutate(["run", "workflow_run_id"], "0"),
        _mutate(["run", "workflow_run_id"], 5),
        _mutate(["run", "run_attempt"], 0),
        _mutate(["run", "run_attempt"], True),
        _mutate(["run", "source_sha"], "xyz"),
        _mutate(["run", "source_sha"], 5),
        _mutate(["run", "shard_count"], -1),
        _mutate(["run", "shards_present"], "all"),
        _mutate(["run", "shards_present"], [-1]),
        _mutate(["run", "extra"], 1),
        _mutate(["complete"], False),
        _mutate(["complete"], 1),
        _mutate(["incomplete_reasons"], "none"),
        _mutate(["incomplete_reasons"], [1]),
        _mutate(["files"], []),
        _mutate(["scopes"], []),
        _mutate(["files"], {}),
        _mutate(["files", "src/a.ts"], 5),
        _mutate(["files", "src/a.ts", "component"], 5),
        _mutate(["files", "src/a.ts", "tier0"], "yes"),
        _mutate(["files", "src/a.ts", "universe_sha256"], "short"),
        _mutate(["files", "src/a.ts", "universe_sha256"], 5),
        _mutate(["files", "src/a.ts", "extra"], 1),
        _mutate(["files", "src/a.ts", "counts"], []),
        _mutate(["files", "src/a.ts", "counts", "killed"], -1),
        _mutate(["files", "src/a.ts", "counts", "killed"], True),
        _mutate(["files", "src/a.ts", "counts", "killed"], KeyError),
        _mutate(["files", "src/a.ts", "counts", "killed"], 0),
        _mutate(["scopes", "total", "counts", "killed"], 99),
        _mutate(["scopes", "tier0"], KeyError),
    ],
)
def test_verify_record_rejects_every_malformed_shape(mutation: Any) -> None:
    record = _good()
    mutation(record)

    with pytest.raises(mr.RecordError):
        mr.verify_record(record)


def test_zero_counter_file_entry_is_rejected() -> None:
    record = _good()
    for name in mr.COUNT_FIELDS:
        record["files"]["src/a.ts"]["counts"][name] = 0

    with pytest.raises(mr.RecordError, match="has no mutants"):
        mr.verify_record(record)


def test_incomplete_record_may_not_carry_scores() -> None:
    record = _record({}, reasons=["shard-000 is missing"])
    record["files"] = {"src/a.ts": _entry(1, 0)}

    with pytest.raises(mr.RecordError, match="must not carry scores"):
        mr.verify_record(record)


def test_load_record_reads_verified_files_only(tmp_path: Path) -> None:
    path = tmp_path / "record.json"
    path.write_text(json.dumps(_good()), "utf-8")
    assert mr.load_record(path)["tool"] == "stryker"

    path.write_text("[]", "utf-8")
    with pytest.raises(mr.RecordError, match="JSON object"):
        mr.load_record(path)
    with pytest.raises(mr.RecordError, match="not a regular file"):
        mr.load_record(tmp_path)
    with pytest.raises(mr.RecordError, match="not a regular file"):
        mr.load_record(tmp_path / "missing.json")


# ---------------------------------------------------------------------------
# Baseline selection
# ---------------------------------------------------------------------------


def _numbered(run_id: str, attempt: int = 1, **kwargs: Any) -> dict[str, Any]:
    return _record({"src/a.ts": _entry(9, 1)}, run_id=run_id, attempt=attempt, **kwargs)


def test_baseline_is_the_newest_complete_older_run() -> None:
    incomplete = _numbered("190", reasons=["shard-001 is missing"])
    candidates: list[object] = [
        {"not": "a record"},
        _numbered("150"),
        _numbered("170", 2),
        _numbered("170", 1),
        incomplete,
        _numbered("185", tool="mutmut"),
        _numbered("200"),
        _numbered("210"),
    ]

    baseline, skipped = mr.select_baseline(
        candidates, tool="stryker", current_run_id="200"
    )

    assert baseline is not None
    assert (baseline["run"]["workflow_run_id"], baseline["run"]["run_attempt"]) == (
        "170",
        2,
    )
    text = "\n".join(skipped)
    assert "candidate 0: record has an unexpected shape" in text
    assert "run 190: incomplete, never a baseline" in text
    assert "run 185: belongs to mutmut" in text
    assert "run 200: is not older than the current run" in text
    assert "run 210: is not older than the current run" in text


def test_no_baseline_is_none_not_an_incomplete_run() -> None:
    baseline, skipped = mr.select_baseline(
        [_numbered("190", reasons=["incomplete"])],
        tool="stryker",
        current_run_id="200",
    )

    assert baseline is None
    assert skipped == ["run 190: incomplete, never a baseline"]
    assert mr.select_baseline([], tool="stryker", current_run_id="1") == (None, [])


def _scored(
    run_id: str, killed: int, survived: int, attempt: int = 1, **kwargs: Any
) -> dict[str, Any]:
    return _record(
        {"src/a.ts": _entry(killed, survived)},
        run_id=run_id,
        attempt=attempt,
        **kwargs,
    )


def _ran(record: dict[str, Any] | None) -> tuple[str, int] | None:
    if record is None:
        return None
    return record["run"]["workflow_run_id"], record["run"]["run_attempt"]


def test_a_regressed_night_never_becomes_the_baseline() -> None:
    passing = _scored("100", 90, 10)
    regressed = _scored("110", 80, 20)

    baseline, skipped = mr.select_baseline(
        [regressed, passing], tool="stryker", current_run_id="120"
    )

    assert _ran(baseline) == ("100", 1)
    assert len(skipped) == 1
    assert skipped[0].startswith("run 110: regressed, never a baseline (")
    # The next night is as bad as the regressed one: against the last passing
    # night that is still a regression, against the regressed one it was not.
    current = _scored("120", 79, 21)
    assert not mr.compare_records(current, baseline).passed
    assert mr.compare_records(current, regressed).passed


def test_the_baseline_is_the_newest_night_that_passed_its_own_check() -> None:
    first = _scored("100", 90, 10)
    regressed = _scored("110", 80, 20)
    recovered = _scored("120", 895, 105)  # 89.5 %: within a point of the first
    regressed_again = _scored("130", 70, 30)

    baseline, skipped = mr.select_baseline(
        [regressed_again, recovered, regressed, first],
        tool="stryker",
        current_run_id="140",
    )

    assert _ran(baseline) == ("120", 1)
    assert len(skipped) == 2
    assert {item.split(":")[0] for item in skipped} == {"run 110", "run 130"}
    assert all("regressed, never a baseline" in item for item in skipped)


def test_the_replay_judges_each_night_with_the_current_allowed_drop() -> None:
    nights = [_scored("100", 90, 10), _scored("110", 80, 20)]

    strict, _ = mr.select_baseline(nights, tool="stryker", current_run_id="120")
    lenient, skipped = mr.select_baseline(
        nights,
        tool="stryker",
        current_run_id="120",
        max_drop_pp=Fraction(10),
    )

    assert _ran(strict) == ("100", 1)
    assert _ran(lenient) == ("110", 1)
    assert skipped == []


def test_the_oldest_complete_night_starts_the_chain() -> None:
    only = _scored("100", 50, 50)

    baseline, skipped = mr.select_baseline(
        [only, _scored("90", 40, 60, reasons=["gap"])],
        tool="stryker",
        current_run_id="120",
    )

    assert _ran(baseline) == ("100", 1)
    assert skipped == ["run 90: incomplete, never a baseline"]


def test_later_attempts_of_one_run_are_judged_in_order() -> None:
    first = _scored("100", 90, 10, attempt=1)
    worse = _scored("100", 70, 30, attempt=2)

    baseline, skipped = mr.select_baseline(
        [worse, first], tool="stryker", current_run_id="120"
    )

    assert _ran(baseline) == ("100", 1)
    assert skipped[0].startswith("run 100: regressed, never a baseline")


# ---------------------------------------------------------------------------
# The regression rule
# ---------------------------------------------------------------------------


def _statuses(verdict: mr.Verdict) -> dict[str, str]:
    return {item.scope: item.status for item in verdict.scopes}


def test_identical_runs_pass_and_report_every_scope() -> None:
    record = _good()

    verdict = mr.compare_records(record, _record(record["files"], run_id="100"))

    assert verdict.passed is True
    assert _statuses(verdict) == {
        "component:frontend": "ok",
        "tier0": "ok",
        "total": "ok",
    }
    assert verdict.summary == "no scope fell by more than 1 pp"
    assert all(item.universe_changed is False for item in verdict.scopes)


def test_first_complete_run_passes_without_a_baseline() -> None:
    verdict = mr.compare_records(_good(), None)

    assert verdict.passed is True
    assert verdict.scopes == ()
    assert "becomes the baseline" in verdict.summary


def test_incomplete_current_run_never_passes() -> None:
    incomplete = _numbered("200", reasons=["1/64 shards are present"])

    for baseline in (None, _numbered("100")):
        verdict = mr.compare_records(incomplete, baseline)
        assert verdict.passed is False
        assert verdict.summary.startswith("current run is incomplete: 1/64")


def test_baseline_must_be_complete_and_comparable() -> None:
    with pytest.raises(mr.RecordError, match="incomplete record cannot be a baseline"):
        mr.compare_records(_good(), _numbered("100", reasons=["gap"]))
    with pytest.raises(mr.RecordError, match="different tools"):
        mr.compare_records(_good(), _numbered("100", tool="mutmut"))
    with pytest.raises(mr.RecordError, match="must not be negative"):
        mr.compare_records(_good(), None, max_drop_pp=Fraction(-1))
    broken = _numbered("100")
    broken["generated_at"] = "2020-01-01T00:00:00Z"
    with pytest.raises(mr.RecordError, match="digest does not match"):
        mr.compare_records(_good(), broken)


def _pair(before: tuple[int, int], after: tuple[int, int], **kwargs: Any) -> mr.Verdict:
    older = _record({"src/a.ts": _entry(*before)}, run_id="100")
    newer = _record({"src/a.ts": _entry(*after)})
    return mr.compare_records(newer, older, **kwargs)


def test_a_drop_of_exactly_one_point_passes_and_more_fails() -> None:
    assert _pair((100, 0), (99, 1)).passed is True
    failing = _pair((100, 0), (98, 2))
    assert failing.passed is False
    assert _statuses(failing) == {
        "component:frontend": "regression",
        "total": "regression",
    }
    assert failing.summary == "2 scope(s) regressed: component:frontend, total"
    assert failing.scopes[0].drop_pp == Fraction(2)
    assert _pair((100, 0), (98, 2), max_drop_pp=Fraction(2)).passed is True
    assert _pair((10000, 0), (9899, 101)).passed is False
    assert _pair((10000, 0), (9900, 100)).passed is True


def test_improvements_and_equal_scores_pass() -> None:
    assert _pair((90, 10), (95, 5)).passed is True
    assert _pair((90, 10), (90, 10)).passed is True


def test_a_small_tier0_scope_regresses_while_the_total_holds() -> None:
    older = _record(
        {
            "src/auth.ts": _entry(100, 0, tier0=True, key="t"),
            "src/big.ts": _entry(10000, 0, key="b"),
        },
        run_id="100",
    )
    newer = _record(
        {
            "src/auth.ts": _entry(99, 1, tier0=True, key="t2"),
            "src/big.ts": _entry(10000, 0, key="b"),
        }
    )
    newer["files"]["src/auth.ts"]["counts"]["survived"] = 5
    newer = _resign_scopes(newer)

    verdict = mr.compare_records(newer, older)

    assert _statuses(verdict)["total"] == "ok"
    assert _statuses(verdict)["tier0"] == "regression"
    assert verdict.passed is False


def _resign_scopes(record: dict[str, Any]) -> dict[str, Any]:
    record["scopes"] = mr._scopes_from_files(record["files"])
    return _resign(record)


def test_new_tests_cannot_dilute_a_weaker_unchanged_file() -> None:
    older = _record({"src/a.ts": _entry(100, 0, key="same")}, run_id="100")
    newer = _record(
        {
            "src/a.ts": _entry(90, 10, key="same"),
            "src/new.ts": _entry(1000, 0, key="added"),
        }
    )

    verdict = mr.compare_records(newer, older)

    total = next(item for item in verdict.scopes if item.scope == "total")
    assert total.status == "regression-unchanged-files"
    assert total.drop_pp is not None and total.drop_pp < 1
    assert total.unchanged_drop_pp == Fraction(10)
    assert total.universe_changed is True
    assert verdict.passed is False


def test_deleting_tested_code_is_reported_as_a_changed_universe() -> None:
    older = _record(
        {
            "src/gone.ts": _entry(100, 0, key="gone"),
            "src/a.ts": _entry(90, 10, key="a"),
        },
        run_id="100",
    )
    newer = _record({"src/a.ts": _entry(90, 10, key="a")})

    verdict = mr.compare_records(newer, older)

    total = next(item for item in verdict.scopes if item.scope == "total")
    assert total.status == "regression"
    assert total.universe_changed is True
    assert (total.baseline_viable, total.current_viable) == (200, 100)
    assert total.unchanged_drop_pp == Fraction(0)


def test_unchanged_files_are_matched_by_content_and_classification() -> None:
    older = _record(
        {
            "src/a.ts": _entry(100, 0, key="a"),
            "src/b.ts": _entry(100, 0, key="b"),
            "src/c.ts": _entry(100, 0, key="c", tier0=True),
        },
        run_id="100",
    )
    newer = _record(
        {
            "src/a.ts": _entry(100, 0, key="a2"),
            "src/b.ts": _entry(100, 0, key="b", component="other"),
            "src/c.ts": _entry(100, 0, key="c", tier0=False),
            "src/d.ts": _entry(100, 0, key="d"),
        }
    )

    verdict = mr.compare_records(newer, older)

    total = next(item for item in verdict.scopes if item.scope == "total")
    assert total.unchanged_drop_pp is None
    assert total.status == "ok"
    assert _statuses(verdict)["tier0"] == "scope-lost"
    assert _statuses(verdict)["component:other"] == "new-scope"


def test_a_scope_that_loses_its_universe_fails_closed() -> None:
    older = _record(
        {
            "src/a.ts": _entry(10, 0, key="a"),
            "src/lost.ts": _entry(10, 0, key="x", component="python", tier0=True),
        },
        run_id="100",
    )
    newer = _record({"src/a.ts": _entry(10, 0, key="a")})

    verdict = mr.compare_records(newer, older)

    assert _statuses(verdict) == {
        "component:frontend": "ok",
        "component:python": "scope-lost",
        "tier0": "scope-lost",
        "total": "ok",
    }
    assert verdict.passed is False
    lost = verdict.scopes[1]
    assert lost.current_score is None and lost.drop_pp is None


def test_scope_without_viable_mutants_has_no_baseline() -> None:
    only_excluded = _entry(0, 0, key="e")
    only_excluded["counts"]["compile_error"] = 3
    older = _record(
        {"src/a.ts": _entry(10, 0, key="a"), "src/e.ts": only_excluded},
        run_id="100",
    )
    older["files"]["src/e.ts"].update({"component": "python", "tier0": True})
    older = _resign_scopes(older)
    newer = _record(
        {
            "src/a.ts": _entry(10, 0, key="a"),
            "src/e.ts": _entry(10, 0, key="e", component="python", tier0=True),
        }
    )

    verdict = mr.compare_records(newer, older)

    assert _statuses(verdict)["tier0"] == "no-baseline"
    assert _statuses(verdict)["component:python"] == "no-baseline"
    assert verdict.passed is True


def test_new_scopes_are_reported_but_never_gated() -> None:
    older = _record({"src/a.ts": _entry(10, 0, key="a")}, run_id="100")
    newer = _record(
        {
            "src/a.ts": _entry(10, 0, key="a"),
            "src/t.ts": _entry(5, 0, key="t", tier0=True),
        }
    )

    assert _statuses(mr.compare_records(newer, older))["tier0"] == "new-scope"
    assert mr.compare_records(newer, older).passed is True


# ---------------------------------------------------------------------------
# Reporting and the command line
# ---------------------------------------------------------------------------


def test_markdown_summary_lists_each_scope() -> None:
    older = _record({"src/a.ts": _entry(100, 0)}, run_id="100")
    newer = _record({"src/a.ts": _entry(90, 10)})

    text = mr.render_markdown(mr.compare_records(newer, older), newer)

    assert text.startswith("### Mutation regression check (stryker, run 200)")
    assert "**FAIL**" in text
    assert (
        "| `total` | 100.00% | 90.00% | +10.00 | +10.00 | no | **regression** |" in text
    )
    none = mr.render_markdown(mr.compare_records(newer, None), newer)
    assert "**PASS**" in none and "| Scope |" not in none
    assert mr.format_percent(None) == "—"


def _cli(*arguments: object) -> int:
    return mr.main([str(argument) for argument in arguments])


def test_cli_builds_and_compares_stryker_records(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    evidence = tmp_path / "evidence"
    _stryker_run(evidence)
    output = tmp_path / "out" / "record.json"

    code = _cli(
        "build",
        "--tool",
        "stryker",
        "--input-root",
        evidence,
        "--expected-shards",
        3,
        "--workflow-run-id",
        RUN_ID,
        "--run-attempt",
        1,
        "--source-sha",
        SHA,
        "--repository-root",
        ROOT,
        "--output",
        output,
    )

    assert code == 0
    assert "stryker record complete: 3 files" in capsys.readouterr().out
    record = mr.load_record(output)
    assert record["complete"] is True
    assert record["generated_at"].endswith("Z")

    verdict = tmp_path / "verdict.json"
    summary = tmp_path / "summary.md"
    code = _cli(
        "compare",
        "--current",
        output,
        "--verdict-output",
        verdict,
        "--summary-output",
        summary,
    )

    assert code == 0
    assert json.loads(verdict.read_text("utf-8"))["passed"] is True
    assert "becomes the baseline" in summary.read_text("utf-8")
    assert _cli("compare", "--current", output, "--require-baseline") == 1
    assert "no earlier passing complete run was found" in capsys.readouterr().out


def test_cli_compare_uses_the_newest_complete_record_in_a_directory(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    history = tmp_path / "history"
    history.mkdir()
    older = _record({"src/a.ts": _entry(100, 0)}, run_id="100")
    (history / "good.json").write_text(json.dumps(older), "utf-8")
    (history / "junk.json").write_text("[]", "utf-8")
    (history / "incomplete.json").write_text(
        json.dumps(_numbered("150", reasons=["gap"])), "utf-8"
    )
    current = tmp_path / "current.json"
    current.write_text(json.dumps(_record({"src/a.ts": _entry(97, 3)})), "utf-8")

    code = _cli(
        "compare",
        "--current",
        current,
        "--baseline-dir",
        history,
        "--require-baseline",
        "--max-drop-pp",
        "2.5",
    )

    captured = capsys.readouterr()
    assert code == 1
    assert "**FAIL**" in captured.out
    assert "skipped junk.json: record must be a JSON object" in captured.err
    assert "skipped run 150: incomplete, never a baseline" in captured.err
    assert (
        _cli(
            "compare",
            "--current",
            current,
            "--baseline-dir",
            history,
            "--max-drop-pp",
            "3",
        )
        == 0
    )


def test_cli_compare_skips_a_regressed_night_in_a_directory(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    history = tmp_path / "history"
    history.mkdir()
    (history / "passing.json").write_text(json.dumps(_scored("100", 90, 10)), "utf-8")
    (history / "regressed.json").write_text(json.dumps(_scored("110", 80, 20)), "utf-8")
    current = tmp_path / "current.json"
    current.write_text(json.dumps(_scored("120", 79, 21)), "utf-8")

    code = _cli(
        "compare", "--current", current, "--baseline-dir", history, "--require-baseline"
    )

    captured = capsys.readouterr()
    assert code == 1
    assert "**FAIL**" in captured.out
    assert "skipped run 110: regressed, never a baseline" in captured.err
    # With the regressed night as the norm the same score would have passed.
    assert (
        _cli(
            "compare",
            "--current",
            current,
            "--baseline",
            history / "regressed.json",
        )
        == 0
    )


def test_cli_compare_with_an_explicit_baseline_and_bad_inputs(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    older = tmp_path / "older.json"
    newer = tmp_path / "newer.json"
    older.write_text(
        json.dumps(_record({"src/a.ts": _entry(10, 0)}, run_id="100")), "utf-8"
    )
    newer.write_text(json.dumps(_record({"src/a.ts": _entry(10, 0)})), "utf-8")

    assert _cli("compare", "--current", newer, "--baseline", older) == 0
    capsys.readouterr()
    assert _cli("compare", "--current", newer, "--max-drop-pp", "many") == 2
    assert "--max-drop-pp must be a decimal number" in capsys.readouterr().err
    assert _cli("compare", "--current", newer, "--max-drop-pp", "1/0") == 2
    assert _cli("compare", "--current", tmp_path / "absent.json") == 2
    assert "ERROR:" in capsys.readouterr().err
    assert (
        _cli("compare", "--current", newer, "--baseline", tmp_path / "absent.json") == 2
    )

    incomplete = tmp_path / "incomplete.json"
    incomplete.write_text(json.dumps(_numbered("200", reasons=["gap"])), "utf-8")
    assert _cli("compare", "--current", incomplete, "--baseline", older) == 1
    assert "current run is incomplete: gap" in capsys.readouterr().out


def test_cli_build_reports_incomplete_runs_and_mutmut(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _write_mutmut_shards(tmp_path / "mutmut", MUTMUT_SHARDS)
    output = tmp_path / "mutmut-record.json"
    base = [
        "build",
        "--tool",
        "mutmut",
        "--workflow-run-id",
        RUN_ID,
        "--run-attempt",
        "1",
        "--repository-root",
        ROOT,
        "--generated-at",
        NOW,
        "--output",
        output,
    ]

    assert _cli(*base, "--input-root", tmp_path / "mutmut", "--expected-shards", 2) == 0
    assert "mutmut record complete: 2 files" in capsys.readouterr().out
    assert mr.load_record(output)["tool"] == "mutmut"

    assert _cli(*base, "--input-root", tmp_path / "mutmut", "--expected-shards", 5) == 0
    printed = capsys.readouterr().out
    assert "mutmut record INCOMPLETE: 0 files" in printed
    assert "  - exact shards are not a complete universe" in printed

    assert (
        _cli(
            *base,
            "--input-root",
            tmp_path,
            "--expected-shards",
            2,
            "--source-sha",
            "no",
        )
        == 2
    )
    assert "source sha" in capsys.readouterr().err
    assert (
        _cli(
            *base,
            "--input-root",
            tmp_path,
            "--expected-shards",
            2,
            "--repository-root",
            tmp_path,
        )
        == 2
    )
    assert "cannot read the quality policy" in capsys.readouterr().err


def test_module_runs_as_a_script(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(sys, "argv", ["mutation_regression.py", "--help"])

    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(
            str(ROOT / "scripts/quality/mutation_regression.py"), run_name="__main__"
        )

    assert exit_info.value.code == 0
    assert "usage:" in capsys.readouterr().out


# ---------------------------------------------------------------------------
# Registered equivalent mutants are never survivors in a record (ADR-061)
# ---------------------------------------------------------------------------

CLIENT_SOURCE = "".join(f"export const v{index} = ''\n" for index in range(12))
CLIENT_PATH = "frontend/src/api/client.ts"
THING_PATH = "frontend/src/hooks/useThing.ts"
NEWS_SOURCE = "def list(page: int) -> int:\n    return page + 1\n"
MUTMUT_VERSION = "3.8.0"
SURVIVOR = "app.services.news.x_list__mutmut_1"
UNTESTED = "app.services.news.x_list__mutmut_3"


def _tree(tmp_path: Path) -> Path:
    """The sources of the commit a run was built from."""

    root = tmp_path / "source"
    for relative, text in (
        (CLIENT_PATH, CLIENT_SOURCE),
        (THING_PATH, CLIENT_SOURCE),
        ("app/services/news.py", NEWS_SOURCE),
    ):
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text.encode("utf-8"))
    return root


def _frontend_record(root: Path, path: str, line: int, status: str) -> dict[str, Any]:
    """The record for ``_mutant(line, status)`` (one-based report, zero-based record)."""

    identity = {
        "path": path,
        "mutator": "StringLiteral",
        "replacement": '""',
        "start": {"line": line - 1, "column": 0},
        "end": {"line": line - 1, "column": 8},
    }
    source = (root / path).read_bytes().decode("utf-8")
    return {
        "lane": "frontend",
        "status": status,
        **identity,
        "fingerprint": equivalents.frontend_fingerprint(source=source, **identity),
        "reason": "The literal is never observed.",
        "evidence": "docs/adr/ADR-061-per-mutant-equivalent-registry.md",
        "approved_by": "claude-orchestrator",
        "approved_on": "2026-12-10",
        "expires_on": "2027-02-01",
    }


def _backend_equivalent(root: Path, mutant: str, status: str) -> dict[str, Any]:
    source = (root / "app/services/news.py").read_bytes().decode("utf-8")
    return {
        "lane": "backend",
        "path": "app/services/news.py",
        "status": status,
        "mutant": mutant,
        "mutmut_version": MUTMUT_VERSION,
        "fingerprint": equivalents.backend_fingerprint(
            path="app/services/news.py",
            mutant=mutant,
            mutmut_version=MUTMUT_VERSION,
            function_source=equivalents.backend_function_source(source, mutant),
        ),
        "reason": "The page number is validated by every caller.",
        "evidence": "tests/test_news.py::test_page_is_validated",
        "approved_by": "claude-orchestrator",
        "approved_on": "2026-12-10",
        "expires_on": "2027-02-01",
    }


def _registry_of(*records: dict[str, Any]) -> dict[str, Any]:
    return {"version": 2, "equivalent_mutants": list(records)}


def _stryker_with(
    tmp_path: Path, *records: dict[str, Any], **overrides: Any
) -> dict[str, Any]:
    root = _tree(tmp_path)
    return _stryker_run(
        tmp_path / "evidence",
        registry=_registry_of(*(record(root) for record in records)),
        source_root=root,
        **overrides,
    )


def _counts(record: dict[str, Any], path: str) -> dict[str, int]:
    return record["files"][path]["counts"]


def test_a_registered_survivor_is_tallied_outside_the_viable_denominator(
    tmp_path: Path,
) -> None:
    plain = _stryker_run(tmp_path / "plain")

    record = _stryker_with(
        tmp_path, lambda root: _frontend_record(root, CLIENT_PATH, 2, "Survived")
    )

    assert record["complete"] is True
    assert _counts(plain, "src/api/client.ts")["survived"] == 1
    counts = _counts(record, "src/api/client.ts")
    assert (counts["killed"], counts["survived"], counts["ignored"]) == (1, 0, 1)
    assert counts["compile_error"] == 1
    assert mr.score_of(record["scopes"]["total"]["counts"]) > mr.score_of(
        plain["scopes"]["total"]["counts"]
    )
    # The mutant is still part of the universe the record digests.
    assert (
        record["files"]["src/api/client.ts"]["universe_sha256"]
        == plain["files"]["src/api/client.ts"]["universe_sha256"]
    )


def test_a_registered_no_coverage_mutant_is_tallied_as_ignored(tmp_path: Path) -> None:
    record = _stryker_with(
        tmp_path, lambda root: _frontend_record(root, THING_PATH, 3, "NoCoverage")
    )

    counts = _counts(record, "src/hooks/useThing.ts")
    assert record["complete"] is True
    assert (counts["no_coverage"], counts["ignored"]) == (0, 2)
    assert (counts["timeout"], counts["runtime_error"]) == (1, 1)


def test_an_unregistered_survivor_stays_a_survivor_when_another_has_a_record(
    tmp_path: Path,
) -> None:
    record = _stryker_with(
        tmp_path, lambda root: _frontend_record(root, THING_PATH, 3, "NoCoverage")
    )

    assert _counts(record, "src/api/client.ts")["survived"] == 1


def _incomplete(record: dict[str, Any]) -> str:
    assert record["complete"] is False
    assert record["files"] == {}
    return "\n".join(record["incomplete_reasons"])


def test_an_expired_record_makes_the_record_incomplete(tmp_path: Path) -> None:
    def expired(root: Path) -> dict[str, Any]:
        return {
            **_frontend_record(root, CLIENT_PATH, 2, "Survived"),
            "approved_on": "2026-09-20",
            "expires_on": "2026-12-16",
        }

    reasons = _incomplete(_stryker_with(tmp_path, expired))

    assert "equivalent registry: equivalent_mutants[0].expires_on must be after" in (
        reasons
    )


def test_a_changed_source_makes_the_record_incomplete(tmp_path: Path) -> None:
    root = _tree(tmp_path)
    registry = _registry_of(_frontend_record(root, CLIENT_PATH, 2, "Survived"))
    (root / CLIENT_PATH).write_bytes(CLIENT_SOURCE.replace("''", "'x'").encode())

    record = _stryker_run(tmp_path / "evidence", registry=registry, source_root=root)

    assert "the fingerprint of its equivalent-registry record differs" in (
        _incomplete(record)
    )


def test_a_missing_source_makes_the_record_incomplete(tmp_path: Path) -> None:
    root = _tree(tmp_path)
    registry = _registry_of(_frontend_record(root, CLIENT_PATH, 2, "Survived"))
    (root / CLIENT_PATH).unlink()

    record = _stryker_run(tmp_path / "evidence", registry=registry, source_root=root)

    assert "cannot read the mutated source" in _incomplete(record)


def test_a_timeout_with_a_record_makes_the_record_incomplete(tmp_path: Path) -> None:
    record = _stryker_with(
        tmp_path, lambda root: _frontend_record(root, THING_PATH, 2, "Survived")
    )

    assert "Timeout can never be registered as equivalent" in _incomplete(record)


@pytest.mark.parametrize(
    ("line", "status", "now"),
    [
        (1, "Survived", "Killed"),
        (3, "Survived", "CompileError"),
        (5, "NoCoverage", "Ignored"),
    ],
)
def test_a_record_for_a_mutant_that_is_now_dead_makes_the_record_incomplete(
    tmp_path: Path, line: int, status: str, now: str
) -> None:
    path = THING_PATH if line == 5 else CLIENT_PATH

    record = _stryker_with(
        tmp_path, lambda root: _frontend_record(root, path, line, status)
    )

    reasons = _incomplete(record)
    assert "equivalent registry: stale record" in reasons
    assert f"(the mutant is now {now})" in reasons


def test_a_record_for_an_absent_mutant_makes_the_record_incomplete(
    tmp_path: Path,
) -> None:
    record = _stryker_with(
        tmp_path, lambda root: _frontend_record(root, CLIENT_PATH, 9, "Survived")
    )

    assert "(no such mutant in this run)" in _incomplete(record)


def test_stale_records_are_not_judged_while_shards_are_missing(tmp_path: Path) -> None:
    root = _tree(tmp_path)
    evidence = tmp_path / "evidence"
    _stryker_run(evidence)
    shutil.rmtree(evidence / f"nightly-frontend-mutation-shard-{RUN_ID}-1-2")

    record = mr.build_stryker_record(
        evidence,
        expected_shards=3,
        workflow_run_id=RUN_ID,
        run_attempt=1,
        source_sha=SHA,
        classifier=CLASSIFIER,
        generated_at=NOW,
        registry=_registry_of(_frontend_record(root, CLIENT_PATH, 9, "Survived")),
        source_root=root,
    )

    reasons = _incomplete(record)
    assert "missing shard-002" in reasons
    assert "stale record" not in reasons


def test_an_invalid_registry_makes_the_stryker_record_incomplete(
    tmp_path: Path,
) -> None:
    record = _stryker_run(
        tmp_path / "evidence",
        registry={"version": 1, "exclusions": [1]},
        source_root=_tree(tmp_path),
    )

    assert "equivalent registry: mutation registry.version must equal 2" in (
        _incomplete(record)
    )


def test_backend_records_do_not_affect_the_stryker_record(tmp_path: Path) -> None:
    root = _tree(tmp_path)
    plain = _stryker_run(tmp_path / "plain")

    record = _stryker_run(
        tmp_path / "evidence",
        registry=_registry_of(_backend_equivalent(root, SURVIVOR, "survived")),
        source_root=root,
    )

    assert record["files"] == plain["files"]


def test_without_a_registry_the_stryker_record_is_unchanged(tmp_path: Path) -> None:
    assert _counts(_stryker_run(tmp_path), "src/api/client.ts")["survived"] == 1


MUTMUT_REGISTRY_SHARDS = [
    *MUTMUT_SHARDS,
    [(UNTESTED, "no tests")],
]


def _mutmut_with(
    tmp_path: Path,
    records: list[Any],
    *,
    shards: list[list[tuple[str, str]]] | None = None,
    **overrides: Any,
) -> dict[str, Any]:
    root = _tree(tmp_path)
    _write_mutmut_shards(tmp_path / "shards", shards or MUTMUT_SHARDS)
    return _mutmut_record(
        tmp_path / "shards",
        expected_shards=len(shards or MUTMUT_SHARDS),
        registry=_registry_of(*(record(root) for record in records)),
        source_root=root,
        mutmut_version=MUTMUT_VERSION,
        **overrides,
    )


def test_a_registered_backend_survivor_is_tallied_outside_the_denominator(
    tmp_path: Path,
) -> None:
    record = _mutmut_with(
        tmp_path, [lambda root: _backend_equivalent(root, SURVIVOR, "survived")]
    )

    assert record["complete"] is True
    counts = _counts(record, "app/services/news.py")
    assert (counts["killed"], counts["survived"], counts["ignored"]) == (1, 0, 1)
    assert mr.score_of(record["scopes"]["total"]["counts"]) == 1


def test_a_registered_untested_mutant_is_tallied_as_ignored_not_incomplete(
    tmp_path: Path,
) -> None:
    unregistered = _mutmut_with(
        tmp_path / "plain",
        [lambda root: _backend_equivalent(root, SURVIVOR, "survived")],
        shards=MUTMUT_REGISTRY_SHARDS,
    )
    assert "incomplete mutmut statuses: no_tests=1" in _incomplete(unregistered)

    record = _mutmut_with(
        tmp_path / "registered",
        [
            lambda root: _backend_equivalent(root, SURVIVOR, "survived"),
            lambda root: _backend_equivalent(root, UNTESTED, "no tests"),
        ],
        shards=MUTMUT_REGISTRY_SHARDS,
    )

    assert record["complete"] is True
    counts = _counts(record, "app/services/news.py")
    assert (counts["survived"], counts["ignored"]) == (0, 2)
    assert record["files"]["app/services/news.py"]["universe_sha256"]


def test_an_unregistered_backend_survivor_stays_a_survivor(tmp_path: Path) -> None:
    record = _mutmut_with(tmp_path, [])

    assert _counts(record, "app/services/news.py")["survived"] == 1


def test_a_backend_record_for_a_killed_mutant_makes_the_record_incomplete(
    tmp_path: Path,
) -> None:
    killed = "app.services.news.x_list__mutmut_2"

    record = _mutmut_with(
        tmp_path, [lambda root: _backend_equivalent(root, killed, "survived")]
    )

    assert "stale record, the mutant is now killed" in _incomplete(record)


def test_an_expired_backend_record_makes_the_record_incomplete(tmp_path: Path) -> None:
    def expired(root: Path) -> dict[str, Any]:
        return {
            **_backend_equivalent(root, SURVIVOR, "survived"),
            "approved_on": "2026-09-20",
            "expires_on": "2026-12-16",
        }

    reasons = _incomplete(_mutmut_with(tmp_path, [expired]))

    assert reasons.startswith("equivalent registry: ")
    assert "expires_on must be after" in reasons


def test_a_changed_function_or_mutmut_version_makes_the_record_incomplete(
    tmp_path: Path,
) -> None:
    root = _tree(tmp_path)
    registry = _registry_of(_backend_equivalent(root, SURVIVOR, "survived"))
    _write_mutmut_shards(tmp_path / "shards", MUTMUT_SHARDS)
    (root / "app/services/news.py").write_bytes(
        NEWS_SOURCE.replace("+ 1", "+ 2").encode()
    )

    changed = _mutmut_record(
        tmp_path / "shards",
        registry=registry,
        source_root=root,
        mutmut_version=MUTMUT_VERSION,
    )
    other = _mutmut_record(
        tmp_path / "shards",
        registry=registry,
        source_root=root,
        mutmut_version="3.9.0",
    )

    assert "fingerprint mismatch" in _incomplete(changed)
    assert "differs from the installed mutmut 3.9.0" in _incomplete(other)


def test_the_mutmut_record_is_unchanged_without_a_registry(tmp_path: Path) -> None:
    _write_mutmut_shards(tmp_path, MUTMUT_SHARDS)

    record = _mutmut_record(tmp_path)

    assert _counts(record, "app/services/news.py")["survived"] == 1


def test_a_record_needs_a_dated_timestamp(tmp_path: Path) -> None:
    _write_mutmut_shards(tmp_path, MUTMUT_SHARDS)

    with pytest.raises(mr.RecordError, match="ISO date"):
        _mutmut_record(tmp_path, generated_at="yesterday")


def _source_checkout(tmp_path: Path, *records: dict[str, Any]) -> Path:
    root = _tree(tmp_path)
    (root / "quality").mkdir()
    (root / "quality" / "mutation-exclusions.json").write_text(
        json.dumps(_registry_of(*records)), "utf-8"
    )
    (root / "uv.lock").write_text(
        f'version = 1\n\n[[package]]\nname = "mutmut"\nversion = "{MUTMUT_VERSION}"\n',
        "utf-8",
    )
    return root


def _cli_build(tool: str, evidence: Path, output: Path, *extra: object) -> int:
    return _cli(
        "build",
        "--tool",
        tool,
        "--input-root",
        evidence,
        "--expected-shards",
        3 if tool == "stryker" else 2,
        "--workflow-run-id",
        RUN_ID,
        "--run-attempt",
        1,
        "--repository-root",
        ROOT,
        "--generated-at",
        NOW,
        "--output",
        output,
        *extra,
    )


def test_cli_build_reads_the_registry_and_sources_of_the_source_root(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _stryker_run(tmp_path / "evidence")
    root = _source_checkout(tmp_path)
    (root / "quality" / "mutation-exclusions.json").write_text(
        json.dumps(_registry_of(_frontend_record(root, CLIENT_PATH, 2, "Survived"))),
        "utf-8",
    )
    output = tmp_path / "record.json"

    code = _cli_build("stryker", tmp_path / "evidence", output, "--source-root", root)

    assert code == 0
    assert "stryker record complete" in capsys.readouterr().out
    assert _counts(mr.load_record(output), "src/api/client.ts")["ignored"] == 1


def test_cli_build_takes_an_explicit_registry_and_the_locked_mutmut_version(
    tmp_path: Path,
) -> None:
    root = _source_checkout(tmp_path)
    registry = tmp_path / "elsewhere.json"
    registry.write_text(
        json.dumps(_registry_of(_backend_equivalent(root, SURVIVOR, "survived"))),
        "utf-8",
    )
    _write_mutmut_shards(tmp_path / "shards", MUTMUT_SHARDS)
    output = tmp_path / "record.json"

    code = _cli_build(
        "mutmut",
        tmp_path / "shards",
        output,
        "--source-root",
        root,
        "--registry",
        registry,
    )

    assert code == 0
    assert _counts(mr.load_record(output), "app/services/news.py")["ignored"] == 1


def test_cli_build_prefers_an_explicit_mutmut_version(tmp_path: Path) -> None:
    root = _source_checkout(tmp_path)
    (root / "quality" / "mutation-exclusions.json").write_text(
        json.dumps(_registry_of(_backend_equivalent(root, SURVIVOR, "survived"))),
        "utf-8",
    )
    _write_mutmut_shards(tmp_path / "shards", MUTMUT_SHARDS)
    output = tmp_path / "record.json"

    code = _cli_build(
        "mutmut",
        tmp_path / "shards",
        output,
        "--source-root",
        root,
        "--mutmut-version",
        "3.9.0",
    )

    assert code == 0
    record = mr.load_record(output)
    assert record["complete"] is False
    assert "differs from the installed mutmut 3.9.0" in "\n".join(
        record["incomplete_reasons"]
    )


def test_cli_build_reads_the_empty_register_of_older_commits_as_no_records(
    tmp_path: Path,
) -> None:
    _stryker_run(tmp_path / "evidence")
    root = _source_checkout(tmp_path)
    (root / "quality" / "mutation-exclusions.json").write_text(
        '{"version": 1, "exclusions": []}', "utf-8"
    )
    output = tmp_path / "record.json"

    assert (
        _cli_build("stryker", tmp_path / "evidence", output, "--source-root", root) == 0
    )
    assert mr.load_record(output)["complete"] is True


def test_cli_build_rejects_an_older_register_with_entries(tmp_path: Path) -> None:
    _stryker_run(tmp_path / "evidence")
    root = _source_checkout(tmp_path)
    (root / "quality" / "mutation-exclusions.json").write_text(
        '{"version": 1, "exclusions": [{"path": "x"}]}', "utf-8"
    )
    output = tmp_path / "record.json"

    assert (
        _cli_build("stryker", tmp_path / "evidence", output, "--source-root", root) == 0
    )
    record = mr.load_record(output)
    assert record["complete"] is False
    assert "version must equal 2" in "\n".join(record["incomplete_reasons"])


def test_cli_build_fails_when_the_registry_cannot_be_read(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _stryker_run(tmp_path / "evidence")
    root = _source_checkout(tmp_path)
    (root / "quality" / "mutation-exclusions.json").unlink()

    code = _cli_build(
        "stryker",
        tmp_path / "evidence",
        tmp_path / "record.json",
        "--source-root",
        root,
    )

    assert code == 2
    assert "unable to read mutation registry" in capsys.readouterr().err
    assert not (tmp_path / "record.json").exists()
