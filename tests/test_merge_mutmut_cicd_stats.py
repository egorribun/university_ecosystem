from __future__ import annotations

import json
import sys
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from scripts import check_mutation_score, merge_mutmut_cicd_stats
from scripts.merge_mutmut_cicd_stats import merge_stats
from scripts.quality import mutation_equivalents as equivalents


def _write_shard(
    root: Path,
    names: list[str],
    statuses: list[str],
    *,
    universe_names: list[str],
) -> Path:
    artifact = root / f"artifact-{len(list(root.glob('artifact-*')))}" / "mutants"
    evidence = artifact / "mutmut-exact-evidence"
    evidence.mkdir(parents=True)
    names = sorted(names)
    status_by_name = dict(zip(names, statuses, strict=True))
    status_to_field = {
        "killed": "killed",
        "survived": "survived",
        "no tests": "no_tests",
        "timeout": "timeout",
        "caught by type check": "caught_by_type_check",
    }
    stats = {
        field: 0
        for field in (
            "killed",
            "survived",
            "total",
            "no_tests",
            "skipped",
            "suspicious",
            "timeout",
            "check_was_interrupted_by_user",
            "segfault",
            "caught_by_type_check",
        )
    }
    stats["total"] = len(names)
    records = []
    for index, name in enumerate(names, start=1):
        status = status_by_name[name]
        stats[status_to_field[status]] += 1
        records.append({"mutant_name": name, "exit_code": index, "status": status})

    def digest_names(values: list[str]) -> str:
        import hashlib

        return hashlib.sha256("\n".join(sorted(values)).encode()).hexdigest()

    def digest_records(values: list[dict[str, object]]) -> str:
        import hashlib

        canonical = "\n".join(
            f"{item['mutant_name']}\t{item['exit_code']}\t{item['status']}"
            for item in values
        )
        return hashlib.sha256(canonical.encode()).hexdigest()

    selection_digest = digest_names(names)
    universe_digest = digest_names(universe_names)
    (artifact / "mutmut-cicd-stats.json").write_text(
        json.dumps(stats), encoding="utf-8"
    )
    (evidence / "selected-mutants.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "selection_sha256": selection_digest,
                "selected_count": len(names),
                "selected_mutants": names,
            }
        ),
        encoding="utf-8",
    )
    (evidence / "selected-results.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "selection_sha256": selection_digest,
                "selected_count": len(names),
                "selected_results_sha256": digest_records(records),
                "selected_results": records,
            }
        ),
        encoding="utf-8",
    )
    (evidence / "execution-proof.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "selection_sha256": selection_digest,
                "selected_count": len(names),
                "universe_sha256": universe_digest,
                "universe_count": len(universe_names),
                "completed_selected_count": len(names),
                "completed_unselected_count": 0,
            }
        ),
        encoding="utf-8",
    )
    return artifact / "mutmut-cicd-stats.json"


def test_merge_stats_requires_complete_disjoint_universe(tmp_path: Path) -> None:
    universe = ["app.a__mutmut_1", "app.b__mutmut_1", "app.c__mutmut_1"]
    first = _write_shard(
        tmp_path,
        universe[:2],
        ["killed", "caught by type check"],
        universe_names=universe,
    )
    second = _write_shard(tmp_path, universe[2:], ["killed"], universe_names=universe)

    merged = merge_stats([first, second], expected_shards=2)

    assert merged["total"] == 3
    assert merged["killed"] == 2
    assert merged["caught_by_type_check"] == 1
    assert merged["survived"] == 0
    assert merged["universe_count"] == 3
    assert not {
        "equivalent_survived",
        "equivalent_no_tests",
        "equivalent_mutants",
    } & set(merged)


def test_merge_stats_rejects_overlap(tmp_path: Path) -> None:
    universe = ["app.a__mutmut_1", "app.b__mutmut_1"]
    first = _write_shard(tmp_path, universe[:1], ["killed"], universe_names=universe)
    second = _write_shard(
        tmp_path, universe, ["killed", "killed"], universe_names=universe
    )

    with pytest.raises(ValueError, match="overlap"):
        merge_stats([first, second], expected_shards=2)


def test_merge_stats_rejects_missing_universe_member(tmp_path: Path) -> None:
    universe = ["app.a__mutmut_1", "app.b__mutmut_1", "app.c__mutmut_1"]
    first = _write_shard(tmp_path, universe[:1], ["killed"], universe_names=universe)
    second = _write_shard(
        tmp_path, universe[1:2], ["survived"], universe_names=universe
    )

    with pytest.raises(ValueError, match="complete universe"):
        merge_stats([first, second], expected_shards=2)


def test_merge_stats_rejects_incomplete_result_evidence(tmp_path: Path) -> None:
    universe = ["app.a__mutmut_1"]
    shard = _write_shard(tmp_path, universe, ["killed"], universe_names=universe)
    results_path = shard.parent / "mutmut-exact-evidence" / "selected-results.json"
    payload = json.loads(results_path.read_text(encoding="utf-8"))
    payload["selected_results"][0]["status"] = "not checked"
    results_path.write_text(json.dumps(payload), encoding="utf-8")

    with pytest.raises(ValueError, match="digest mismatch"):
        merge_stats([shard], expected_shards=1)


# ---------------------------------------------------------------------------
# Per-mutant equivalent registry (ADR-061)
# ---------------------------------------------------------------------------

TODAY = date(2026, 12, 20)
MUTMUT = "3.8.0"
FUNCTION_SOURCE = "def compute(value: int) -> int:\n    return value + 1\n"
NAMES = [f"app.services.example.x_compute__mutmut_{number}" for number in (1, 2, 3, 4)]


def _checkout(tmp_path: Path, source: str = FUNCTION_SOURCE) -> Path:
    root = tmp_path / "checkout"
    target = root / "app" / "services" / "example.py"
    target.parent.mkdir(parents=True)
    target.write_text(source, encoding="utf-8")
    return root


def _record(root: Path, mutant: str, status: str, **overrides: Any) -> dict[str, Any]:
    source = (root / "app" / "services" / "example.py").read_text(encoding="utf-8")
    record: dict[str, Any] = {
        "lane": "backend",
        "path": "app/services/example.py",
        "status": status,
        "mutant": mutant,
        "mutmut_version": MUTMUT,
        "fingerprint": equivalents.backend_fingerprint(
            path="app/services/example.py",
            mutant=mutant,
            mutmut_version=MUTMUT,
            function_source=equivalents.backend_function_source(source, mutant),
        ),
        "reason": "The returned value is overwritten by every caller.",
        "evidence": "tests/test_example.py::test_value_is_overwritten",
        "approved_by": "claude-orchestrator",
        "approved_on": "2026-12-19",
        "expires_on": "2027-03-01",
    }
    record.update(overrides)
    return record


def _registry(*records: dict[str, Any]) -> dict[str, Any]:
    return {"version": 2, "equivalent_mutants": list(records)}


def _run(tmp_path: Path, statuses: list[str]) -> Path:
    return _write_shard(tmp_path, NAMES, statuses, universe_names=NAMES)


def _merge(
    shard: Path, registry: dict[str, Any], root: Path, version: str = MUTMUT
) -> dict[str, Any]:
    return merge_stats(
        [shard],
        expected_shards=1,
        registry=registry,
        today=TODAY,
        source_root=root,
        mutmut_version=version,
    )


def test_registered_equivalents_are_counted_and_listed(tmp_path: Path) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "survived", "no tests", "caught by type check"])
    registry = _registry(
        _record(root, NAMES[1], "survived"), _record(root, NAMES[2], "no tests")
    )

    merged = _merge(shard, registry, root)

    assert merged["survived"] == 1
    assert merged["no_tests"] == 1
    assert merged["equivalent_survived"] == 1
    assert merged["equivalent_no_tests"] == 1
    assert merged["equivalent_mutants"] == [NAMES[1], NAMES[2]]
    summary = check_mutation_score._parse_cicd_stats(merged)
    assert summary.score == 100.0
    assert summary.incomplete_statuses == {}


def test_an_unregistered_survivor_still_fails_the_score(tmp_path: Path) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "survived", "survived", "killed"])
    registry = _registry(_record(root, NAMES[1], "survived"))

    summary = check_mutation_score._parse_cicd_stats(_merge(shard, registry, root))

    assert summary.survived == 2
    assert summary.equivalent_survived == 1
    assert summary.score == pytest.approx(200 / 3)


def test_an_unregistered_no_tests_mutant_stays_incomplete_evidence(
    tmp_path: Path,
) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "no tests", "no tests", "killed"])
    registry = _registry(_record(root, NAMES[1], "no tests"))

    summary = check_mutation_score._parse_cicd_stats(_merge(shard, registry, root))

    assert summary.incomplete_statuses == {"no_tests": 1}


@pytest.mark.parametrize(
    ("observed", "message"),
    [
        ("killed", "stale record, the mutant is now killed"),
        (
            "caught by type check",
            "stale record, the mutant is now caught by type check",
        ),
        ("timeout", "status timeout can never be registered as equivalent"),
        ("no tests", "recorded status survived differs from the observed status"),
    ],
)
def test_a_record_that_does_not_match_its_mutant_fails_the_merge(
    tmp_path: Path, observed: str, message: str
) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", observed, "killed", "killed"])

    with pytest.raises(ValueError, match=message):
        _merge(shard, _registry(_record(root, NAMES[1], "survived")), root)


def test_a_record_for_a_mutant_outside_the_run_is_stale(tmp_path: Path) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "survived", "killed", "killed"])
    absent = "app.services.example.x_compute__mutmut_9"

    with pytest.raises(ValueError, match="mutmut_9: stale record, the mutant is not"):
        _merge(
            shard,
            _registry(
                _record(root, NAMES[1], "survived"), _record(root, absent, "survived")
            ),
            root,
        )


def test_an_expired_record_fails_the_merge(tmp_path: Path) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "survived", "killed", "killed"])
    record = _record(
        root, NAMES[1], "survived", approved_on="2026-10-01", expires_on="2026-12-20"
    )

    with pytest.raises(ValueError, match="expires_on must be after validation day"):
        _merge(shard, _registry(record), root)


def test_changed_code_fails_the_fingerprint(tmp_path: Path) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "survived", "killed", "killed"])
    record = _record(root, NAMES[1], "survived")
    (root / "app" / "services" / "example.py").write_text(
        FUNCTION_SOURCE.replace("+ 1", "+ 2"), encoding="utf-8"
    )

    with pytest.raises(ValueError, match="fingerprint mismatch"):
        _merge(shard, _registry(record), root)


def test_a_different_mutmut_version_fails_the_merge(tmp_path: Path) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "survived", "killed", "killed"])

    with pytest.raises(ValueError, match=r"differs from the installed mutmut 3\.9\.0"):
        _merge(shard, _registry(_record(root, NAMES[1], "survived")), root, "3.9.0")


def test_duplicate_records_fail_the_merge(tmp_path: Path) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "survived", "killed", "killed"])
    record = _record(root, NAMES[1], "survived")

    with pytest.raises(ValueError, match="duplicates the mutant of equivalent_mutants"):
        _merge(shard, _registry(record, dict(record)), root)


def test_frontend_records_do_not_affect_the_backend_merge(tmp_path: Path) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "killed", "killed", "killed"])
    frontend = {
        "lane": "frontend",
        "path": "frontend/src/a.ts",
        "status": "Survived",
        "mutator": "BooleanLiteral",
        "replacement": "false",
        "start": {"line": 0, "column": 1},
        "end": {"line": 0, "column": 5},
        "fingerprint": "a" * 64,
        "reason": "unobservable",
        "evidence": "docs",
        "approved_by": "claude-orchestrator",
        "approved_on": "2026-12-19",
        "expires_on": "2027-03-01",
    }

    merged = _merge(shard, _registry(frontend), root)

    assert merged["equivalent_mutants"] == []
    assert merged["equivalent_survived"] == merged["equivalent_no_tests"] == 0


def test_a_registry_needs_a_day_and_a_source_root(tmp_path: Path) -> None:
    shard = _run(tmp_path, ["killed"] * 4)

    with pytest.raises(ValueError, match="needs today and source_root"):
        merge_stats([shard], expected_shards=1, registry=_registry())


def test_the_checker_rejects_inconsistent_equivalent_counts() -> None:
    base = {"killed": 1, "survived": 1, "no_tests": 1, "total": 3}

    with pytest.raises(ValueError, match="more equivalent mutants"):
        check_mutation_score._parse_cicd_stats({**base, "equivalent_survived": 2})
    with pytest.raises(ValueError, match="more equivalent mutants"):
        check_mutation_score._parse_cicd_stats({**base, "equivalent_no_tests": 2})
    with pytest.raises(ValueError, match="does not match the equivalent counts"):
        check_mutation_score._parse_cicd_stats(
            {**base, "equivalent_survived": 1, "equivalent_mutants": []}
        )
    with pytest.raises(ValueError, match="does not match the equivalent counts"):
        check_mutation_score._parse_cicd_stats({**base, "equivalent_mutants": {}})
    summary = check_mutation_score._parse_cicd_stats(
        {
            **base,
            "equivalent_survived": 1,
            "equivalent_no_tests": 1,
            "equivalent_mutants": ["a", "b"],
        }
    )
    assert (summary.unexplained_survivors, summary.total_meaningful) == (0, 1)


def test_the_checker_reports_registered_equivalents(
    capsys: pytest.CaptureFixture[str],
) -> None:
    summary = check_mutation_score._parse_cicd_stats(
        {"killed": 3, "survived": 1, "total": 4, "equivalent_survived": 1}
    )

    check_mutation_score._print_report(summary, 100.0)

    output = capsys.readouterr().out
    assert "Equivalent :      1  (registered, left out of the score)" in output
    assert "PASS" in output


def test_the_command_line_always_reads_the_registry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    root = _checkout(tmp_path)
    shard = _run(tmp_path, ["killed", "survived", "killed", "killed"])
    registry = tmp_path / "registry.json"
    registry.write_text(
        json.dumps(_registry(_record(root, NAMES[1], "survived"))), encoding="utf-8"
    )
    output = tmp_path / "merged.json"
    monkeypatch.setattr(
        merge_mutmut_cicd_stats.importlib.metadata, "version", lambda _: MUTMUT
    )
    arguments = [
        "merge_mutmut_cicd_stats.py",
        "--input-root",
        str(shard.parents[1]),
        "--expected-shards",
        "1",
        "--output",
        str(output),
        "--registry",
        str(registry),
        "--source-root",
        str(root),
    ]
    monkeypatch.setattr(sys, "argv", arguments)

    merge_mutmut_cicd_stats.main()

    merged = json.loads(output.read_text(encoding="utf-8"))
    assert merged["equivalent_mutants"] == [NAMES[1]]
    assert "1 registered equivalent mutants" in capsys.readouterr().out

    registry.write_text('{"version": 1}', encoding="utf-8")
    with pytest.raises(ValueError, match="version must equal 2"):
        merge_mutmut_cicd_stats.main()
