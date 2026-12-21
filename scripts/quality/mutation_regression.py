#!/usr/bin/env python3
"""Nightly mutation-score records and the ADR-047 regression check (stage Q2).

A *record* is the machine-readable score of one complete nightly mutation run
(Stryker for the frontend, mutmut for the backend).  It carries exact integer
counters per source file and the derived scopes ``total``, ``component:<name>``
and ``tier0``.  ``compare_records`` fails when a scope's score falls by more
than one percentage point against the *last passing complete* record: the newest
earlier complete record that passed this same check when the nights before it are
replayed oldest first.

Fail-closed rules enforced here:

* A run with a missing, unverifiable or non-terminal shard, or any status that
  cannot count as terminal, produces an *incomplete* record.  An incomplete
  record carries no scores, never passes the check and is never a baseline.
* A complete night that regressed never becomes the baseline. The next night is
  compared with the last night that passed, so a drop cannot be accepted by
  repeating it.
* A scope that has mutants in the baseline but none now fails as ``scope-lost``;
  an empty universe never scores 100 %.
* Scores are exact fractions of the viable denominator of their own run, so a
  changing mutant universe cannot distort the comparison.  Scores of the files
  whose mutant set is byte-identical in both runs are compared as well, so new
  well-tested code cannot dilute weaker tests elsewhere.

Counters: ``killed`` is the numerator.  ``viable`` is ``killed + survived +
timeout + no_coverage + runtime_error``.  ``compile_error`` and ``ignored``
mutants are outside the denominator and reported separately.

Registered equivalent mutants (ADR-061, ``quality/mutation-exclusions.json``) are
never counted as survivors: a surviving or untested mutant that an unexpired,
fingerprint-matching record names is tallied as ``ignored``, outside the viable
denominator, exactly as the frontend inventory and the backend merge leave it out
of their scores.  Matching is as strict as in those gates: an expired or
fingerprint-mismatched record, a record naming a mutant that now timed out or
was killed, and a record that matches nothing make the record *incomplete*.  The
registry and the sources are read from the checkout of the commit the run was
built from (``--registry``, ``--source-root``), not from the checkout that runs
this script.
"""

from __future__ import annotations

import argparse
import fnmatch
import functools
import hashlib
import json
import re
import sys
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from fractions import Fraction
from pathlib import Path, PurePosixPath
from typing import Any

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.check_mutation_score import MutationSummary, _parse_cicd_stats
from scripts.merge_mutmut_cicd_stats import merge_stats
from scripts.quality import mutation_equivalents as equivalents

SCHEMA_VERSION = 1
TOOLS = ("stryker", "mutmut")
DEFAULT_MAX_DROP_PP = Fraction(1)
MAX_REPORT_BYTES = 512 * 1024 * 1024
MAX_RECORD_BYTES = 64 * 1024 * 1024
COUNT_FIELDS = (
    "killed",
    "survived",
    "timeout",
    "no_coverage",
    "runtime_error",
    "compile_error",
    "ignored",
)
_VIABLE_FIELDS = COUNT_FIELDS[:5]
_STRYKER_STATUS_FIELDS = {
    "Killed": "killed",
    "Survived": "survived",
    "Timeout": "timeout",
    "NoCoverage": "no_coverage",
    "RuntimeError": "runtime_error",
    "CompileError": "compile_error",
    "Ignored": "ignored",
}
_MUTMUT_STATUS_FIELDS = {
    "killed": "killed",
    "caught by type check": "killed",
    "survived": "survived",
}
_UNMAPPED = "unmapped"
_SHA1 = re.compile(r"[0-9a-f]{40}$")
_SHA256 = re.compile(r"[0-9a-f]{64}$")
_DECIMAL = re.compile(r"[1-9][0-9]*$")
_TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
_SHARD_ID = re.compile(r"shard-(\d{3})$")
_MAX_REASONS = 20
_MAX_REASON_CHARS = 300


class RecordError(ValueError):
    """A record, report or argument is malformed or fails an integrity check."""


Counts = dict[str, int]


def _zero() -> Counts:
    return dict.fromkeys(COUNT_FIELDS, 0)


def viable_of(counts: Mapping[str, int]) -> int:
    return sum(counts[name] for name in _VIABLE_FIELDS)


def score_of(counts: Mapping[str, int]) -> Fraction | None:
    viable = viable_of(counts)
    return Fraction(counts["killed"], viable) if viable else None


def format_percent(value: Fraction | None) -> str:
    return "—" if value is None else f"{float(value * 100):.2f}%"


def _canonical(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")


def _sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def _digest_keys(keys: Iterable[str]) -> str:
    return _sha256("\n".join(sorted(keys)).encode("utf-8"))


def _reject_constant(value: str) -> None:
    raise RecordError(f"non-finite JSON constant {value}")


def _object_no_duplicates(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise RecordError("duplicate JSON key")
        result[key] = value
    return result


def parse_json_object(raw: bytes, *, limit: int, what: str) -> dict[str, Any]:
    """Parse one JSON object, rejecting duplicate keys and non-finite numbers."""

    if not 0 < len(raw) <= limit:
        raise RecordError(f"{what} size is invalid")
    try:
        parsed = json.loads(
            raw.decode("utf-8"),
            parse_constant=_reject_constant,
            object_pairs_hook=_object_no_duplicates,
        )
    except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as error:
        raise RecordError(f"{what} is not valid JSON") from error
    if not isinstance(parsed, dict):
        raise RecordError(f"{what} must be a JSON object")
    return parsed


def _is_count(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


# ---------------------------------------------------------------------------
# Scope classification
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Classifier:
    """Maps a repository path to its quality-contract component and Tier 0 flag."""

    component_roots: tuple[tuple[str, str], ...]
    tier0_rules: tuple[str, ...]

    def classify(self, repo_path: str) -> tuple[str, bool]:
        normalized = repo_path.replace("\\", "/")
        component = _UNMAPPED
        for root, name in self.component_roots:
            if normalized == root or normalized.startswith(f"{root}/"):
                component = name
                break
        tier0 = any(
            fnmatch.fnmatchcase(normalized, rule)
            or PurePosixPath(normalized).match(rule)
            for rule in self.tier0_rules
        )
        return component, tier0


def load_classifier(repository_root: Path) -> Classifier:
    """Read component roots and Tier 0 rules from the quality policy files."""

    quality = repository_root / "quality"
    try:
        contract = json.loads(
            (quality / "quality-contract.json").read_text(encoding="utf-8")
        )
        mapping = json.loads(
            (quality / "ownership-mapping.json").read_text(encoding="utf-8")
        )
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RecordError(f"cannot read the quality policy files: {error}") from error
    roots = contract.get("source_roots") if isinstance(contract, dict) else None
    rules = mapping.get("tier0_rules") if isinstance(mapping, dict) else None
    if (
        not isinstance(roots, dict)
        or not roots
        or any(
            not isinstance(name, str)
            or not isinstance(values, list)
            or not values
            or any(not isinstance(value, str) or not value for value in values)
            for name, values in roots.items()
        )
    ):
        raise RecordError("quality-contract source_roots must map names to root lists")
    if (
        not isinstance(rules, list)
        or not rules
        or any(not isinstance(rule, str) or not rule.strip() for rule in rules)
    ):
        raise RecordError("ownership-mapping tier0_rules must be a non-empty list")
    pairs = sorted(
        ((root.strip("/"), name) for name, values in roots.items() for root in values),
        key=lambda pair: (-len(pair[0]), pair[0]),
    )
    return Classifier(
        component_roots=tuple(pairs),
        tier0_rules=tuple(sorted({rule.strip().replace("\\", "/") for rule in rules})),
    )


# ---------------------------------------------------------------------------
# Record construction
# ---------------------------------------------------------------------------


@dataclass
class _FileTally:
    counts: Counts = field(default_factory=_zero)
    keys: list[str] = field(default_factory=list)


def _scope_names(component: str, tier0: bool) -> list[str]:
    names = ["total", f"component:{component}"]
    if tier0:
        names.append("tier0")
    return names


def _scopes_from_files(files: Mapping[str, Mapping[str, Any]]) -> dict[str, Any]:
    totals: dict[str, Counts] = {}
    members: dict[str, list[str]] = {}
    for path, entry in files.items():
        for name in _scope_names(entry["component"], entry["tier0"]):
            counts = totals.setdefault(name, _zero())
            for key in COUNT_FIELDS:
                counts[key] += entry["counts"][key]
            members.setdefault(name, []).append(f"{path}\t{entry['universe_sha256']}")
    return {
        name: {"counts": totals[name], "universe_sha256": _digest_keys(members[name])}
        for name in sorted(totals)
    }


def _finish_record(
    *,
    tool: str,
    generated_at: str,
    run: dict[str, Any],
    reasons: Sequence[str],
    files: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    trimmed = [reason[:_MAX_REASON_CHARS] for reason in reasons[:_MAX_REASONS]]
    if len(reasons) > _MAX_REASONS:
        trimmed.append(f"{len(reasons) - _MAX_REASONS} further reasons omitted")
    complete = not reasons
    record: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "tool": tool,
        "generated_at": generated_at,
        "run": run,
        "complete": complete,
        "incomplete_reasons": trimmed,
        "files": files if complete else {},
        "scopes": _scopes_from_files(files) if complete else {},
    }
    record["record_sha256"] = _sha256(_canonical(record))
    return record


def _file_entries(
    tallies: Mapping[str, _FileTally], classifier: Classifier, prefix: str
) -> dict[str, dict[str, Any]]:
    entries: dict[str, dict[str, Any]] = {}
    for path in sorted(tallies):
        tally = tallies[path]
        if not tally.keys:
            continue
        component, tier0 = classifier.classify(f"{prefix}{path}")
        entries[path] = {
            "component": component,
            "tier0": tier0,
            "counts": tally.counts,
            "universe_sha256": _digest_keys(tally.keys),
        }
    return entries


def _validated_run_identity(
    workflow_run_id: str, run_attempt: int, source_sha: str | None
) -> None:
    if _DECIMAL.fullmatch(workflow_run_id) is None:
        raise RecordError("workflow run id must be a positive decimal")
    if not _is_count(run_attempt) or run_attempt < 1:
        raise RecordError("run attempt must be a positive integer")
    if source_sha is not None and _SHA1.fullmatch(source_sha) is None:
        raise RecordError("source sha must be a 40-character lowercase hex digest")


_LEGACY_EMPTY_REGISTRY: dict[str, Any] = {"version": 1, "exclusions": []}


def load_record_registry(path: Path) -> dict[str, Any]:
    """Read the equivalent registry of the commit a run was built from (ADR-061).

    A commit from before the per-mutant registry carries the empty register of
    version 1.  It names no mutant, so it excuses nothing and reads as an empty
    version 2 registry; every other content is validated where it is used.
    """

    try:
        registry = equivalents.load_registry(path)
    except equivalents.RegistryError as error:
        raise RecordError(str(error)) from error
    if registry == _LEGACY_EMPTY_REGISTRY:
        return {"version": equivalents.SCHEMA_VERSION, equivalents.RECORDS_KEY: []}
    return registry


def _record_day(generated_at: str) -> date:
    """The validation day of a record: the UTC date of its timestamp."""

    try:
        return date.fromisoformat(generated_at[:10])
    except ValueError as error:
        raise RecordError("generated_at must start with an ISO date") from error


def _registry_reasons(error: equivalents.RegistryError) -> list[str]:
    return [f"equivalent registry: {line}" for line in str(error).splitlines()]


def _stryker_mutant_key(path: str, mutant: Mapping[str, Any]) -> str:
    location = mutant.get("location")
    if (
        not isinstance(mutant.get("mutatorName"), str)
        or not isinstance(mutant.get("replacement"), str)
        or not isinstance(location, dict)
    ):
        raise RecordError(f"mutant metadata is malformed in {path}")
    points: list[object] = []
    for edge in ("start", "end"):
        point = location.get(edge)
        if (
            not isinstance(point, dict)
            or not _is_count(point.get("line"))
            or not _is_count(point.get("column"))
        ):
            raise RecordError(f"mutant location is malformed in {path}")
        points.extend((point["line"], point["column"]))
    return json.dumps(
        [path, mutant["mutatorName"], mutant["replacement"], *points],
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _read_regular(path: Path, limit: int) -> bytes:
    try:
        if path.is_symlink() or not path.is_file():
            raise RecordError(f"{path.name} is not a regular file")
        if path.stat().st_size > limit:
            raise RecordError(f"{path.name} exceeds the size bound")
        return path.read_bytes()
    except OSError as error:
        raise RecordError(f"{path.name} cannot be read: {error}") from error


@dataclass(frozen=True)
class _StrykerShard:
    index: int
    attempt: int
    evidence: dict[str, Any]
    report: dict[str, Any]


def _load_stryker_shard(
    evidence_path: Path, workflow_run_id: str, expected_shards: int
) -> _StrykerShard:
    evidence = parse_json_object(
        _read_regular(evidence_path, MAX_RECORD_BYTES),
        limit=MAX_RECORD_BYTES,
        what="shard evidence",
    )
    shard_id = evidence.get("shardId")
    match = _SHARD_ID.fullmatch(shard_id) if isinstance(shard_id, str) else None
    attempt_text = evidence.get("workflowRunAttempt")
    if (
        evidence.get("schemaVersion") != "1.0"
        or match is None
        or evidence.get("shardIndex") != int(match.group(1))
        or evidence.get("shardCount") != expected_shards
        or evidence.get("workflowRunId") != workflow_run_id
        or not isinstance(attempt_text, str)
        or _DECIMAL.fullmatch(attempt_text) is None
        or not _is_count(evidence.get("mutantCount"))
        or not isinstance(evidence.get("preflightDigest"), str)
        or _SHA256.fullmatch(evidence["preflightDigest"]) is None
        or not isinstance(evidence.get("sourceHeadSha"), str)
        or _SHA1.fullmatch(evidence["sourceHeadSha"]) is None
        or not isinstance(evidence.get("reportSha256"), str)
    ):
        raise RecordError("shard evidence identity does not match this run")
    report_bytes = _read_regular(
        evidence_path.parent / "mutation.json", MAX_REPORT_BYTES
    )
    if _sha256(report_bytes) != evidence["reportSha256"]:
        raise RecordError("shard report hash does not match its evidence")
    report = parse_json_object(
        report_bytes, limit=MAX_REPORT_BYTES, what="shard report"
    )
    if not isinstance(report.get("files"), dict):
        raise RecordError("shard report has no file table")
    return _StrykerShard(int(match.group(1)), int(attempt_text), evidence, report)


def _zero_based(point: Mapping[str, int]) -> dict[str, int]:
    """A Stryker report point (one-based) in the zero-based inventory coordinates."""

    return {"line": point["line"] - 1, "column": point["column"] - 1}


def _is_registered_equivalent(
    ledger: equivalents.FrontendLedger,
    *,
    label: str,
    path: str,
    mutant: Mapping[str, Any],
    status: str,
    read_source: Callable[[], str],
    reasons: list[str],
) -> bool:
    """Whether the registry accepts this mutant; a failure is an incomplete reason."""

    location = mutant["location"]
    try:
        return ledger.accept(
            label=label,
            path=path,
            mutator=mutant["mutatorName"],
            replacement=mutant["replacement"],
            start=_zero_based(location["start"]),
            end=_zero_based(location["end"]),
            status=status,
            source=read_source,
        )
    except equivalents.RegistryError as error:
        reasons.append(f"equivalent registry: {error}")
        return False


def _tally_stryker_shard(
    shard: _StrykerShard,
    tallies: dict[str, _FileTally],
    seen_keys: set[str],
    reasons: list[str],
    *,
    ledger: equivalents.FrontendLedger | None = None,
    source_root: Path | None = None,
    path_prefix: str = "frontend/",
) -> None:
    label = f"shard-{shard.index:03d}"
    mutants_seen = 0
    for path, file_report in shard.report["files"].items():
        mutants = file_report.get("mutants") if isinstance(file_report, dict) else None
        if not isinstance(path, str) or not isinstance(mutants, list):
            raise RecordError(f"{label} report has a malformed file entry")
        tally = tallies.setdefault(path, _FileTally())
        repository_path = f"{path_prefix}{path}"
        for mutant in mutants:
            if not isinstance(mutant, dict):
                raise RecordError(f"{label} report has a malformed mutant")
            key = _stryker_mutant_key(path, mutant)
            status = mutant.get("status")
            counter = (
                _STRYKER_STATUS_FIELDS.get(status) if isinstance(status, str) else None
            )
            if counter is None:
                reasons.append(f"{label}: mutant status {status!r} is not terminal")
                continue
            if ledger is not None and _is_registered_equivalent(
                ledger,
                label=f"{label}:{mutant.get('id')}",
                path=repository_path,
                mutant=mutant,
                status=status,
                read_source=functools.partial(
                    equivalents.read_source_text,
                    (source_root or Path()) / repository_path,
                ),
                reasons=reasons,
            ):
                counter = "ignored"
            if key in seen_keys:
                reasons.append(f"{label}: mutant {key} is assigned to two shards")
                continue
            seen_keys.add(key)
            tally.counts[counter] += 1
            tally.keys.append(key)
            mutants_seen += 1
    if mutants_seen != shard.evidence["mutantCount"]:
        reasons.append(
            f"{label}: report holds {mutants_seen} terminal mutants, "
            f"evidence declares {shard.evidence['mutantCount']}"
        )


def build_stryker_record(
    root: Path,
    *,
    expected_shards: int,
    workflow_run_id: str,
    run_attempt: int,
    source_sha: str | None,
    classifier: Classifier,
    generated_at: str,
    path_prefix: str = "frontend/",
    registry: Mapping[str, Any] | None = None,
    source_root: Path | None = None,
) -> dict[str, Any]:
    """Build a record from the per-shard Stryker evidence of one workflow run.

    With a ``registry`` (ADR-061) every frontend record must match a surviving or
    untested mutant of the run exactly, read against the sources under
    ``source_root``; matched mutants are tallied as ``ignored``.
    """

    _validated_run_identity(workflow_run_id, run_attempt, source_sha)
    if not _is_count(expected_shards) or expected_shards < 1:
        raise RecordError("expected shard count must be a positive integer")
    reasons: list[str] = []
    best: dict[int, _StrykerShard] = {}
    for evidence_path in sorted(root.rglob("SHARD_EVIDENCE.json")):
        try:
            shard = _load_stryker_shard(evidence_path, workflow_run_id, expected_shards)
        except RecordError as error:
            reasons.append(f"{evidence_path.parent.name}: {error}")
            continue
        if shard.attempt > run_attempt:
            reasons.append(f"shard-{shard.index:03d}: produced by a later attempt")
            continue
        held = best.get(shard.index)
        if held is not None and held.attempt == shard.attempt:
            reasons.append(
                f"shard-{shard.index:03d}: duplicate attempt {shard.attempt}"
            )
        elif held is None or held.attempt < shard.attempt:
            best[shard.index] = shard
    missing = [index for index in range(expected_shards) if index not in best]
    if missing:
        names = ", ".join(f"shard-{index:03d}" for index in missing)
        reasons.append(
            f"{len(best)}/{expected_shards} shards are present; missing {names}"
        )
    tallies: dict[str, _FileTally] = {}
    seen_keys: set[str] = set()
    ledger: equivalents.FrontendLedger | None = None
    if registry is not None:
        try:
            ledger = equivalents.FrontendLedger(
                registry, today=_record_day(generated_at)
            )
        except equivalents.RegistryError as error:
            reasons.extend(_registry_reasons(error))
    for shard in best.values():
        try:
            _tally_stryker_shard(
                shard,
                tallies,
                seen_keys,
                reasons,
                ledger=ledger,
                source_root=source_root,
                path_prefix=path_prefix,
            )
        except RecordError as error:
            reasons.append(str(error))
    if ledger is not None and not reasons:
        reasons.extend(
            f"equivalent registry: stale record {description}"
            for description in ledger.stale_records()
        )
    for field_name in ("preflightDigest", "sourceHeadSha", "revision"):
        values = {shard.evidence.get(field_name) for shard in best.values()}
        if len(values) > 1:
            reasons.append(f"shards disagree on {field_name}")
    if source_sha is not None and any(
        shard.evidence["sourceHeadSha"] != source_sha for shard in best.values()
    ):
        reasons.append("shard evidence was produced from a different source sha")
    files = _file_entries(tallies, classifier, path_prefix)
    run = {
        "workflow_run_id": workflow_run_id,
        "run_attempt": run_attempt,
        "source_sha": source_sha,
        "shard_count": expected_shards,
        "shards_present": sorted(best),
    }
    if not reasons and not files:
        reasons.append("the reports contain no mutants")
    return _finish_record(
        tool="stryker",
        generated_at=generated_at,
        run=run,
        reasons=reasons,
        files=files,
    )


def _mutmut_module_path(mutant_name: str) -> str:
    return mutant_name.rsplit(".", 1)[0].replace(".", "/") + ".py"


def build_mutmut_record(
    root: Path,
    *,
    expected_shards: int,
    workflow_run_id: str,
    run_attempt: int,
    source_sha: str | None,
    classifier: Classifier,
    generated_at: str,
    registry: Mapping[str, Any] | None = None,
    source_root: Path | None = None,
    mutmut_version: str | None = None,
) -> dict[str, Any]:
    """Build a record from the exact mutmut execution shards of one run.

    With a ``registry`` (ADR-061) every backend record must match a surviving or
    untested mutant of the complete run exactly, read against the sources under
    ``source_root`` and the mutmut version that produced the run; matched mutants
    are tallied as ``ignored``.
    """

    _validated_run_identity(workflow_run_id, run_attempt, source_sha)
    run = {
        "workflow_run_id": workflow_run_id,
        "run_attempt": run_attempt,
        "source_sha": source_sha,
        "shard_count": expected_shards,
        "shards_present": [],
    }
    stats_paths = sorted(root.rglob("mutmut-cicd-stats.json"))
    today = _record_day(generated_at)
    try:
        totals = merge_stats(
            stats_paths,
            expected_shards=expected_shards,
            registry=registry,
            today=today,
            source_root=source_root,
            mutmut_version=mutmut_version,
        )
        summary: MutationSummary = _parse_cicd_stats(dict(totals))
    except equivalents.RegistryError as error:
        return _finish_record(
            tool="mutmut",
            generated_at=generated_at,
            run=run,
            reasons=_registry_reasons(error),
            files={},
        )
    except ValueError as error:
        return _finish_record(
            tool="mutmut",
            generated_at=generated_at,
            run=run,
            reasons=[f"exact shards are not a complete universe: {error}"],
            files={},
        )
    run["shards_present"] = list(range(1, expected_shards + 1))
    reasons: list[str] = []
    if summary.incomplete_statuses:
        statuses = ", ".join(
            f"{name}={count}" for name, count in summary.incomplete_statuses.items()
        )
        reasons.append(f"incomplete mutmut statuses: {statuses}")
    tallies: dict[str, _FileTally] = {}
    equivalent_names = frozenset(summary.equivalent_mutants or ())
    for stats_path in stats_paths:
        results_path = stats_path.parent / "mutmut-exact-evidence/selected-results.json"
        try:
            results = parse_json_object(
                _read_regular(results_path, MAX_REPORT_BYTES),
                limit=MAX_REPORT_BYTES,
                what="selected results",
            )
        except RecordError as error:
            reasons.append(f"{stats_path.parent.name}: {error}")
            continue
        for record in results["selected_results"]:
            counter = (
                "ignored"
                if record["mutant_name"] in equivalent_names
                else _MUTMUT_STATUS_FIELDS.get(record["status"])
            )
            if counter is None:
                continue
            tally = tallies.setdefault(
                _mutmut_module_path(record["mutant_name"]), _FileTally()
            )
            tally.counts[counter] += 1
            tally.keys.append(record["mutant_name"])
    tallied = {
        name: sum(t.counts[name] for t in tallies.values()) for name in COUNT_FIELDS
    }
    if (
        tallied["killed"] != summary.accepted_kills
        or tallied["survived"] != summary.unexplained_survivors
        or tallied["ignored"] != len(equivalent_names)
    ):
        reasons.append("per-module results disagree with the merged statistics")
    return _finish_record(
        tool="mutmut",
        generated_at=generated_at,
        run=run,
        reasons=reasons,
        files=_file_entries(tallies, classifier, ""),
    )


# ---------------------------------------------------------------------------
# Verification
# ---------------------------------------------------------------------------


_RECORD_KEYS = {
    "schema_version",
    "tool",
    "generated_at",
    "run",
    "complete",
    "incomplete_reasons",
    "files",
    "scopes",
    "record_sha256",
}
_RUN_KEYS = {
    "workflow_run_id",
    "run_attempt",
    "source_sha",
    "shard_count",
    "shards_present",
}
_FILE_KEYS = {"component", "tier0", "counts", "universe_sha256"}


def _verify_counts(counts: object, where: str) -> None:
    if (
        not isinstance(counts, dict)
        or set(counts) != set(COUNT_FIELDS)
        or any(not _is_count(value) for value in counts.values())
    ):
        raise RecordError(f"{where} counters are malformed")


def _verify_file_entry(path: object, entry: object) -> None:
    if (
        not isinstance(path, str)
        or not isinstance(entry, dict)
        or set(entry) != _FILE_KEYS
        or not isinstance(entry["component"], str)
        or not isinstance(entry["tier0"], bool)
        or not isinstance(entry["universe_sha256"], str)
        or _SHA256.fullmatch(entry["universe_sha256"]) is None
    ):
        raise RecordError(f"file entry {path!r} is malformed")
    _verify_counts(entry["counts"], f"file entry {path!r}")
    if sum(entry["counts"].values()) == 0:
        raise RecordError(f"file entry {path!r} has no mutants")


def verify_record(record: object) -> dict[str, Any]:
    """Return ``record`` after checking shape, derived scopes and its digest."""

    if not isinstance(record, dict) or set(record) != _RECORD_KEYS:
        raise RecordError("record has an unexpected shape")
    run = record["run"]
    if (
        record["schema_version"] != SCHEMA_VERSION
        or record["tool"] not in TOOLS
        or not isinstance(record["generated_at"], str)
        or _TIMESTAMP.fullmatch(record["generated_at"]) is None
        or not isinstance(run, dict)
        or set(run) != _RUN_KEYS
        or not isinstance(run["workflow_run_id"], str)
        or _DECIMAL.fullmatch(run["workflow_run_id"]) is None
        or not _is_count(run["run_attempt"])
        or run["run_attempt"] < 1
        or not (
            run["source_sha"] is None
            or (
                isinstance(run["source_sha"], str)
                and _SHA1.fullmatch(run["source_sha"]) is not None
            )
        )
        or not _is_count(run["shard_count"])
        or not isinstance(run["shards_present"], list)
        or any(not _is_count(index) for index in run["shards_present"])
    ):
        raise RecordError("record identity is malformed")
    reasons = record["incomplete_reasons"]
    if (
        not isinstance(record["complete"], bool)
        or not isinstance(reasons, list)
        or any(not isinstance(reason, str) for reason in reasons)
        or record["complete"] != (not reasons)
    ):
        raise RecordError("record completeness is inconsistent")
    files = record["files"]
    if not isinstance(files, dict) or not isinstance(record["scopes"], dict):
        raise RecordError("record tables are malformed")
    if record["complete"]:
        if not files:
            raise RecordError("a complete record needs at least one file")
        for path, entry in files.items():
            _verify_file_entry(path, entry)
        if record["scopes"] != _scopes_from_files(files):
            raise RecordError("record scopes do not match its file table")
    elif files or record["scopes"]:
        raise RecordError("an incomplete record must not carry scores")
    unsigned = {key: value for key, value in record.items() if key != "record_sha256"}
    if record["record_sha256"] != _sha256(_canonical(unsigned)):
        raise RecordError("record digest does not match its content")
    return record


def load_record(path: Path) -> dict[str, Any]:
    """Read and verify one record file."""

    raw = _read_regular(path, MAX_RECORD_BYTES)
    return verify_record(parse_json_object(raw, limit=MAX_RECORD_BYTES, what="record"))


def _recency(record: Mapping[str, Any]) -> tuple[int, int]:
    run = record["run"]
    return int(run["workflow_run_id"]), run["run_attempt"]


def select_baseline(
    candidates: Iterable[object],
    *,
    tool: str,
    current_run_id: str,
    max_drop_pp: Fraction = DEFAULT_MAX_DROP_PP,
) -> tuple[dict[str, Any] | None, list[str]]:
    """Pick the last passing complete record of an earlier run; explain every skip.

    The earlier complete records of the tool are replayed oldest first with the
    rule that judges the current run. The oldest one starts the chain; each later
    one is judged against the last record that passed, and a record that regressed
    is skipped. A regressed night therefore never becomes the norm that the next
    night is compared with. An incomplete record is never a baseline either.
    """

    eligible: list[dict[str, Any]] = []
    skipped: list[str] = []
    for index, candidate in enumerate(candidates):
        try:
            record = verify_record(candidate)
        except RecordError as error:
            skipped.append(f"candidate {index}: {error}")
            continue
        label = f"run {record['run']['workflow_run_id']}"
        if record["tool"] != tool:
            skipped.append(f"{label}: belongs to {record['tool']}")
        elif int(record["run"]["workflow_run_id"]) >= int(current_run_id):
            skipped.append(f"{label}: is not older than the current run")
        elif not record["complete"]:
            skipped.append(f"{label}: incomplete, never a baseline")
        else:
            eligible.append(record)
    chosen: dict[str, Any] | None = None
    for record in sorted(eligible, key=_recency):
        verdict = compare_records(record, chosen, max_drop_pp=max_drop_pp)
        if verdict.passed:
            chosen = record
        else:
            label = f"run {record['run']['workflow_run_id']}"
            skipped.append(f"{label}: regressed, never a baseline ({verdict.summary})")
    return chosen, skipped


# ---------------------------------------------------------------------------
# Comparison
# ---------------------------------------------------------------------------

_PASSING = frozenset({"ok", "new-scope", "no-baseline"})


@dataclass(frozen=True)
class ScopeVerdict:
    scope: str
    status: str
    baseline_score: Fraction | None
    current_score: Fraction | None
    drop_pp: Fraction | None
    unchanged_drop_pp: Fraction | None
    universe_changed: bool
    baseline_viable: int
    current_viable: int

    @property
    def passed(self) -> bool:
        return self.status in _PASSING

    def as_dict(self) -> dict[str, Any]:
        def pp(value: Fraction | None) -> float | None:
            return None if value is None else round(float(value), 4)

        return {
            "scope": self.scope,
            "status": self.status,
            "baseline_percent": pp(
                None if self.baseline_score is None else self.baseline_score * 100
            ),
            "current_percent": pp(
                None if self.current_score is None else self.current_score * 100
            ),
            "drop_pp": pp(self.drop_pp),
            "unchanged_files_drop_pp": pp(self.unchanged_drop_pp),
            "universe_changed": self.universe_changed,
            "baseline_viable": self.baseline_viable,
            "current_viable": self.current_viable,
        }


@dataclass(frozen=True)
class Verdict:
    passed: bool
    summary: str
    scopes: tuple[ScopeVerdict, ...]
    max_drop_pp: Fraction

    def as_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "summary": self.summary,
            "max_drop_pp": float(self.max_drop_pp),
            "scopes": [scope.as_dict() for scope in self.scopes],
        }


def _scope_counts(record: Mapping[str, Any], scope: str) -> Counts | None:
    entry = record["scopes"].get(scope)
    return None if entry is None else entry["counts"]


def _unchanged_counts(
    current: Mapping[str, Any], baseline: Mapping[str, Any], scope: str
) -> tuple[Counts, Counts]:
    """Sum the counters of the scope's files whose mutant set is identical."""

    current_sum, baseline_sum = _zero(), _zero()
    for path, entry in current["files"].items():
        other = baseline["files"].get(path)
        if (
            other is None
            or other["universe_sha256"] != entry["universe_sha256"]
            or other["component"] != entry["component"]
            or other["tier0"] != entry["tier0"]
            or scope not in _scope_names(entry["component"], entry["tier0"])
        ):
            continue
        for key in COUNT_FIELDS:
            current_sum[key] += entry["counts"][key]
            baseline_sum[key] += other["counts"][key]
    return current_sum, baseline_sum


def _drop(before: Fraction | None, after: Fraction | None) -> Fraction | None:
    if before is None or after is None:
        return None
    return (before - after) * 100


def _judge_scope(
    scope: str,
    current: Mapping[str, Any],
    baseline: Mapping[str, Any],
    max_drop_pp: Fraction,
) -> ScopeVerdict:
    now = _scope_counts(current, scope)
    before = _scope_counts(baseline, scope)
    now_score = None if now is None else score_of(now)
    before_score = None if before is None else score_of(before)
    changed = current["scopes"].get(scope, {}).get("universe_sha256") != baseline[
        "scopes"
    ].get(scope, {}).get("universe_sha256")
    unchanged_now, unchanged_before = _unchanged_counts(current, baseline, scope)
    unchanged_drop = _drop(score_of(unchanged_before), score_of(unchanged_now))
    drop = _drop(before_score, now_score)

    def verdict(status: str) -> ScopeVerdict:
        return ScopeVerdict(
            scope=scope,
            status=status,
            baseline_score=before_score,
            current_score=now_score,
            drop_pp=drop,
            unchanged_drop_pp=unchanged_drop,
            universe_changed=changed,
            baseline_viable=0 if before is None else viable_of(before),
            current_viable=0 if now is None else viable_of(now),
        )

    if before_score is None:
        return verdict("new-scope" if before is None else "no-baseline")
    if now_score is None:
        return verdict("scope-lost")
    if drop is not None and drop > max_drop_pp:
        return verdict("regression")
    if unchanged_drop is not None and unchanged_drop > max_drop_pp:
        return verdict("regression-unchanged-files")
    return verdict("ok")


def compare_records(
    current: Mapping[str, Any],
    baseline: Mapping[str, Any] | None,
    *,
    max_drop_pp: Fraction = DEFAULT_MAX_DROP_PP,
) -> Verdict:
    """Apply the ADR-047 decision 3 rule to a verified current record."""

    if max_drop_pp < 0:
        raise RecordError("the allowed drop must not be negative")
    verify_record(current)
    if not current["complete"]:
        reasons = "; ".join(current["incomplete_reasons"])
        return Verdict(False, f"current run is incomplete: {reasons}", (), max_drop_pp)
    if baseline is None:
        return Verdict(
            True,
            "no previous complete run; this run becomes the baseline",
            (),
            max_drop_pp,
        )
    verify_record(baseline)
    if not baseline["complete"]:
        raise RecordError("an incomplete record cannot be a baseline")
    if baseline["tool"] != current["tool"]:
        raise RecordError("baseline and current records belong to different tools")
    names = sorted(set(current["scopes"]) | set(baseline["scopes"]))
    verdicts = tuple(
        _judge_scope(name, current, baseline, max_drop_pp) for name in names
    )
    failing = [item.scope for item in verdicts if not item.passed]
    if failing:
        summary = f"{len(failing)} scope(s) regressed: {', '.join(failing)}"
    else:
        summary = f"no scope fell by more than {float(max_drop_pp):g} pp"
    return Verdict(not failing, summary, verdicts, max_drop_pp)


# ---------------------------------------------------------------------------
# Reporting
# ---------------------------------------------------------------------------


def render_markdown(verdict: Verdict, current: Mapping[str, Any]) -> str:
    """Return a short job-summary table for one comparison."""

    run = current["run"]
    lines = [
        f"### Mutation regression check ({current['tool']}, run {run['workflow_run_id']})",
        "",
        f"**{'PASS' if verdict.passed else 'FAIL'}** — {verdict.summary}",
    ]
    if verdict.scopes:
        lines += [
            "",
            "| Scope | Baseline | Current | Drop (pp) | Unchanged files (pp) | Set changed | Status |",
            "| --- | ---: | ---: | ---: | ---: | :---: | --- |",
        ]
        for item in verdict.scopes:
            row = item.as_dict()
            lines.append(
                f"| `{item.scope}` | {format_percent(item.baseline_score)} | "
                f"{format_percent(item.current_score)} | {_pp(row['drop_pp'])} | "
                f"{_pp(row['unchanged_files_drop_pp'])} | "
                f"{'yes' if item.universe_changed else 'no'} | **{item.status}** |"
            )
    return "\n".join(lines) + "\n"


def _pp(value: float | None) -> str:
    return "—" if value is None else f"{value:+.2f}"


# ---------------------------------------------------------------------------
# Command line
# ---------------------------------------------------------------------------


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("build", help="write a score record for one run")
    build.add_argument("--tool", choices=TOOLS, required=True)
    build.add_argument("--input-root", type=Path, required=True)
    build.add_argument("--expected-shards", type=int, required=True)
    build.add_argument("--workflow-run-id", required=True)
    build.add_argument("--run-attempt", type=int, required=True)
    build.add_argument("--source-sha")
    build.add_argument("--repository-root", type=Path, default=Path.cwd())
    build.add_argument(
        "--registry",
        type=Path,
        default=None,
        help="equivalent registry (ADR-061) of the commit the run was built from; "
        "default quality/mutation-exclusions.json under --source-root",
    )
    build.add_argument(
        "--source-root",
        type=Path,
        default=None,
        help="checkout of the commit the run was built from; default the "
        "--repository-root",
    )
    build.add_argument(
        "--mutmut-version",
        default=None,
        help="mutmut version of the run; default the one uv.lock pins under "
        "--source-root",
    )
    build.add_argument("--generated-at", default=None)
    build.add_argument("--output", type=Path, required=True)
    compare = commands.add_parser("compare", help="apply the regression rule")
    compare.add_argument("--current", type=Path, required=True)
    group = compare.add_mutually_exclusive_group()
    group.add_argument("--baseline", type=Path)
    group.add_argument("--baseline-dir", type=Path)
    compare.add_argument("--max-drop-pp", default="1")
    compare.add_argument(
        "--require-baseline",
        action="store_true",
        help="fail instead of passing when no earlier passing complete record exists",
    )
    compare.add_argument("--verdict-output", type=Path)
    compare.add_argument("--summary-output", type=Path)
    return parser


def _run_build(options: argparse.Namespace) -> int:
    classifier = load_classifier(options.repository_root)
    source_root: Path = options.source_root or options.repository_root
    registry_path: Path = (
        options.registry or source_root / "quality" / "mutation-exclusions.json"
    )
    common: dict[str, Any] = {
        "expected_shards": options.expected_shards,
        "workflow_run_id": options.workflow_run_id,
        "run_attempt": options.run_attempt,
        "source_sha": options.source_sha,
        "classifier": classifier,
        "generated_at": options.generated_at or _now(),
        "registry": load_record_registry(registry_path),
        "source_root": source_root,
    }
    if options.tool == "stryker":
        record = build_stryker_record(options.input_root, **common)
    else:
        record = build_mutmut_record(
            options.input_root,
            mutmut_version=options.mutmut_version
            or equivalents.locked_mutmut_version(source_root)
            or equivalents.installed_mutmut_version(),
            **common,
        )
    verify_record(record)
    _write_text(options.output, json.dumps(record, indent=2, sort_keys=True) + "\n")
    state = "complete" if record["complete"] else "INCOMPLETE"
    print(f"{options.tool} record {state}: {len(record['files'])} files")
    for reason in record["incomplete_reasons"]:
        print(f"  - {reason}")
    return 0


def _run_compare(options: argparse.Namespace) -> int:
    try:
        max_drop = Fraction(options.max_drop_pp)
    except (ValueError, ZeroDivisionError) as error:
        raise RecordError("--max-drop-pp must be a decimal number") from error
    current = load_record(options.current)
    baseline: dict[str, Any] | None = None
    if options.baseline is not None:
        baseline = load_record(options.baseline)
    elif options.baseline_dir is not None:
        candidates: list[object] = []
        for path in sorted(options.baseline_dir.rglob("*.json")):
            try:
                candidates.append(
                    parse_json_object(
                        _read_regular(path, MAX_RECORD_BYTES),
                        limit=MAX_RECORD_BYTES,
                        what="record",
                    )
                )
            except RecordError as error:
                print(f"skipped {path.name}: {error}", file=sys.stderr)
        baseline, skipped = select_baseline(
            candidates,
            tool=current["tool"],
            current_run_id=current["run"]["workflow_run_id"],
            max_drop_pp=max_drop,
        )
        for reason in skipped:
            print(f"skipped {reason}", file=sys.stderr)
    verdict = compare_records(current, baseline, max_drop_pp=max_drop)
    if options.require_baseline and baseline is None and verdict.passed:
        verdict = Verdict(
            False, "no earlier passing complete run was found", (), max_drop
        )
    summary = render_markdown(verdict, current)
    print(summary)
    if options.verdict_output is not None:
        _write_text(
            options.verdict_output,
            json.dumps(verdict.as_dict(), indent=2, sort_keys=True) + "\n",
        )
    if options.summary_output is not None:
        _write_text(options.summary_output, summary)
    return 0 if verdict.passed else 1


def main(argv: Sequence[str] | None = None) -> int:
    options = _build_parser().parse_args(argv)
    try:
        if options.command == "build":
            return _run_build(options)
        return _run_compare(options)
    except (RecordError, OSError) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
