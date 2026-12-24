"""Builders shared by the ws-load tooling tests; no stand, no k6, no network."""

from __future__ import annotations

from typing import Any

from scripts.loadtest import profiles

RUN_ID = "unit1"
BASE_COMMIT = "a" * 40
CANDIDATE_COMMIT = "b" * 40


def resolved_plan(
    scenario: str, profile: str = "smoke", run_id: str = RUN_ID
) -> dict[str, Any]:
    return profiles.resolve(profiles.load_profiles(), scenario, profile, run_id)


def _counter(count: float) -> dict[str, Any]:
    return {"type": "counter", "values": {"count": count, "rate": 0.0}}


def _trend(p95: float) -> dict[str, Any]:
    return {
        "type": "trend",
        "values": {
            "min": p95 / 10,
            "med": p95 / 2,
            "p(90)": p95 * 0.9,
            "p(95)": p95,
            "p(99)": p95 * 1.5,
            "max": p95 * 2,
            "avg": p95 / 2,
        },
    }


def passing_summary(resolved: dict[str, Any]) -> dict[str, Any]:
    """A k6 summary that satisfies every k6-side rule of the scenario."""
    topology = resolved["topology"]
    sent = resolved["traffic"]["planned_sends_total"]
    counters = {
        "connect_attempts": topology["connections"],
        "connect_ok": topology["connections"],
        "messages_sent": sent,
        "deliveries": sent * topology["healthy_receivers_per_room"],
        "slow_closed": topology["rooms"] * topology["slow_per_room"],
        "revoke_calls": topology["rooms"] * topology["revoke_per_room"],
    }
    metrics = {f"ws_load_{name}": _counter(count) for name, count in counters.items()}
    for name in (
        "ws_load_delivery_ms",
        "ws_load_connect_ms",
        "ws_load_heartbeat_rtt_ms",
        "ws_load_send_ms",
        "ws_load_reconnect_ms",
        "ws_load_revoke_close_ms",
    ):
        metrics[name] = _trend(100.0)
    return {
        "schema_version": 1,
        "scenario": resolved["scenario"],
        "profile": resolved["profile"],
        "run_id": resolved["run_id"],
        "duration_ms": resolved["timeline_ms"]["end_ms"],
        "metrics": metrics,
    }


def passing_probe() -> dict[str, float | None]:
    return {
        "probe.connections_after_stop": 0.0,
        "probe.goroutines_after_stop_delta": 2.0,
        "probe.connections_peak_ratio": 1.0,
        "probe.rss_steady_growth_ratio": 1.02,
        "probe.broadcast_drops_delta": 0.0,
        "probe.rss_peak_bytes": 200_000_000.0,
        "probe.goroutines_per_connection": 3.0,
        "probe.scrape_errors": 0.0,
        "probe.restart_s": 2.0,
    }


def report_for(
    resolved: dict[str, Any],
    *,
    commit: str,
    sequence: int,
    p95: float = 100.0,
    rss: float = 200_000_000.0,
    lost: float = 0.0,
    host: str = "lab-1",
) -> dict[str, Any]:
    """A report-shaped dict (as ``build_report`` returns) with chosen figures."""
    return {
        "schema_version": 1,
        "format": "ws-load-report",
        "scenario": resolved["scenario"],
        "profile": resolved["profile"],
        "run_id": f"{resolved['run_id']}-{sequence}",
        "meta": {
            "commit": commit,
            "sequence": sequence,
            "tree_clean": True,
            "stack": {"WS_LOAD_SEND_BUFFER_SIZE": "256"},
            "host": {"platform": host, "cpu_count": 8},
        },
        "topology": resolved["topology"],
        "traffic": resolved["traffic"],
        "measurements": {
            "ws_load_delivery_ms": _trend(p95)["values"],
            "ws_load_send_failures": {"count": 0},
            "probe.rss_peak_bytes": rss,
            "derived.lost_deliveries": lost,
        },
        "rules": [],
        "verdict": "pass",
    }
