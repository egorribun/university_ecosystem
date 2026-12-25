"""Turn a k6 summary and the hub probe samples into a verdict and a report.

The rules come from the resolved scenario (``profiles.py``), so the verdict is
evaluated against exactly what the scenario declared. A rule whose metric was
not collected is ``missing``, and a broken ``validity`` rule (lost probe
samples) is ``invalid``; the verdict is then ``incomplete``, never ``pass``.
"""

from __future__ import annotations

import json
import math
import operator
import os
import tempfile
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

REPORT_FORMAT = "ws-load-report"
REPORT_SCHEMA_VERSION = 1
_OPERATORS: dict[str, Callable[[float, float], bool]] = {
    "<=": operator.le,
    "<": operator.lt,
    ">=": operator.ge,
    ">": operator.gt,
    "==": operator.eq,
}


class ReportError(ValueError):
    """The summary or the probe data cannot support a verdict."""


def load_summary(path: Path) -> dict[str, Any]:
    """Read the summary written by ``handleSummary`` and check its shape."""
    try:
        summary = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ReportError(f"cannot read the k6 summary: {exc}") from exc
    if (
        not isinstance(summary, dict)
        or summary.get("schema_version") != 1
        or not isinstance(summary.get("metrics"), dict)
    ):
        raise ReportError("the k6 summary has an unexpected shape")
    return summary


def metric_stat(summary: Mapping[str, Any], metric: str, stat: str) -> float | None:
    """One statistic of one k6 metric; ``None`` when the metric has no such value."""
    entry = summary["metrics"].get(metric)
    if not isinstance(entry, Mapping):
        return None
    value = entry.get("values", {}).get(stat)
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not math.isfinite(value)
    ):
        return None
    return float(value)


def _is_counter(name: str) -> bool:
    """k6 trends of ws_load.js end in ``_ms``; every other ``ws_load_`` metric counts."""
    return name.startswith("ws_load_") and not name.endswith("_ms")


def _count(summary: Mapping[str, Any], name: str) -> float:
    # An unused counter is absent from the k6 summary; absence means zero events.
    return metric_stat(summary, f"ws_load_{name}", "count") or 0.0


def _ratio(numerator: float, denominator: float) -> float | None:
    return numerator / denominator if denominator > 0 else None


def derive(
    summary: Mapping[str, Any], resolved: Mapping[str, Any]
) -> dict[str, float | None]:
    """Values computed from counters and the topology; see docs/testing."""
    topology = resolved["topology"]
    sent = _count(summary, "messages_sent")
    delivered = _count(summary, "deliveries")
    duplicates = _count(summary, "duplicate_deliveries")
    expected = sent * topology["healthy_receivers_per_room"]
    slow_total = topology["rooms"] * topology["slow_per_room"]
    revoke_total = topology["rooms"] * topology["revoke_per_room"]
    revoke_closed = (
        _count(summary, "revoke_calls")
        - _count(summary, "revoke_errors")
        - _count(summary, "revoked_still_open")
    )
    return {
        "derived.expected_deliveries": expected,
        # No sent message means no evidence: a missing value, not a zero.
        "derived.lost_deliveries": max(expected - delivered, 0.0) if sent > 0 else None,
        "derived.delivery_ratio": _ratio(delivered, expected),
        "derived.duplicate_ratio": _ratio(duplicates, delivered + duplicates),
        "derived.sent_ratio": _ratio(sent, resolved["traffic"]["planned_sends_total"]),
        "derived.connect_success_ratio": _ratio(
            _count(summary, "connect_ok"), _count(summary, "connect_attempts")
        ),
        "derived.slow_closed_ratio": _ratio(_count(summary, "slow_closed"), slow_total),
        "derived.revoked_closed_ratio": _ratio(revoke_closed, revoke_total),
    }


def _actual(
    rule: Mapping[str, Any],
    summary: Mapping[str, Any],
    derived: Mapping[str, float | None],
    probe: Mapping[str, float | None],
) -> float | None:
    metric = rule["metric"]
    if metric.startswith("derived."):
        return derived.get(metric)
    if metric.startswith("probe."):
        return probe.get(metric)
    if rule["stat"] == "count":
        return _count(summary, metric.removeprefix("ws_load_"))
    return metric_stat(summary, metric, rule["stat"])


def evaluate(
    resolved: Mapping[str, Any],
    summary: Mapping[str, Any],
    probe: Mapping[str, float | None],
) -> tuple[list[dict[str, Any]], dict[str, float | None]]:
    """Return one result per rule plus the derived values that fed them."""
    derived = derive(summary, resolved)
    results: list[dict[str, Any]] = []
    for rule in resolved["rules"]:
        actual = _actual(rule, summary, derived, probe)
        if actual is None:
            status = "missing"
        else:
            status = "pass" if _OPERATORS[rule["op"]](actual, rule["value"]) else "fail"
        if status == "fail" and rule.get("validity"):
            # Damaged evidence says nothing about the product: not a failure.
            status = "invalid"
        results.append(
            {
                "metric": rule["metric"],
                "stat": rule["stat"],
                "op": rule["op"],
                "threshold": rule["value"],
                "actual": actual,
                "status": status,
                "source": rule["source"],
                "ref": rule.get("ref"),
                "note": rule.get("note"),
            }
        )
    return results, derived


def verdict_of(results: Sequence[Mapping[str, Any]]) -> str:
    statuses = {result["status"] for result in results}
    if "fail" in statuses:
        return "fail"
    return "incomplete" if statuses & {"missing", "invalid"} else "pass"


def collect_measurements(
    resolved: Mapping[str, Any],
    summary: Mapping[str, Any],
    derived: Mapping[str, float | None],
    probe: Mapping[str, float | None],
) -> dict[str, Any]:
    """Every listed measurement and every metric a rule names, with all statistics."""
    measurements: dict[str, Any] = {}
    names = dict.fromkeys(
        [*resolved["measurements"], *(rule["metric"] for rule in resolved["rules"])]
    )
    for name in names:
        if name.startswith("derived."):
            measurements[name] = derived.get(name)
        elif name.startswith("probe."):
            measurements[name] = probe.get(name)
        else:
            entry = summary["metrics"].get(name)
            if isinstance(entry, Mapping):
                measurements[name] = dict(entry["values"])
            elif _is_counter(name):
                # An unused counter is absent from the k6 summary: zero events.
                measurements[name] = {"count": 0.0, "rate": 0.0}
            else:
                measurements[name] = None
    return measurements


def build_report(
    resolved: Mapping[str, Any],
    summary: Mapping[str, Any],
    probe: Mapping[str, float | None],
    meta: Mapping[str, Any],
) -> dict[str, Any]:
    if (
        summary.get("run_id") != resolved["run_id"]
        or summary.get("scenario") != resolved["scenario"]
    ):
        raise ReportError("the k6 summary belongs to another run or scenario")
    results, derived = evaluate(resolved, summary, probe)
    return {
        "schema_version": REPORT_SCHEMA_VERSION,
        "format": REPORT_FORMAT,
        "scenario": resolved["scenario"],
        "profile": resolved["profile"],
        "run_id": resolved["run_id"],
        "meta": dict(meta),
        "topology": resolved["topology"],
        "traffic": resolved["traffic"],
        "measurements": collect_measurements(resolved, summary, derived, probe),
        "rules": results,
        "verdict": verdict_of(results),
    }


def _format(value: Any) -> str:
    if value is None:
        return "n/a"
    if isinstance(value, float):
        return f"{value:.4g}"
    return str(value)


def render_markdown(report: Mapping[str, Any]) -> str:
    """A short, diff-friendly summary for the run directory."""
    lines = [
        f"# {report['scenario']} / {report['profile']} / {report['run_id']}",
        "",
        f"Verdict: **{report['verdict']}**",
        "",
        f"Commit: {report['meta'].get('commit', 'unknown')}. "
        f"Connections: {report['topology']['connections']}. "
        f"Messages per second: {_format(report['traffic']['messages_per_second'])}.",
        "",
        "| Metric | Stat | Rule | Actual | Status | Source |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for rule in report["rules"]:
        lines.append(
            f"| {rule['metric']} | {rule['stat']} | {rule['op']} {_format(rule['threshold'])} "
            f"| {_format(rule['actual'])} | {rule['status']} | {rule['source']} |"
        )
    return "\n".join(lines) + "\n"


def write_json_atomic(path: Path, payload: Mapping[str, Any]) -> None:
    """Write beside the target and rename, so a reader never sees a partial file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, indent=2, sort_keys=True, allow_nan=False) + "\n"
    handle = tempfile.NamedTemporaryFile(
        "w",
        encoding="utf-8",
        newline="\n",
        dir=path.parent,
        prefix=f".{path.name}.",
        delete=False,
    )
    try:
        with handle:
            handle.write(text)
        os.replace(handle.name, path)
    finally:
        if os.path.exists(handle.name):
            os.unlink(handle.name)
