"""Baseline summarization of ws-hub load reports; runs without a stand."""

from __future__ import annotations

import copy
import json
import math
import statistics
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from scripts.loadtest import cli, summarize
from scripts.loadtest import report as load_report
from tests.ws_load_support import (
    BASE_COMMIT,
    CANDIDATE_COMMIT,
    passing_probe,
    passing_summary,
    report_for,
    resolved_plan,
)

PLAN = resolved_plan("steady_fanout")


def _build_report(
    sequence: int,
    *,
    p95: float = 120.0,
    commit: str = BASE_COMMIT,
    mutate_summary: Callable[[dict[str, Any], dict[str, Any]], None] | None = None,
    mutate_probe: Callable[[dict[str, float | None]], None] | None = None,
) -> dict[str, Any]:
    resolved = resolved_plan("steady_fanout", run_id=f"run-{sequence}")
    summary = passing_summary(resolved)
    summary["metrics"]["ws_load_delivery_ms"]["values"]["p(95)"] = p95
    if mutate_summary is not None:
        mutate_summary(summary, resolved)
    probe = passing_probe()
    if mutate_probe is not None:
        mutate_probe(probe)
    meta = {
        "commit": commit,
        "sequence": sequence,
        "tree_clean": True,
        "stack": {"WS_LOAD_SEND_BUFFER_SIZE": "256"},
        "host": {"platform": "lab-1", "machine": "x86_64", "cpu_count": 8},
    }
    return load_report.build_report(resolved, summary, probe, meta)


def _metric_entry(
    summary: dict[str, Any], metric: str, stat: str | None = None
) -> dict[str, Any]:
    matches = [
        entry
        for entry in summary["metrics"]
        if entry["metric"] == metric and (stat is None or entry["stat"] == stat)
    ]
    assert matches, f"missing metric {(metric, stat)}"
    return matches[0]


def _write_report(directory: Path, payload: dict[str, Any]) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "report.json").write_text(json.dumps(payload), encoding="utf-8")


def test_summarize_computes_median_min_max_cv_and_proposal_notice() -> None:
    values = [100.0, 120.0, 140.0]
    reports = [
        _build_report(index, p95=value) for index, value in enumerate(values, start=1)
    ]
    result = summarize.summarize_reports(reports)

    assert summarize.SUMMARY_FORMAT == "ws-load-summary"
    assert summarize.SUMMARY_SCHEMA_VERSION == 1
    assert summarize.PROPOSAL_NOTICE == "proposal, not a gate"
    assert {
        "schema_version",
        "format",
        "notice",
        "scenario",
        "profile",
        "commit",
        "runs",
        "run_ids",
        "host",
        "stack",
        "metrics",
    }.issubset(result)
    assert result["format"] == "ws-load-summary"
    assert result["schema_version"] == 1
    assert result["notice"] == "proposal, not a gate"
    assert result["scenario"] == "steady_fanout"
    assert result["profile"] == "smoke"
    assert result["commit"] == BASE_COMMIT
    assert result["runs"] == 3
    assert result["run_ids"] == ["run-1", "run-2", "run-3"]
    assert result["host"] == reports[0]["meta"]["host"]
    assert result["stack"] == reports[0]["meta"]["stack"]

    delivery = _metric_entry(result, "ws_load_delivery_ms", "p(95)")
    assert {
        "metric",
        "stat",
        "count",
        "missing",
        "median",
        "min",
        "max",
        "cv",
        "current_rule",
        "suggested_threshold",
    }.issubset(delivery)
    assert delivery["count"] == 3
    assert delivery["missing"] == 0
    assert delivery["median"] == 120.0
    assert delivery["min"] == 100.0
    assert delivery["max"] == 140.0
    assert delivery["cv"] == pytest.approx(statistics.stdev(values) / 120.0)


def test_summarize_carries_current_rule_and_suggested_threshold_with_formula() -> None:
    reports = [
        _build_report(index, p95=value)
        for index, value in enumerate([100.0, 120.0, 140.0], start=1)
    ]
    result = summarize.summarize_reports(reports)
    delivery = _metric_entry(result, "ws_load_delivery_ms", "p(95)")

    current = delivery["current_rule"]
    assert current is not None
    assert {"op", "value", "source", "ref", "note"}.issubset(current)
    assert current["op"] == "<="
    assert current["value"] == 500
    assert current["source"] == "plan"

    suggested = delivery["suggested_threshold"]
    assert suggested is not None
    assert {"op", "value", "formula", "label"}.issubset(suggested)
    assert suggested["label"] == "proposal, not a gate"
    assert suggested["op"] == "<="
    formula = suggested["formula"].lower()
    assert "median" in formula
    assert "cv" in formula
    assert "1.15" in formula
    expected = round(max(140.0, 120.0 * (1.0 + 2.0 * (20.0 / 120.0))) * 1.15, 4)
    assert math.isclose(suggested["value"], expected, rel_tol=0.0, abs_tol=1e-9)


def test_summarize_zero_invariant_rules() -> None:
    clean_reports = [_build_report(index) for index in (1, 2, 3)]
    clean = summarize.summarize_reports(clean_reports)
    clean_lost = _metric_entry(clean, "derived.lost_deliveries")
    assert clean_lost["median"] == 0.0
    assert clean_lost["max"] == 0.0
    assert clean_lost["suggested_threshold"]["op"] == "=="
    assert clean_lost["suggested_threshold"]["value"] == 0.0
    assert clean_lost["suggested_threshold"]["label"] == "proposal, not a gate"
    assert (
        "exact zero invariant" in clean_lost["suggested_threshold"]["formula"].lower()
    )

    def lose_two(summary: dict[str, Any], _resolved: dict[str, Any]) -> None:
        summary["metrics"]["ws_load_deliveries"]["values"]["count"] -= 2

    lossy_reports = [
        _build_report(1),
        _build_report(2, mutate_summary=lose_two),
        _build_report(3),
    ]
    lossy = summarize.summarize_reports(lossy_reports)
    assert lossy["status"] == "insufficient_runs"
    assert lossy["runs"] == 2
    assert lossy["runs_total"] == 3
    assert len(lossy["excluded_runs"]) == 1
    assert lossy["excluded_runs"][0]["verdict"] == "fail"
    assert all(entry["suggested_threshold"] is None for entry in lossy["metrics"])

    attempts = _metric_entry(clean, "ws_load_connect_attempts", "count")
    assert attempts["suggested_threshold"]["op"] == ">"
    assert attempts["suggested_threshold"]["value"] == 0.0
    assert attempts["suggested_threshold"]["label"] == "proposal, not a gate"
    assert "strictly positive" in attempts["suggested_threshold"]["formula"].lower()


def test_summarize_lower_bounded_ratio_rule() -> None:
    ratios = [0.98, 0.99, 1.0]
    reports = []
    for index, ratio in enumerate(ratios, start=1):

        def scale_sent(
            summary: dict[str, Any],
            resolved: dict[str, Any],
            *,
            target_ratio: float = ratio,
        ) -> None:
            sent = resolved["traffic"]["planned_sends_total"] * target_ratio
            summary["metrics"]["ws_load_messages_sent"]["values"]["count"] = sent
            summary["metrics"]["ws_load_deliveries"]["values"]["count"] = (
                sent * resolved["topology"]["healthy_receivers_per_room"]
            )

        reports.append(_build_report(index, mutate_summary=scale_sent))

    result = summarize.summarize_reports(reports)
    sent_ratio = _metric_entry(result, "derived.sent_ratio")
    assert sent_ratio["current_rule"]["op"] == ">="
    assert sent_ratio["current_rule"]["value"] == 0.97
    assert sent_ratio["current_rule"]["source"] == "existing"
    assert sent_ratio["min"] == pytest.approx(0.98)
    assert sent_ratio["max"] == pytest.approx(1.0)
    suggested = sent_ratio["suggested_threshold"]
    assert suggested["op"] == ">="
    assert 0.0 <= suggested["value"] <= 1.0
    assert "min" in suggested["formula"].lower()
    assert suggested["label"] == "proposal, not a gate"


def test_summarize_single_run_sets_cv_none_and_uses_single_run_formula() -> None:
    result = summarize.summarize_reports([_build_report(1, p95=120.0)])
    assert result["status"] == "insufficient_runs"
    assert result["runs"] == 1
    assert result["min_runs"] == 3
    delivery = _metric_entry(result, "ws_load_delivery_ms", "p(95)")
    assert delivery["count"] == 1
    assert delivery["missing"] == 0
    assert delivery["median"] == 120.0
    assert delivery["min"] == 120.0
    assert delivery["max"] == 120.0
    assert delivery["cv"] is None
    assert all(entry["suggested_threshold"] is None for entry in result["metrics"])

    markdown = summarize.render_markdown(result)
    assert "insufficient" in markdown.lower()
    assert "passing" in markdown.lower()
    assert "138" not in markdown
    header_seen = False
    suggested_idx: int | None = None
    for line in markdown.splitlines():
        if not line.startswith("| "):
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if not header_seen:
            header_seen = True
            for idx, cell in enumerate(cells):
                if "suggested" in cell.lower():
                    suggested_idx = idx
                    break
        elif cells[0] != "---" and suggested_idx is not None:
            assert "<=" not in cells[suggested_idx]
            assert ">=" not in cells[suggested_idx]


def test_summarize_missing_metric_and_zero_ceiling() -> None:
    def drop_optional_rss(probe: dict[str, float | None]) -> None:
        probe["probe.rss_peak_bytes"] = None
        probe["probe.goroutines_after_stop_delta"] = 0.0

    reports = [
        _build_report(index, mutate_probe=drop_optional_rss) for index in (1, 2, 3)
    ]
    result = summarize.summarize_reports(reports)
    assert result["status"] == "ok"
    assert result["runs"] == 3

    rss = _metric_entry(result, "probe.rss_peak_bytes")
    assert rss["count"] == 0
    assert rss["missing"] == 3
    assert rss["median"] is None
    assert rss["min"] is None
    assert rss["max"] is None
    assert rss["cv"] is None
    assert rss["suggested_threshold"] is None

    goroutines = _metric_entry(result, "probe.goroutines_after_stop_delta")
    assert goroutines["count"] == 3
    assert goroutines["missing"] == 0
    assert goroutines["max"] == 0.0
    assert goroutines["suggested_threshold"]["op"] == "<="
    assert goroutines["suggested_threshold"]["value"] == 0.0
    assert "0" in goroutines["suggested_threshold"]["formula"]

    def drop_heartbeat(summary: dict[str, Any], _resolved: dict[str, Any]) -> None:
        summary["metrics"].pop("ws_load_heartbeat_rtt_ms", None)

    incomplete_reports = [
        _build_report(index, mutate_summary=drop_heartbeat) for index in (1, 2)
    ]
    assert all(item["verdict"] == "incomplete" for item in incomplete_reports)
    incomplete = summarize.summarize_reports(incomplete_reports)
    assert incomplete["status"] == "insufficient_runs"
    assert incomplete["runs"] == 0
    assert incomplete["runs_total"] == 2
    assert len(incomplete["excluded_runs"]) == 2
    assert all(
        entry["verdict"] == "incomplete" for entry in incomplete["excluded_runs"]
    )
    assert all(entry["suggested_threshold"] is None for entry in incomplete["metrics"])


def test_summarize_excludes_failed_and_incomplete_runs_from_proposals(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    def zero_sent(summary: dict[str, Any], _resolved: dict[str, Any]) -> None:
        summary["metrics"]["ws_load_messages_sent"]["values"]["count"] = 0.0
        summary["metrics"]["ws_load_deliveries"]["values"]["count"] = 0.0

    only_failed = _build_report(1, mutate_summary=zero_sent)
    assert only_failed["verdict"] == "fail"
    assert only_failed["measurements"]["derived.sent_ratio"] == 0.0
    failed_summary = summarize.summarize_reports([only_failed])
    assert failed_summary["status"] == "insufficient_runs"
    assert failed_summary["runs"] == 0
    assert failed_summary["runs_total"] == 1
    assert len(failed_summary["excluded_runs"]) == 1
    assert failed_summary["excluded_runs"][0]["verdict"] == "fail"
    assert all(
        entry["suggested_threshold"] is None for entry in failed_summary["metrics"]
    )

    failed_dir = tmp_path / "failed_only"
    _write_report(failed_dir / "run-1", only_failed)
    out_json = tmp_path / "failed_out" / "summary.json"
    out_md = tmp_path / "failed_out" / "summary.md"
    assert (
        cli.main(
            [
                "summarize",
                str(failed_dir),
                "--out",
                str(out_json),
                "--markdown",
                str(out_md),
            ]
        )
        == cli.EXIT_INCOMPLETE
    )
    stdout = capsys.readouterr().out
    assert ">= 0.0" not in stdout
    assert "<=" not in stdout
    assert ">=" not in stdout
    assert not out_json.exists()
    assert not out_md.exists()

    def drop_heartbeat(summary: dict[str, Any], _resolved: dict[str, Any]) -> None:
        summary["metrics"].pop("ws_load_heartbeat_rtt_ms", None)

    passing = [
        _build_report(index, p95=value)
        for index, value in enumerate([100.0, 120.0, 140.0], start=1)
    ]
    failed = _build_report(4, p95=9999.0)
    incomplete = _build_report(5, mutate_summary=drop_heartbeat)
    assert failed["verdict"] == "fail"
    assert incomplete["verdict"] == "incomplete"

    mixed = summarize.summarize_reports([*passing, failed, incomplete])
    assert mixed["status"] == "ok"
    assert mixed["runs"] == 3
    assert mixed["runs_total"] == 5
    assert len(mixed["excluded_runs"]) == 2
    assert {entry["verdict"] for entry in mixed["excluded_runs"]} == {
        "fail",
        "incomplete",
    }
    delivery = _metric_entry(mixed, "ws_load_delivery_ms", "p(95)")
    assert delivery["median"] == 120.0
    assert delivery["max"] == 140.0
    assert delivery["suggested_threshold"] is not None


@pytest.mark.parametrize("verdict", [[], {}, None, 1])
def test_a_verdict_that_is_not_a_string_is_invalid_input(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], verdict: object
) -> None:
    report = {**_build_report(1), "verdict": verdict}
    _write_report(tmp_path / "run-1", report)
    assert cli.main(["summarize", str(tmp_path)]) == cli.EXIT_INVALID
    assert "unexpected verdict" in capsys.readouterr().err


def test_summarize_refuses_mixed_environment_or_bad_metadata() -> None:
    with pytest.raises(summarize.SummarizeError):
        summarize.summarize_reports([])

    base = report_for(PLAN, commit=BASE_COMMIT, sequence=1)
    other = report_for(PLAN, commit=BASE_COMMIT, sequence=2)

    bad_format = copy.deepcopy(base)
    bad_format["format"] = "other-format"
    with pytest.raises(summarize.SummarizeError):
        summarize.summarize_reports([bad_format])

    bad_schema = copy.deepcopy(base)
    bad_schema["schema_version"] = 2
    with pytest.raises(summarize.SummarizeError):
        summarize.summarize_reports([bad_schema])

    mixed_scenario = copy.deepcopy(other)
    mixed_scenario["scenario"] = "connect_storm"
    with pytest.raises(summarize.SummarizeError, match="scenario"):
        summarize.summarize_reports([base, mixed_scenario])

    mixed_profile = copy.deepcopy(other)
    mixed_profile["profile"] = "full"
    with pytest.raises(summarize.SummarizeError, match="profile"):
        summarize.summarize_reports([base, mixed_profile])

    mixed_host = copy.deepcopy(other)
    mixed_host["meta"]["host"] = {"platform": "lab-2", "cpu_count": 8}
    with pytest.raises(summarize.SummarizeError, match="host"):
        summarize.summarize_reports([base, mixed_host])

    mixed_commit = copy.deepcopy(other)
    mixed_commit["meta"]["commit"] = CANDIDATE_COMMIT
    with pytest.raises(summarize.SummarizeError, match="commit"):
        summarize.summarize_reports([base, mixed_commit])

    short_commit = copy.deepcopy(base)
    short_commit["meta"]["commit"] = "abc123"
    with pytest.raises(summarize.SummarizeError, match="40-hex"):
        summarize.summarize_reports([short_commit])

    mixed_stack = copy.deepcopy(other)
    mixed_stack["meta"]["stack"] = {"WS_LOAD_SEND_BUFFER_SIZE": "16"}
    with pytest.raises(summarize.SummarizeError, match="stack"):
        summarize.summarize_reports([base, mixed_stack])

    mixed_topology = copy.deepcopy(other)
    mixed_topology["topology"] = {**other["topology"], "rooms": 999}
    with pytest.raises(summarize.SummarizeError, match="topology"):
        summarize.summarize_reports([base, mixed_topology])

    duplicate_run_id = copy.deepcopy(other)
    duplicate_run_id["run_id"] = base["run_id"]
    with pytest.raises(summarize.SummarizeError, match="run_id"):
        summarize.summarize_reports([base, duplicate_run_id])


def test_render_markdown_labels_proposal_not_a_gate() -> None:
    reports = [
        _build_report(index, p95=value)
        for index, value in enumerate([100.0, 120.0, 140.0], start=1)
    ]
    text = summarize.render_markdown(summarize.summarize_reports(reports))
    assert "proposal, not a gate" in text
    assert "ws_load_delivery_ms" in text
    assert "derived.lost_deliveries" in text
    assert "ws_load_connect_attempts" in text
    assert "Current rule" in text
    assert "Formula" in text
    assert "plan" in text
    assert "existing" in text
    assert "proposal" in text


def test_cli_summarize_single_parent_dir_and_multiple_run_dirs(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "runs"
    for index, value in enumerate([100.0, 120.0, 140.0], start=1):
        _write_report(root / f"run-{index}", _build_report(index, p95=value))

    assert cli.main(["summarize", str(root)]) == cli.EXIT_OK
    payload = json.loads(capsys.readouterr().out)
    assert payload["format"] == "ws-load-summary"
    assert payload["notice"] == "proposal, not a gate"
    assert payload["runs"] == 3

    out_json = tmp_path / "out" / "summary.json"
    out_md = tmp_path / "out" / "summary.md"
    assert (
        cli.main(
            [
                "summarize",
                str(root / "run-1"),
                str(root / "run-2"),
                str(root / "run-3"),
                "--out",
                str(out_json),
                "--markdown",
                str(out_md),
            ]
        )
        == cli.EXIT_OK
    )
    assert capsys.readouterr().out.strip()
    written = json.loads(out_json.read_text(encoding="utf-8"))
    assert written["runs"] == 3
    assert "proposal, not a gate" in out_md.read_text(encoding="utf-8")

    few_json = tmp_path / "few" / "summary.json"
    few_md = tmp_path / "few" / "summary.md"
    assert (
        cli.main(
            [
                "summarize",
                str(root / "run-1"),
                str(root / "run-2"),
                "--out",
                str(few_json),
                "--markdown",
                str(few_md),
            ]
        )
        == cli.EXIT_INCOMPLETE
    )
    few_stdout = capsys.readouterr().out
    assert "<=" not in few_stdout
    assert ">=" not in few_stdout
    assert not few_json.exists()
    assert not few_md.exists()

    empty = tmp_path / "empty"
    empty.mkdir()
    assert cli.main(["summarize", str(empty)]) == cli.EXIT_INVALID

    mixed = tmp_path / "mixed"
    _write_report(mixed / "run-1", _build_report(1, commit=BASE_COMMIT))
    _write_report(mixed / "run-2", _build_report(2, commit=CANDIDATE_COMMIT))
    assert cli.main(["summarize", str(mixed)]) == cli.EXIT_INVALID


def test_cli_summarize_rejects_mistyped_or_empty_paths(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "runs"
    for index, value in enumerate([100.0, 120.0, 140.0], start=1):
        _write_report(root / f"run-{index}", _build_report(index, p95=value))

    missing = tmp_path / "does-not-exist"
    assert cli.main(["summarize", str(root), str(missing)]) == cli.EXIT_INVALID
    assert "does-not-exist" in capsys.readouterr().err

    empty_dir = tmp_path / "empty_dir"
    empty_dir.mkdir()
    assert (
        cli.main(["summarize", str(root / "run-1"), str(empty_dir)]) == cli.EXIT_INVALID
    )
    assert capsys.readouterr().err.strip()

    notes = tmp_path / "notes.txt"
    notes.write_text("not a report", encoding="utf-8")
    assert cli.main(["summarize", str(root / "run-1"), str(notes)]) == cli.EXIT_INVALID
    assert capsys.readouterr().err.strip()


def test_cli_summarize_rejects_undecodable_report_and_missing_measurements(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    bad_utf8 = tmp_path / "bad_utf8"
    bad_utf8.mkdir()
    (bad_utf8 / "report.json").write_bytes(b"\xff\xfe\x80")
    assert cli.main(["summarize", str(bad_utf8)]) == cli.EXIT_INVALID
    utf8_lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    assert len(utf8_lines) == 1
    assert utf8_lines[0].startswith("error:")
    assert "Traceback" not in utf8_lines[0]

    no_meas_payload = _build_report(1)
    no_meas_payload.pop("measurements")
    no_meas = tmp_path / "no_meas"
    _write_report(no_meas, no_meas_payload)
    assert cli.main(["summarize", str(no_meas)]) == cli.EXIT_INVALID
    meas_lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    assert len(meas_lines) == 1
    assert meas_lines[0].startswith("error:")
    assert "Traceback" not in meas_lines[0]


@pytest.mark.parametrize("tree_clean", [False, None, "true"])
def test_summarize_excludes_runs_from_a_dirty_or_unknown_tree(
    tree_clean: object,
) -> None:
    reports = [_build_report(sequence) for sequence in range(1, 5)]
    reports[0]["meta"]["tree_clean"] = tree_clean
    result = summarize.summarize_reports(reports)
    assert result["runs"] == 3
    assert [item["run_id"] for item in result["excluded_runs"]] == [
        reports[0]["run_id"]
    ]
