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


class ComparisonError(EvidenceIntegrityError):
    """The two report sets cannot be compared."""


def _environment_key(report: Mapping[str, Any]) -> dict[str, Any]:
    meta = report["meta"]
    return {
        "scenario": report["scenario"],
        "profile": report["profile"],
        "topology": report["topology"],
        "traffic": report["traffic"],
        "stack": meta.get("stack", {}),
        "host": meta.get("host", {}),
    }


def _commit(reports: Sequence[Mapping[str, Any]], label: str) -> str:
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
    if _commit(base, "base") == _commit(candidate, "candidate"):
        raise ComparisonError("base and candidate must be different commits")
    base_by = _by_sequence(base, "base")
    candidate_by = _by_sequence(candidate, "candidate")
    if set(base_by) != set(candidate_by):
        raise ComparisonError("base and candidate must cover the same sequence numbers")
    reference = _environment_key(base_by[min(base_by)])
    pairs = []
    for sequence in sorted(base_by):
        left, right = base_by[sequence], candidate_by[sequence]
        if _environment_key(left) != reference or _environment_key(right) != reference:
            raise ComparisonError(
                f"sequence {sequence} differs in scenario, profile, stack settings or host"
            )
        pairs.append((left, right))
    return pairs


def _extract(report: Mapping[str, Any], metric: str, stat: str | None) -> float | None:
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


def _cv(values: Sequence[float]) -> float | None:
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


def _decide_metric(
    spec: Mapping[str, Any],
    base: Sequence[float],
    candidate: Sequence[float],
    settings: Mapping[str, Any],
) -> dict[str, Any]:
    kind = spec["kind"]
    entry: dict[str, Any] = {
        "metric": spec["id"],
        "stat": spec.get("stat"),
        "kind": kind,
        "base_values": list(base),
        "candidate_values": list(candidate),
        "median_ratio": None,
        "one_sided_95_lower_bound": None,
        "noise": {"base_cv": None, "candidate_cv": None, "limit": None},
    }
    if kind == "count" and all(value == 0 for value in base):
        entry["mode"] = "zero_stable"
        entry["decision"] = (
            "pass" if all(value == 0 for value in candidate) else "regression"
        )
        return entry
    if any(value <= 0 for value in base):
        entry["mode"] = "unusable_baseline"
        entry["decision"] = "inconclusive"
        return entry
    ratios = [after / before for before, after in zip(base, candidate, strict=True)]
    median_ratio = paired_median_ratio(base, candidate)
    lower = bootstrap_lower_bound(
        ratios,
        settings["bootstrap_confidence"],
        benchmark=spec["id"],
        metric=str(spec.get("stat")),
    )
    entry.update(
        mode="paired_ratio", median_ratio=median_ratio, one_sided_95_lower_bound=lower
    )
    threshold = settings.get("threshold_ratio", THRESHOLD_RATIO)
    if median_ratio > threshold and lower > threshold:
        entry["decision"] = "regression"
        return entry
    limit = settings["noise_cv_limit"].get(kind)
    base_cv, candidate_cv = _cv(base), _cv(candidate)
    entry["noise"] = {"base_cv": base_cv, "candidate_cv": candidate_cv, "limit": limit}
    noisy = limit is not None and any(
        cv is not None and cv > limit for cv in (base_cv, candidate_cv)
    )
    entry["decision"] = "inconclusive" if noisy else "pass"
    return entry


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
    if len(pairs) < needed:
        raise ComparisonError(
            f"{len(pairs)} pairs are fewer than the {needed} required"
        )
    metrics: list[dict[str, Any]] = []
    for spec in settings["metrics"]:
        left = [_extract(first, spec["id"], spec.get("stat")) for first, _ in pairs]
        right = [_extract(second, spec["id"], spec.get("stat")) for _, second in pairs]
        base_values = [value for value in left if value is not None]
        candidate_values = [value for value in right if value is not None]
        if len(base_values) == len(pairs) and len(candidate_values) == len(pairs):
            metrics.append(
                _decide_metric(spec, base_values, candidate_values, settings)
            )
        elif base_values or candidate_values:
            # One side lacks the metric in some run: that is no evidence of a pass.
            metrics.append(_incomplete_metric(spec, base_values, candidate_values))
    if not metrics:
        raise ComparisonError("the reports share no comparable metric")
    decisions = {metric["decision"] for metric in metrics}
    if "regression" in decisions:
        overall = "regression"
    elif "inconclusive" in decisions:
        overall = "inconclusive"
    else:
        overall = "pass"
    first = pairs[0][0]
    return {
        "schema_version": COMPARISON_SCHEMA_VERSION,
        "format": COMPARISON_FORMAT,
        "scenario": first["scenario"],
        "profile": first["profile"],
        "base_commit": _commit(base, "base"),
        "candidate_commit": _commit(candidate, "candidate"),
        "pairs": len(pairs),
        "min_pairs": needed,
        "indicative": len(pairs) < settings["min_pairs"],
        "threshold_ratio": settings.get("threshold_ratio", THRESHOLD_RATIO),
        "decision": overall,
        "metrics": metrics,
    }
