"""Compare repeated load runs of two commits, pair by pair.

The decision rule is the one ``scripts/quality/compare_paired_benchmarks.py``
already applies to Go and Rust benchmarks: a metric regresses only when both the
paired median ratio and the one-sided 95% bootstrap lower bound of that median
exceed the threshold ratio. This module adds what a long run needs on top:
a minimum pair count, a same-environment check, a noise gate that turns an
unprovable "pass" into "inconclusive", and a zero-baseline rule for event
counts such as lost messages.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from statistics import fmean, stdev
from typing import Any

from scripts.quality.compare_paired_benchmarks import (
    THRESHOLD_RATIO,
    EvidenceIntegrityError,
    bootstrap_lower_bound,
    paired_median_ratio,
)

COMPARISON_FORMAT = "ws-load-comparison"
COMPARISON_SCHEMA_VERSION = 1
_SHA_LENGTH = 40
# The fewest pairs --min-pairs may ask for: the protocol runs full profiles three
# times per commit and marks such a result indicative.
MIN_PAIRS_FLOOR = 3
_REQUIRED_SCENARIO_METRICS: dict[str, frozenset[str]] = {
    "connect_storm": frozenset({"ws_load_connect_ms", "derived.lost_deliveries"}),
    "steady_fanout": frozenset({"ws_load_delivery_ms", "derived.lost_deliveries"}),
    "slow_consumers": frozenset({"ws_load_delivery_ms", "derived.lost_deliveries"}),
    "reconnect_after_restart": frozenset(
        {"ws_load_delivery_ms", "ws_load_reconnect_ms", "derived.lost_deliveries"}
    ),
    "revocation_under_load": frozenset(
        {"ws_load_delivery_ms", "ws_load_revoke_close_ms", "derived.lost_deliveries"}
    ),
}


class ComparisonError(EvidenceIntegrityError):
    """The two report sets cannot be compared."""


def require_min_pairs(min_pairs: int) -> None:
    if min_pairs < MIN_PAIRS_FLOOR:
        raise ComparisonError(f"--min-pairs must be at least {MIN_PAIRS_FLOOR}")


def _validate_report(report: Any, label: str = "report") -> None:
    if not isinstance(report, Mapping):
        raise ComparisonError(f"{label} is damaged: expected a mapping")
    if not isinstance(report.get("meta"), Mapping):
        raise ComparisonError(f"{label} is damaged: missing meta mapping")
    if not isinstance(report.get("measurements"), Mapping):
        raise ComparisonError(f"{label} is damaged: missing measurements mapping")
    for key in ("scenario", "profile", "topology", "traffic"):
        if key not in report:
            raise ComparisonError(f"{label} is damaged: missing {key!r}")


def environment_key(report: Mapping[str, Any]) -> dict[str, Any]:
    _validate_report(report)
    meta = report["meta"]
    return {
        "scenario": report["scenario"],
        "profile": report["profile"],
        "topology": report["topology"],
        "traffic": report["traffic"],
        "stack": meta.get("stack", {}),
        "host": meta.get("host", {}),
    }


def commit_of(reports: Sequence[Mapping[str, Any]], label: str) -> str:
    for report in reports:
        _validate_report(report, label)
    commits = {report["meta"].get("commit") for report in reports}
    if len(commits) != 1:
        raise ComparisonError(f"{label} reports come from more than one commit")
    commit = commits.pop()
    if not isinstance(commit, str) or len(commit) != _SHA_LENGTH:
        raise ComparisonError(f"{label} reports must record a full 40-hex commit")
    return commit


def _by_sequence(
    reports: Sequence[Mapping[str, Any]], label: str
) -> dict[int, Mapping[str, Any]]:
    indexed: dict[int, Mapping[str, Any]] = {}
    for report in reports:
        _validate_report(report, label)
        sequence = report["meta"].get("sequence")
        if (
            isinstance(sequence, bool)
            or not isinstance(sequence, int)
            or sequence in indexed
        ):
            raise ComparisonError(
                f"{label} reports need unique integer sequence numbers"
            )
        indexed[sequence] = report
    return indexed


def pair_reports(
    base: Sequence[Mapping[str, Any]], candidate: Sequence[Mapping[str, Any]]
) -> list[tuple[Mapping[str, Any], Mapping[str, Any]]]:
    """Pair the runs that share a sequence number and an identical environment."""
    if not base or not candidate:
        raise ComparisonError("both sides need at least one report")
    for report in base:
        _validate_report(report, "base")
    for report in candidate:
        _validate_report(report, "candidate")
    if commit_of(base, "base") == commit_of(candidate, "candidate"):
        raise ComparisonError("base and candidate must be different commits")
    base_by = _by_sequence(base, "base")
    candidate_by = _by_sequence(candidate, "candidate")
    if set(base_by) != set(candidate_by):
        raise ComparisonError("base and candidate must cover the same sequence numbers")
    reference = environment_key(base_by[min(base_by)])
    pairs = []
    for sequence in sorted(base_by):
        left, right = base_by[sequence], candidate_by[sequence]
        if environment_key(left) != reference or environment_key(right) != reference:
            raise ComparisonError(
                f"sequence {sequence} differs in scenario, profile, stack settings or host"
            )
        pairs.append((left, right))
    return pairs


def extract_metric(
    report: Mapping[str, Any], metric: str, stat: str | None
) -> float | None:
    _validate_report(report)
    value = report["measurements"].get(metric)
    if isinstance(value, Mapping):
        value = value.get(stat)
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not math.isfinite(value)
    ):
        return None
    return float(value)


def coefficient_of_variation(values: Sequence[float]) -> float | None:
    if len(values) < 2:
        return None
    mean = fmean(values)
    return stdev(values) / mean if mean > 0 else None


def _incomplete_metric(
    spec: Mapping[str, Any], base: Sequence[float], candidate: Sequence[float]
) -> dict[str, Any]:
    return {
        "metric": spec["id"],
        "stat": spec.get("stat"),
        "kind": spec["kind"],
        "base_values": list(base),
        "candidate_values": list(candidate),
        "median_ratio": None,
        "one_sided_95_lower_bound": None,
        "noise": {"base_cv": None, "candidate_cv": None, "limit": None},
        "mode": "missing_values",
        "decision": "inconclusive",
    }


def decide_paired_metric(
    metric: str,
    stat: str | None,
    kind: str,
    base: Sequence[float],
    candidate: Sequence[float],
    settings: Mapping[str, Any],
    *,
    higher_is_better: bool = False,
    zero_baseline: bool = False,
    noise_floor: float = 0.0,
    noise_ceiling: float = float("inf"),
) -> dict[str, Any]:
    """Apply the paired ratio, bootstrap lower bound, and noise gates to one metric."""
    entry: dict[str, Any] = {
        "metric": metric,
        "stat": stat,
        "kind": kind,
        "base_values": list(base),
        "candidate_values": list(candidate),
        "median_ratio": None,
        "one_sided_95_lower_bound": None,
        "noise": {"base_cv": None, "candidate_cv": None, "limit": None},
    }
    # A lower-is-better difference below the floor in every pair is measurement noise,
    # as long as no candidate value is above the ceiling.
    worse = any(after > before for before, after in zip(base, candidate, strict=True))
    if worse and all(
        after - before < noise_floor and after <= noise_ceiling
        for before, after in zip(base, candidate, strict=True)
    ):
        entry["mode"] = "within_noise_floor"
        entry["decision"] = "pass"
        return entry
    if zero_baseline and any(value == 0 for value in base):
        if all(value == 0 for value in base):
            entry["mode"] = "zero_stable"
            entry["decision"] = (
                "pass" if all(value == 0 for value in candidate) else "regression"
            )
            return entry
        # A ratio over zero does not exist, but "no pair got worse" still does.
        if all(after <= before for before, after in zip(base, candidate, strict=True)):
            entry["mode"] = "zero_not_worse"
            entry["decision"] = "pass"
            return entry
    if higher_is_better:
        if any(value <= 0 for value in base):
            entry["mode"] = "unusable_baseline"
            entry["decision"] = "inconclusive"
            return entry
        if any(value <= 0 for value in candidate):
            entry["mode"] = "score_dropped_to_zero"
            entry["decision"] = "regression"
            return entry
        ratios = [before / after for before, after in zip(base, candidate, strict=True)]
        median_ratio = paired_median_ratio(candidate, base)
        entry["direction"] = "higher_is_better"
    else:
        if any(value <= 0 for value in base):
            entry["mode"] = "unusable_baseline"
            entry["decision"] = "inconclusive"
            return entry
        ratios = [after / before for before, after in zip(base, candidate, strict=True)]
        median_ratio = paired_median_ratio(base, candidate)

    lower = bootstrap_lower_bound(
        ratios,
        settings["bootstrap_confidence"],
        benchmark=metric,
        metric=str(stat),
    )
    entry.update(
        mode="paired_ratio",
        median_ratio=median_ratio,
        one_sided_95_lower_bound=lower,
    )
    threshold = settings.get("threshold_ratio", THRESHOLD_RATIO)
    if median_ratio > threshold and lower > threshold:
        entry["decision"] = "regression"
        return entry
    limit = settings["noise_cv_limit"].get(kind)
    base_cv = coefficient_of_variation(base)
    candidate_cv = coefficient_of_variation(candidate)
    entry["noise"] = {
        "base_cv": base_cv,
        "candidate_cv": candidate_cv,
        "limit": limit,
    }
    noisy = limit is not None and any(
        cv is not None and cv > limit for cv in (base_cv, candidate_cv)
    )
    entry["decision"] = "inconclusive" if noisy else "pass"
    return entry


def _decide_metric(
    spec: Mapping[str, Any],
    base: Sequence[float],
    candidate: Sequence[float],
    settings: Mapping[str, Any],
) -> dict[str, Any]:
    return decide_paired_metric(
        spec["id"],
        spec.get("stat"),
        spec["kind"],
        base,
        candidate,
        settings,
        higher_is_better=False,
        zero_baseline=(spec["kind"] == "count"),
    )


def _report_rules(report: Mapping[str, Any]) -> Sequence[Any]:
    rules = report.get("rules")
    if isinstance(rules, Sequence) and not isinstance(rules, str | bytes):
        return rules
    return ()


def _unusable_runs(
    pairs: Sequence[tuple[Mapping[str, Any], Mapping[str, Any]]],
) -> list[str]:
    """Why these runs cannot show that nothing got worse."""
    reasons: list[str] = []
    for base, candidate in pairs:
        for label, report in (("base", base), ("candidate", candidate)):
            run = f"{label} sequence {report['meta']['sequence']}"
            if report.get("verdict") != "pass":
                reasons.append(f"{run}: verdict {report.get('verdict')}")
            if report["meta"].get("tree_clean") is not True:
                reasons.append(f"{run}: dirty or unknown tree")
    return reasons


def compare_reports(
    base: Sequence[Mapping[str, Any]],
    candidate: Sequence[Mapping[str, Any]],
    settings: Mapping[str, Any],
    *,
    min_pairs: int | None = None,
) -> dict[str, Any]:
    """Return the versioned comparison; raises ``ComparisonError`` on bad evidence."""
    pairs = pair_reports(base, candidate)
    needed = settings["min_pairs"] if min_pairs is None else min_pairs
    require_min_pairs(needed)
    if len(pairs) < needed:
        raise ComparisonError(
            f"{len(pairs)} pairs are fewer than the {needed} required"
        )
    required_metrics = _REQUIRED_SCENARIO_METRICS.get(
        pairs[0][0]["scenario"], frozenset()
    )
    metrics: list[dict[str, Any]] = []
    for spec in settings["metrics"]:
        left = [
            extract_metric(first, spec["id"], spec.get("stat")) for first, _ in pairs
        ]
        right = [
            extract_metric(second, spec["id"], spec.get("stat")) for _, second in pairs
        ]
        base_values = [value for value in left if value is not None]
        candidate_values = [value for value in right if value is not None]
        if len(base_values) == len(pairs) and len(candidate_values) == len(pairs):
            metrics.append(
                _decide_metric(spec, base_values, candidate_values, settings)
            )
        else:
            has_key = any(
                spec["id"] in first["measurements"]
                or spec["id"] in second["measurements"]
                for first, second in pairs
            )
            in_rules = any(
                isinstance(rule, Mapping) and rule.get("metric") == spec["id"]
                for pair in pairs
                for report in pair
                for rule in _report_rules(report)
            )
            is_required = spec["id"] in required_metrics
            if base_values or candidate_values or has_key or in_rules or is_required:
                # Missing, null, or omitted metrics on either side are no evidence of a pass.
                metrics.append(_incomplete_metric(spec, base_values, candidate_values))
    if not any(metric["mode"] != "missing_values" for metric in metrics):
        raise ComparisonError("the reports share no comparable metric")
    decisions = {metric["decision"] for metric in metrics}
    reasons = _unusable_runs(pairs)
    if "regression" in decisions:
        overall = "regression"
    elif reasons or "inconclusive" in decisions:
        overall = "inconclusive"
    else:
        overall = "pass"
    first = pairs[0][0]
    return {
        "schema_version": COMPARISON_SCHEMA_VERSION,
        "format": COMPARISON_FORMAT,
        "scenario": first["scenario"],
        "profile": first["profile"],
        "base_commit": commit_of(base, "base"),
        "candidate_commit": commit_of(candidate, "candidate"),
        "pairs": len(pairs),
        "min_pairs": needed,
        "indicative": len(pairs) < settings["min_pairs"],
        "threshold_ratio": settings.get("threshold_ratio", THRESHOLD_RATIO),
        "decision": overall,
        "reasons": reasons,
        "metrics": metrics,
    }
