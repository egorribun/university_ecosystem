"""Commit-to-commit comparison of load reports; runs without a stand."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from scripts.loadtest import cli, compare, profiles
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
SETTINGS = profiles.load_profiles()["comparison"]


def _side(commit: str, p95: list[float], **kwargs: Any) -> list[dict[str, Any]]:
    return [
        report_for(PLAN, commit=commit, sequence=index, p95=value, **kwargs)
        for index, value in enumerate(p95, start=1)
    ]


def _decision(result: dict[str, Any], metric: str) -> str:
    return next(m["decision"] for m in result["metrics"] if m["metric"] == metric)


def test_equal_runs_pass() -> None:
    base = _side(BASE_COMMIT, [100, 102, 98, 101, 99])
    candidate = _side(CANDIDATE_COMMIT, [101, 100, 99, 103, 98])
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert result["decision"] == "pass"
    assert result["pairs"] == 5 and result["indicative"] is False
    assert _decision(result, "ws_load_delivery_ms") == "pass"


def test_a_sustained_slowdown_is_a_regression() -> None:
    base = _side(BASE_COMMIT, [100, 102, 98, 101, 99])
    candidate = _side(CANDIDATE_COMMIT, [150, 152, 149, 151, 148])
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert result["decision"] == "regression"
    latency = next(
        m
        for m in result["metrics"]
        if m["metric"] == "ws_load_delivery_ms" and m["stat"] == "p(95)"
    )
    assert latency["median_ratio"] > 1.4
    assert latency["one_sided_95_lower_bound"] > 1.1


def test_one_slow_pair_is_not_a_regression() -> None:
    base = _side(BASE_COMMIT, [100, 100, 100, 100, 100])
    candidate = _side(CANDIDATE_COMMIT, [100, 100, 100, 100, 190])
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert _decision(result, "ws_load_delivery_ms") != "regression"


def test_noise_above_the_limit_turns_a_pass_into_inconclusive() -> None:
    base = _side(BASE_COMMIT, [60, 140, 90, 130, 80])
    candidate = _side(CANDIDATE_COMMIT, [100, 100, 100, 100, 100])
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert _decision(result, "ws_load_delivery_ms") == "inconclusive"
    assert result["decision"] == "inconclusive"
    noise = next(m for m in result["metrics"] if m["metric"] == "ws_load_delivery_ms")[
        "noise"
    ]
    assert noise["base_cv"] > noise["limit"]


def test_memory_has_a_tighter_noise_limit_than_latency() -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5)
    for index, report in enumerate(base):
        report["measurements"]["probe.rss_peak_bytes"] = 200e6 * (
            1 + 0.12 * (index % 2)
        )
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert _decision(result, "probe.rss_peak_bytes") == "inconclusive"
    assert _decision(result, "ws_load_delivery_ms") == "pass"


def test_event_counts_use_the_zero_baseline_rule() -> None:
    base = _side(BASE_COMMIT, [100] * 5, lost=0.0)
    clean = _side(CANDIDATE_COMMIT, [100] * 5, lost=0.0)
    assert (
        _decision(
            compare.compare_reports(base, clean, SETTINGS), "derived.lost_deliveries"
        )
        == "pass"
    )
    lossy = _side(CANDIDATE_COMMIT, [100] * 5, lost=0.0)
    lossy[3]["measurements"]["derived.lost_deliveries"] = 1.0
    result = compare.compare_reports(base, lossy, SETTINGS)
    assert _decision(result, "derived.lost_deliveries") == "regression"
    assert result["decision"] == "regression"


def test_a_non_zero_event_baseline_falls_back_to_the_ratio_rule() -> None:
    base = _side(BASE_COMMIT, [100] * 5, lost=10.0)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5, lost=30.0)
    result = compare.compare_reports(base, candidate, SETTINGS)
    entry = next(
        m for m in result["metrics"] if m["metric"] == "derived.lost_deliveries"
    )
    assert entry["mode"] == "paired_ratio" and entry["decision"] == "regression"


def test_a_zero_baseline_for_a_ratio_metric_is_inconclusive() -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    for report in base:
        report["measurements"]["probe.rss_peak_bytes"] = 0.0
    candidate = _side(CANDIDATE_COMMIT, [100] * 5)
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert _decision(result, "probe.rss_peak_bytes") == "inconclusive"


def test_too_few_pairs_are_refused_but_can_be_forced_as_indicative() -> None:
    base = _side(BASE_COMMIT, [100, 100, 100])
    candidate = _side(CANDIDATE_COMMIT, [101, 99, 100])
    with pytest.raises(compare.ComparisonError, match="fewer than the 5"):
        compare.compare_reports(base, candidate, SETTINGS)
    result = compare.compare_reports(base, candidate, SETTINGS, min_pairs=3)
    assert result["indicative"] is True and result["pairs"] == 3


def test_environment_differences_invalidate_the_comparison() -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5, host="other-machine")
    with pytest.raises(compare.ComparisonError, match="host"):
        compare.compare_reports(base, candidate, SETTINGS)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5)
    candidate[2]["meta"]["stack"] = {"WS_LOAD_SEND_BUFFER_SIZE": "16"}
    with pytest.raises(compare.ComparisonError, match="stack settings"):
        compare.compare_reports(base, candidate, SETTINGS)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5)
    candidate[0]["profile"] = "full"
    with pytest.raises(compare.ComparisonError, match="profile"):
        compare.compare_reports(base, candidate, SETTINGS)


def test_commits_and_sequences_are_validated() -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    with pytest.raises(compare.ComparisonError, match="different commits"):
        compare.compare_reports(base, _side(BASE_COMMIT, [100] * 5), SETTINGS)
    mixed = _side(CANDIDATE_COMMIT, [100] * 5)
    mixed[1]["meta"]["commit"] = "d" * 40
    with pytest.raises(compare.ComparisonError, match="more than one commit"):
        compare.compare_reports(base, mixed, SETTINGS)
    short = _side("abc", [100] * 5)
    with pytest.raises(compare.ComparisonError, match="40-hex"):
        compare.compare_reports(base, short, SETTINGS)
    shifted = _side(CANDIDATE_COMMIT, [100] * 5)
    shifted[0]["meta"]["sequence"] = 9
    with pytest.raises(compare.ComparisonError, match="same sequence"):
        compare.compare_reports(base, shifted, SETTINGS)
    duplicate = _side(CANDIDATE_COMMIT, [100] * 5)
    duplicate[1]["meta"]["sequence"] = 1
    with pytest.raises(compare.ComparisonError, match="unique integer"):
        compare.compare_reports(base, duplicate, SETTINGS)
    with pytest.raises(compare.ComparisonError, match="at least one"):
        compare.compare_reports([], base, SETTINGS)


def test_reports_without_common_metrics_are_refused() -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5)
    for report in base + candidate:
        report["measurements"] = {}
    with pytest.raises(compare.ComparisonError, match="no comparable metric"):
        compare.compare_reports(base, candidate, SETTINGS)


def _built_side(commit: str, events: dict[str, float]) -> list[dict[str, Any]]:
    """Reports from ``build_report``; k6 omits a counter that was never incremented."""
    built = []
    for sequence in range(1, 6):
        summary = passing_summary(PLAN)
        for name, count in events.items():
            summary["metrics"][f"ws_load_{name}"] = {
                "type": "counter",
                "values": {"count": count, "rate": 0.0},
            }
        meta = report_for(PLAN, commit=commit, sequence=sequence)["meta"]
        built.append(load_report.build_report(PLAN, summary, passing_probe(), meta))
    return built


def test_events_absent_from_the_base_summary_count_as_a_zero_baseline() -> None:
    base = _built_side(BASE_COMMIT, {})
    assert base[0]["measurements"]["ws_load_unexpected_closes"] == {
        "count": 0.0,
        "rate": 0.0,
    }
    candidate = _built_side(
        CANDIDATE_COMMIT, {"unexpected_closes": 7, "send_failures": 3}
    )
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert result["decision"] == "regression"
    assert _decision(result, "ws_load_unexpected_closes") == "regression"
    assert _decision(result, "ws_load_send_failures") == "regression"
    quiet = compare.compare_reports(base, _built_side(CANDIDATE_COMMIT, {}), SETTINGS)
    assert _decision(quiet, "ws_load_unexpected_closes") == "pass"


def test_a_metric_missing_on_one_side_is_inconclusive_not_skipped() -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5)
    for item in base:
        item["measurements"]["ws_load_connect_errors"] = None
    for item in candidate:
        item["measurements"]["ws_load_connect_errors"] = {"count": 4.0}
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert _decision(result, "ws_load_connect_errors") == "inconclusive"
    assert result["decision"] == "inconclusive"
    # A metric neither side measured stays out of the result.
    assert all(m["metric"] != "ws_load_reconnect_gave_up" for m in result["metrics"])


def _write_side(root: Path, reports: list[dict[str, Any]]) -> None:
    for report in reports:
        folder = root / f"run-{report['meta']['sequence']:02d}"
        folder.mkdir(parents=True)
        (folder / "report.json").write_text(json.dumps(report), encoding="utf-8")


def test_compare_command_writes_the_result_and_maps_exit_codes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _write_side(tmp_path / "base", _side(BASE_COMMIT, [100, 102, 98, 101, 99]))
    _write_side(tmp_path / "good", _side(CANDIDATE_COMMIT, [101, 100, 99, 103, 98]))
    _write_side(tmp_path / "bad", _side(CANDIDATE_COMMIT, [160, 150, 170, 155, 165]))
    out = tmp_path / "result.json"
    args = ["compare", "--base", str(tmp_path / "base"), "--out", str(out)]
    assert cli.main([*args, "--candidate", str(tmp_path / "good")]) == cli.EXIT_OK
    assert "decision=pass pairs=5" in capsys.readouterr().out
    assert json.loads(out.read_text(encoding="utf-8"))["format"] == "ws-load-comparison"
    assert cli.main([*args, "--candidate", str(tmp_path / "bad")]) == cli.EXIT_FAIL
    assert cli.main([*args, "--candidate", str(tmp_path / "empty")]) == cli.EXIT_INVALID
    assert (
        cli.main([*args, "--candidate", str(tmp_path / "good"), "--min-pairs", "9"])
        == cli.EXIT_INVALID
    )


def _assert_cli_invalid(argv: list[str], capsys: pytest.CaptureFixture[str]) -> None:
    exit_code = cli.main(argv)
    stderr = capsys.readouterr().err
    assert exit_code == cli.EXIT_INVALID
    lines = [line for line in stderr.splitlines() if line.strip()]
    assert len(lines) == 1
    assert lines[0].startswith("error:")
    assert "Traceback" not in stderr


def test_damaged_or_undecodable_report_returns_exit_2_without_traceback(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    base_dir = tmp_path / "base"
    _write_side(base_dir, base)
    out = tmp_path / "result.json"

    missing_measurements = _side(CANDIDATE_COMMIT, [100] * 5)
    missing_measurements[0].pop("measurements")
    with pytest.raises(compare.ComparisonError):
        compare.compare_reports(base, missing_measurements, SETTINGS)
    missing_dir = tmp_path / "missing_measurements"
    _write_side(missing_dir, missing_measurements)
    _assert_cli_invalid(
        [
            "compare",
            "--base",
            str(base_dir),
            "--candidate",
            str(missing_dir),
            "--out",
            str(out),
        ],
        capsys,
    )

    null_measurements = _side(CANDIDATE_COMMIT, [100] * 5)
    null_measurements[0]["measurements"] = None
    with pytest.raises(compare.ComparisonError):
        compare.compare_reports(base, null_measurements, SETTINGS)
    null_dir = tmp_path / "null_measurements"
    _write_side(null_dir, null_measurements)
    _assert_cli_invalid(
        [
            "compare",
            "--base",
            str(base_dir),
            "--candidate",
            str(null_dir),
            "--out",
            str(out),
        ],
        capsys,
    )

    bad_utf8_file = tmp_path / "bad_utf8" / "run-01" / "report.json"
    bad_utf8_file.parent.mkdir(parents=True)
    bad_utf8_file.write_bytes(b"\xff\xfe\x80")
    _assert_cli_invalid(
        [
            "compare",
            "--base",
            str(base_dir),
            "--candidate",
            str(tmp_path / "bad_utf8"),
            "--out",
            str(out),
        ],
        capsys,
    )

    _assert_cli_invalid(
        [
            "compare",
            "--base",
            str(base_dir),
            "--candidate",
            str(tmp_path / "does_not_exist"),
            "--out",
            str(out),
        ],
        capsys,
    )


def test_delivery_ms_missing_on_both_sides_or_either_side_is_inconclusive() -> None:
    for case in ("missing_both", "null_both", "missing_base", "missing_candidate"):
        base = _side(BASE_COMMIT, [100] * 5)
        candidate = _side(CANDIDATE_COMMIT, [100] * 5)
        if case == "missing_both":
            for item in base + candidate:
                item["measurements"].pop("ws_load_delivery_ms")
        elif case == "null_both":
            for item in base + candidate:
                item["measurements"]["ws_load_delivery_ms"] = None
        elif case == "missing_base":
            for item in base:
                item["measurements"].pop("ws_load_delivery_ms")
        else:
            for item in candidate:
                item["measurements"].pop("ws_load_delivery_ms")

        result = compare.compare_reports(base, candidate, SETTINGS)
        assert result["decision"] == "inconclusive", case
        entries = [m for m in result["metrics"] if m["metric"] == "ws_load_delivery_ms"]
        assert {m["stat"] for m in entries} == {"p(95)", "p(99)"}, case
        assert all(
            m["mode"] == "missing_values" and m["decision"] == "inconclusive"
            for m in entries
        ), case


@pytest.mark.parametrize(
    ("field", "value", "reason"),
    [
        ("verdict", "fail", "verdict fail"),
        ("verdict", "incomplete", "verdict incomplete"),
        ("tree_clean", False, "dirty or unknown tree"),
        ("tree_clean", None, "dirty or unknown tree"),
    ],
)
def test_a_failed_or_dirty_run_never_compares_as_a_pass(
    field: str, value: object, reason: str
) -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5)
    damaged = candidate[2] if field == "verdict" else candidate[2]["meta"]
    damaged[field] = value
    result = compare.compare_reports(base, candidate, SETTINGS)
    assert result["decision"] == "inconclusive"
    assert result["reasons"] == [f"candidate sequence 3: {reason}"]


def test_a_regression_stays_a_regression_beside_a_failed_run() -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    candidate = _side(CANDIDATE_COMMIT, [150] * 5)
    candidate[0]["verdict"] = "fail"
    assert compare.compare_reports(base, candidate, SETTINGS)["decision"] == (
        "regression"
    )


@pytest.mark.parametrize("min_pairs", [2, 1, 0, -1])
def test_min_pairs_below_the_documented_minimum_is_an_error(min_pairs: int) -> None:
    base = _side(BASE_COMMIT, [100] * 5)
    candidate = _side(CANDIDATE_COMMIT, [100] * 5)
    with pytest.raises(compare.ComparisonError, match="at least 3"):
        compare.compare_reports(base, candidate, SETTINGS, min_pairs=min_pairs)


def test_identical_sides_with_some_zeros_pass() -> None:
    values = [0.0, 0.0, 0.02, 0.0, 0.05]
    settings = {"bootstrap_confidence": 0.95, "noise_cv_limit": {"cls": 0.2}}
    for candidate, decision in (
        (values, "pass"),
        ([0.0, 0.0, 0.01, 0.0, 0.05], "pass"),
        ([0.0, 0.3, 0.02, 0.0, 0.05], "inconclusive"),
    ):
        entry = compare.decide_paired_metric(
            "cls", None, "cls", values, candidate, settings, zero_baseline=True
        )
        assert entry["decision"] == decision, candidate
