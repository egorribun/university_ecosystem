from __future__ import annotations

import argparse
import fnmatch
import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tarfile
import unicodedata
from collections.abc import Mapping, Sequence
from datetime import UTC, date, datetime
from decimal import ROUND_HALF_UP, Decimal, localcontext
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, NoReturn, cast

from jsonschema import Draft202012Validator

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]

COMPONENTS = (
    "python",
    "frontend",
    "node-actions",
    "go-gateway",
    "go-ws-hub",
    "go-file-processor",
    "go-shared",
    "rust-native",
    "rust-wasm-sanitizer",
    "rust-crypto",
    "infrastructure",
    "workflows",
    "scripts",
)
COVERAGE_COMPONENTS = (
    "python",
    "frontend",
    "node-actions",
    "go-gateway",
    "go-ws-hub",
    "go-file-processor",
    "go-shared",
    "rust-native",
    "rust-wasm-sanitizer",
    "rust-crypto",
)
COMPONENT_FLOORS = (
    ("lines", 100),
    ("statements", 100),
    ("branches", 100),
    ("functions", 100),
)
TIER0_FLOORS = (
    ("lines", 100),
    ("statements", 100),
    ("branches", 100),
    ("functions", 100),
)
METRIC_STATUSES = frozenset({"native", "derived", "unsupported"})
COVERAGE_MINIMUMS = (
    ("lines", 100),
    ("statements", 100),
    ("branches", 100),
    ("functions", 100),
    ("tier0", 100),
)
TOP_LEVEL_KEYS = frozenset(
    {
        "version",
        "policy",
        "coverage_minimums",
        "metric_statuses",
        "components",
        "tier0",
        "source_roots",
        "coverage_scope",
        "coverage_reports",
        "coverage_manifest",
        "manifest_path",
        "exclusions",
        "quarantines",
    }
)
POLICY_KEYS = frozenset({"patch_coverage", "viable_mutant_score", "required_pr_matrix"})
COVERAGE_MANIFEST_FIELDS = frozenset({"schema_version", "normalizer_version"})
EXCLUSION_FIELDS = frozenset(
    {
        "id",
        "path",
        "reason",
        "owner",
        "issue",
        "created_on",
        "expires_on",
        "evidence",
    }
)
QUARANTINE_FIELDS = EXCLUSION_FIELDS | {"test"}
MUTATION_EQUIVALENTS_MODULE = "scripts.quality.mutation_equivalents"
DATE_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}")
WILDCARD_CHARACTERS = "*?[]"
MAX_JSON_NESTING_DEPTH = 1_024
MAX_SOURCE_POLICY_PATTERN_LENGTH = 4_096
MAX_SOURCE_POLICY_BRACE_GROUPS = 128
MAX_SOURCE_POLICY_EXPANSIONS = 4_096
SOURCE_POLICY_EXACT_GLOB_PREFIX = "\0"
SHA_PATTERN = re.compile(r"^[0-9a-f]{40}$")
METRICS = ("lines", "statements", "branches", "functions")
LEGACY_MIGRATION_BASE_SHA = "ac74e915ae539f098f0fa1e7c83b355703069984"
LEGACY_MIGRATION_BASELINE_COUNT = 131
LEGACY_MIGRATION_EXPIRY = date(2026, 11, 13)
LEGACY_MIGRATION_POLICY_SHA256 = (
    "b66b48835365bac8cf52df8c7925633e12009a0fb7eba33f3c6ac8fedd60d3fe"
)
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
NORMALIZER_VERSION = "3.0.0"
REPORT_FORMATS = frozenset(
    {
        "cobertura-xml",
        "coverage-py-json",
        "lcov",
        "istanbul-json",
        "go-coverprofile",
        "llvm-cov-json",
        "llvm-cov-branch-json",
    }
)
VERSION_PATTERN = re.compile(r"^[0-9]+(?:\.[0-9]+){1,3}(?:[-+][0-9A-Za-z.-]+)?$")
REPORT_FORMAT_TO_TOOLS = {
    "cobertura-xml": frozenset({"coverage.py", "python"}),
    "coverage-py-json": frozenset({"coverage.py", "python"}),
    "lcov": frozenset({"node", "vitest"}),
    "istanbul-json": frozenset({"node", "vitest"}),
    "go-coverprofile": frozenset({"go"}),
    "llvm-cov-json": frozenset({"cargo-llvm-cov", "rustc"}),
    "llvm-cov-branch-json": frozenset({"cargo-llvm-cov", "rustc-nightly"}),
}
NODE_ACTION_TOOLS = frozenset(
    {
        "node-actions-node",
        "ast-v8-to-istanbul",
        "@babel/parser",
        "@bcoe/v8-coverage",
        "istanbul-lib-coverage",
        "istanbul-lib-report",
        "istanbul-reports",
    }
)
TRUSTED_DERIVATIONS = frozenset(
    {
        "AST function entries covered when the first executable body line is reported as executed",
        "AST source contains no branch construct",
        "AST source contains no function definitions",
        "Cobertura source contains no executable lines",
        "coverage.py JSON contains no num_statements units",
        "LCOV source contains no branch units",
        "LCOV source contains no executable lines",
        "LCOV source contains no function units",
        "Istanbul JSON contains no statement units",
        "LLVM source contains no executable line segments",
        "Nightly LLVM report contains no branch units",
        "Nightly LLVM source contains no branch sites",
        "source branch sites deduplicated across LLVM generic instantiations; each outcome covered by any instantiation",
        "sum of applicable Tier0 file metrics",
        "unique source lines from non-gap LLVM segments; covered when any segment on the line is executed",
        "unique source lines in coverprofile blocks; covered when any overlapping block has count greater than zero",
    }
)
EXPECTED_COVERAGE_REPORTS = frozenset(
    {
        ("python", "cobertura-xml", "coverage.xml"),
        (
            "python",
            "coverage-py-json",
            "artifacts/coverage/python/coverage.json",
        ),
        ("frontend", "lcov", "frontend/coverage/lcov.info"),
        ("frontend", "istanbul-json", "frontend/coverage/coverage-final.json"),
        ("node-actions", "lcov", "artifacts/coverage/node-actions/lcov.info"),
        (
            "node-actions",
            "istanbul-json",
            "artifacts/coverage/node-actions/coverage-final.json",
        ),
        (
            "go-gateway",
            "go-coverprofile",
            "artifacts/coverage/go/gateway/coverage.out",
        ),
        (
            "go-ws-hub",
            "go-coverprofile",
            "artifacts/coverage/go/ws-hub/coverage.out",
        ),
        (
            "go-file-processor",
            "go-coverprofile",
            "artifacts/coverage/go/file-processor/coverage.out",
        ),
        (
            "go-shared",
            "go-coverprofile",
            "artifacts/coverage/go/shared/coverage.out",
        ),
        (
            "rust-native",
            "llvm-cov-json",
            "artifacts/coverage/rust/rust-native/llvm.json",
        ),
        (
            "rust-native",
            "llvm-cov-branch-json",
            "artifacts/coverage/rust/rust-native/branch-llvm.json",
        ),
        (
            "rust-wasm-sanitizer",
            "llvm-cov-json",
            "artifacts/coverage/rust/rust-wasm-sanitizer/llvm.json",
        ),
        (
            "rust-wasm-sanitizer",
            "llvm-cov-branch-json",
            "artifacts/coverage/rust/rust-wasm-sanitizer/branch-llvm.json",
        ),
        (
            "rust-crypto",
            "llvm-cov-json",
            "artifacts/coverage/rust/rust-crypto/llvm.json",
        ),
        (
            "rust-crypto",
            "llvm-cov-branch-json",
            "artifacts/coverage/rust/rust-crypto/branch-llvm.json",
        ),
    }
)


class _ArgumentParsingError(ValueError):
    """Raised when command-line parsing finds an invalid argument."""


class _QualityArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise _ArgumentParsingError(message)


class _DuplicateKeyError(ValueError):
    """Raised when a JSON object repeats a key."""


def _reject_excessive_json_nesting(text: str) -> None:
    """Reject deeply nested JSON before interpreter-specific decoding limits.

    CPython's JSON decoder does not guarantee the same recursion boundary on
    every platform/build.  A small lexical pass keeps the validator's
    fail-closed depth limit deterministic without treating braces inside JSON
    strings as structure.
    """

    depth = 0
    in_string = False
    escaped = False
    for character in text:
        if in_string:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
            continue
        if character == '"':
            in_string = True
        elif character in "[{":
            depth += 1
            if depth > MAX_JSON_NESTING_DEPTH:
                raise RecursionError("JSON nesting exceeds supported depth")
        elif character in "]}":
            depth = max(0, depth - 1)


def _require_object(
    value: object,
    field: str,
    errors: list[str],
) -> dict[str, object] | None:
    if isinstance(value, dict):
        return value

    errors.append(f"{field} must be an object")
    return None


def _validate_exact_keys(
    value: dict[str, object],
    field: str,
    expected_keys: frozenset[str],
    errors: list[str],
) -> None:
    actual_keys = set(value)
    for key in sorted(expected_keys - actual_keys):
        errors.append(f"{field} is missing required key: {key}")
    for key in sorted(actual_keys - expected_keys):
        errors.append(f"{field} contains unsupported key: {key}")


def _validate_percentage(
    value: object,
    field: str,
    errors: list[str],
) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        errors.append(f"{field} must be a numeric value between 0 and 100")
        return None
    if isinstance(value, float) and not math.isfinite(value):
        errors.append(f"{field} must be a numeric value between 0 and 100")
        return None
    if value < 0 or value > 100:
        errors.append(f"{field} must be a numeric value between 0 and 100")
        return None
    return value


def _validate_coverage_values(
    value: object,
    field: str,
    expected_values: tuple[tuple[str, int], ...],
    *,
    exact: bool,
    errors: list[str],
) -> None:
    coverage = _require_object(value, field, errors)
    if coverage is None:
        return

    expected_keys = frozenset(metric for metric, _ in expected_values)
    _validate_exact_keys(coverage, field, expected_keys, errors)
    for metric, threshold in expected_values:
        if metric not in coverage:
            continue
        metric_field = f"{field}.{metric}"
        percentage = _validate_percentage(coverage[metric], metric_field, errors)
        if percentage is None:
            continue
        if exact and percentage != threshold:
            errors.append(f"{metric_field} must equal {threshold}")
        elif not exact and percentage < threshold:
            errors.append(f"{metric_field} must be at least {threshold}")


def _validate_policy(value: object, errors: list[str]) -> None:
    policy = _require_object(value, "policy", errors)
    if policy is None:
        return

    _validate_exact_keys(policy, "policy", POLICY_KEYS, errors)
    for field in ("patch_coverage", "viable_mutant_score"):
        if field not in policy:
            continue
        value = _validate_percentage(policy[field], f"policy.{field}", errors)
        if value is not None and value != 100:
            errors.append(f"policy.{field} must equal 100")
    if "required_pr_matrix" in policy and policy["required_pr_matrix"] is not True:
        errors.append("policy.required_pr_matrix must be true")


def _validate_metric_statuses(value: object, errors: list[str]) -> None:
    """Validate the explicit metric applicability contract.

    A zero numeric floor is not sufficient evidence that a metric is genuinely
    unavailable: it used to let a producer label any value ``unsupported`` and
    bypass the quality gate.  The status matrix is the auditable declaration of
    which toolchain statuses are allowed for each component/metric.  Only
    ``native`` and trusted ``derived`` measurements can satisfy a gate; an
    ``unsupported`` status is an explicit N/A and must be declared here.
    ``missing`` and ``experimental`` are intentionally never contractually
    acceptable because neither represents complete evidence.
    """

    statuses = _require_object(value, "metric_statuses", errors)
    if statuses is None:
        return
    _validate_exact_keys(statuses, "metric_statuses", frozenset(COMPONENTS), errors)
    for component in COMPONENTS:
        if component not in statuses:
            continue
        component_statuses = _require_object(
            statuses[component], f"metric_statuses.{component}", errors
        )
        if component_statuses is None:
            continue
        _validate_exact_keys(
            component_statuses,
            f"metric_statuses.{component}",
            frozenset(METRICS),
            errors,
        )
        for metric in METRICS:
            if metric not in component_statuses:
                continue
            field = f"metric_statuses.{component}.{metric}"
            allowed = component_statuses[metric]
            if (
                not isinstance(allowed, list)
                or not allowed
                or not all(isinstance(status, str) for status in allowed)
            ):
                errors.append(f"{field} must be a non-empty status array")
                continue
            if len(allowed) != len(set(allowed)):
                errors.append(f"{field} must not contain duplicate statuses")
            for status in allowed:
                if status not in METRIC_STATUSES:
                    errors.append(f"{field} contains unsupported status: {status}")


def _metric_statuses_allow_unsupported(
    metric_statuses: object,
    component: str,
    metric: str,
) -> bool:
    """Return whether a component/metric explicitly declares an N/A status.

    Contract validation is intentionally independent from manifest validation,
    so malformed status declarations are reported by both layers without ever
    treating a numeric zero floor as implicit permission to omit evidence.
    """

    if not isinstance(metric_statuses, dict):
        return False
    component_statuses = metric_statuses.get(component)
    if not isinstance(component_statuses, dict):
        return False
    allowed = component_statuses.get(metric)
    return isinstance(allowed, list) and "unsupported" in allowed


def _validate_component_floors(
    value: object,
    *,
    component: str,
    metric_statuses: object,
    field: str,
    errors: list[str],
) -> None:
    """Validate component floors without an implicit zero-floor bypass.

    A component floor is a contract declaration, not measured coverage.  A
    measured native/derived metric therefore has to retain the platform 100%
    floor.  Zero is reserved for a toolchain metric that is explicitly
    declared ``unsupported`` in ``metric_statuses``; all other values in the
    component floor object must be 100.
    """

    coverage = _require_object(value, field, errors)
    if coverage is None:
        return
    expected_keys = frozenset(metric for metric, _ in COMPONENT_FLOORS)
    _validate_exact_keys(coverage, field, expected_keys, errors)
    for metric, _ in COMPONENT_FLOORS:
        if metric not in coverage:
            continue
        metric_field = f"{field}.{metric}"
        percentage = _validate_percentage(coverage[metric], metric_field, errors)
        if percentage is None:
            continue
        if percentage == 0:
            if _metric_statuses_allow_unsupported(
                metric_statuses,
                component,
                metric,
            ):
                continue
            errors.append(
                f"{metric_field} must be at least 100; zero floor requires "
                f"metric_statuses.{component}.{metric} to allow unsupported"
            )
            continue
        if percentage < 100:
            errors.append(f"{metric_field} must be at least 100")


def _validate_components(
    value: object,
    errors: list[str],
    *,
    metric_statuses: object = None,
) -> None:
    components = _require_object(value, "components", errors)
    if components is None:
        return

    component_names = frozenset(COMPONENTS)
    actual_names = set(components)
    for component in COMPONENTS:
        if component not in components:
            errors.append(f"components is missing required component: {component}")
    for component in sorted(actual_names - component_names):
        errors.append(f"components contains unsupported component: {component}")

    for component in COMPONENTS:
        if component not in components:
            continue
        component_config = _require_object(
            components[component],
            f"components.{component}",
            errors,
        )
        if component_config is None:
            continue
        _validate_exact_keys(
            component_config,
            f"components.{component}",
            frozenset({"coverage"}),
            errors,
        )
        if "coverage" in component_config:
            _validate_component_floors(
                component_config["coverage"],
                component=component,
                metric_statuses=metric_statuses,
                field=f"{component}.coverage",
                errors=errors,
            )


def _validate_legacy_migration_baselines(
    value: object,
    *,
    today: date,
    errors: list[str],
) -> None:
    policy = _require_object(value, "tier0.legacy_migration_baselines", errors)
    if policy is None:
        return
    field = "tier0.legacy_migration_baselines"
    _validate_exact_keys(
        policy,
        field,
        frozenset({"version", "base_sha", "expires_on", "evidence", "files"}),
        errors,
    )
    version = policy.get("version")
    if not isinstance(version, int) or isinstance(version, bool) or version != 1:
        errors.append(f"{field}.version must equal 1")
    if policy.get("base_sha") != LEGACY_MIGRATION_BASE_SHA:
        errors.append(f"{field}.base_sha does not match the approved main snapshot")

    expiry_value = policy.get("expires_on")
    expiry: date | None = None
    if (
        not isinstance(expiry_value, str)
        or DATE_PATTERN.fullmatch(expiry_value) is None
    ):
        errors.append(f"{field}.expires_on must use YYYY-MM-DD")
    else:
        try:
            expiry = date.fromisoformat(expiry_value)
        except ValueError:
            errors.append(f"{field}.expires_on is not a valid calendar date")
    if expiry is not None:
        if expiry <= today:
            errors.append(f"{field}.expires_on must be after validation day")
        elif (expiry - today).days > 90:
            errors.append(f"{field}.expires_on must be within 90 days")
        if expiry != LEGACY_MIGRATION_EXPIRY:
            errors.append(f"{field}.expires_on differs from the approved expiry")

    evidence = _require_object(policy.get("evidence"), f"{field}.evidence", errors)
    if evidence is not None:
        expected_evidence_fields = frozenset(
            {
                "workflow_run_id",
                "coverage_policy_job_id",
                "tested_commit_sha",
                "source_head_sha",
                "unit_shards",
                "migration",
                "reconstructed_reports",
            }
        )
        _validate_exact_keys(
            evidence, f"{field}.evidence", expected_evidence_fields, errors
        )
        for key in ("workflow_run_id", "coverage_policy_job_id"):
            if (
                not isinstance(evidence.get(key), str)
                or not cast(str, evidence[key]).isdigit()
            ):
                errors.append(f"{field}.evidence.{key} must be numeric")
        for key in ("tested_commit_sha", "source_head_sha"):
            revision = evidence.get(key)
            if not isinstance(revision, str) or SHA_PATTERN.fullmatch(revision) is None:
                errors.append(f"{field}.evidence.{key} must be a lowercase Git SHA")
        unit_shards = evidence.get("unit_shards")
        if not isinstance(unit_shards, list) or len(unit_shards) != 4:
            errors.append(f"{field}.evidence.unit_shards must contain four records")
        else:
            shard_ids: list[str] = []
            for index, raw_shard in enumerate(unit_shards):
                shard_field = f"{field}.evidence.unit_shards[{index}]"
                shard = _require_object(raw_shard, shard_field, errors)
                if shard is None:
                    continue
                _validate_exact_keys(
                    shard,
                    shard_field,
                    frozenset({"shard_id", "coverage_sha256", "provenance_sha256"}),
                    errors,
                )
                shard_id = shard.get("shard_id")
                if not isinstance(shard_id, str):
                    errors.append(f"{shard_field}.shard_id must be a string")
                else:
                    shard_ids.append(shard_id)
                for key in ("coverage_sha256", "provenance_sha256"):
                    digest = shard.get(key)
                    if (
                        not isinstance(digest, str)
                        or SHA256_PATTERN.fullmatch(digest) is None
                    ):
                        errors.append(
                            f"{shard_field}.{key} must be a lowercase SHA-256 digest"
                        )
            if shard_ids != ["0", "1", "2", "3"]:
                errors.append(
                    f"{field}.evidence.unit_shards must list shard IDs 0 through 3 in order"
                )
        migration = _require_object(
            evidence.get("migration"), f"{field}.evidence.migration", errors
        )
        if migration is not None:
            _validate_exact_keys(
                migration,
                f"{field}.evidence.migration",
                frozenset({"coverage_sha256", "provenance_sha256"}),
                errors,
            )
            for key in ("coverage_sha256", "provenance_sha256"):
                digest = migration.get(key)
                if (
                    not isinstance(digest, str)
                    or SHA256_PATTERN.fullmatch(digest) is None
                ):
                    errors.append(
                        f"{field}.evidence.migration.{key} must be a lowercase SHA-256 digest"
                    )
        reconstructed = _require_object(
            evidence.get("reconstructed_reports"),
            f"{field}.evidence.reconstructed_reports",
            errors,
        )
        if reconstructed is not None:
            _validate_exact_keys(
                reconstructed,
                f"{field}.evidence.reconstructed_reports",
                frozenset({"coverage_py_version", "json_sha256", "xml_sha256"}),
                errors,
            )
            coverage_version = reconstructed.get("coverage_py_version")
            if (
                not isinstance(coverage_version, str)
                or VERSION_PATTERN.fullmatch(coverage_version) is None
            ):
                errors.append(
                    f"{field}.evidence.reconstructed_reports.coverage_py_version must be a concrete version"
                )
            for key in ("json_sha256", "xml_sha256"):
                digest = reconstructed.get(key)
                if (
                    not isinstance(digest, str)
                    or SHA256_PATTERN.fullmatch(digest) is None
                ):
                    errors.append(
                        f"{field}.evidence.reconstructed_reports.{key} must be a lowercase SHA-256 digest"
                    )

    raw_files = policy.get("files")
    if not isinstance(raw_files, list):
        errors.append(f"{field}.files must be an array")
        return
    if len(raw_files) != LEGACY_MIGRATION_BASELINE_COUNT:
        errors.append(
            f"{field}.files must contain exactly {LEGACY_MIGRATION_BASELINE_COUNT} approved paths"
        )
    seen_paths: set[str] = set()
    ordered_paths: list[str] = []
    for index, raw_record in enumerate(raw_files):
        record_field = f"{field}.files[{index}]"
        record = _require_object(raw_record, record_field, errors)
        if record is None:
            continue
        _validate_exact_keys(
            record,
            record_field,
            frozenset({"path", "metrics"}),
            errors,
        )
        path = record.get("path")
        if (
            not isinstance(path, str)
            or not path.startswith("alembic/versions/")
            or not path.endswith(".py")
            or "\\" in path
            or PurePosixPath(path).as_posix() != path
            or ".." in PurePosixPath(path).parts
            or _contains_wildcard(path)
        ):
            errors.append(
                f"{record_field}.path must be a canonical Alembic Python path"
            )
        elif path in seen_paths:
            errors.append(f"{record_field}.path duplicates an earlier baseline")
        else:
            seen_paths.add(path)
            ordered_paths.append(path)
        raw_metrics = _require_object(
            record.get("metrics"), f"{record_field}.metrics", errors
        )
        if raw_metrics is None:
            continue
        _validate_exact_keys(
            raw_metrics, f"{record_field}.metrics", frozenset(METRICS), errors
        )
        for metric_name in METRICS:
            metric_field = f"{record_field}.metrics.{metric_name}"
            metric = _require_object(raw_metrics.get(metric_name), metric_field, errors)
            if metric is None:
                continue
            allowed_fields = {"status", "covered", "total"}
            if metric.get("status") == "derived":
                allowed_fields.add("derivation")
            _validate_exact_keys(
                metric, metric_field, frozenset(allowed_fields), errors
            )
            status = metric.get("status")
            if status not in {"native", "derived"}:
                errors.append(f"{metric_field}.status must be native or derived")
            for counter_name in ("covered", "total"):
                counter = metric.get(counter_name)
                if (
                    isinstance(counter, bool)
                    or not isinstance(counter, int)
                    or counter < 0
                ):
                    errors.append(
                        f"{metric_field}.{counter_name} must be a non-negative integer"
                    )
            covered = metric.get("covered")
            total = metric.get("total")
            if (
                isinstance(covered, int)
                and not isinstance(covered, bool)
                and isinstance(total, int)
                and not isinstance(total, bool)
            ):
                if covered > total:
                    errors.append(f"{metric_field}.covered must not exceed total")
                if total == 0 and (covered != 0 or status != "derived"):
                    errors.append(
                        f"{metric_field} zero-unit evidence must be derived 0/0"
                    )
            if (
                status == "derived"
                and metric.get("derivation") not in TRUSTED_DERIVATIONS
            ):
                errors.append(
                    f"{metric_field}.derivation is not a trusted coverage derivation"
                )
    if ordered_paths != sorted(ordered_paths):
        errors.append(f"{field}.files must be sorted by canonical path")
    try:
        serialized = json.dumps(
            policy, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        )
    except (TypeError, ValueError):
        errors.append(f"{field} is not canonically serializable")
    else:
        actual_digest = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
        if actual_digest != LEGACY_MIGRATION_POLICY_SHA256:
            errors.append(
                f"{field} does not match the approved immutable baseline digest"
            )


def _validate_tier0(value: object, errors: list[str], *, today: date) -> None:
    tier0 = _require_object(value, "tier0", errors)
    if tier0 is None:
        return

    _validate_exact_keys(
        tier0,
        "tier0",
        frozenset({"coverage", "legacy_migration_baselines"})
        if "legacy_migration_baselines" in tier0
        else frozenset({"coverage"}),
        errors,
    )
    if "coverage" in tier0:
        _validate_coverage_values(
            tier0["coverage"],
            "tier0.coverage",
            TIER0_FLOORS,
            exact=True,
            errors=errors,
        )
    if "legacy_migration_baselines" in tier0:
        _validate_legacy_migration_baselines(
            tier0["legacy_migration_baselines"], today=today, errors=errors
        )


def _require_non_empty_string(
    value: object,
    field: str,
    errors: list[str],
) -> str | None:
    if not isinstance(value, str) or not value.strip():
        errors.append(f"{field} must be a non-empty string")
        return None
    return value.strip()


def _contains_wildcard(value: str) -> bool:
    return any(character in value for character in WILDCARD_CHARACTERS)


def _is_absolute_path(value: str) -> bool:
    windows_path = PureWindowsPath(value)
    return (
        Path(value).is_absolute()
        or PurePosixPath(value).is_absolute()
        or windows_path.is_absolute()
        or bool(windows_path.drive)
        or bool(windows_path.root)
    )


def _contains_parent_traversal(value: str) -> bool:
    return any(part == ".." for part in re.split(r"[\\/]+", value))


def _is_repository_root_path(value: str) -> bool:
    return str(PurePosixPath(value)) == "." or str(PureWindowsPath(value)) == "."


def _validate_repository_path(
    value: object,
    field: str,
    errors: list[str],
) -> str | None:
    path = _require_non_empty_string(value, field, errors)
    if path is None:
        return None
    if _contains_wildcard(path):
        errors.append(f"{field} must not contain a wildcard")
    if _is_absolute_path(path):
        errors.append(f"{field} must be a repository-relative path")
    if _contains_parent_traversal(path):
        errors.append(f"{field} must not contain parent traversal")
    if _is_repository_root_path(path):
        errors.append(f"{field} must not refer to the repository root")
    return path


def _parse_iso_date(value: object, field: str, errors: list[str]) -> date | None:
    if not isinstance(value, str) or not DATE_PATTERN.fullmatch(value):
        errors.append(f"{field} must be an ISO date")
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        errors.append(f"{field} must be an ISO date")
        return None


def _validate_register(
    value: object,
    register_name: str,
    *,
    today: date,
    errors: list[str],
) -> None:
    if not isinstance(value, list):
        errors.append(f"{register_name} must be a list")
        return

    seen_ids: dict[str, int] = {}
    seen_paths: dict[str, int] = {}
    seen_quarantine_identities: dict[tuple[str, str], int] = {}
    for index, record_value in enumerate(value):
        record_field = f"{register_name}[{index}]"
        record = _require_object(record_value, record_field, errors)
        if record is None:
            continue

        expected_fields = (
            QUARANTINE_FIELDS if register_name == "quarantines" else EXCLUSION_FIELDS
        )
        _validate_exact_keys(record, record_field, expected_fields, errors)

        record_id = _require_non_empty_string(
            record.get("id"), f"{record_field}.id", errors
        )
        if record_id is not None:
            if _contains_wildcard(record_id):
                errors.append(f"{record_field}.id must not contain a wildcard")
            previous_id = seen_ids.get(record_id)
            if previous_id is None:
                seen_ids[record_id] = index
            else:
                errors.append(
                    f"{record_field}.id duplicates {register_name}[{previous_id}].id"
                )

        path = _validate_repository_path(
            record.get("path"), f"{record_field}.path", errors
        )
        if path is not None and register_name == "exclusions":
            previous_path = seen_paths.get(path)
            if previous_path is None:
                seen_paths[path] = index
            else:
                errors.append(
                    f"{record_field}.path duplicates "
                    f"{register_name}[{previous_path}].path"
                )

        test = None
        if register_name == "quarantines":
            test = _validate_repository_path(
                record.get("test"),
                f"{record_field}.test",
                errors,
            )
            if test is not None and path is not None:
                identity = (test, path)
                previous_identity = seen_quarantine_identities.get(identity)
                if previous_identity is None:
                    seen_quarantine_identities[identity] = index
                else:
                    errors.append(
                        f"{record_field}.test and path duplicate "
                        f"{register_name}[{previous_identity}].test and path"
                    )

        for metadata_field in ("reason", "owner", "issue", "evidence"):
            _require_non_empty_string(
                record.get(metadata_field),
                f"{record_field}.{metadata_field}",
                errors,
            )

        created_on = _parse_iso_date(
            record.get("created_on"),
            f"{record_field}.created_on",
            errors,
        )
        expires_on = _parse_iso_date(
            record.get("expires_on"),
            f"{record_field}.expires_on",
            errors,
        )
        if created_on is not None and created_on > today:
            errors.append(f"{record_field}.created_on must not be after validation day")
        if expires_on is not None and expires_on <= today:
            errors.append(f"{record_field}.expires_on must be after validation day")
        if created_on is not None and expires_on is not None:
            if expires_on <= created_on:
                errors.append(f"{record_field}.expires_on must be after created_on")
            elif (expires_on - created_on).days > 30:
                errors.append(
                    f"{record_field}.expires_on must be at most 30 days after created_on"
                )


def _validate_source_roots(value: object, errors: list[str]) -> None:
    roots = _require_object(value, "source_roots", errors)
    if roots is None:
        return
    _validate_exact_keys(roots, "source_roots", frozenset(COMPONENTS), errors)
    for component in COMPONENTS:
        if component not in roots:
            continue
        component_roots = roots[component]
        if not isinstance(component_roots, list) or not component_roots:
            errors.append(f"source_roots.{component} must be a non-empty array")
            continue
        seen: set[str] = set()
        for index, root in enumerate(component_roots):
            field = f"source_roots.{component}[{index}]"
            path = _validate_repository_path(root, field, errors)
            if path is None:
                continue
            if "\\" in path or PurePosixPath(path).as_posix() != path:
                errors.append(f"{field} must use canonical POSIX separators")
            if path in seen:
                errors.append(f"{field} duplicates an earlier source root")
            seen.add(path)


def _validate_coverage_scope(
    value: object,
    source_roots_value: object,
    errors: list[str],
) -> None:
    """Validate the toolchain-measured subset of each source root.

    ``source_roots`` is the identity boundary for report paths. A producer may
    omit non-Tier-0 structural sources, but Tier-0 files stay in coverage scope.
    Python coverage combines backend pytest data with the PostgreSQL migration
    gate artifact, so Alembic revisions participate in the same 100% policy.
    """
    scope = _require_object(value, "coverage_scope", errors)
    if scope is None:
        return
    _validate_exact_keys(
        scope, "coverage_scope", frozenset(COVERAGE_COMPONENTS), errors
    )

    source_roots = source_roots_value if isinstance(source_roots_value, dict) else {}
    for component in COVERAGE_COMPONENTS:
        if component not in scope:
            continue
        roots = scope[component]
        if not isinstance(roots, list) or not roots:
            errors.append(f"coverage_scope.{component} must be a non-empty array")
            continue
        seen: set[str] = set()
        configured_source_roots = source_roots.get(component, ())
        if not isinstance(configured_source_roots, list):
            configured_source_roots = ()
        for index, root in enumerate(roots):
            field = f"coverage_scope.{component}[{index}]"
            path = _validate_repository_path(root, field, errors)
            if path is None:
                continue
            if "\\" in path or PurePosixPath(path).as_posix() != path:
                errors.append(f"{field} must use canonical POSIX separators")
            if path in seen:
                errors.append(f"{field} duplicates an earlier coverage root")
            seen.add(path)
            if not any(
                path == source_root or path.startswith(f"{source_root}/")
                for source_root in configured_source_roots
                if isinstance(source_root, str)
            ):
                errors.append(f"{field} must be contained by source_roots.{component}")


def _validate_coverage_reports(value: object, errors: list[str]) -> None:
    if not isinstance(value, list):
        errors.append("coverage_reports must be a list")
        return
    if not value:
        errors.append("coverage_reports must contain at least one declaration")
        return

    seen_paths: dict[str, int] = {}
    declarations: set[tuple[str, str, str]] = set()
    for index, declaration_value in enumerate(value):
        field = f"coverage_reports[{index}]"
        declaration = _require_object(declaration_value, field, errors)
        if declaration is None:
            continue
        _validate_exact_keys(
            declaration,
            field,
            frozenset({"component", "format", "path"}),
            errors,
        )
        component = _require_non_empty_string(
            declaration.get("component"), f"{field}.component", errors
        )
        report_format = _require_non_empty_string(
            declaration.get("format"), f"{field}.format", errors
        )
        path = _validate_repository_path(
            declaration.get("path"), f"{field}.path", errors
        )
        if component is not None and component not in COMPONENTS:
            errors.append(f"{field}.component is unsupported: {component}")
        if report_format is not None and report_format not in REPORT_FORMATS:
            errors.append(f"{field}.format is unsupported: {report_format}")
        if path is None:
            continue
        if "\\" in path or PurePosixPath(path).as_posix() != path:
            errors.append(f"{field}.path must use canonical POSIX separators")
        previous_path = seen_paths.get(path)
        if previous_path is None:
            seen_paths[path] = index
        else:
            errors.append(
                f"{field}.path duplicates coverage_reports[{previous_path}].path"
            )
        if component is not None and report_format is not None:
            declarations.add((component, report_format, path))

    missing = EXPECTED_COVERAGE_REPORTS - declarations
    unexpected = declarations - EXPECTED_COVERAGE_REPORTS
    if missing:
        errors.append(
            "coverage_reports is missing required declarations: "
            + ", ".join(path for _, _, path in sorted(missing))
        )
    if unexpected:
        errors.append(
            "coverage_reports contains unexpected declarations: "
            + ", ".join(path for _, _, path in sorted(unexpected))
        )


def validate_contract(contract: dict[str, object], *, today: date) -> list[str]:
    """Return policy violations in the v2 contract and v3 manifest declaration."""
    errors: list[str] = []
    _validate_exact_keys(contract, "contract", TOP_LEVEL_KEYS, errors)

    if "version" in contract:
        version = contract["version"]
        if not isinstance(version, int) or isinstance(version, bool) or version != 2:
            errors.append("version must equal 2")
    if "policy" in contract:
        _validate_policy(contract["policy"], errors)
    if "coverage_minimums" in contract:
        _validate_coverage_values(
            contract["coverage_minimums"],
            "coverage_minimums",
            COVERAGE_MINIMUMS,
            exact=True,
            errors=errors,
        )
    if "metric_statuses" in contract:
        _validate_metric_statuses(contract["metric_statuses"], errors)
    if "components" in contract:
        _validate_components(
            contract["components"],
            errors,
            metric_statuses=contract.get("metric_statuses"),
        )
    if "tier0" in contract:
        _validate_tier0(contract["tier0"], errors, today=today)
    if "source_roots" in contract:
        _validate_source_roots(contract["source_roots"], errors)
    if "coverage_scope" in contract:
        _validate_coverage_scope(
            contract["coverage_scope"],
            contract.get("source_roots"),
            errors,
        )
    if "coverage_reports" in contract:
        _validate_coverage_reports(contract["coverage_reports"], errors)
    if "coverage_manifest" in contract:
        manifest_declaration = _require_object(
            contract["coverage_manifest"], "coverage_manifest", errors
        )
        if manifest_declaration is not None:
            _validate_exact_keys(
                manifest_declaration,
                "coverage_manifest",
                COVERAGE_MANIFEST_FIELDS,
                errors,
            )
            schema_version = manifest_declaration.get("schema_version")
            if (
                not isinstance(schema_version, int)
                or isinstance(schema_version, bool)
                or schema_version != 3
            ):
                errors.append("coverage_manifest.schema_version must equal 3")
            normalizer_version = manifest_declaration.get("normalizer_version")
            if (
                not isinstance(normalizer_version, str)
                or re.fullmatch(r"3\.[0-9]+\.[0-9]+", normalizer_version) is None
            ):
                errors.append("coverage_manifest.normalizer_version must match 3.x.y")
    if "manifest_path" in contract:
        manifest_path = _validate_repository_path(
            contract["manifest_path"], "manifest_path", errors
        )
        if manifest_path is not None:
            if (
                "\\" in manifest_path
                or PurePosixPath(manifest_path).as_posix() != manifest_path
            ):
                errors.append("manifest_path must use canonical POSIX separators")
            coverage_reports = contract.get("coverage_reports")
            if isinstance(coverage_reports, list) and any(
                isinstance(report, dict) and report.get("path") == manifest_path
                for report in coverage_reports
            ):
                errors.append("manifest_path must not be included in coverage_reports")
    if "exclusions" in contract:
        _validate_register(
            contract["exclusions"],
            "exclusions",
            today=today,
            errors=errors,
        )
    if "quarantines" in contract:
        _validate_register(
            contract["quarantines"],
            "quarantines",
            today=today,
            errors=errors,
        )
    return errors


def _mutation_equivalents() -> Any:
    """Load the shared per-mutant registry module (ADR-061) from this directory.

    The validator runs as a script from any directory and is also imported as
    ``scripts.quality.validate_quality_contract``, so the sibling module is loaded
    by path and registered under its package name.
    """
    import importlib.util

    module = sys.modules.get(MUTATION_EQUIVALENTS_MODULE)
    if module is not None:
        return module
    path = Path(__file__).resolve().parent / "mutation_equivalents.py"
    spec = importlib.util.spec_from_file_location(MUTATION_EQUIVALENTS_MODULE, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"unable to load {path}")
    loaded = importlib.util.module_from_spec(spec)
    sys.modules[MUTATION_EQUIVALENTS_MODULE] = loaded
    spec.loader.exec_module(loaded)
    return loaded


def _validate_mutation_registry(
    value: object,
    *,
    today: date,
) -> list[str]:
    """Validate the separate per-mutant equivalent registry (ADR-061).

    Mutation equivalents are deliberately kept outside the quality contract so
    adding an equivalent mutant cannot alter coverage policy metadata.  The
    schema, the 90-day expiry and the record cap live in
    ``mutation_equivalents`` so the frontend and backend gates enforce the very
    same contract.
    """
    errors: list[str] = _mutation_equivalents().validate_registry(value, today=today)
    return errors


def _duplicate_key_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    object_value: dict[str, object] = {}
    for key, value in pairs:
        if key in object_value:
            raise _DuplicateKeyError(f"duplicate JSON key: {key}")
        object_value[key] = value
    return object_value


def _reject_json_constant(value: str) -> NoReturn:
    raise ValueError(f"invalid JSON value: {value}")


def _parse_arguments(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = _QualityArgumentParser(
        description="Validate the v2 quality contract and its current v3 evidence."
    )
    parser.add_argument("--contract", type=Path, metavar="PATH")
    parser.add_argument(
        "--schema",
        type=Path,
        metavar="PATH",
        help="explicit coverage manifest JSON schema",
    )
    parser.add_argument(
        "--artifact-root",
        type=Path,
        metavar="PATH",
        help="Git checkout root containing every canonical evidence path",
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        metavar="PATH",
        help=(
            "also enforce 100%% line/branch/function coverage for every "
            "Tier0 file in a normalized coverage manifest"
        ),
    )
    parser.add_argument(
        "--mutation-registry",
        type=Path,
        metavar="PATH",
        default=REPOSITORY_ROOT / "quality" / "mutation-exclusions.json",
        help="validate the equivalent-mutant exclusion register",
    )
    parser.add_argument("--expected-commit-sha", metavar="SHA")
    parser.add_argument("--expected-source-head-sha", metavar="SHA")
    parser.add_argument("--expected-tested-commit-sha", metavar="SHA")
    parser.add_argument("--expected-base-sha", metavar="SHA")
    parser.add_argument("--expected-base-ref", metavar="REF")
    parser.add_argument("--expected-workflow-run-id", metavar="ID")
    parser.add_argument("--expected-workflow-run-attempt", metavar="ATTEMPT")
    parser.add_argument("--expected-workflow-event", metavar="EVENT")
    parser.add_argument("--expected-workflow-repository", metavar="OWNER/REPO")
    parser.add_argument("--expected-workflow-ref", metavar="REF")
    parser.add_argument("--expected-workflow-job", metavar="JOB")
    return parser.parse_args(argv)


def _print_error(message: str) -> None:
    print(f"ERROR: {message}", file=sys.stderr)


def _git_head(repository_root: Path) -> str:
    git_executable = shutil.which("git")
    if git_executable is None:
        raise ValueError(
            "unable to resolve current repository HEAD: git is unavailable"
        )
    try:
        result = subprocess.run(  # noqa: S603
            [git_executable, "rev-parse", "HEAD"],
            cwd=repository_root,
            check=True,
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise ValueError(
            f"unable to resolve current repository HEAD: {error}"
        ) from error
    head = result.stdout.strip()
    if SHA_PATTERN.fullmatch(head) is None:
        raise ValueError("current repository HEAD is not a canonical 40-character SHA")
    return head


def _is_link_or_junction(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        is_junction = getattr(path, "is_junction", None)
        return bool(is_junction()) if callable(is_junction) else False
    except OSError:
        return True


def _safe_repository_file(
    repository_root: Path,
    value: object,
    field: str,
    errors: list[str],
) -> Path | None:
    path = _validate_repository_path(value, field, errors)
    if path is None:
        return None
    if "\\" in path or PurePosixPath(path).as_posix() != path:
        errors.append(f"{field} must use canonical POSIX separators")
        return None
    root = repository_root.resolve(strict=True)
    candidate = repository_root.joinpath(*PurePosixPath(path).parts)
    current = repository_root
    for part in PurePosixPath(path).parts:
        current = current / part
        if _is_link_or_junction(current):
            errors.append(f"{field} resolves through a symlink or junction: {path}")
            return None
    try:
        resolved = candidate.resolve(strict=True)
    except OSError as error:
        errors.append(f"{field} is missing or unreadable: {path} ({error})")
        return None
    try:
        resolved.relative_to(root)
    except ValueError:
        errors.append(f"{field} resolves outside the repository: {path}")
        return None
    if not resolved.is_file():
        errors.append(f"{field} must identify a regular file: {path}")
        return None
    return resolved


def _schema_errors(manifest: object, schema_path: Path) -> list[str]:
    try:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        return [f"coverage manifest schema is unreadable: {error}"]
    validator = Draft202012Validator(schema)
    errors: list[str] = []
    for violation in sorted(
        validator.iter_errors(manifest), key=lambda item: list(item.path)
    ):
        path = ".".join(str(part) for part in violation.absolute_path) or "root"
        errors.append(f"schema {path}: {violation.message}")
    return errors


def _contract_component_floors(
    contract: dict[str, object], component: str
) -> dict[str, int]:
    components = cast(dict[str, object], contract["components"])
    config = cast(dict[str, object], components[component])
    coverage = cast(dict[str, object], config["coverage"])
    return {metric: cast(int, coverage[metric]) for metric in METRICS}


def _contract_component_metric_statuses(
    contract: dict[str, object], component: str
) -> dict[str, frozenset[str]]:
    """Return the explicitly allowed evidence statuses for one component.

    ``validate_contract`` requires this matrix before manifest validation.  The
    defensive checks here keep direct library callers fail-closed as well: a
    malformed or absent matrix yields empty status sets, so no metric can pass
    by relying on an implicit numeric zero floor.
    """

    raw = contract.get("metric_statuses")
    if not isinstance(raw, dict):
        return {metric: frozenset() for metric in METRICS}
    component_raw = raw.get(component)
    if not isinstance(component_raw, dict):
        return {metric: frozenset() for metric in METRICS}
    result: dict[str, frozenset[str]] = {}
    for metric in METRICS:
        values = component_raw.get(metric)
        if not isinstance(values, list) or not all(
            isinstance(status, str) for status in values
        ):
            result[metric] = frozenset()
        else:
            result[metric] = frozenset(cast(str, status) for status in values)
    return result


def _validate_metric_for_floor(
    metric: dict[str, object],
    *,
    floor: int,
    field: str,
    allowed_statuses: frozenset[str] | None = None,
) -> list[str]:
    status = metric["status"]
    if allowed_statuses is not None and status not in allowed_statuses:
        if status == "unsupported" and floor != 0:
            return [
                f"{field} is unsupported but its component floor is {floor}; "
                "the metric contract also disallows this N/A status "
                "(not allowed by the metric contract)"
            ]
        allowed = ", ".join(sorted(allowed_statuses)) or "none"
        return [
            f"{field} status {status!r} is not allowed by the metric contract "
            f"(allowed: {allowed})"
        ]
    if status in {"missing", "experimental"}:
        return [f"{field} is {status}; incomplete evidence is never acceptable"]
    if status == "unsupported":
        reason_code = metric.get("reason_code")
        if not isinstance(reason_code, str) or not reason_code.strip():
            return [f"{field} unsupported metric must include a reason_code for N/A"]
        if floor != 0:
            return [f"{field} is unsupported but its component floor is {floor}"]
        return []
    if status not in {"native", "derived"}:
        return [f"{field} has unsupported status {status!r}"]
    covered = cast(int, metric["covered"])
    total = cast(int, metric["total"])
    percent = metric["percent"]
    metric_errors: list[str] = []
    if status == "derived" and metric.get("derivation") not in TRUSTED_DERIVATIONS:
        metric_errors.append(f"{field} uses an untrusted derived-metric algorithm")
    if total == 0:
        expected_percent = 100.0
        if status != "derived" or covered != 0:
            metric_errors.append(
                f"{field} zero-unit evidence must be an explicit trusted derivation"
            )
    else:
        with localcontext() as context:
            context.prec = max(28, len(str(covered)) + len(str(total)) + 8)
            expected_percent = float(
                (Decimal(covered) * Decimal(100) / Decimal(total)).quantize(
                    Decimal("0.000001"), rounding=ROUND_HALF_UP
                )
            )
    if percent != expected_percent:
        metric_errors.append(
            f"{field}.percent does not match covered/total counters "
            f"(expected {expected_percent}, got {percent!r})"
        )
    # A measured metric is applicable by definition. The platform-wide quality
    # floor is 100 for every applicable measurement; component floor 0 means
    # the toolchain may report explicit unsupported/N/A, not undercoverage.
    if covered != total or percent != 100:
        metric_errors.append(
            f"{field} is applicable and must equal 100% "
            f"(covered={covered}, total={total}, percent={percent!r})"
        )
    return metric_errors


def _expected_metric_percent(covered: int, total: int) -> float:
    if total == 0:
        return 100.0
    with localcontext() as context:
        context.prec = max(28, len(str(covered)) + len(str(total)) + 8)
        return float(
            (Decimal(covered) * Decimal(100) / Decimal(total)).quantize(
                Decimal("0.000001"), rounding=ROUND_HALF_UP
            )
        )


def _validate_measured_metric_integrity(
    metric: dict[str, object],
    *,
    field: str,
    allowed_statuses: frozenset[str] | None = None,
) -> list[str]:
    """Validate counters and provenance without imposing a coverage floor."""
    errors: list[str] = []
    status = metric.get("status")
    if allowed_statuses is not None and status not in allowed_statuses:
        errors.append(
            f"{field} status {status!r} is not allowed by the metric contract"
        )
    if status not in {"native", "derived"}:
        errors.append(f"{field} must contain measured native or derived evidence")
        return errors
    if status == "derived" and metric.get("derivation") not in TRUSTED_DERIVATIONS:
        errors.append(f"{field} uses an untrusted derived-metric algorithm")
    covered = metric.get("covered")
    total = metric.get("total")
    if (
        isinstance(covered, bool)
        or not isinstance(covered, int)
        or isinstance(total, bool)
        or not isinstance(total, int)
        or covered < 0
        or total < 0
        or covered > total
    ):
        errors.append(f"{field} has invalid covered/total counters")
        return errors
    if total == 0:
        expected_percent = _expected_metric_percent(covered, total)
        if status != "derived" or covered != 0:
            errors.append(f"{field} zero-unit evidence must be a trusted derived 0/0")
    else:
        expected_percent = _expected_metric_percent(covered, total)
    percent = metric.get("percent")
    if isinstance(percent, bool) or not isinstance(percent, (int, float)):
        errors.append(f"{field}.percent must be numeric")
    elif percent != expected_percent:
        errors.append(
            f"{field}.percent does not match covered/total counters "
            f"(expected {expected_percent}, got {percent!r})"
        )
    return errors


def validate_metric_at_legacy_baseline(
    metric: dict[str, object],
    baseline: dict[str, object],
    *,
    field: str,
    allowed_statuses: frozenset[str] | None = None,
) -> list[str]:
    """Require exact source-compatible denominators and no metric regression."""
    errors = _validate_measured_metric_integrity(
        metric, field=field, allowed_statuses=allowed_statuses
    )
    if metric.get("status") != baseline.get("status"):
        errors.append(f"{field}.status differs from its approved legacy baseline")
    if metric.get("total") != baseline.get("total"):
        errors.append(f"{field}.total differs from its approved legacy baseline")
    if metric.get("derivation") != baseline.get("derivation"):
        errors.append(f"{field}.derivation differs from its approved legacy baseline")
    covered = metric.get("covered")
    baseline_covered = baseline.get("covered")
    if (
        isinstance(covered, int)
        and not isinstance(covered, bool)
        and isinstance(baseline_covered, int)
        and not isinstance(baseline_covered, bool)
        and covered < baseline_covered
    ):
        errors.append(f"{field}.covered regressed below its approved legacy baseline")
    return errors


def validate_metric_with_exact_missing(
    metric: dict[str, object],
    *,
    expected_missing: int,
    field: str,
    allowed_statuses: frozenset[str] | None = None,
) -> list[str]:
    """Require aggregate misses to equal only current approved legacy misses."""
    errors = _validate_measured_metric_integrity(
        metric, field=field, allowed_statuses=allowed_statuses
    )
    covered = metric.get("covered")
    total = metric.get("total")
    if (
        isinstance(covered, int)
        and not isinstance(covered, bool)
        and isinstance(total, int)
        and not isinstance(total, bool)
        and total - covered != expected_missing
    ):
        errors.append(
            f"{field} misses must equal the current legacy-migration residual "
            f"({expected_missing}, got {total - covered})"
        )
    return errors


def _tier0_rule_matches(path: str, rule: str) -> bool:
    return fnmatch.fnmatchcase(path, rule) or PurePosixPath(path).match(rule)


def _source_suffixes(component: str) -> frozenset[str]:
    if component == "python":
        return frozenset({".py"})
    if component == "frontend":
        return frozenset({".ts", ".tsx"})
    if component == "node-actions":
        return frozenset({".js", ".cjs", ".mjs"})
    if component.startswith("go-"):
        return frozenset({".go"})
    if component.startswith("rust-"):
        return frozenset({".rs"})
    return frozenset()


def _expand_source_policy_braces(pattern: str) -> tuple[str, ...]:
    """Validate and expand the supported finite POSIX glob dialect."""
    if len(pattern) > MAX_SOURCE_POLICY_PATTERN_LENGTH:
        raise ValueError("coverage source policy glob exceeds supported length")

    current = [""]
    stack: list[tuple[list[str], list[str]]] = []
    groups = 0
    index = 0
    while index < len(pattern):
        character = pattern[index]
        if character in "[]()?|":
            raise ValueError(
                "coverage source policy contains an unsupported glob construct"
            )
        if character in "?*+@!" and pattern[index + 1 : index + 2] == "(":
            raise ValueError("coverage source policy contains an unsupported extglob")
        if character == "{":
            groups += 1
            if groups > MAX_SOURCE_POLICY_BRACE_GROUPS:
                raise ValueError("coverage source policy has too many brace groups")
            stack.append((current, []))
            current = [""]
        elif character == "," and stack:
            prefix, alternatives = stack[-1]
            if any(not alternative for alternative in current):
                raise ValueError(
                    "coverage source policy contains an invalid brace pattern"
                )
            alternatives.extend(current)
            if len(alternatives) > MAX_SOURCE_POLICY_EXPANSIONS:
                raise ValueError("coverage source policy has too many glob expansions")
            stack[-1] = (prefix, alternatives)
            current = [""]
        elif character == "}":
            if not stack or any(not alternative for alternative in current):
                raise ValueError(
                    "coverage source policy contains an invalid brace pattern"
                )
            prefix, alternatives = stack.pop()
            if not alternatives:
                raise ValueError(
                    "coverage source policy contains an unsupported singleton brace"
                )
            alternatives.extend(current)
            if any(".." in alternative for alternative in alternatives):
                raise ValueError(
                    "coverage source policy contains an unsupported brace range"
                )
            if len(prefix) * len(alternatives) > MAX_SOURCE_POLICY_EXPANSIONS:
                raise ValueError("coverage source policy has too many glob expansions")
            current = [left + right for left in prefix for right in alternatives]
        else:
            current = [item + character for item in current]
        index += 1
    if stack:
        raise ValueError("coverage source policy contains an invalid brace pattern")
    return tuple(current)


def _source_policy_nocase(value: str) -> str:
    """Use ECMAScript's non-Unicode case canonicalization for picomatch parity."""
    result: list[str] = []
    for character in value:
        upper = character.upper()
        if (
            ord(character) > 0xFFFF
            or len(upper) != 1
            or (ord(character) >= 0x80 and ord(upper) < 0x80)
        ):
            result.append(character)
        else:
            result.append(upper)
    return "".join(result)


def _source_policy_glob_matches(path: str, pattern: str) -> bool:
    """Match path segments using Vitest's globstar and dotfile behavior."""
    if pattern.startswith(SOURCE_POLICY_EXACT_GLOB_PREFIX):
        return path == pattern[len(SOURCE_POLICY_EXACT_GLOB_PREFIX) :]
    if path == pattern:
        return True
    if os.name == "nt":
        path = _source_policy_nocase(path)
        pattern = _source_policy_nocase(pattern)
    path_segments = path.split("/")
    pattern_segments = pattern.split("/")
    positions = {0}
    for pattern_index, segment in enumerate(pattern_segments):
        next_positions: set[int] = set()
        if segment == "**":
            for start in positions:
                if pattern_index < len(pattern_segments) - 1:
                    next_positions.add(start)
                for index in range(start, len(path_segments)):
                    if path_segments[index].startswith("."):
                        break
                    next_positions.add(index + 1)
        else:
            allows_dot = segment.startswith(".")
            for index in positions:
                if index == len(path_segments):
                    continue
                item = path_segments[index]
                if item.startswith(".") and not allows_dot:
                    continue
                if fnmatch.fnmatchcase(item, segment):
                    next_positions.add(index + 1)
        positions = next_positions
        if not positions:
            return False
    return len(path_segments) in positions


def _path_is_under_root(path: str, root: str) -> bool:
    normalized_path = path.replace("\\", "/")
    normalized_root = root.replace("\\", "/").rstrip("/")
    return normalized_path == normalized_root or normalized_path.startswith(
        f"{normalized_root}/"
    )


def _tier0_source_requires_coverage(
    component: str,
    path: str,
    coverage_scope: Mapping[str, object],
) -> bool:
    """Whether the active producer is expected to emit coverage for a file.

    Applicability is deliberately contract-driven.  ``source_roots`` remains
    the report identity boundary, while ``coverage_scope`` is the exact set of
    roots instrumented by the producer (Python covers ``app`` and
    ``alembic/versions``).  No
    component-specific filename exception is allowed here: a future toolchain
    change must update the contract and its producer together.
    """
    roots = coverage_scope.get(component)
    return isinstance(roots, list) and any(
        isinstance(root, str) and _path_is_under_root(path, root) for root in roots
    )


def _load_frontend_source_policy(
    repository_root: Path,
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Load the canonical frontend production-source policy or fail closed."""
    path_errors: list[str] = []
    path = _safe_repository_file(
        repository_root,
        "quality/coverage-source-policy.json",
        "coverage source policy",
        path_errors,
    )
    if path is None:
        raise ValueError("; ".join(path_errors))
    try:
        policy_text = path.read_text(encoding="utf-8")
        _reject_excessive_json_nesting(policy_text)
        document = json.loads(
            policy_text,
            object_pairs_hook=_duplicate_key_object,
            parse_constant=_reject_json_constant,
        )
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
        raise ValueError(f"invalid coverage source policy: {error}") from error
    if not isinstance(document, dict) or set(document) != {"frontend"}:
        raise ValueError("coverage source policy must contain only frontend")
    frontend = document["frontend"]
    if not isinstance(frontend, dict) or set(frontend) != {"include", "exclude"}:
        raise ValueError("frontend coverage source policy requires include and exclude")

    normalized: dict[str, tuple[str, ...]] = {}
    expansion_count = 0
    for field in ("include", "exclude"):
        values = frontend[field]
        if (
            not isinstance(values, list)
            or not values
            or not all(isinstance(value, str) and value for value in values)
            or len(values) != len(set(values))
        ):
            raise ValueError(
                f"frontend coverage source policy {field} must be unique strings"
            )
        expanded: list[str] = []
        for value in cast(list[str], values):
            if (
                "\\" in value
                or value.startswith("/")
                or value.startswith("!")
                or ".." in PurePosixPath(value).parts
                or any(unicodedata.category(character) == "Cc" for character in value)
            ):
                raise ValueError(
                    f"frontend coverage source policy {field} contains an unsafe path"
                )
            patterns = _expand_source_policy_braces(f"frontend/{value}")
            # Picomatch also accepts an exact, case-sensitive match with the
            # original brace glob, even though its normal match uses expansion.
            exact_pattern = (
                f"{SOURCE_POLICY_EXACT_GLOB_PREFIX}frontend/{value}"
                if "{" in value
                else None
            )
            expansion_count += len(patterns) + int(exact_pattern is not None)
            if expansion_count > MAX_SOURCE_POLICY_EXPANSIONS:
                raise ValueError("coverage source policy has too many glob expansions")
            expanded.extend(patterns)
            if exact_pattern is not None:
                expanded.append(exact_pattern)
        normalized[field] = tuple(expanded)
    return normalized["include"], normalized["exclude"]


def _is_production_source(
    path: str,
    component: str,
    frontend_policy: tuple[tuple[str, ...], tuple[str, ...]] | None = None,
) -> bool:
    pure = PurePosixPath(path)
    if component == "frontend":
        if frontend_policy is None:
            raise ValueError("frontend coverage source policy is required")
        include, exclude = frontend_policy
        return any(
            _source_policy_glob_matches(path, pattern) for pattern in include
        ) and not any(_source_policy_glob_matches(path, pattern) for pattern in exclude)
    if pure.suffix not in _source_suffixes(component):
        return False
    lowered = pure.name.lower()
    if component == "node-actions" and path == (
        ".github/actions/dependency-review-capture/capture.test.cjs"
    ):
        return False
    if component.startswith("go-") and lowered.endswith("_test.go"):
        return False
    if component.startswith("rust-"):
        lowered_parts = {part.casefold() for part in pure.parts}
        if lowered_parts.intersection({"tests", "benches", "fuzz", "target"}):
            return False
        if lowered in {"tests.rs", "test.rs"}:
            return False
    return True


def _tracked_source_paths(
    repository_root: Path,
    roots: Sequence[str],
) -> tuple[str, ...]:
    """Read source paths from Git's index, never from mutable build output."""
    git_executable = shutil.which("git")
    if git_executable is None:
        raise ValueError("unable to inventory tracked sources: git is unavailable")
    try:
        result = subprocess.run(  # noqa: S603
            [git_executable, "ls-files", "-z", "--", *roots],
            cwd=repository_root,
            check=True,
            capture_output=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise ValueError(
            f"unable to inventory tracked sources with git ls-files: {error}"
        ) from error
    try:
        return tuple(
            sorted(path.decode("utf-8") for path in result.stdout.split(b"\0") if path)
        )
    except UnicodeDecodeError as error:
        raise ValueError(
            "unable to inventory tracked sources: Git path is not UTF-8"
        ) from error


def _expected_tier0_inventory(
    repository_root: Path,
    source_roots: dict[str, object],
    rules: list[str],
    coverage_scope: dict[str, object],
) -> set[tuple[str, str]]:
    """Return Tier0 files that the active coverage producers can measure.

    ``source_roots`` remains the report identity boundary, while
    ``coverage_scope`` is the explicit producer scope. Python includes
    ``app`` unit-test data and Alembic migration-gate data in the normalized
    report; each matched Tier-0 revision must have measured evidence.
    """
    inventory: set[tuple[str, str]] = set()
    frontend_policy = _load_frontend_source_policy(repository_root)
    scope = coverage_scope
    for component in COMPONENTS:
        if component not in COVERAGE_COMPONENTS or component not in scope:
            continue
        roots = cast(list[object], scope[component])
        root_values = [root for root in roots if isinstance(root, str)]
        for relative in _tracked_source_paths(repository_root, root_values):
            if not _is_production_source(relative, component, frontend_policy):
                continue
            if not _tier0_source_requires_coverage(component, relative, scope):
                continue
            if any(_tier0_rule_matches(relative, rule) for rule in rules):
                inventory.add((component, relative))
    return inventory


def _validate_reports(
    manifest: dict[str, object],
    contract: dict[str, object],
    repository_root: Path,
) -> list[str]:
    errors: list[str] = []
    declarations = cast(list[object], contract["coverage_reports"])
    expected = {
        (item["component"], item["format"], item["path"])
        for item in declarations
        if isinstance(item, dict)
    }
    reports = cast(list[object], manifest["reports"])
    actual: list[tuple[object, object, object]] = [
        (item["component"], item["format"], item["path"])
        for item in reports
        if isinstance(item, dict)
    ]
    actual_set = set(actual)
    if len(actual) != len(actual_set):
        errors.append("reports contains duplicate component/format/path evidence")
    for missing in sorted(expected - actual_set):
        errors.append(f"reports is missing required report: {missing[2]}")
    for extra in sorted(actual_set - expected):
        errors.append(f"reports contains unexpected report: {extra[2]}")
    if len(reports) != len(expected):
        errors.append(
            f"reports cardinality must equal coverage_reports ({len(expected)}), got {len(reports)}"
        )

    seen_paths: set[str] = set()
    for index, report in enumerate(reports):
        report = cast(dict[str, object], report)
        path_value = cast(str, report["path"])
        if path_value in seen_paths:
            errors.append(
                f"reports[{index}].path duplicates another report: {path_value}"
            )
        seen_paths.add(path_value)
        resolved = _safe_repository_file(
            repository_root, path_value, f"reports[{index}].path", errors
        )
        if resolved is None:
            continue
        try:
            raw = resolved.read_bytes()
        except OSError as error:
            errors.append(f"report {path_value} cannot be read: {error}")
            continue
        if not raw:
            errors.append(f"report {path_value} must be non-empty")
            continue
        size = report["size_bytes"]
        if size != len(raw):
            errors.append(
                f"report {path_value} size mismatch: manifest={size}, actual={len(raw)}"
            )
        digest = hashlib.sha256(raw).hexdigest()
        if report["sha256"] != digest:
            errors.append(f"report {path_value} sha256 mismatch")
    return errors


def _validate_components_manifest(
    manifest: dict[str, object],
    contract: dict[str, object],
    legacy_records: dict[str, dict[str, object]],
) -> list[str]:
    errors: list[str] = []
    reports = cast(list[object], manifest["reports"])
    components = cast(dict[str, object], manifest["components"])
    legacy_missing = _legacy_migration_missing_from_tier0(manifest, legacy_records)
    report_components = {
        report["component"] for report in reports if isinstance(report, dict)
    }
    for component in COMPONENTS:
        entry = cast(dict[str, object], components[component])
        expected_status = (
            "passed" if component in report_components else "not_applicable"
        )
        if entry["status"] != expected_status:
            errors.append(
                f"components.{component}.status must be {expected_status!r}, "
                f"got {entry['status']!r}"
            )
        if entry["errors"]:
            errors.append(f"components.{component}.errors must be empty")
        metrics = cast(dict[str, object], entry["metrics"])
        floors = _contract_component_floors(contract, component)
        status_contract = _contract_component_metric_statuses(contract, component)
        for metric_name in METRICS:
            metric = cast(dict[str, object], metrics[metric_name])
            field = f"components.{component}.{metric_name}"
            allowed_missing = (
                legacy_missing[metric_name]
                if component == "python"
                and metric_name in {"lines", "statements", "branches"}
                else 0
            )
            if allowed_missing:
                errors.extend(
                    validate_metric_with_exact_missing(
                        metric,
                        expected_missing=allowed_missing,
                        field=field,
                        allowed_statuses=status_contract[metric_name],
                    )
                )
            else:
                errors.extend(
                    _validate_metric_for_floor(
                        metric,
                        floor=floors[metric_name],
                        field=field,
                        allowed_statuses=status_contract[metric_name],
                    )
                )
    return errors


def _load_canonical_tier0_rules(repository_root: Path, errors: list[str]) -> list[str]:
    path = _safe_repository_file(
        repository_root,
        "quality/ownership-mapping.json",
        "canonical ownership-mapping",
        errors,
    )
    if path is None:
        return []
    try:
        text = path.read_text(encoding="utf-8")
        _reject_excessive_json_nesting(text)
        document = json.loads(
            text,
            object_pairs_hook=_duplicate_key_object,
            parse_constant=_reject_json_constant,
        )
    except (
        OSError,
        UnicodeDecodeError,
        json.JSONDecodeError,
        RecursionError,
        ValueError,
    ) as error:
        errors.append(f"canonical ownership-mapping is invalid: {error}")
        return []
    if not isinstance(document, dict):
        errors.append("canonical ownership-mapping root must be an object")
        return []
    rules = document.get("tier0_rules")
    if (
        not isinstance(rules, list)
        or not rules
        or not all(isinstance(rule, str) and rule.strip() for rule in rules)
    ):
        errors.append(
            "canonical ownership-mapping tier0_rules must be a non-empty string array"
        )
        return []
    normalized = [cast(str, rule).strip().replace("\\", "/") for rule in rules]
    if len(normalized) != len(set(normalized)):
        errors.append("canonical ownership-mapping tier0_rules contains duplicates")
    return sorted(set(normalized))


def _legacy_migration_records(
    contract: dict[str, object],
) -> dict[str, dict[str, object]]:
    tier0 = contract.get("tier0")
    policy = (
        tier0.get("legacy_migration_baselines") if isinstance(tier0, dict) else None
    )
    records = policy.get("files") if isinstance(policy, dict) else None
    if not isinstance(records, list):
        return {}
    return {
        cast(str, record["path"]): cast(dict[str, object], record)
        for record in records
        if isinstance(record, dict) and isinstance(record.get("path"), str)
    }


def _validate_legacy_migration_source_binding(
    contract: dict[str, object], repository_root: Path
) -> tuple[list[str], frozenset[str]]:
    """Bind the fixed exception inventory to base blobs and return its unchanged subset."""
    records = _legacy_migration_records(contract)
    if not records:
        return [], frozenset()
    errors: list[str] = []
    git_executable = shutil.which("git")
    if git_executable is None:
        return ["legacy migration baseline validation requires git"], frozenset()
    tier0 = contract.get("tier0")
    policy = (
        tier0.get("legacy_migration_baselines") if isinstance(tier0, dict) else None
    )
    base_sha = policy.get("base_sha") if isinstance(policy, dict) else None
    if base_sha != LEGACY_MIGRATION_BASE_SHA:
        return [
            "legacy migration baselines do not name the approved base revision"
        ], frozenset()
    try:
        head = _git_head(repository_root)
        ancestry = subprocess.run(  # noqa: S603
            [
                git_executable,
                "merge-base",
                "--is-ancestor",
                LEGACY_MIGRATION_BASE_SHA,
                head,
            ],
            cwd=repository_root,
            check=False,
            capture_output=True,
            text=True,
        )
        if ancestry.returncode != 0:
            return [
                "approved migration baseline revision is not an ancestor of current HEAD"
            ], frozenset()
        archive_result = subprocess.run(  # noqa: S603
            [
                git_executable,
                "archive",
                "--format=tar",
                LEGACY_MIGRATION_BASE_SHA,
                "--",
                "alembic/versions",
            ],
            cwd=repository_root,
            check=True,
            capture_output=True,
        )
        with tarfile.open(
            fileobj=io.BytesIO(archive_result.stdout), mode="r:"
        ) as archive:
            base_sources: dict[str, bytes] = {}
            for member in archive.getmembers():
                path = PurePosixPath(member.name).as_posix()
                if (
                    not member.isfile()
                    or not path.startswith("alembic/versions/")
                    or not path.endswith(".py")
                    or ".." in PurePosixPath(path).parts
                ):
                    continue
                source_stream = archive.extractfile(member)
                if source_stream is None:
                    errors.append(f"unable to read approved migration blob {path}")
                    continue
                base_sources[path] = source_stream.read()
    except (
        OSError,
        subprocess.CalledProcessError,
        ValueError,
        tarfile.TarError,
    ) as error:
        return [
            f"unable to read approved migration source inventory from Git: {error}"
        ], frozenset()

    declared_paths = set(records)
    missing_from_base = sorted(declared_paths - set(base_sources))
    if missing_from_base:
        errors.append(
            "legacy migration baseline list contains paths absent from its approved base: "
            + ", ".join(missing_from_base[:3])
        )

    unchanged_paths: set[str] = set()
    for path in sorted(declared_paths & set(base_sources)):
        source_errors: list[str] = []
        safe_path = _safe_repository_file(
            repository_root, path, "legacy migration source", source_errors
        )
        if safe_path is None:
            errors.extend(source_errors)
            continue
        try:
            current_source = safe_path.read_bytes()
        except OSError as error:
            errors.append(f"unable to read current migration source {path}: {error}")
            continue
        if (
            hashlib.sha256(current_source).digest()
            == hashlib.sha256(base_sources[path]).digest()
        ):
            unchanged_paths.add(path)
    return errors, frozenset(unchanged_paths)


def _effective_legacy_migration_records(
    contract: dict[str, object], repository_root: Path
) -> tuple[list[str], dict[str, dict[str, object]]]:
    errors, unchanged_paths = _validate_legacy_migration_source_binding(
        contract, repository_root
    )
    records = {
        path: record
        for path, record in _legacy_migration_records(contract).items()
        if path in unchanged_paths
    }
    return errors, records


def _legacy_migration_missing_from_tier0(
    manifest: dict[str, object],
    records: dict[str, dict[str, object]],
) -> dict[str, int]:
    tier0 = manifest.get("tier0")
    files = tier0.get("files") if isinstance(tier0, dict) else None
    if not isinstance(files, list):
        return {metric: 0 for metric in METRICS}
    metric_totals = {metric: 0 for metric in METRICS}
    by_path = {
        cast(str, record["path"]): record
        for record in files
        if isinstance(record, dict) and isinstance(record.get("path"), str)
    }
    for path in records:
        file_record = by_path.get(path)
        metrics = file_record.get("metrics") if isinstance(file_record, dict) else None
        if not isinstance(metrics, dict):
            continue
        for metric_name in METRICS:
            metric = metrics.get(metric_name)
            if not isinstance(metric, dict):
                continue
            covered = metric.get("covered")
            total = metric.get("total")
            if (
                isinstance(covered, int)
                and not isinstance(covered, bool)
                and isinstance(total, int)
                and not isinstance(total, bool)
                and total >= covered
            ):
                metric_totals[metric_name] += total - covered
    return metric_totals


def _validate_tier0_manifest(
    manifest: dict[str, object],
    contract: dict[str, object],
    repository_root: Path,
    legacy_records: dict[str, dict[str, object]] | None = None,
) -> list[str]:
    errors: list[str] = []
    tier0 = cast(dict[str, object], manifest["tier0"])
    if tier0["status"] != "ready":
        errors.append(f"tier0.status must be 'ready', got {tier0['status']!r}")
    if tier0["errors"]:
        errors.append("tier0.errors must be empty")
    manifest_rules = cast(list[str], tier0["rules"])
    rules = _load_canonical_tier0_rules(repository_root, errors)
    if manifest_rules != rules:
        errors.append(
            "tier0.rules must exactly equal canonical ownership-mapping tier0_rules"
        )
    files = cast(list[object], tier0["files"])
    if legacy_records is None:
        source_binding_errors, legacy_records = _effective_legacy_migration_records(
            contract, repository_root
        )
        errors.extend(source_binding_errors)
    legacy_missing = _legacy_migration_missing_from_tier0(manifest, legacy_records)
    source_roots = cast(dict[str, object], manifest["source_roots"])
    manifest_scope_value = manifest.get("coverage_scope")
    contract_scope_value = contract.get("coverage_scope")
    if manifest_scope_value != contract_scope_value:
        errors.append("coverage_scope does not match the quality contract")
    # Schema validation already requires an object.  Keep a fail-closed empty
    # scope for malformed direct callers so no unscoped source can silently
    # become an expected Tier0 obligation.
    coverage_scope = (
        cast(dict[str, object], manifest_scope_value)
        if isinstance(manifest_scope_value, dict)
        else {}
    )
    try:
        expected_inventory = _expected_tier0_inventory(
            repository_root,
            source_roots,
            rules,
            coverage_scope,
        )
    except ValueError as error:
        # A missing/failed Git inventory is not equivalent to an empty source
        # tree.  Continue collecting schema/metric diagnostics, but fail
        # closed with an explicit evidence error.
        errors.append(str(error))
        expected_inventory = set()
    actual_inventory: set[tuple[str, str]] = set()
    measured_by_metric: dict[str, list[dict[str, object]]] = {
        metric: [] for metric in METRICS
    }
    not_applicable: dict[str, int] = {metric: 0 for metric in METRICS}
    for index, record in enumerate(files):
        record = cast(dict[str, object], record)
        component = cast(str, record["component"])
        path = cast(str, record["path"])
        identity = (component, path)
        if identity in actual_inventory:
            errors.append(f"tier0.files[{index}] duplicates {component}:{path}")
        actual_inventory.add(identity)
        source = _safe_repository_file(
            repository_root,
            path,
            f"tier0.files[{index}].path",
            errors,
        )
        if source is None:
            continue
        component_roots = cast(list[object], source_roots[component])
        if not any(
            path == root or path.startswith(f"{root}/")
            for root in component_roots
            if isinstance(root, str)
        ):
            errors.append(f"tier0 file {path} is outside source_roots.{component}")
        if not _tier0_source_requires_coverage(component, path, coverage_scope):
            errors.append(f"tier0 file {path} is outside coverage_scope.{component}")
        if not any(_tier0_rule_matches(path, rule) for rule in rules):
            errors.append(f"tier0 file {path} does not match a declared Tier0 rule")
        floors = _contract_component_floors(contract, component)
        status_contract = _contract_component_metric_statuses(contract, component)
        metrics = cast(dict[str, object], record["metrics"])
        for metric_name in METRICS:
            metric = cast(dict[str, object], metrics[metric_name])
            field = f"{path}.{metric_name}"
            baseline_record = (
                legacy_records.get(path) if component == "python" else None
            )
            baseline_metrics = (
                baseline_record.get("metrics")
                if isinstance(baseline_record, dict)
                else None
            )
            baseline_metric = (
                baseline_metrics.get(metric_name)
                if isinstance(baseline_metrics, dict)
                else None
            )
            metric_floor = floors[metric_name]
            if (
                component == "python"
                and metric_name == "functions"
                and path.startswith("alembic/versions/")
                and path.endswith(".py")
                and path not in legacy_records
            ):
                # Explicit N/A remains valid for general Python, but future
                # Alembic revisions must carry strict function evidence.
                metric_floor = 100
            if isinstance(baseline_metric, dict):
                errors.extend(
                    validate_metric_at_legacy_baseline(
                        metric,
                        baseline_metric,
                        field=field,
                        allowed_statuses=status_contract[metric_name],
                    )
                )
            else:
                errors.extend(
                    _validate_metric_for_floor(
                        metric,
                        floor=metric_floor,
                        field=field,
                        allowed_statuses=status_contract[metric_name],
                    )
                )
            if metric["status"] in {"native", "derived"}:
                measured_by_metric[metric_name].append(metric)
            elif metric["status"] == "unsupported":
                not_applicable[metric_name] += 1

    for missing in sorted(expected_inventory - actual_inventory):
        errors.append(f"Tier0 source inventory is missing evidence for {missing[1]}")
    for component, extra_path in sorted(actual_inventory - expected_inventory):
        if not _tier0_source_requires_coverage(component, extra_path, coverage_scope):
            continue
        errors.append(f"tier0.files contains unexpected source {extra_path}")

    summaries = cast(dict[str, object], tier0["metric_summary"])
    aggregate = cast(dict[str, object], tier0["coverage"])
    # Aggregate status is checked against every applicable component's status
    # contract below; keep a union so a derived aggregate remains valid when
    # file-level evidence mixes native and derived producers.
    aggregate_statuses: dict[str, frozenset[str]] = {
        metric: frozenset() for metric in METRICS
    }
    for component in COVERAGE_COMPONENTS:
        component_statuses = _contract_component_metric_statuses(contract, component)
        for metric in METRICS:
            aggregate_statuses[metric] = (
                aggregate_statuses[metric] | component_statuses[metric]
            )
    for metric_name in METRICS:
        entries = measured_by_metric[metric_name]
        expected_summary = {
            "applicable_files": len(entries),
            "not_applicable_files": not_applicable[metric_name],
        }
        if summaries[metric_name] != expected_summary:
            errors.append(
                f"tier0.metric_summary.{metric_name} must equal {expected_summary!r}"
            )
        aggregate_metric = cast(dict[str, object], aggregate[metric_name])
        if not entries:
            if aggregate_metric["status"] != "unsupported":
                errors.append(
                    f"tier0.coverage.{metric_name} must be N/A when no files are applicable"
                )
            elif "unsupported" not in aggregate_statuses[metric_name]:
                errors.append(
                    f"tier0.coverage.{metric_name} is N/A but the metric contract "
                    "does not declare unsupported evidence"
                )
            elif (
                not isinstance(aggregate_metric.get("reason_code"), str)
                or not cast(str, aggregate_metric["reason_code"]).strip()
            ):
                errors.append(
                    f"tier0.coverage.{metric_name} unsupported metric must include "
                    "a reason_code for N/A"
                )
            continue
        if legacy_missing[metric_name]:
            errors.extend(
                validate_metric_with_exact_missing(
                    aggregate_metric,
                    expected_missing=legacy_missing[metric_name],
                    field=f"tier0.coverage.{metric_name}",
                    allowed_statuses=aggregate_statuses[metric_name],
                )
            )
        else:
            errors.extend(
                _validate_metric_for_floor(
                    aggregate_metric,
                    floor=100,
                    field=f"tier0.coverage.{metric_name}",
                    allowed_statuses=aggregate_statuses[metric_name],
                )
            )
        covered = sum(cast(int, entry["covered"]) for entry in entries)
        total = sum(cast(int, entry["total"]) for entry in entries)
        expected_percent = _expected_metric_percent(covered, total)
        expected_status = (
            "derived"
            if any(entry["status"] == "derived" for entry in entries)
            else "native"
        )
        if (
            aggregate_metric["status"] != expected_status
            or aggregate_metric["covered"] != covered
            or aggregate_metric["total"] != total
            or aggregate_metric["percent"] != expected_percent
        ):
            errors.append(
                f"tier0.coverage.{metric_name} does not equal the applicable-file aggregate"
            )
    return errors


def _validate_provenance(
    provenance: dict[str, object],
    expected_provenance: dict[str, str] | None,
) -> list[str]:
    errors: list[str] = []
    mode = provenance["mode"]
    workflow_fields = (
        "workflow_run_id",
        "workflow_run_attempt",
        "workflow_event",
        "workflow_repository",
        "workflow_ref",
        "workflow_job",
    )
    if mode == "local":
        for field in workflow_fields:
            if provenance[field] != "local":
                errors.append(f"provenance.{field} must equal 'local' in local mode")
    else:
        if not str(provenance["workflow_run_id"]).isdigit():
            errors.append(
                "provenance.workflow_run_id must be numeric in github-actions mode"
            )
        if not str(provenance["workflow_run_attempt"]).isdigit():
            errors.append(
                "provenance.workflow_run_attempt must be numeric in github-actions mode"
            )
        for field in workflow_fields[2:]:
            if provenance[field] == "local":
                errors.append(
                    f"provenance.{field} must identify the current workflow run"
                )
    if expected_provenance is not None:
        for field, expected in expected_provenance.items():
            if provenance.get(field) != expected:
                errors.append(
                    f"provenance.{field} mismatch: expected {expected!r}, "
                    f"got {provenance.get(field)!r}"
                )
    return errors


def _validate_manifest_identity(
    manifest: Mapping[str, object],
    *,
    current_head: str,
    expected_source_head_sha: str | None,
    expected_tested_commit_sha: str | None,
    expected_base_sha: str | None,
    expected_base_ref: str | None,
) -> list[str]:
    """Validate the v3 source/test/base identity carried by a manifest.

    ``commit_sha`` remains a deliberately boring compatibility alias for the
    commit that was actually tested.  It is never treated as the PR source
    head: on ``pull_request`` runs that value is supplied separately by
    ``source_head_sha`` and the checkout is represented by
    ``tested_commit_sha``.
    """

    errors: list[str] = []
    fields = ("source_head_sha", "tested_commit_sha", "base_sha")
    values: dict[str, str] = {}
    for field in fields:
        value = manifest.get(field)
        if not isinstance(value, str) or SHA_PATTERN.fullmatch(value) is None:
            errors.append(f"{field} must be a lowercase 40-character Git SHA")
        else:
            values[field] = value
    base_ref = manifest.get("base_ref")
    if not isinstance(base_ref, str) or not base_ref.strip():
        errors.append("base_ref must be a non-empty workflow ref")
    elif any(character in base_ref for character in "\x00\r\n"):
        errors.append("base_ref contains forbidden control characters")

    commit_sha = manifest.get("commit_sha")
    tested_sha = values.get("tested_commit_sha")
    if (
        isinstance(commit_sha, str)
        and tested_sha is not None
        and commit_sha != tested_sha
    ):
        errors.append("commit_sha must equal tested_commit_sha")
    if tested_sha is not None and tested_sha != current_head:
        errors.append(
            f"tested_commit_sha must equal current repository HEAD {current_head}, "
            f"got {tested_sha}"
        )

    expected_values = {
        "source_head_sha": expected_source_head_sha,
        "tested_commit_sha": expected_tested_commit_sha,
        "base_sha": expected_base_sha,
        "base_ref": expected_base_ref,
    }
    for field, expected in expected_values.items():
        if expected is not None and manifest.get(field) != expected:
            errors.append(
                f"{field} mismatch: expected {expected!r}, got {manifest.get(field)!r}"
            )

    provenance = manifest.get("provenance")
    event = (
        provenance.get("workflow_event") if isinstance(provenance, Mapping) else None
    )
    mode = provenance.get("mode") if isinstance(provenance, Mapping) else None
    if mode == "local":
        if values.get("source_head_sha") != current_head:
            errors.append("local source_head_sha must equal current repository HEAD")
        if values.get("base_sha") != current_head:
            errors.append("local base_sha must equal current repository HEAD")
        if base_ref != "local":
            errors.append("local base_ref must equal 'local'")
    elif mode == "github-actions":
        if event == "pull_request":
            if base_ref in {None, "local"}:
                errors.append("pull_request base_ref must identify the target branch")
        elif tested_sha is not None and values.get("source_head_sha") != tested_sha:
            errors.append(
                "non-pull_request source_head_sha must equal tested_commit_sha"
            )
        if base_ref == "local":
            errors.append("github-actions base_ref must not be 'local'")
    return errors


def _validate_tool_versions(manifest: dict[str, object]) -> list[str]:
    reports = cast(list[object], manifest["reports"])
    required_tools = {"quality-normalizer"}
    for report_value in reports:
        report = cast(dict[str, object], report_value)
        report_format = cast(str, report["format"])
        if report["component"] == "node-actions":
            required_tools.update(NODE_ACTION_TOOLS)
        else:
            required_tools.update(REPORT_FORMAT_TO_TOOLS[report_format])
    tool_versions = cast(dict[str, object], manifest["tool_versions"])
    actual_tools = set(tool_versions)
    errors: list[str] = []
    missing = required_tools - actual_tools
    unexpected = actual_tools - required_tools
    if missing:
        errors.append(
            "tool_versions is missing required tools: " + ", ".join(sorted(missing))
        )
    if unexpected:
        errors.append(
            "tool_versions contains unexpected tools: " + ", ".join(sorted(unexpected))
        )
    for tool, version_value in tool_versions.items():
        if (
            not isinstance(version_value, str)
            or VERSION_PATTERN.fullmatch(version_value) is None
        ):
            errors.append(f"tool_versions.{tool} must be a concrete version-like value")
    if tool_versions.get("quality-normalizer") != NORMALIZER_VERSION:
        errors.append(
            f"tool_versions.quality-normalizer must equal {NORMALIZER_VERSION}"
        )
    return errors


def validate_manifest_evidence(
    manifest: object,
    *,
    contract: dict[str, object],
    manifest_path: Path,
    repository_root: Path,
    schema_path: Path,
    expected_commit_sha: str | None = None,
    expected_source_head_sha: str | None = None,
    expected_tested_commit_sha: str | None = None,
    expected_base_sha: str | None = None,
    expected_base_ref: str | None = None,
    expected_provenance: dict[str, str] | None = None,
) -> list[str]:
    """Validate a v3 manifest against current files, Git state, and provenance."""
    schema_errors = _schema_errors(manifest, schema_path)
    if schema_errors:
        return schema_errors
    manifest = cast(dict[str, object], manifest)
    errors: list[str] = []
    commit_sha = cast(str, manifest["commit_sha"])
    if SHA_PATTERN.fullmatch(commit_sha) is None:
        errors.append("commit_sha must be a lowercase 40-character Git SHA")
    current_head: str | None = None
    try:
        current_head = _git_head(repository_root)
    except ValueError as error:
        errors.append(str(error))
    else:
        if commit_sha != current_head:
            errors.append(
                f"commit_sha must equal current repository HEAD {current_head}, got {commit_sha}"
            )
    if expected_commit_sha is not None and commit_sha != expected_commit_sha:
        errors.append(
            f"commit_sha mismatch: expected workflow checkout {expected_commit_sha}, got {commit_sha}"
        )

    manifest_relative = cast(str, manifest["manifest_path"])
    if manifest_relative != contract["manifest_path"]:
        errors.append("manifest_path does not match the quality contract")
    try:
        actual_manifest_relative = (
            manifest_path.resolve(strict=False)
            .relative_to(repository_root.resolve(strict=True))
            .as_posix()
        )
    except (OSError, ValueError):
        errors.append("manifest file is outside the repository")
    else:
        if actual_manifest_relative != manifest_relative:
            errors.append(
                f"manifest file path mismatch: expected {manifest_relative}, "
                f"got {actual_manifest_relative}"
            )

    if manifest["source_roots"] != contract["source_roots"]:
        errors.append("source_roots do not match the quality contract")
    if manifest["coverage_scope"] != contract["coverage_scope"]:
        errors.append("coverage_scope does not match the quality contract")
    validation = cast(dict[str, object], manifest["validation"])
    if validation["valid"] is not True:
        errors.append("validation.valid must be true")
    if validation["errors"]:
        errors.append("validation.errors must be empty")
    if manifest["missing_reports"]:
        errors.append("missing_reports must be empty")
    generation = cast(dict[str, object], manifest["generation"])
    if generation["command"] != "scripts/quality/normalize_coverage_reports.py":
        errors.append(
            "generation.command must equal scripts/quality/normalize_coverage_reports.py"
        )
    if generation["normalizer_version"] != NORMALIZER_VERSION:
        errors.append(f"generation.normalizer_version must equal {NORMALIZER_VERSION}")
    provenance = cast(dict[str, object], manifest["provenance"])
    errors.extend(_validate_provenance(provenance, expected_provenance))
    if current_head is not None:
        errors.extend(
            _validate_manifest_identity(
                manifest,
                current_head=current_head,
                expected_source_head_sha=expected_source_head_sha,
                expected_tested_commit_sha=(
                    expected_tested_commit_sha or expected_commit_sha
                ),
                expected_base_sha=expected_base_sha,
                expected_base_ref=expected_base_ref,
            )
        )
    errors.extend(_validate_tool_versions(manifest))
    errors.extend(_validate_reports(manifest, contract, repository_root))
    source_binding_errors, legacy_records = _effective_legacy_migration_records(
        contract, repository_root
    )
    errors.extend(source_binding_errors)
    errors.extend(_validate_components_manifest(manifest, contract, legacy_records))
    errors.extend(
        _validate_tier0_manifest(
            manifest, contract, repository_root, legacy_records=legacy_records
        )
    )
    return sorted(set(errors))


def main(argv: Sequence[str] | None = None) -> int:
    """Validate the requested contract and return its process exit status."""
    try:
        arguments = _parse_arguments(argv)
    except _ArgumentParsingError as error:
        _print_error(str(error))
        return 2
    except SystemExit as error:
        return error.code if isinstance(error.code, int) else 2

    contract_path = (
        arguments.contract or REPOSITORY_ROOT / "quality" / "quality-contract.json"
    )
    try:
        contract_text = contract_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        _print_error(f"unable to read contract: {error}")
        return 2

    try:
        _reject_excessive_json_nesting(contract_text)
        contract = json.loads(
            contract_text,
            object_pairs_hook=_duplicate_key_object,
            parse_constant=_reject_json_constant,
        )
    except _DuplicateKeyError as error:
        _print_error(str(error))
        return 2
    except RecursionError:
        _print_error("invalid JSON: nesting exceeds supported depth")
        return 2
    except (json.JSONDecodeError, ValueError) as error:
        _print_error(f"invalid JSON: {error}")
        return 2

    if not isinstance(contract, dict):
        _print_error("contract root must be a JSON object")
        return 1

    errors = validate_contract(contract, today=date.today())
    if errors:
        for violation in errors:
            _print_error(violation)
        return 1

    try:
        mutation_registry_text = arguments.mutation_registry.read_text(encoding="utf-8")
        _reject_excessive_json_nesting(mutation_registry_text)
        # The shared strict loader: duplicate keys, non-integer numbers and
        # integers outside the range both validators share are invalid.
        mutation_registry = _mutation_equivalents().parse_registry_text(
            mutation_registry_text
        )
    except RecursionError:
        _print_error("invalid mutation registry: nesting exceeds supported depth")
        return 1
    except (OSError, UnicodeDecodeError) as error:
        _print_error(f"unable to read mutation registry: {error}")
        return 2
    except ValueError as error:
        _print_error(str(error))
        return 1

    # The registry is validated on the UTC day, like every other gate (ADR-061).
    registry_errors = _validate_mutation_registry(
        mutation_registry,
        today=datetime.now(UTC).date(),
    )
    if registry_errors:
        for violation in registry_errors:
            _print_error(violation)
        return 1

    if arguments.manifest is not None:
        try:
            manifest_text = arguments.manifest.read_text(encoding="utf-8")
            _reject_excessive_json_nesting(manifest_text)
            manifest = json.loads(
                manifest_text,
                object_pairs_hook=_duplicate_key_object,
                parse_constant=_reject_json_constant,
            )
        except _DuplicateKeyError as error:
            _print_error(f"invalid coverage manifest: {error}")
            return 1
        except RecursionError:
            _print_error("invalid coverage manifest: nesting exceeds supported depth")
            return 1
        except (OSError, UnicodeDecodeError) as error:
            _print_error(f"unable to read coverage manifest: {error}")
            return 2
        except (json.JSONDecodeError, ValueError) as error:
            _print_error(f"invalid coverage manifest: {error}")
            return 1

        expected_provenance = {
            field.removeprefix("expected_"): value
            for field, value in vars(arguments).items()
            if field.startswith("expected_workflow_") and value is not None
        }
        artifact_root = arguments.artifact_root or REPOSITORY_ROOT
        schema_path = (
            arguments.schema
            or REPOSITORY_ROOT / "quality" / "coverage-manifest.schema.json"
        )
        manifest_errors = validate_manifest_evidence(
            manifest,
            contract=contract,
            manifest_path=arguments.manifest,
            repository_root=artifact_root,
            schema_path=schema_path,
            expected_commit_sha=arguments.expected_commit_sha,
            expected_source_head_sha=arguments.expected_source_head_sha,
            expected_tested_commit_sha=arguments.expected_tested_commit_sha,
            expected_base_sha=arguments.expected_base_sha,
            expected_base_ref=arguments.expected_base_ref,
            expected_provenance=expected_provenance or None,
        )
        if manifest_errors:
            for violation in manifest_errors:
                _print_error(violation)
            return 1

    print("Quality contract is valid.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
