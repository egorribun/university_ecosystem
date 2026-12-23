"""Summarize repeated ``ws-load-report`` JSON reports from one commit and environment.

Every suggested threshold is explicitly labelled ``"proposal, not a gate"`` so the
owner can inspect observed variation across runs before adopting any rule.
"""

from __future__ import annotations

import copy
from collections.abc import Mapping, Sequence
from statistics import median
from typing import Any

from scripts.loadtest import compare, profiles

SUMMARY_FORMAT = "ws-load-summary"
SUMMARY_SCHEMA_VERSION = 1
PROPOSAL_NOTICE = "proposal, not a gate"
MIN_PROPOSAL_RUNS = 3
_VALID_VERDICTS = frozenset({"pass", "fail", "incomplete"})
_REPORT_FORMAT = "ws-load-report"
_REPORT_SCHEMA_VERSION = 1
_HEADROOM_FACTOR = 1.15
_SPREAD_SIGMA = 2.0


class SummarizeError(ValueError):
    """The report set cannot be summarized consistently."""


def _validate_reports(reports: Sequence[Mapping[str, Any]]) -> None:
    if not reports:
        raise SummarizeError("at least one report is required")
    for index, report in enumerate(reports):
        if not isinstance(report, Mapping):
            raise SummarizeError(f"report[{index}] must be a mapping")
        if report.get("format") != _REPORT_FORMAT:
            raise SummarizeError(
                f"report[{index}] has unexpected format {report.get('format')!r}"
            )
        schema_version = report.get("schema_version")
        if isinstance(schema_version, bool) or schema_version != _REPORT_SCHEMA_VERSION:
            raise SummarizeError(
                f"report[{index}] has unexpected schema_version {schema_version!r}"
            )
        if not isinstance(report.get("meta"), Mapping):
            raise SummarizeError(f"report[{index}] must contain a meta mapping")
        if not isinstance(report.get("measurements"), Mapping):
            raise SummarizeError(f"report[{index}] must contain a measurements mapping")
        verdict = report.get("verdict")
        if not isinstance(verdict, str) or verdict not in _VALID_VERDICTS:
            raise SummarizeError(f"report[{index}] has unexpected verdict {verdict!r}")


def _is_passing_complete(
    report: Mapping[str, Any],
    required_rule_keys: Sequence[tuple[str, str | None]],
) -> bool:
    if report.get("verdict") != "pass" or report["meta"].get("tree_clean") is not True:
        return False
    rules = report.get("rules")
    if isinstance(rules, Sequence) and not isinstance(rules, str | bytes) and rules:
        if any(
            not isinstance(rule, Mapping) or rule.get("status") != "pass"
            for rule in rules
        ):
            return False
    return all(
        compare.extract_metric(report, metric, stat) is not None
        for metric, stat in required_rule_keys
    )


def _validate_run_ids(reports: Sequence[Mapping[str, Any]]) -> list[str]:
    run_ids: list[str] = []
    seen_run_ids: set[str] = set()
    for index, report in enumerate(reports):
        run_id = report.get("run_id")
        if not isinstance(run_id, str) or not run_id:
            raise SummarizeError(f"report[{index}] must have a non-empty string run_id")
        if run_id in seen_run_ids:
            raise SummarizeError(f"duplicate run_id {run_id!r}")
        seen_run_ids.add(run_id)
        run_ids.append(run_id)
    return run_ids


def _validate_environment(
    reports: Sequence[Mapping[str, Any]],
) -> tuple[str, str, Any, Any]:
    reference = reports[0]
    scenario = reference.get("scenario")
    profile = reference.get("profile")
    if not isinstance(scenario, str) or not scenario:
        raise SummarizeError("report[0] must have a non-empty string scenario")
    if not isinstance(profile, str) or not profile:
        raise SummarizeError("report[0] must have a non-empty string profile")
    reference_topology = reference.get("topology")
    reference_traffic = reference.get("traffic")
    reference_stack = reference["meta"].get("stack", {})
    reference_host = reference["meta"].get("host", {})

    for index, report in enumerate(reports[1:], start=1):
        if report.get("scenario") != scenario:
            raise SummarizeError(
                f"report[{index}] differs in scenario: "
                f"{report.get('scenario')!r} != {scenario!r}"
            )
        if report.get("profile") != profile:
            raise SummarizeError(
                f"report[{index}] differs in profile: "
                f"{report.get('profile')!r} != {profile!r}"
            )
        if report.get("topology") != reference_topology:
            raise SummarizeError(f"report[{index}] differs in topology")
        if report.get("traffic") != reference_traffic:
            raise SummarizeError(f"report[{index}] differs in traffic")
        if report["meta"].get("stack", {}) != reference_stack:
            raise SummarizeError(f"report[{index}] differs in stack")
        if report["meta"].get("host", {}) != reference_host:
            raise SummarizeError(f"report[{index}] differs in host")
    return scenario, profile, reference_host, reference_stack


def _suggest_threshold(
    current_rule: Mapping[str, Any] | None,
    med: float | None,
    min_v: float | None,
    max_v: float | None,
    cv: float | None,
) -> dict[str, Any] | None:
    if med is None or min_v is None or max_v is None:
        return None
    if current_rule is not None:
        op = str(current_rule["op"])
        current_value = float(current_rule["value"])
        if op == "==" and current_value == 0.0:
            formula = (
                "exact zero invariant (observed max == 0 across all runs)"
                if max_v == 0.0
                else "exact zero invariant (non-zero events observed; investigate before adopting)"
            )
            return {
                "op": "==",
                "value": 0.0,
                "formula": formula,
                "label": PROPOSAL_NOTICE,
            }
        if op == ">" and current_value == 0.0:
            return {
                "op": ">",
                "value": 0.0,
                "formula": "strictly positive activity invariant (> 0)",
                "label": PROPOSAL_NOTICE,
            }
        if op in {">=", ">"}:
            if cv is not None:
                raw = max(0.0, min(min_v, med * (1.0 - _SPREAD_SIGMA * cv)))
                formula = "max(0, min(min, median * (1 - 2 * cv)))"
            else:
                raw = max(0.0, min_v)
                formula = (
                    "min (single run or zero mean; collect >= 3 runs before adopting)"
                )
            if current_value <= 1.0 and max_v <= 1.0:
                raw = min(raw, 1.0)
            return {
                "op": op,
                "value": round(raw, 4),
                "formula": formula,
                "label": PROPOSAL_NOTICE,
            }
    op = str(current_rule["op"]) if current_rule is not None else "<="
    if max_v <= 0.0:
        return {
            "op": op,
            "value": 0.0,
            "formula": "max <= 0; suggested ceiling 0",
            "label": PROPOSAL_NOTICE,
        }
    if cv is not None:
        value = round(
            max(max_v, med * (1.0 + _SPREAD_SIGMA * cv)) * _HEADROOM_FACTOR, 4
        )
        formula = "max(max, median * (1 + 2 * cv)) * 1.15"
    else:
        value = round(max_v * _HEADROOM_FACTOR, 4)
        formula = (
            "max * 1.15 (single run or zero mean; collect >= 3 runs before adopting)"
        )
    return {
        "op": op,
        "value": value,
        "formula": formula,
        "label": PROPOSAL_NOTICE,
    }


def _collect_metric_keys(
    data: Mapping[str, Any], scenario: str, profile: str
) -> tuple[
    list[tuple[str, str | None]], dict[tuple[str, str | None], Mapping[str, Any]]
]:
    rules: Sequence[Mapping[str, Any]] = profiles.resolve(
        data, scenario, profile, "summary"
    )["rules"]
    rules_by_key: dict[tuple[str, str | None], Mapping[str, Any]] = {}
    ordered_keys: list[tuple[str, str | None]] = []
    seen_keys: set[tuple[str, str | None]] = set()
    seen_metrics: set[str] = set()
    for rule in rules:
        metric = str(rule["metric"])
        key: tuple[str, str | None] = (metric, rule.get("stat"))
        rules_by_key.setdefault(key, rule)
        if key not in seen_keys:
            seen_keys.add(key)
            seen_metrics.add(metric)
            ordered_keys.append(key)
    for spec in data.get("comparison", {}).get("metrics", []):
        metric = str(spec["id"])
        stat = spec.get("stat")
        key = (metric, stat)
        if stat is None and metric in seen_metrics:
            continue
        if key not in seen_keys:
            seen_keys.add(key)
            seen_metrics.add(metric)
            ordered_keys.append(key)
    return ordered_keys, rules_by_key


def summarize_reports(
    reports: Sequence[Mapping[str, Any]],
    profile_data: Mapping[str, Any] | None = None,
    *,
    min_runs: int = MIN_PROPOSAL_RUNS,
) -> dict[str, Any]:
    """Summarize repeated reports from one commit and environment."""
    if isinstance(min_runs, bool) or min_runs < 1:
        raise SummarizeError("min_runs must be an integer >= 1")
    _validate_reports(reports)
    try:
        commit = compare.commit_of(reports, "summary")
    except compare.ComparisonError as exc:
        raise SummarizeError(str(exc)) from exc
    _validate_run_ids(reports)
    scenario, profile, reference_host, reference_stack = _validate_environment(reports)

    data = profiles.load_profiles() if profile_data is None else profile_data
    ordered_keys, rules_by_key = _collect_metric_keys(data, scenario, profile)
    required_rule_keys = tuple(rules_by_key.keys())

    passing_reports: list[Mapping[str, Any]] = []
    excluded_runs: list[dict[str, Any]] = []
    for report in reports:
        if _is_passing_complete(report, required_rule_keys):
            passing_reports.append(report)
        else:
            excluded_runs.append(
                {"run_id": report["run_id"], "verdict": report["verdict"]}
            )
    sufficient = len(passing_reports) >= min_runs

    entries: list[dict[str, Any]] = []
    for metric, stat in ordered_keys:
        extracted = [
            compare.extract_metric(report, metric, stat) for report in passing_reports
        ]
        values = [value for value in extracted if value is not None]
        count = len(values)
        missing = len(passing_reports) - count
        med = float(median(values)) if values else None
        min_v = min(values) if values else None
        max_v = max(values) if values else None
        cv = compare.coefficient_of_variation(values) if values else None
        rule = rules_by_key.get((metric, stat))
        current_rule: dict[str, Any] | None = (
            {
                "op": rule["op"],
                "value": rule["value"],
                "source": rule["source"],
                "ref": rule.get("ref"),
                "note": rule.get("note"),
            }
            if rule is not None
            else None
        )
        can_suggest = sufficient and count == len(passing_reports) and count >= min_runs
        entries.append(
            {
                "metric": metric,
                "stat": stat,
                "count": count,
                "missing": missing,
                "median": med,
                "min": min_v,
                "max": max_v,
                "cv": cv,
                "current_rule": current_rule,
                "suggested_threshold": (
                    _suggest_threshold(current_rule, med, min_v, max_v, cv)
                    if can_suggest
                    else None
                ),
            }
        )

    return {
        "schema_version": SUMMARY_SCHEMA_VERSION,
        "format": SUMMARY_FORMAT,
        "notice": PROPOSAL_NOTICE,
        "status": "ok" if sufficient else "insufficient_runs",
        "scenario": scenario,
        "profile": profile,
        "commit": commit,
        "runs": len(passing_reports),
        "runs_total": len(reports),
        "min_runs": min_runs,
        "run_ids": [str(report["run_id"]) for report in passing_reports],
        "excluded_runs": excluded_runs,
        "host": copy.deepcopy(reference_host),
        "stack": copy.deepcopy(reference_stack),
        "metrics": entries,
    }


def _format_number(value: Any) -> str:
    if value is None:
        return "n/a"
    if isinstance(value, float):
        return f"{value:.4g}"
    return str(value)


def _format_cv(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.2%}"


def render_markdown(summary: Mapping[str, Any]) -> str:
    """Render a summary document as a Markdown table."""
    runs = summary["runs"]
    excluded = summary.get("excluded_runs", [])
    lines = [
        f"# {summary['scenario']} / {summary['profile']} summary ({runs} runs)",
        "",
        f"Status: **{summary['notice']}**",
        "",
        f"Commit: {summary['commit']}",
    ]
    if summary.get("status") != "ok":
        lines.extend(
            [
                "",
                f"Insufficient passing complete runs: {runs} of {summary['min_runs']} "
                f"required ({summary['runs_total']} total, {len(excluded)} excluded). "
                "No threshold proposals emitted.",
            ]
        )
        if excluded:
            lines.extend(["", "Excluded runs:"])
            for item in excluded:
                lines.append(f"- {item['run_id']}: {item['verdict']}")
        return "\n".join(lines) + "\n"
    if excluded:
        excluded_text = ", ".join(
            f"{item['run_id']} ({item['verdict']})" for item in excluded
        )
        lines.extend(["", f"Excluded runs ({len(excluded)}): {excluded_text}"])
    lines.extend(
        [
            "",
            "| Metric | Stat | Runs | Median | Min | Max | CV | Current rule | Suggested threshold (proposal, not a gate) | Formula |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )
    for entry in summary["metrics"]:
        stat_text = "n/a" if entry["stat"] is None else str(entry["stat"])
        runs_text = f"{entry['count']}/{runs}"
        current_rule = entry["current_rule"]
        if current_rule is None:
            rule_text = "none"
        else:
            rule_text = (
                f"{current_rule['op']} {_format_number(current_rule['value'])} "
                f"({current_rule['source']})"
            )
        suggested = entry["suggested_threshold"]
        if suggested is None:
            suggested_text = "n/a"
            formula_text = (
                "no observations"
                if entry["count"] == 0
                else "insufficient observations"
            )
        else:
            suggested_text = f"{suggested['op']} {_format_number(suggested['value'])}"
            formula_text = str(suggested["formula"])
        lines.append(
            f"| {entry['metric']} | {stat_text} | {runs_text} "
            f"| {_format_number(entry['median'])} | {_format_number(entry['min'])} "
            f"| {_format_number(entry['max'])} | {_format_cv(entry['cv'])} "
            f"| {rule_text} | {suggested_text} | {formula_text} |"
        )
    return "\n".join(lines) + "\n"
