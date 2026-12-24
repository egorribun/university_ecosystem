"""Compare paired Lighthouse (LHCI) observations across two commits.

Reuses the paired median-ratio and one-sided bootstrap decision rule from
``scripts.loadtest.compare`` and ``scripts.quality.compare_paired_benchmarks``
without reimplementing any statistical helper.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from pathlib import Path
from statistics import median
from typing import Any
from urllib.parse import urlsplit

from scripts.loadtest.compare import (
    ComparisonError,
    decide_paired_metric,
    require_min_pairs,
)
from scripts.quality.compare_paired_benchmarks import CONFIDENCE, THRESHOLD_RATIO

BROWSER_COMPARISON_FORMAT = "browser-lane-comparison"
BROWSER_COMPARISON_SCHEMA_VERSION = 1
DEFAULT_MIN_PAIRS = 5
DEFAULT_RUNS_PER_OBSERVATION = 3
DEFAULT_NOISE_CV_LIMIT: dict[str, float] = {
    "latency": 0.20,
    "cls": 0.20,
    "score": 0.05,
}
# Total blocking time this far above the base, in milliseconds, is run noise.
TBT_NOISE_FLOOR_MS = 50.0
# Above this blocking time no rise counts as noise (the LHCI lab limit).
TBT_NOISE_CEILING_MS = 200.0
METRIC_SPECS: tuple[tuple[str, str, str, str, bool, bool], ...] = (
    ("lcp", "audits", "largest-contentful-paint", "latency", False, False),
    ("tbt", "audits", "total-blocking-time", "latency", False, True),
    ("cls", "audits", "cumulative-layout-shift", "cls", False, True),
    ("performance", "categories", "performance", "score", True, False),
    ("accessibility", "categories", "accessibility", "score", True, False),
    ("best-practices", "categories", "best-practices", "score", True, False),
    ("seo", "categories", "seo", "score", True, False),
)

_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_TRAILING_DIGITS_RE = re.compile(r"(\d+)$")
_CHROME_VERSION_RE = re.compile(r"(?:Headless)?Chrome/([0-9]+(?:\.[0-9]+)*)")
_LHR_PATTERNS = ("lhr-*.json", "lhr_*.json")
_EVIDENCE_FILENAME = "lhci-run-evidence.json"
_COMPARABILITY_ENV_FIELDS: tuple[str, ...] = (
    "host",
    "url_host",
    "node_version",
    "chrome_version",
    "preview_mode",
    "emulatedFormFactor",
    "throttlingMethod",
    "lighthouse_version",
)


def _read_json_object(path: Path) -> dict[str, Any]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ComparisonError(f"cannot read {path}: {exc}") from exc
    if not isinstance(payload, dict):
        raise ComparisonError(f"{path} must contain a JSON object")
    return payload


def _finite_number(value: Any) -> float | None:
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not math.isfinite(value)
    ):
        return None
    return float(value)


def _normalize_route(lhr: Mapping[str, Any], path: Path) -> str:
    raw_url = lhr.get("requestedUrl") or lhr.get("finalUrl")
    if not isinstance(raw_url, str) or not raw_url:
        raise ComparisonError(f"{path} lacks requestedUrl and finalUrl")
    route = urlsplit(raw_url).path
    if not route:
        return "/"
    stripped = route.rstrip("/")
    return stripped if stripped else "/"


def _discover_lhrs(obs_dir: Path) -> list[Path]:
    found: set[Path] = set()
    for pattern in _LHR_PATTERNS:
        for candidate in obs_dir.rglob(pattern):
            if candidate.is_file():
                found.add(candidate)
    if not found:
        raise ComparisonError(f"no LHR JSON files found under {obs_dir}")
    return sorted(found)


def _has_observation_files(directory: Path) -> bool:
    if (directory / _EVIDENCE_FILENAME).is_file():
        return True
    return any(
        candidate.is_file()
        for pattern in _LHR_PATTERNS
        for candidate in directory.rglob(pattern)
    )


def load_observation(
    obs_dir: Path, *, expected_runs: int = DEFAULT_RUNS_PER_OBSERVATION
) -> dict[str, Any]:
    """Load one LHCI observation directory and compute per-route medians."""
    if expected_runs < DEFAULT_RUNS_PER_OBSERVATION:
        raise ComparisonError(
            f"--runs-per-observation must be at least {DEFAULT_RUNS_PER_OBSERVATION}"
        )
    if not obs_dir.is_dir():
        raise ComparisonError(f"observation directory not found: {obs_dir}")

    evidence_path = obs_dir / _EVIDENCE_FILENAME
    if evidence_path.is_file():
        evidence = _read_json_object(evidence_path)
        evidence_present = bool(evidence)
    else:
        evidence = {}
        evidence_present = False
    source = evidence.get("source")
    source_map = source if isinstance(source, Mapping) else {}
    runtime = evidence.get("runtime")
    runtime_map = runtime if isinstance(runtime, Mapping) else {}
    collect = evidence.get("collect")
    collect_map = collect if isinstance(collect, Mapping) else {}
    settings = collect_map.get("settings")
    settings_map = settings if isinstance(settings, Mapping) else {}

    commit = source_map.get("checkout_sha")
    if source_map.get("github_event_matches_checkout") is False:
        raise ComparisonError("measured checkout_sha disagrees with github_event SHA")

    match = _TRAILING_DIGITS_RE.search(obs_dir.name)
    sequence = int(match.group(1)) if match else None
    tracked_files_clean = source_map.get("tracked_files_clean")
    preview_mode = evidence.get("preview_mode")
    emulated_form_factor = settings_map.get("emulatedFormFactor")
    throttling_method = settings_map.get("throttlingMethod")
    host = runtime_map.get("host")
    node_version = runtime_map.get("node_version")

    lhr_paths = _discover_lhrs(obs_dir)
    raw_by_route: dict[str, dict[str, list[float | None]]] = {}
    route_counts: dict[str, int] = {}
    url_hosts: set[str | None] = set()
    chrome_versions: set[str | None] = set()
    lighthouse_version: Any = None
    seen_version = False

    for lhr_path in lhr_paths:
        lhr = _read_json_object(lhr_path)
        if lhr.get("runtimeError") is not None:
            raise ComparisonError(
                f"{lhr_path} recorded a runtimeError: {lhr['runtimeError']!r}"
            )
        version = lhr.get("lighthouseVersion")
        if not seen_version:
            lighthouse_version = version
            seen_version = True
        elif version != lighthouse_version:
            raise ComparisonError(
                f"inconsistent lighthouseVersion in {obs_dir}: "
                f"{version!r} != {lighthouse_version!r}"
            )

        route = _normalize_route(lhr, lhr_path)
        raw_url = lhr.get("requestedUrl") or lhr.get("finalUrl")
        # The host without the port: a static collect picks a random one.
        url_hosts.add(urlsplit(raw_url).hostname if isinstance(raw_url, str) else None)
        lhr_env = lhr.get("environment")
        lhr_env_map = lhr_env if isinstance(lhr_env, Mapping) else {}
        user_agent = lhr_env_map.get("hostUserAgent") or lhr_env_map.get(
            "networkUserAgent"
        )
        chrome_match = (
            _CHROME_VERSION_RE.search(user_agent)
            if isinstance(user_agent, str)
            else None
        )
        chrome_versions.add(chrome_match.group(1) if chrome_match else None)
        route_bucket = raw_by_route.setdefault(
            route, {name: [] for name, *_ in METRIC_SPECS}
        )
        for metric_name, section, key, *_ in METRIC_SPECS:
            section_map = lhr.get(section)
            entry = section_map.get(key) if isinstance(section_map, Mapping) else None
            value_field = "numericValue" if section == "audits" else "score"
            raw_value = entry.get(value_field) if isinstance(entry, Mapping) else None
            route_bucket[metric_name].append(_finite_number(raw_value))
        route_counts[route] = route_counts.get(route, 0) + 1

    for route in sorted(route_counts):
        count = route_counts[route]
        if count != expected_runs:
            raise ComparisonError(
                f"route {route!r} in {obs_dir} has {count} LHRs, "
                f"expected {expected_runs}"
            )

    url_host = next(iter(url_hosts)) if len(url_hosts) == 1 else None
    chrome_version = next(iter(chrome_versions)) if len(chrome_versions) == 1 else None

    routes_summary: dict[str, dict[str, float | None]] = {}
    for route in sorted(raw_by_route):
        per_metric: dict[str, float | None] = {}
        for metric_name, *_ in METRIC_SPECS:
            samples = raw_by_route[route][metric_name]
            if any(sample is None for sample in samples):
                per_metric[metric_name] = None
            else:
                finite_samples = [sample for sample in samples if sample is not None]
                per_metric[metric_name] = float(median(finite_samples))
        routes_summary[route] = per_metric

    return {
        "sequence": sequence,
        "commit": commit,
        "evidence_present": evidence_present,
        "tracked_files_clean": tracked_files_clean,
        "environment": {
            "preview_mode": preview_mode,
            "emulatedFormFactor": emulated_form_factor,
            "throttlingMethod": throttling_method,
            "expected_runs": expected_runs,
            "lighthouse_version": lighthouse_version,
            "host": host,
            "url_host": url_host,
            "node_version": node_version,
            "chrome_version": chrome_version,
        },
        "routes": routes_summary,
        "tool_versions": {
            "lighthouse": lighthouse_version,
            "node": node_version,
            "chrome": chrome_version,
        },
    }


def load_side(
    side_dir: Path, *, expected_runs: int = DEFAULT_RUNS_PER_OBSERVATION
) -> list[dict[str, Any]]:
    """Load every observation directory under ``side_dir``."""
    if not side_dir.is_dir():
        raise ComparisonError(f"side directory not found: {side_dir}")
    obs_dirs = sorted(
        (
            child
            for child in side_dir.iterdir()
            if child.is_dir() and _has_observation_files(child)
        ),
        key=lambda path: path.name,
    )
    if not obs_dirs:
        raise ComparisonError(f"no observation directories found in {side_dir}")
    return [load_observation(child, expected_runs=expected_runs) for child in obs_dirs]


def _commit_of(observations: Sequence[Mapping[str, Any]], label: str) -> str:
    commits = {obs.get("commit") for obs in observations}
    if len(commits) != 1:
        raise ComparisonError(f"{label} observations come from more than one commit")
    commit = commits.pop()
    if not isinstance(commit, str) or not _SHA_RE.fullmatch(commit):
        raise ComparisonError(
            f"{label} observations must record a full 40-hex lowercase commit"
        )
    return commit


def _by_sequence(
    observations: Sequence[Mapping[str, Any]], label: str
) -> dict[int, Mapping[str, Any]]:
    indexed: dict[int, Mapping[str, Any]] = {}
    for obs in observations:
        sequence = obs.get("sequence")
        if (
            isinstance(sequence, bool)
            or not isinstance(sequence, int)
            or sequence in indexed
        ):
            raise ComparisonError(
                f"{label} observations need unique integer sequence numbers"
            )
        indexed[sequence] = obs
    return indexed


def _is_missing_env_value(value: Any) -> bool:
    return (
        value is None
        or (isinstance(value, str) and not value.strip())
        or (isinstance(value, Mapping) and not value)
    )


def _validate_routes_and_mappings(
    base_by: Mapping[int, Mapping[str, Any]],
    cand_by: Mapping[int, Mapping[str, Any]],
    reference: Mapping[str, Any],
) -> set[str]:
    ref_env = reference.get("environment")
    if not isinstance(ref_env, Mapping):
        raise ComparisonError("base observation must contain an environment mapping")
    ref_routes_raw = reference.get("routes")
    if not isinstance(ref_routes_raw, Mapping) or not ref_routes_raw:
        raise ComparisonError("base observation must contain at least one route")
    ref_routes = set(ref_routes_raw)

    for side_label, obs_map in (("base", base_by), ("candidate", cand_by)):
        for seq in sorted(obs_map):
            obs = obs_map[seq]
            env = obs.get("environment")
            if not isinstance(env, Mapping):
                raise ComparisonError(
                    f"{side_label} sequence {seq} lacks an environment mapping"
                )
            routes = obs.get("routes")
            if not isinstance(routes, Mapping) or set(routes) != ref_routes:
                raise ComparisonError(f"{side_label} sequence {seq} differs in routes")
    return ref_routes


def _collect_comparability_reasons(
    base_by: Mapping[int, Mapping[str, Any]],
    cand_by: Mapping[int, Mapping[str, Any]],
    reference: Mapping[str, Any],
) -> list[str]:
    ref_env = reference["environment"]
    reasons: list[str] = []

    for obs_map in (base_by, cand_by):
        for seq in sorted(obs_map):
            obs = obs_map[seq]
            if obs.get("evidence_present") is not True:
                reasons.append("missing lhci-run-evidence.json")
            if obs.get("tracked_files_clean") is not True:
                reasons.append("dirty or unknown git tree")
            env = obs["environment"]
            for field in _COMPARABILITY_ENV_FIELDS:
                value = env.get(field)
                ref_value = ref_env.get(field)
                if _is_missing_env_value(value):
                    reasons.append(f"missing environment field {field}")
                elif not _is_missing_env_value(ref_value) and value != ref_value:
                    reasons.append(
                        f"environment field {field} differs across observations"
                    )
    return list(dict.fromkeys(reasons))


def compare_observations(
    base: Sequence[Mapping[str, Any]],
    candidate: Sequence[Mapping[str, Any]],
    *,
    min_pairs: int = DEFAULT_MIN_PAIRS,
    threshold_ratio: float = THRESHOLD_RATIO,
    confidence: float = CONFIDENCE,
    noise_cv_limit: Mapping[str, float] | None = None,
) -> dict[str, Any]:
    """Compare paired LHCI observations; raise ``ComparisonError`` on bad evidence."""
    require_min_pairs(min_pairs)
    if not base or not candidate:
        raise ComparisonError("both sides need at least one observation")
    base_commit = _commit_of(base, "base")
    cand_commit = _commit_of(candidate, "candidate")
    if base_commit == cand_commit:
        raise ComparisonError("base and candidate must be different commits")

    base_by = _by_sequence(base, "base")
    cand_by = _by_sequence(candidate, "candidate")
    if set(base_by) != set(cand_by):
        raise ComparisonError("base and candidate must cover the same sequence numbers")

    pairs = [(base_by[seq], cand_by[seq]) for seq in sorted(base_by)]
    if len(pairs) < min_pairs:
        raise ComparisonError(
            f"{len(pairs)} pairs are fewer than the {min_pairs} required"
        )

    ref_routes = _validate_routes_and_mappings(base_by, cand_by, pairs[0][0])
    reasons = _collect_comparability_reasons(base_by, cand_by, pairs[0][0])

    limits = dict(DEFAULT_NOISE_CV_LIMIT if noise_cv_limit is None else noise_cv_limit)
    settings: dict[str, Any] = {
        "threshold_ratio": threshold_ratio,
        "bootstrap_confidence": confidence,
        "noise_cv_limit": limits,
    }

    metrics: list[dict[str, Any]] = []
    for route in sorted(ref_routes):
        for metric_name, _, _, kind, higher_is_better, zero_baseline in METRIC_SPECS:
            left = [
                _finite_number(obs["routes"][route].get(metric_name))
                for obs, _ in pairs
            ]
            right = [
                _finite_number(obs["routes"][route].get(metric_name))
                for _, obs in pairs
            ]
            base_values = [value for value in left if value is not None]
            candidate_values = [value for value in right if value is not None]
            if len(base_values) == len(pairs) and len(candidate_values) == len(pairs):
                raw = decide_paired_metric(
                    f"{route}:{metric_name}",
                    None,
                    kind,
                    base_values,
                    candidate_values,
                    settings,
                    higher_is_better=higher_is_better,
                    zero_baseline=zero_baseline,
                    noise_floor=TBT_NOISE_FLOOR_MS if metric_name == "tbt" else 0.0,
                    noise_ceiling=TBT_NOISE_CEILING_MS,
                )
                metrics.append(
                    {
                        "route": route,
                        "metric": metric_name,
                        "kind": kind,
                        "base_values": raw["base_values"],
                        "candidate_values": raw["candidate_values"],
                        "median_ratio": raw["median_ratio"],
                        "one_sided_95_lower_bound": raw["one_sided_95_lower_bound"],
                        "noise": raw["noise"],
                        "mode": raw["mode"],
                        "decision": raw["decision"],
                    }
                )
            else:
                metrics.append(
                    {
                        "route": route,
                        "metric": metric_name,
                        "kind": kind,
                        "base_values": base_values,
                        "candidate_values": candidate_values,
                        "median_ratio": None,
                        "one_sided_95_lower_bound": None,
                        "noise": {"base_cv": None, "candidate_cv": None, "limit": None},
                        "mode": "missing_values",
                        "decision": "inconclusive",
                    }
                )

    if not any(entry["mode"] != "missing_values" for entry in metrics):
        reasons.append("no comparable finite metrics recorded on both sides")

    decisions = {entry["decision"] for entry in metrics}
    if reasons:
        overall = "inconclusive"
    elif "regression" in decisions:
        overall = "regression"
    elif "inconclusive" in decisions:
        overall = "inconclusive"
    else:
        overall = "pass"

    return {
        "schema_version": BROWSER_COMPARISON_SCHEMA_VERSION,
        "format": BROWSER_COMPARISON_FORMAT,
        "base_commit": base_commit,
        "candidate_commit": cand_commit,
        "pairs": len(pairs),
        "min_pairs": min_pairs,
        "indicative": len(pairs) < DEFAULT_MIN_PAIRS,
        "threshold_ratio": threshold_ratio,
        "noise_cv_limit": limits,
        "decision": overall,
        "reasons": reasons,
        "metrics": metrics,
    }
