"""Verdicts and reports for the ws-hub load tooling; runs without a stand."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from scripts.loadtest import cli, report
from tests.ws_load_support import RUN_ID, passing_probe, passing_summary, resolved_plan

BASE_SHA = "c" * 40


def _evaluate(
    scenario: str,
    mutate: Any = None,
    probe: dict[str, float | None] | None = None,
    profile: str = "smoke",
) -> tuple[dict[str, Any], dict[str, Any]]:
    resolved = resolved_plan(scenario, profile)
    summary = passing_summary(resolved)
    if mutate is not None:
        mutate(summary)
    meta = {"commit": BASE_SHA, "sequence": 1}
    return report.build_report(
        resolved, summary, passing_probe() if probe is None else probe, meta
    ), resolved


def _status(built: dict[str, Any], metric: str, stat: str | None = None) -> str:
    matches = [
        r
        for r in built["rules"]
        if r["metric"] == metric and (stat is None or r["stat"] == stat)
    ]
    assert matches, metric
    return matches[0]["status"]


@pytest.mark.parametrize(
    "scenario",
    [
        "connect_storm",
        "steady_fanout",
        "slow_consumers",
        "reconnect_after_restart",
        "revocation_under_load",
    ],
)
def test_a_clean_run_of_every_scenario_passes(scenario: str) -> None:
    built, _ = _evaluate(scenario)
    failing = [r for r in built["rules"] if r["status"] != "pass"]
    assert built["verdict"] == "pass", failing


def test_lost_deliveries_fail_the_verdict() -> None:
    def drop(summary: dict[str, Any]) -> None:
        summary["metrics"]["ws_load_deliveries"]["values"]["count"] -= 3

    built, _ = _evaluate("steady_fanout", drop)
    assert built["verdict"] == "fail"
    assert _status(built, "derived.lost_deliveries") == "fail"
    assert built["measurements"]["derived.lost_deliveries"] == 3


def test_duplicates_and_slow_latency_fail_their_own_rules() -> None:
    def worsen(summary: dict[str, Any]) -> None:
        summary["metrics"]["ws_load_duplicate_deliveries"] = {
            "type": "counter",
            "values": {"count": 2, "rate": 0},
        }
        summary["metrics"]["ws_load_delivery_ms"]["values"]["p(95)"] = 501.0

    built, _ = _evaluate("steady_fanout", worsen)
    assert _status(built, "ws_load_duplicate_deliveries") == "fail"
    assert _status(built, "ws_load_delivery_ms", "p(95)") == "fail"
    assert _status(built, "ws_load_delivery_ms", "p(99)") == "pass"


def test_the_latency_boundary_is_inclusive() -> None:
    def edge(summary: dict[str, Any]) -> None:
        summary["metrics"]["ws_load_delivery_ms"]["values"]["p(95)"] = 500.0

    built, _ = _evaluate("steady_fanout", edge)
    assert _status(built, "ws_load_delivery_ms", "p(95)") == "pass"


def test_a_run_that_sent_nothing_has_no_verdict_to_pass() -> None:
    def silent(summary: dict[str, Any]) -> None:
        del summary["metrics"]["ws_load_messages_sent"]
        del summary["metrics"]["ws_load_deliveries"]

    built, _ = _evaluate("connect_storm", silent)
    assert _status(built, "derived.lost_deliveries") == "missing"
    assert built["verdict"] == "incomplete"


def test_a_run_that_never_connected_fails_the_liveness_rule() -> None:
    def dead(summary: dict[str, Any]) -> None:
        del summary["metrics"]["ws_load_connect_attempts"]

    built, _ = _evaluate("steady_fanout", dead)
    assert _status(built, "ws_load_connect_attempts") == "fail"
    assert built["verdict"] == "fail"


def test_missing_probe_data_makes_the_verdict_incomplete_never_pass() -> None:
    built, _ = _evaluate("steady_fanout", probe={})
    assert _status(built, "probe.connections_after_stop") == "missing"
    assert built["verdict"] == "incomplete"


def test_a_failure_outranks_missing_evidence() -> None:
    def drop(summary: dict[str, Any]) -> None:
        summary["metrics"]["ws_load_send_failures"] = {
            "type": "counter",
            "values": {"count": 1, "rate": 0},
        }

    built, _ = _evaluate("steady_fanout", drop, probe={})
    assert built["verdict"] == "fail"


def test_leak_after_stop_is_caught() -> None:
    probe = passing_probe()
    probe["probe.connections_after_stop"] = 3.0
    probe["probe.goroutines_after_stop_delta"] = 40.0
    built, _ = _evaluate("steady_fanout", probe=probe)
    assert _status(built, "probe.connections_after_stop") == "fail"
    assert _status(built, "probe.goroutines_after_stop_delta") == "fail"


def test_derived_values_use_the_healthy_cohort_only() -> None:
    resolved = resolved_plan("revocation_under_load")
    summary = passing_summary(resolved)
    derived = report.derive(summary, resolved)
    sent = summary["metrics"]["ws_load_messages_sent"]["values"]["count"]
    assert (
        derived["derived.expected_deliveries"]
        == sent * resolved["topology"]["healthy_receivers_per_room"]
    )
    assert derived["derived.lost_deliveries"] == 0
    assert derived["derived.revoked_closed_ratio"] == 1.0
    assert derived["derived.sent_ratio"] == 1.0


def test_revocation_that_never_closes_a_socket_is_visible() -> None:
    def stuck(summary: dict[str, Any]) -> None:
        summary["metrics"]["ws_load_revoked_still_open"] = {
            "type": "counter",
            "values": {"count": 2, "rate": 0},
        }
        summary["metrics"]["ws_load_post_revocation_frames"] = {
            "type": "counter",
            "values": {"count": 5, "rate": 0},
        }

    built, _ = _evaluate("revocation_under_load", stuck)
    assert _status(built, "ws_load_revoked_still_open") == "fail"
    assert _status(built, "ws_load_post_revocation_frames") == "fail"
    assert built["measurements"]["derived.revoked_closed_ratio"] < 1


def test_slow_consumers_that_stay_connected_fail_the_scenario() -> None:
    def kept(summary: dict[str, Any]) -> None:
        summary["metrics"]["ws_load_slow_closed"]["values"]["count"] = 0

    built, _ = _evaluate("slow_consumers", kept)
    assert _status(built, "derived.slow_closed_ratio") == "fail"


def test_reconnect_allows_a_small_duplicate_share_but_not_losses() -> None:
    def replay(summary: dict[str, Any]) -> None:
        sent = summary["metrics"]["ws_load_deliveries"]["values"]["count"]
        summary["metrics"]["ws_load_duplicate_deliveries"] = {
            "type": "counter",
            "values": {"count": sent * 0.005, "rate": 0},
        }

    built, _ = _evaluate("reconnect_after_restart", replay)
    assert _status(built, "derived.duplicate_ratio") == "pass"
    assert built["verdict"] == "pass"


def test_summary_of_another_run_is_refused() -> None:
    resolved = resolved_plan("steady_fanout")
    summary = passing_summary(resolved)
    summary["run_id"] = "other"
    with pytest.raises(report.ReportError, match="another run"):
        report.build_report(resolved, summary, passing_probe(), {})


def test_summary_loading_checks_the_shape(tmp_path: Path) -> None:
    good = passing_summary(resolved_plan("steady_fanout"))
    path = tmp_path / "summary.json"
    path.write_text(json.dumps(good), encoding="utf-8")
    assert report.load_summary(path)["run_id"] == RUN_ID
    path.write_text("[]", encoding="utf-8")
    with pytest.raises(report.ReportError, match="unexpected shape"):
        report.load_summary(path)
    path.write_text("{", encoding="utf-8")
    with pytest.raises(report.ReportError, match="cannot read"):
        report.load_summary(path)


def test_metric_stat_ignores_non_numeric_values() -> None:
    summary = {
        "metrics": {"m": {"values": {"a": True, "b": "x", "c": float("inf"), "d": 4}}}
    }
    assert [report.metric_stat(summary, "m", s) for s in "abcd"] == [
        None,
        None,
        None,
        4.0,
    ]
    assert report.metric_stat(summary, "absent", "a") is None


def test_markdown_lists_each_rule_with_its_source() -> None:
    built, _ = _evaluate("steady_fanout")
    built["meta"]["commit"] = BASE_SHA
    text = report.render_markdown(built)
    assert text.startswith("# steady_fanout / smoke / unit1")
    assert "Verdict: **pass**" in text
    assert "| ws_load_delivery_ms | p(95) | <= 500 | 100 | pass | plan |" in text
    assert text.count("| proposal |") >= 3


def test_an_unused_counter_is_a_recorded_zero_and_an_unused_trend_stays_missing() -> (
    None
):
    def drop(summary: dict[str, Any]) -> None:
        for name in ("ws_load_send_failures", "ws_load_send_ms"):
            summary["metrics"].pop(name, None)

    built, _ = _evaluate("steady_fanout", mutate=drop)
    assert built["measurements"]["ws_load_send_failures"] == {
        "count": 0.0,
        "rate": 0.0,
    }
    assert built["measurements"]["ws_load_send_ms"] is None


def test_atomic_json_write_leaves_no_temporary_file(tmp_path: Path) -> None:
    target = tmp_path / "out" / "report.json"
    report.write_json_atomic(target, {"b": 1, "a": float(2)})
    assert json.loads(target.read_text(encoding="utf-8")) == {"a": 2.0, "b": 1}
    assert [p.name for p in target.parent.iterdir()] == ["report.json"]
    with pytest.raises(ValueError, match="Out of range"):
        report.write_json_atomic(target, {"bad": float("nan")})
    assert [p.name for p in target.parent.iterdir()] == ["report.json"]


def _write_run(
    tmp_path: Path, scenario: str = "steady_fanout", *, probe_rows: bool = True
) -> list[str]:
    resolved = resolved_plan(scenario)
    plan = tmp_path / "plan.json"
    plan.write_text(json.dumps(resolved), encoding="utf-8")
    summary = tmp_path / "summary.json"
    summary.write_text(json.dumps(passing_summary(resolved)), encoding="utf-8")
    run = tmp_path / "run.json"
    run.write_text(
        json.dumps(
            {"scenario_started_at": 1000, "k6_ended_at": 1140, "k6_exit_code": 0}
        ),
        encoding="utf-8",
    )
    probe_path = tmp_path / "probe.jsonl"
    rows = []
    if probe_rows:
        for t in range(980, 1200, 5):
            live = 1000 <= t <= 1140
            rows.append(
                {
                    "t": t,
                    "ok": True,
                    "values": {
                        "ws_hub_active_connections": 20.0 if live else 0.0,
                        "ws_hub_active_goroutines": 80.0 if live else 20.0,
                        "process_resident_memory_bytes": 100e6,
                        "ws_hub_broadcast_drops_total": 0.0,
                        "ws_hub_broadcast_queue_depth": 1.0,
                    },
                }
            )
    probe_path.write_text(
        "\n".join(json.dumps(r) for r in rows) + ("\n" if rows else ""),
        encoding="utf-8",
    )
    return [
        "report",
        "--plan",
        str(plan),
        "--summary",
        str(summary),
        "--run",
        str(run),
        "--probe",
        str(probe_path),
        "--out-dir",
        str(tmp_path / "out"),
        "--commit",
        BASE_SHA,
        "--sequence",
        "2",
        "--k6-version",
        "k6 v0",
        "--stack",
        "WS_LOAD_SEND_BUFFER_SIZE=256",
    ]


def test_report_command_writes_json_and_markdown_and_exits_zero(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert cli.main(_write_run(tmp_path)) == cli.EXIT_OK
    assert "verdict=pass" in capsys.readouterr().out
    built = json.loads((tmp_path / "out" / "report.json").read_text(encoding="utf-8"))
    assert built["meta"]["commit"] == BASE_SHA
    assert built["meta"]["sequence"] == 2
    assert built["meta"]["stack"] == {"WS_LOAD_SEND_BUFFER_SIZE": "256"}
    assert built["measurements"]["probe.connections_after_stop"] == 0
    assert (
        (tmp_path / "out" / "report.md")
        .read_text(encoding="utf-8")
        .startswith("# steady_fanout")
    )


def test_report_command_without_probe_data_exits_incomplete(tmp_path: Path) -> None:
    assert cli.main(_write_run(tmp_path, probe_rows=False)) == cli.EXIT_INCOMPLETE


def _lose_samples(args: list[str], *indexes: int) -> None:
    path = Path(args[args.index("--probe") + 1])
    rows = path.read_text(encoding="utf-8").splitlines()
    for index in indexes:
        stamp = json.loads(rows[index])["t"]
        rows[index] = json.dumps({"t": stamp, "ok": False, "error": "unreachable"})
    path.write_text("\n".join(rows) + "\n", encoding="utf-8")


@pytest.mark.parametrize("index", [0, 20, -1])
def test_a_lost_probe_sample_makes_the_run_not_valid(
    tmp_path: Path, index: int
) -> None:
    args = _write_run(tmp_path)
    _lose_samples(args, index)

    assert cli.main(args) == cli.EXIT_INCOMPLETE

    built = json.loads((tmp_path / "out" / "report.json").read_text(encoding="utf-8"))
    assert built["verdict"] == "incomplete"
    assert [rule["metric"] for rule in built["rules"] if rule["status"] != "pass"] == [
        "probe.scrape_errors"
    ]


@pytest.mark.parametrize(
    ("scenario", "lost_at", "expected"),
    [
        ("reconnect_after_restart", 1050, cli.EXIT_OK),
        ("reconnect_after_restart", 1060, cli.EXIT_OK),
        ("reconnect_after_restart", 1090, cli.EXIT_INCOMPLETE),
        ("steady_fanout", 1050, cli.EXIT_INCOMPLETE),
    ],
)
def test_only_the_planned_hub_restart_may_lose_samples(
    tmp_path: Path, scenario: str, lost_at: int, expected: int
) -> None:
    args = _write_run(tmp_path, scenario)
    run_path = Path(args[args.index("--run") + 1])
    run = json.loads(run_path.read_text(encoding="utf-8"))
    run.update(hub_restart_started_at=1050, hub_restarted_at=1052)
    run_path.write_text(json.dumps(run), encoding="utf-8")
    _lose_samples(args, (lost_at - 980) // 5)

    cli.main(args)

    built = json.loads((tmp_path / "out" / "report.json").read_text(encoding="utf-8"))
    lost = built["measurements"]["probe.scrape_errors"]
    assert (lost == 0) is (expected == cli.EXIT_OK)


@pytest.mark.parametrize(
    ("restart_s", "status", "expected"),
    [(60, "pass", cli.EXIT_OK), (61, "invalid", cli.EXIT_INCOMPLETE)],
)
def test_a_hub_restart_over_the_limit_makes_the_run_not_valid(
    tmp_path: Path, restart_s: int, status: str, expected: int
) -> None:
    args = _write_run(tmp_path, "reconnect_after_restart")
    run_path = Path(args[args.index("--run") + 1])
    run = json.loads(run_path.read_text(encoding="utf-8"))
    run.update(hub_restart_started_at=1050, hub_restarted_at=1050 + restart_s)
    run_path.write_text(json.dumps(run), encoding="utf-8")

    assert cli.main(args) == expected

    built = json.loads((tmp_path / "out" / "report.json").read_text(encoding="utf-8"))
    assert _status(built, "probe.restart_s") == status


def test_report_command_rejects_a_short_commit(tmp_path: Path) -> None:
    args = _write_run(tmp_path)
    args[args.index("--commit") + 1] = "abc123"
    assert cli.main(args) == cli.EXIT_INVALID


def test_report_command_exits_one_when_a_rule_fails(tmp_path: Path) -> None:
    args = _write_run(tmp_path)
    summary_path = Path(args[args.index("--summary") + 1])
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    summary["metrics"]["ws_load_send_failures"] = {
        "type": "counter",
        "values": {"count": 4, "rate": 0},
    }
    summary_path.write_text(json.dumps(copy.deepcopy(summary)), encoding="utf-8")
    assert cli.main(args) == cli.EXIT_FAIL
