"""The report over 128 shards that may all be incomplete."""

from __future__ import annotations

import io
import json
import sys
from pathlib import Path

from scripts.summarize_mutmut_shards import collect_shards, main, summarize


def _records(statuses: dict[str, str]) -> list[dict[str, str]]:
    return [
        {"mutant_name": name, "status": status} for name, status in statuses.items()
    ]


def _shard(
    root: Path,
    number: int,
    *,
    final: dict[str, str],
    primary: dict[str, str] | None = None,
    survivors: dict[str, float] | None = None,
    reason: str | None = None,
    cut: tuple[str, ...] = (),
) -> None:
    evidence = root / f"ns-mutmut-shard-77-1-{number}" / "mutmut-exact-evidence"
    evidence.mkdir(parents=True)
    results: dict[str, object] = {"selected_results": _records(final)}
    if reason is not None:
        results["execution_complete"] = False
        (evidence / "execution-proof.json").write_text(
            json.dumps({"failure_reason": reason}), encoding="utf-8"
        )
    (evidence / "selected-results.json").write_text(
        json.dumps(results), encoding="utf-8"
    )
    if primary is not None:
        (evidence / "primary-selected-results.json").write_text(
            json.dumps({"selected_results": _records(primary)}), encoding="utf-8"
        )
    if survivors is not None:
        (evidence / "confirmation.json").write_text(
            json.dumps(
                {
                    "survivors": survivors,
                    "rounds": {
                        name: {
                            "mapped_tests": 2,
                            "mapped_seconds": seconds,
                            "run_tests": 1 if name in cut else 2,
                            "run_seconds": seconds / 3 if name in cut else seconds,
                        }
                        for name, seconds in survivors.items()
                    },
                }
            ),
            encoding="utf-8",
        )


def test_the_two_passes_decide_each_mutant_together(tmp_path) -> None:
    _shard(
        tmp_path,
        1,
        primary={
            "a.kill": "killed",
            "a.survivor": "survived",
            "a.confirmed_kill": "survived",
            "a.too_dear": "survived",
            "a.suspicious": "suspicious",
            "a.timeout": "timeout",
        },
        survivors={
            "a.survivor": 3.0,
            "a.confirmed_kill": 4.0,
            "a.too_dear": 7200.0,
        },
        final={
            "a.kill": "killed",
            "a.survivor": "survived",
            "a.confirmed_kill": "killed",
            "a.too_dear": "not checked",
            "a.suspicious": "suspicious",
            "a.timeout": "timeout",
        },
        reason="survivors left without a verdict",
    )

    shard = collect_shards(tmp_path)[1]

    assert shard["mutants"] == {
        "killed": [("a.confirmed_kill", ""), ("a.kill", "")],
        "confirmed_survivor": [("a.survivor", "")],
        "cut_survivor": [],
        "not_confirmed": [("a.too_dear", "7200")],
        "suspicious": [("a.suspicious", "")],
        "unmeasured": [],
        "other": [("a.timeout", "timeout")],
    }
    assert shard["complete"] is False
    assert shard["failure_reason"] == "survivors left without a verdict"
    assert shard["not_confirmed_seconds"] == 7200.0


def test_a_first_pass_survivor_alone_is_not_confirmed(tmp_path) -> None:
    # The first pass ran out of time: no confirmation, no primary copy.
    _shard(
        tmp_path,
        2,
        final={"a.survivor": "survived", "a.later": "not checked"},
        reason="mutmut exceeded its stats-derived timeout",
    )
    # The first pass finished, the confirmation never started.
    _shard(
        tmp_path,
        3,
        primary={"b.survivor": "survived", "b.kill": "killed"},
        final={"b.survivor": "survived", "b.kill": "not checked"},
        reason="no headroom",
    )

    shards = collect_shards(tmp_path)

    assert shards[2]["mutants"]["not_confirmed"] == [("a.survivor", "")]
    assert shards[2]["mutants"]["unmeasured"] == [("a.later", "")]
    assert shards[3]["mutants"]["not_confirmed"] == [("b.survivor", "")]
    # A verdict the first pass gave stays measured.
    assert shards[3]["mutants"]["killed"] == [("b.kill", "")]
    assert shards[2]["mutants"]["confirmed_survivor"] == []
    assert shards[3]["mutants"]["confirmed_survivor"] == []


def test_missing_shards_are_named(tmp_path) -> None:
    _shard(tmp_path, 2, final={"a.kill": "killed"})

    summary = summarize(collect_shards(tmp_path), 3)

    assert summary["missing_shards"] == [1, 3]
    assert summary["reported_shards"] == summary["complete_shards"] == 1
    assert summary["totals"]["killed"] == 1


def test_the_report_holds_counts_and_every_name(tmp_path, monkeypatch, capsys) -> None:
    root = tmp_path / "shards"
    names = {f"a.survivor_{index:03}": "survived" for index in range(150)}
    _shard(
        root,
        1,
        primary=names,
        survivors=dict.fromkeys(names, 1.0),
        final=names,
    )
    output = tmp_path / "summary"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "summarize_mutmut_shards.py",
            "--input-root",
            str(root),
            "--expected-shards",
            "128",
            "--output-dir",
            str(output),
        ],
    )

    main()

    markdown = capsys.readouterr().out
    assert "Shards with evidence: 1 of 128, complete: 1." in markdown
    assert "| Survived, confirmed with the full test map | 150 |" in markdown
    assert "(100 of 150)" in markdown
    assert "a.survivor_099" in markdown
    assert "a.survivor_100" not in markdown
    confirmed = (output / "confirmed-survivors.txt").read_text(encoding="utf-8")
    assert confirmed.splitlines() == sorted(names)
    totals = json.loads((output / "summary.json").read_text(encoding="utf-8"))
    assert totals["totals"]["confirmed_survivor"] == 150
    assert (output / "not-confirmed.tsv").read_text(encoding="utf-8") == ""


def test_no_evidence_at_all_is_still_a_report(tmp_path) -> None:
    summary = summarize(collect_shards(tmp_path), 2)

    assert summary["missing_shards"] == [1, 2]
    assert set(summary["totals"].values()) == {0}


def test_only_the_newest_attempt_of_a_shard_counts(tmp_path) -> None:
    _shard(tmp_path, 3, final={"a.old": "survived"})
    _shard(tmp_path, 4, final={"b.old": "killed"})
    newer = tmp_path / "ns-mutmut-shard-77-2-3" / "mutmut-exact-evidence"
    newer.mkdir(parents=True)
    (newer / "selected-results.json").write_text(
        json.dumps({"selected_results": _records({"a.new": "killed"})}),
        encoding="utf-8",
    )
    # A newer attempt without results hides the older one; the plan artifact is
    # downloaded beside the shards and is not one of them.
    (tmp_path / "ns-mutmut-shard-77-2-4").mkdir()
    (tmp_path / "ns-mutmut-plan-77-1").mkdir()

    shards = collect_shards(tmp_path)

    assert list(shards) == [3]
    assert shards[3]["mutants"]["killed"] == [("a.new", "")]


def test_the_report_prints_method_names_under_a_narrow_locale(
    tmp_path, monkeypatch
) -> None:
    name = "app.a.x\u01c1Job\u01c1run__mutmut_1"
    _shard(
        tmp_path / "in",
        1,
        final={name: "survived"},
        primary={name: "survived"},
        survivors={name: 1.0},
    )
    raw = io.BytesIO()
    monkeypatch.setattr(sys, "stdout", io.TextIOWrapper(raw, encoding="cp1251"))
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "summarize_mutmut_shards.py",
            "--input-root",
            str(tmp_path / "in"),
            "--expected-shards",
            "1",
            "--output-dir",
            str(tmp_path / "out"),
        ],
    )

    main()

    sys.stdout.flush()
    assert f"- `{name}`" in raw.getvalue().decode("utf-8")


def test_a_survivor_of_a_cut_map_is_counted_and_named(
    tmp_path, monkeypatch, capsys
) -> None:
    root = tmp_path / "shards"
    names = {"c.whole": "survived", "c.part": "survived"}
    _shard(
        root,
        4,
        primary=names,
        survivors={"c.whole": 30.0, "c.part": 90.0},
        final=names,
        cut=("c.part",),
    )
    output = tmp_path / "summary"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "summarize_mutmut_shards.py",
            "--input-root",
            str(root),
            "--expected-shards",
            "128",
            "--output-dir",
            str(output),
        ],
    )

    main()

    markdown = capsys.readouterr().out
    assert "| Survived, only a part of the test map ran | 1 |" in markdown
    assert "- `c.part`: cut: ran 30 of 90 s" in markdown
    totals = json.loads((output / "summary.json").read_text(encoding="utf-8"))
    assert totals["totals"]["cut_survivor"] == 1
    assert totals["totals"]["confirmed_survivor"] == 1
