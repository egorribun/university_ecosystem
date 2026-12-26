from __future__ import annotations

import json
import runpy
import sys
from datetime import UTC, date, datetime, timedelta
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
    # Every survivor ran its whole map in the confirmation.
    survivors = [name for name in names if status_by_name[name] == "survived"]
    if survivors:
        whole = {"run_tests": 1, "mapped_tests": 1}
        (evidence / "confirmation.json").write_text(
            json.dumps({"rounds": dict.fromkeys(survivors, whole)}), encoding="utf-8"
        )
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
APPROVED_ON = (TODAY - timedelta(days=1)).isoformat()
EXPIRES_ON = (TODAY + timedelta(days=71)).isoformat()


class _FixedClock(datetime):
    """The clock of the entry points that read the day themselves: ``TODAY``."""

    @classmethod
    def now(cls, tz: Any = None) -> datetime:
        return datetime(TODAY.year, TODAY.month, TODAY.day, 12, 0, tzinfo=tz or UTC)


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
        "approved_on": APPROVED_ON,
        "expires_on": EXPIRES_ON,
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
        "approved_on": APPROVED_ON,
        "expires_on": EXPIRES_ON,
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
        {
            "killed": 3,
            "survived": 1,
            "total": 4,
            "equivalent_survived": 1,
            "equivalent_mutants": [NAMES[1]],
        }
    )

    check_mutation_score._print_report(summary, 100.0)

    output = capsys.readouterr().out
    assert "Equivalent :      1  (registered, left out of the score)" in output
    assert "PASS" in output


@pytest.mark.parametrize(
    "stats",
    [
        {"killed": 3, "survived": 1, "total": 4, "equivalent_survived": 1},
        {"killed": 3, "no_tests": 1, "total": 4, "equivalent_no_tests": 1},
        {
            "killed": 3,
            "survived": 1,
            "total": 4,
            "equivalent_survived": 1,
            "equivalent_mutants": None,
        },
    ],
)
def test_equivalent_counts_without_the_names_are_rejected(
    stats: dict[str, Any],
) -> None:
    with pytest.raises(ValueError, match="without naming them"):
        check_mutation_score._parse_cicd_stats(stats)


def test_a_name_listed_twice_does_not_count_twice() -> None:
    with pytest.raises(ValueError, match="does not match the equivalent counts"):
        check_mutation_score._parse_cicd_stats(
            {
                "killed": 2,
                "survived": 2,
                "total": 4,
                "equivalent_survived": 2,
                "equivalent_mutants": [NAMES[1], NAMES[1]],
            }
        )


def _stats_in_cwd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stats: dict[str, Any]
) -> None:
    mutants = tmp_path / "merged" / "mutants"
    mutants.mkdir(parents=True)
    (mutants / "mutmut-cicd-stats.json").write_text(json.dumps(stats), encoding="utf-8")
    monkeypatch.chdir(mutants.parent)


def test_an_unnamed_equivalent_count_cannot_pass_the_manual_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    _, _, arguments = manual_gate
    _stats_in_cwd(
        tmp_path,
        monkeypatch,
        {"killed": 3, "survived": 1, "total": 4, "equivalent_survived": 1},
    )

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1
    assert "without naming them" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("stats", "message"),
    [
        (
            {
                "killed": 3,
                "survived": 1,
                "total": 4,
                "equivalent_survived": 1,
                "equivalent_mutants": [NAMES[1]],
            },
            "that the registry does not record: " + NAMES[1],
        ),
        (
            {
                "killed": 3,
                "no_tests": 1,
                "total": 4,
                "equivalent_no_tests": 1,
                "equivalent_mutants": [NAMES[1]],
            },
            "differently from the statuses of their registry records",
        ),
    ],
)
def test_named_equivalents_must_be_records_of_the_registry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
    stats: dict[str, Any],
    message: str,
) -> None:
    root, registry, arguments = manual_gate
    _stats_in_cwd(tmp_path, monkeypatch, stats)
    if "differently" in message:
        _write_records(registry, _record(root, NAMES[1], "survived"))

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1
    assert message in capsys.readouterr().err


def test_merged_statistics_with_an_expired_registry_still_fail(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    _write_records(
        registry,
        _record(
            root,
            NAMES[1],
            "survived",
            approved_on="2026-09-20",
            expires_on="2026-12-20",
        ),
    )
    _stats_in_cwd(
        tmp_path,
        monkeypatch,
        {
            "killed": 3,
            "survived": 1,
            "total": 4,
            "equivalent_survived": 1,
            "equivalent_mutants": [NAMES[1]],
        },
    )

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1
    assert "expires_on must be after" in capsys.readouterr().err


def test_matching_that_finds_more_equivalents_than_survivors_is_rejected(
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, _ = manual_gate
    _write_records(registry, _record(root, NAMES[1], "survived"))
    summary = check_mutation_score._parse_cicd_stats(
        {"killed": 4, "survived": 0, "total": 4}
    )

    with pytest.raises(ValueError, match="more equivalent mutants than survivors"):
        check_mutation_score._match_registry(
            summary,
            lambda: {NAMES[1]: "survived"},
            registry_path=registry,
            source_root=root,
        )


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
    monkeypatch.setattr(merge_mutmut_cicd_stats, "datetime", _FixedClock)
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


# ---------------------------------------------------------------------------
# The manual incremental gate reads the registry too (ADR-061)
# ---------------------------------------------------------------------------

GATE = Path(__file__).resolve().parents[1] / "scripts" / "mutmut_ci_gate.py"


@pytest.fixture
def manual_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[Path, Path, list[str]]:
    """A checkout, a registry file and the arguments of one shard check."""

    root = _checkout(tmp_path)
    registry = tmp_path / "registry.json"
    registry.write_text(json.dumps(_registry()), encoding="utf-8")
    monkeypatch.setattr(check_mutation_score, "datetime", _FixedClock)
    monkeypatch.setattr(equivalents, "installed_mutmut_version", lambda: MUTMUT)
    arguments = ["--registry", str(registry), "--source-root", str(root)]
    return root, registry, arguments


def _shard_in_cwd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, statuses: list[str]
) -> Path:
    shard = _run(tmp_path, statuses)
    monkeypatch.chdir(shard.parents[1])
    return shard


def _write_records(registry: Path, *records: dict[str, Any]) -> None:
    registry.write_text(json.dumps(_registry(*records)), encoding="utf-8")


def test_a_shard_survivor_with_a_matching_record_passes_the_manual_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed", "survived", "killed", "killed"])
    _write_records(registry, _record(root, NAMES[1], "survived"))

    check_mutation_score.main(["--min-score", "100", *arguments])

    output = capsys.readouterr().out
    assert "Equivalent :      1" in output
    assert "PASS" in output


def test_a_shard_no_tests_mutant_with_a_matching_record_passes_the_manual_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed", "no tests", "killed", "killed"])
    _write_records(registry, _record(root, NAMES[1], "no tests"))

    check_mutation_score.main(["--min-score", "100", *arguments])

    output = capsys.readouterr().out
    assert "Equivalent :      1" in output
    assert "PASS" in output


def test_an_unregistered_shard_survivor_fails_the_manual_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed", "survived", "survived", "killed"])
    _write_records(registry, _record(root, NAMES[1], "survived"))

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1


def test_an_empty_registry_changes_nothing_for_the_manual_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    _, _, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed", "survived", "killed", "killed"])

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1


def test_a_record_for_a_mutant_another_shard_selected_is_left_alone(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed"] * 4)
    other = "app.services.example.x_compute__mutmut_9"
    _write_records(registry, _record(root, other, "survived"))

    check_mutation_score.main(["--min-score", "100", *arguments])

    output = capsys.readouterr().out
    assert "Equivalent :      0" in output
    assert "PASS" in output


@pytest.mark.parametrize(
    ("observed", "message"),
    [
        ("killed", "stale record, the mutant is now killed"),
        ("timeout", "can never be registered as equivalent"),
        ("no tests", "differs from the observed status no tests"),
    ],
)
def test_a_record_that_no_longer_matches_its_mutant_fails_the_manual_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
    observed: str,
    message: str,
) -> None:
    root, registry, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed", observed, "killed", "killed"])
    _write_records(registry, _record(root, NAMES[1], "survived"))

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1
    assert message in capsys.readouterr().err


def test_an_expired_record_fails_the_manual_gate_even_for_other_mutants(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed"] * 4)
    other = "app.services.example.x_compute__mutmut_9"
    _write_records(
        registry,
        _record(
            root,
            other,
            "survived",
            approved_on="2026-10-01",
            expires_on="2026-12-20",
        ),
    )

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1
    assert "expires_on must be after validation day" in capsys.readouterr().err


def test_a_changed_function_fails_the_manual_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed", "survived", "killed", "killed"])
    _write_records(registry, _record(root, NAMES[1], "survived"))
    (root / "app" / "services" / "example.py").write_text(
        FUNCTION_SOURCE.replace("+ 1", "+ 2"), encoding="utf-8"
    )

    with pytest.raises(SystemExit):
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert "fingerprint mismatch" in capsys.readouterr().err


def test_an_unreadable_registry_fails_the_manual_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    _, registry, arguments = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed"] * 4)
    registry.unlink()

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1
    assert "unable to read mutation registry" in capsys.readouterr().err


def test_a_registry_without_backend_records_needs_no_evidence_directory(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    _, _, arguments = manual_gate
    shard = _shard_in_cwd(tmp_path, monkeypatch, ["killed"] * 4)
    for evidence in (shard.parent / "mutmut-exact-evidence").iterdir():
        evidence.unlink()

    check_mutation_score.main(["--min-score", "100", *arguments])

    assert "PASS" in capsys.readouterr().out


def test_a_backend_record_needs_the_exact_evidence_next_to_the_stats(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    shard = _shard_in_cwd(
        tmp_path, monkeypatch, ["killed", "survived", "killed", "killed"]
    )
    _write_records(registry, _record(root, NAMES[1], "survived"))
    for evidence in (shard.parent / "mutmut-exact-evidence").iterdir():
        evidence.unlink()

    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])

    assert error.value.code == 1
    assert "selected-mutants.json" in capsys.readouterr().err


def test_merged_statistics_are_not_matched_a_second_time(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    _write_records(registry, _record(root, NAMES[1], "survived"))
    stats = tmp_path / "merged" / "mutants"
    stats.mkdir(parents=True)
    (stats / "mutmut-cicd-stats.json").write_text(
        json.dumps(
            {
                "killed": 3,
                "survived": 1,
                "total": 4,
                "equivalent_survived": 1,
                "equivalent_mutants": [NAMES[1]],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.chdir(stats.parent)

    def refuse(_: Path) -> dict[str, str]:
        raise AssertionError("merged statistics must not be matched again")

    monkeypatch.setattr(merge_mutmut_cicd_stats, "shard_statuses", refuse)

    check_mutation_score.main(["--min-score", "100", *arguments])


def test_the_manual_gate_script_reads_the_repository_registry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, _ = manual_gate
    _shard_in_cwd(tmp_path, monkeypatch, ["killed", "survived", "killed", "killed"])
    monkeypatch.setattr(equivalents, "DEFAULT_REGISTRY", registry)
    monkeypatch.setattr(equivalents, "REPOSITORY_ROOT", root)
    # The script imports its sibling under the bare name; hand it the module
    # whose clock the fixture fixed.
    monkeypatch.setitem(sys.modules, "check_mutation_score", check_mutation_score)

    with pytest.raises(SystemExit) as failing:
        runpy.run_path(str(GATE), run_name="__main__")
    assert failing.value.code == 1

    _write_records(registry, _record(root, NAMES[1], "survived"))
    runpy.run_path(str(GATE), run_name="__main__")


def test_the_text_fallback_matches_the_registry_for_the_mutants_it_lists(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    manual_gate: tuple[Path, Path, list[str]],
) -> None:
    root, registry, arguments = manual_gate
    monkeypatch.chdir(tmp_path)
    output = "\n".join(
        [
            f"    {NAMES[0]}: killed",
            f"    {NAMES[1]}: survived",
            f"    {NAMES[2]}: killed",
        ]
    )
    monkeypatch.setattr(check_mutation_score, "_run_mutmut", lambda: output)
    _write_records(registry, _record(root, NAMES[1], "survived"))

    check_mutation_score.main(["--min-score", "100", *arguments])

    _write_records(registry)
    with pytest.raises(SystemExit) as error:
        check_mutation_score.main(["--min-score", "100", *arguments])
    assert error.value.code == 1


def test_the_status_stream_is_read_into_mutant_statuses() -> None:
    output = "\n".join(
        [
            f"    {NAMES[0]}: killed",
            f"    {NAMES[1]}: Survived 🙁",
            f"    {NAMES[2]}: no   tests",
            f"    {NAMES[3]}: caught by type check",
            "    app.services.example.x_compute__mutmut_5: timed out",
            "    not a mutant: killed",
            "",
        ]
    )

    assert check_mutation_score._statuses_from_output(output) == {
        NAMES[0]: "killed",
        NAMES[1]: "survived",
        NAMES[2]: "no tests",
        NAMES[3]: "caught by type check",
        "app.services.example.x_compute__mutmut_5": "timed out",
    }


@pytest.mark.parametrize(
    ("record", "accepted"),
    [
        ({"run_tests": 3, "mapped_tests": 3}, True),
        ({"run_tests": 2, "mapped_tests": 3}, False),
        (None, False),
    ],
)
def test_only_a_survivor_of_its_whole_map_can_be_an_equivalent(
    tmp_path: Path, record: dict[str, int] | None, accepted: bool
) -> None:
    source_root = _checkout(tmp_path)
    mutant = NAMES[0]
    shard = _write_shard(tmp_path, [mutant], ["survived"], universe_names=[mutant])
    report = shard.parent / "mutmut-exact-evidence" / "confirmation.json"
    report.write_text(
        json.dumps(
            {
                "survivors": {mutant: 1.0},
                "rounds": {} if record is None else {mutant: record},
            }
        ),
        encoding="utf-8",
    )

    merged = _merge(
        shard, _registry(_record(source_root, mutant, "survived")), source_root
    )

    assert merged["survived"] == 1
    assert merged["equivalent_mutants"] == ([mutant] if accepted else [])
    assert merged["equivalent_survived"] == int(accepted)
