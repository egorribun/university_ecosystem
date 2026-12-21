#!/usr/bin/env python3
"""Per-mutant equivalent registry (ADR-061).

``quality/mutation-exclusions.json`` records mutants that were proven
equivalent, one record per mutant, for both mutation lanes: frontend Stryker
and backend mutmut.  This module is the Python half of the contract; the
frontend gate has a mirrored JavaScript half in
``frontend/scripts/stryker-equivalent-registry.mjs``.  Both halves are held to
the same error texts and the same fingerprints by the shared conformance cases
in ``tests/fixtures/mutation_equivalents/cases.json``.

The module only uses the standard library: the quality validator also runs in
minimal certification environments.

A record names exactly one mutant:

* frontend: file, mutator, replacement and the zero-based location of the
  mutated node, the coordinates of the canonical Stryker inventory;
* backend: file and the exact mutmut mutant name.

Each record also carries a fingerprint of the code around the mutant, so that
moved or edited code no longer matches, an approver, a reason, evidence and an
expiry at most 90 days after the approval.  A gate accepts a surviving mutant
only through an unexpired record that matches it exactly, and it fails when a
record matches nothing (stale), so the registry cannot rot.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import re
import sys
from collections.abc import Mapping, Sequence
from datetime import UTC, date, datetime
from importlib import metadata as importlib_metadata
from pathlib import Path
from typing import Any, NoReturn, cast

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_REGISTRY = REPOSITORY_ROOT / "quality" / "mutation-exclusions.json"

SCHEMA_VERSION = 2
RECORDS_KEY = "equivalent_mutants"
# ADR-061: finite like the other quality registers.  Raising the cap needs an
# ADR amendment and an owner decision.
MAX_RECORDS = 500
MAX_VALIDITY_DAYS = 90
MAX_TEXT_LENGTH = 2_000
MAX_APPROVER_LENGTH = 200
MAX_MUTATOR_LENGTH = 64
MAX_REPLACEMENT_LENGTH = 4_096
MAX_PATH_LENGTH = 300

LANES = ("backend", "frontend")
FRONTEND_STATUSES = ("NoCoverage", "Survived")
BACKEND_STATUSES = ("no tests", "survived")
# A record that still names a mutant with one of these statuses is stale and
# fails the gate.
BACKEND_DEAD_STATUSES = frozenset({"killed", "caught by type check"})

TOP_LEVEL_KEYS = frozenset({"version", RECORDS_KEY})
COMMON_KEYS = frozenset(
    {
        "lane",
        "path",
        "status",
        "fingerprint",
        "reason",
        "evidence",
        "approved_by",
        "approved_on",
        "expires_on",
    }
)
FRONTEND_KEYS = COMMON_KEYS | {"mutator", "replacement", "start", "end"}
BACKEND_KEYS = COMMON_KEYS | {"mutant", "mutmut_version"}

DATE_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}")
FINGERPRINT_PATTERN = re.compile(r"[0-9a-f]{64}")
VERSION_PATTERN = re.compile(r"\d+\.\d+\.\d+")
FRONTEND_PATH_PATTERN = re.compile(
    r"frontend(?:/[A-Za-z0-9._@$()+-]+)+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)"
)
BACKEND_PATH_PATTERN = re.compile(r"app(?:/[A-Za-z0-9._-]+)+\.py")
IDENTIFIER_PATTERN = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
MUTANT_NUMBER_MARKER = "__mutmut_"
CLASS_NAME_SEPARATOR = "\u01c1"

FRONTEND_FINGERPRINT_DOMAIN = "ue-mutation-equivalent/frontend/v2\n"
BACKEND_FINGERPRINT_DOMAIN = "ue-mutation-equivalent/backend/v2\n"


class RegistryError(ValueError):
    """Raised when the registry is unreadable or violates its contract."""


class _DuplicateKeyError(ValueError):
    """Raised for a duplicate JSON object key."""


def _duplicate_key_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateKeyError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def _reject_json_constant(value: str) -> NoReturn:
    raise ValueError(f"invalid JSON value: {value}")


def parse_registry_text(text: str) -> dict[str, Any]:
    """Parse registry JSON, rejecting duplicate keys and non-finite numbers."""

    try:
        parsed = json.loads(
            text,
            object_pairs_hook=_duplicate_key_object,
            parse_constant=_reject_json_constant,
        )
    except (_DuplicateKeyError, RecursionError, ValueError) as error:
        raise RegistryError(f"invalid mutation registry: {error}") from error
    if not isinstance(parsed, dict):
        raise RegistryError("mutation registry must be an object")
    return parsed


def load_registry(path: Path = DEFAULT_REGISTRY) -> dict[str, Any]:
    """Read and structurally parse the registry file."""

    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as error:
        raise RegistryError(f"unable to read mutation registry: {error}") from error
    return parse_registry_text(text)


# ---------------------------------------------------------------------------
# Fingerprints
# ---------------------------------------------------------------------------


def _canonical_json(value: Mapping[str, object]) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n")


def frontend_context(source: str, start_line: int, end_line: int) -> str:
    """Return the full source lines (zero-based, inclusive) of a mutated node."""

    lines = _normalize_newlines(source).split("\n")
    if start_line < 0 or end_line < start_line or end_line >= len(lines):
        raise RegistryError("mutant location is outside the source file")
    return "\n".join(lines[start_line : end_line + 1])


def frontend_payload(
    *,
    path: str,
    mutator: str,
    replacement: str,
    start: Mapping[str, int],
    end: Mapping[str, int],
    source: str,
) -> str:
    """Canonical JSON that a frontend fingerprint hashes (after its domain tag)."""

    return _canonical_json(
        {
            "context": frontend_context(source, start["line"], end["line"]),
            "end": {"column": end["column"], "line": end["line"]},
            "mutator": mutator,
            "path": path,
            "replacement": replacement,
            "start": {"column": start["column"], "line": start["line"]},
        }
    )


def frontend_fingerprint(
    *,
    path: str,
    mutator: str,
    replacement: str,
    start: Mapping[str, int],
    end: Mapping[str, int],
    source: str,
) -> str:
    """Fingerprint of one Stryker mutant and the source lines it sits on."""

    payload = frontend_payload(
        path=path,
        mutator=mutator,
        replacement=replacement,
        start=start,
        end=end,
        source=source,
    )
    return hashlib.sha256(
        (FRONTEND_FINGERPRINT_DOMAIN + payload).encode("utf-8")
    ).hexdigest()


def backend_expected_module(path: str) -> str:
    """The module part of a mutmut name for a source path, as mutmut builds it."""

    module = path.removesuffix(".py").replace("/", ".")
    return module.removesuffix(".__init__")


def parse_mutant_name(mutant: object) -> tuple[str, str | None, str] | None:
    """Split a mutmut name into module, class name (or None) and function name.

    mutmut names a mutant ``<module>.x_<function>__mutmut_<n>`` or
    ``<module>.x\u01c1<Class>\u01c1<method>__mutmut_<n>``.  The name is taken
    apart with string operations and one simple identifier pattern, not one
    large expression, so no input can make the parse backtrack.  ``None`` means
    the text is not a mutmut mutant name.
    """

    if not isinstance(mutant, str):
        return None
    head, marker, number = mutant.rpartition(MUTANT_NUMBER_MARKER)
    if not marker or not number.isascii() or not number.isdecimal():
        return None
    if number.startswith("0"):
        return None
    module, dot, key = head.rpartition(".")
    if not dot or not all(
        IDENTIFIER_PATTERN.fullmatch(part) for part in module.split(".")
    ):
        return None
    if key.startswith("x_"):
        name = key[2:]
        if IDENTIFIER_PATTERN.fullmatch(name):
            return module, None, name
        return None
    parts = key.split(CLASS_NAME_SEPARATOR)
    if (
        len(parts) == 3
        and parts[0] == "x"
        and all(IDENTIFIER_PATTERN.fullmatch(part) for part in parts[1:])
    ):
        return module, parts[1], parts[2]
    return None


def split_backend_mutant(mutant: str) -> tuple[str, str | None, str]:
    """Split a mutmut name into module, class name (or None) and function name."""

    parsed = parse_mutant_name(mutant)
    if parsed is None:
        raise RegistryError(f"not a mutmut mutant name: {mutant}")
    return parsed


def _definition_start(node: ast.FunctionDef | ast.AsyncFunctionDef) -> int:
    return min([node.lineno, *(item.lineno for item in node.decorator_list)])


def backend_function_source(source: str, mutant: str) -> str:
    """Exact source lines of the function that mutmut mutates for ``mutant``."""

    _, class_name, function_name = split_backend_mutant(mutant)
    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        raise RegistryError(f"source cannot be parsed: {error.msg}") from error
    container: list[ast.stmt] = tree.body
    if class_name is not None:
        classes = [
            node
            for node in tree.body
            if isinstance(node, ast.ClassDef) and node.name == class_name
        ]
        if len(classes) != 1:
            raise RegistryError(f"class {class_name} is not defined exactly once")
        container = classes[0].body
    functions = [
        node
        for node in container
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and node.name == function_name
    ]
    if len(functions) != 1:
        raise RegistryError(f"function {function_name} is not defined exactly once")
    function = functions[0]
    if function.end_lineno is None:
        raise RegistryError(f"function {function_name} has no end position")
    lines = _normalize_newlines(source).split("\n")
    return "\n".join(lines[_definition_start(function) - 1 : function.end_lineno])


def backend_payload(
    *, path: str, mutant: str, mutmut_version: str, function_source: str
) -> str:
    """Canonical JSON that a backend fingerprint hashes (after its domain tag)."""

    return _canonical_json(
        {
            "function": function_source,
            "mutant": mutant,
            "mutmut": mutmut_version,
            "path": path,
        }
    )


def backend_fingerprint(
    *, path: str, mutant: str, mutmut_version: str, function_source: str
) -> str:
    """Fingerprint of one mutmut mutant and the function it lives in."""

    payload = backend_payload(
        path=path,
        mutant=mutant,
        mutmut_version=mutmut_version,
        function_source=function_source,
    )
    return hashlib.sha256(
        (BACKEND_FINGERPRINT_DOMAIN + payload).encode("utf-8")
    ).hexdigest()


# ---------------------------------------------------------------------------
# Schema validation
# ---------------------------------------------------------------------------


def _is_plain_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _parse_iso_date(value: object) -> date | None:
    if not isinstance(value, str) or not DATE_PATTERN.fullmatch(value):
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _is_text(value: object, limit: int) -> bool:
    return (
        isinstance(value, str) and bool(value.strip(" \t\r\n")) and len(value) <= limit
    )


def _validate_keys(
    record: Mapping[str, object], field: str, expected: frozenset[str]
) -> list[str]:
    errors = [
        f"{field} is missing required key: {key}"
        for key in sorted(expected - set(record))
    ]
    errors.extend(
        f"{field} contains unsupported key: {key}"
        for key in sorted(set(record) - expected)
    )
    return errors


def _validate_position(
    value: Mapping[str, object], field: str
) -> tuple[list[str], tuple[int, int] | None]:
    errors = [
        f"{field}.{key} must be a non-negative integer"
        for key in ("line", "column")
        if not _is_plain_int(value.get(key)) or cast(int, value[key]) < 0
    ]
    errors.extend(
        f"{field} contains unsupported key: {key}"
        for key in sorted(set(value) - {"line", "column"})
    )
    if errors:
        return errors, None
    return errors, (cast(int, value["line"]), cast(int, value["column"]))


def _validate_frontend_identity(record: Mapping[str, object], field: str) -> list[str]:
    errors: list[str] = []
    mutator = record.get("mutator")
    if "mutator" in record and not _is_text(mutator, MAX_MUTATOR_LENGTH):
        errors.append(
            f"{field}.mutator must be a non-empty string of at most "
            f"{MAX_MUTATOR_LENGTH} characters"
        )
    replacement = record.get("replacement")
    if "replacement" in record and (
        not isinstance(replacement, str) or len(replacement) > MAX_REPLACEMENT_LENGTH
    ):
        errors.append(
            f"{field}.replacement must be a string of at most "
            f"{MAX_REPLACEMENT_LENGTH} characters"
        )
    points: dict[str, tuple[int, int]] = {}
    for key in ("start", "end"):
        if key not in record:
            continue
        value = record[key]
        if not isinstance(value, dict):
            errors.append(f"{field}.{key} must be an object")
            continue
        position_errors, point = _validate_position(value, f"{field}.{key}")
        errors.extend(position_errors)
        if point is not None:
            points[key] = point
    if len(points) == 2 and points["end"] < points["start"]:
        errors.append(f"{field}.end must not precede {field}.start")
    return errors


def _validate_backend_identity(
    record: Mapping[str, object], field: str, *, path_is_valid: bool
) -> list[str]:
    errors: list[str] = []
    if "mutant" in record:
        parsed = parse_mutant_name(record["mutant"])
        if parsed is None:
            errors.append(f"{field}.mutant must be an exact mutmut mutant name")
        elif path_is_valid and parsed[0] != backend_expected_module(
            cast(str, record["path"])
        ):
            errors.append(f"{field}.mutant does not belong to {field}.path")
    version = record.get("mutmut_version")
    if "mutmut_version" in record and (
        not isinstance(version, str) or not VERSION_PATTERN.fullmatch(version)
    ):
        errors.append(f"{field}.mutmut_version must be a version such as 3.8.0")
    return errors


def _sort_key(record: Mapping[str, Any]) -> tuple[Any, ...]:
    if record["lane"] == "frontend":
        return (
            record["lane"],
            record["path"],
            record["start"]["line"],
            record["start"]["column"],
            record["end"]["line"],
            record["end"]["column"],
            record["mutator"],
            record["replacement"],
        )
    return (record["lane"], record["path"], record["mutant"])


def identity_key(record: Mapping[str, Any]) -> tuple[Any, ...]:
    """The exact identity of the mutant a record names (lane, file, position)."""

    return _sort_key(record)


def _validate_record(record: object, field: str, today: date) -> list[str]:
    if not isinstance(record, dict):
        return [f"{field} must be an object"]
    lane = record.get("lane")
    if lane not in LANES:
        return [f"{field}.lane must be one of: {', '.join(LANES)}"]
    frontend = lane == "frontend"
    errors = _validate_keys(record, field, FRONTEND_KEYS if frontend else BACKEND_KEYS)
    path = record.get("path")
    path_pattern = FRONTEND_PATH_PATTERN if frontend else BACKEND_PATH_PATTERN
    path_is_valid = (
        isinstance(path, str)
        and len(path) <= MAX_PATH_LENGTH
        and path_pattern.fullmatch(path) is not None
        and not any(part in (".", "..") for part in path.split("/"))
    )
    if "path" in record and not path_is_valid:
        errors.append(
            f"{field}.path must be an exact repository file path for the {lane} lane"
        )
    statuses = FRONTEND_STATUSES if frontend else BACKEND_STATUSES
    if "status" in record and record["status"] not in statuses:
        errors.append(f"{field}.status must be one of: {', '.join(statuses)}")
    errors.extend(
        _validate_frontend_identity(record, field)
        if frontend
        else _validate_backend_identity(record, field, path_is_valid=path_is_valid)
    )
    fingerprint = record.get("fingerprint")
    if "fingerprint" in record and (
        not isinstance(fingerprint, str)
        or not FINGERPRINT_PATTERN.fullmatch(fingerprint)
    ):
        errors.append(
            f"{field}.fingerprint must be 64 lowercase hexadecimal characters"
        )
    for key in ("reason", "evidence"):
        if key in record and not _is_text(record[key], MAX_TEXT_LENGTH):
            errors.append(
                f"{field}.{key} must be a non-empty string of at most "
                f"{MAX_TEXT_LENGTH} characters"
            )
    if "approved_by" in record and not _is_text(
        record["approved_by"], MAX_APPROVER_LENGTH
    ):
        errors.append(
            f"{field}.approved_by must be a non-empty string of at most "
            f"{MAX_APPROVER_LENGTH} characters"
        )
    errors.extend(_validate_dates(record, field, today))
    return errors


def _validate_dates(record: Mapping[str, object], field: str, today: date) -> list[str]:
    errors: list[str] = []
    approved = _parse_iso_date(record.get("approved_on"))
    expires = _parse_iso_date(record.get("expires_on"))
    if "approved_on" in record and approved is None:
        errors.append(f"{field}.approved_on must be an ISO date")
    if "expires_on" in record and expires is None:
        errors.append(f"{field}.expires_on must be an ISO date")
    if approved is not None and approved > today:
        errors.append(f"{field}.approved_on must not be after validation day")
    if expires is not None and expires <= today:
        errors.append(f"{field}.expires_on must be after validation day")
    if approved is not None and expires is not None:
        if expires <= approved:
            errors.append(f"{field}.expires_on must be after approved_on")
        elif (expires - approved).days > MAX_VALIDITY_DAYS:
            errors.append(
                f"{field}.expires_on must be at most {MAX_VALIDITY_DAYS} days "
                "after approved_on"
            )
    return errors


def validate_registry(value: object, *, today: date) -> list[str]:
    """Return every contract violation of a parsed registry (empty when valid)."""

    if not isinstance(value, dict):
        return ["mutation registry must be an object"]
    errors = _validate_keys(value, "mutation registry", TOP_LEVEL_KEYS)
    version = value.get("version")
    if "version" in value and (not _is_plain_int(version) or version != SCHEMA_VERSION):
        errors.append(f"mutation registry.version must equal {SCHEMA_VERSION}")
    records = value.get(RECORDS_KEY)
    if RECORDS_KEY not in value:
        return errors
    if not isinstance(records, list):
        errors.append(f"{RECORDS_KEY} must be a list")
        return errors
    if len(records) > MAX_RECORDS:
        errors.append(f"{RECORDS_KEY} must contain at most {MAX_RECORDS} records")
    seen_fingerprints: dict[str, int] = {}
    seen_identities: dict[tuple[Any, ...], int] = {}
    previous: tuple[int, tuple[Any, ...]] | None = None
    for index, record in enumerate(records):
        field = f"{RECORDS_KEY}[{index}]"
        record_errors = _validate_record(record, field, today)
        errors.extend(record_errors)
        if not isinstance(record, dict):
            continue
        fingerprint = record.get("fingerprint")
        if isinstance(fingerprint, str) and FINGERPRINT_PATTERN.fullmatch(fingerprint):
            earlier = seen_fingerprints.setdefault(fingerprint, index)
            if earlier != index:
                errors.append(
                    f"{field}.fingerprint duplicates "
                    f"{RECORDS_KEY}[{earlier}].fingerprint"
                )
        if record_errors:
            # Identity and order are only meaningful for a well-formed record.
            continue
        key = identity_key(record)
        earlier_identity = seen_identities.setdefault(key, index)
        if earlier_identity != index:
            errors.append(
                f"{field} duplicates the mutant of {RECORDS_KEY}[{earlier_identity}]"
            )
        if previous is not None and key < previous[1]:
            errors.append(f"{field} is out of order after {RECORDS_KEY}[{previous[0]}]")
        previous = (index, key)
    return errors


def require_valid_registry(registry: object, *, today: date) -> None:
    """Raise ``RegistryError`` with every violation, or return when valid."""

    errors = validate_registry(registry, today=today)
    if errors:
        raise RegistryError("\n".join(errors))


# ---------------------------------------------------------------------------
# Backend gate
# ---------------------------------------------------------------------------


def backend_records(registry: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [record for record in registry[RECORDS_KEY] if record["lane"] == "backend"]


def _backend_record_errors(
    record: Mapping[str, Any],
    status: str | None,
    *,
    source_root: Path,
    mutmut_version: str | None,
) -> list[str]:
    mutant = record["mutant"]
    if status is None:
        return [f"{mutant}: stale record, the mutant is not part of this run"]
    if status in BACKEND_DEAD_STATUSES:
        return [f"{mutant}: stale record, the mutant is now {status}"]
    if status not in BACKEND_STATUSES:
        return [f"{mutant}: status {status} can never be registered as equivalent"]
    if status != record["status"]:
        return [
            f"{mutant}: recorded status {record['status']} differs from "
            f"the observed status {status}"
        ]
    if mutmut_version != record["mutmut_version"]:
        return [
            f"{mutant}: recorded mutmut {record['mutmut_version']} differs from "
            f"the installed mutmut {mutmut_version}"
        ]
    try:
        source = (source_root / record["path"]).read_text(encoding="utf-8")
        function_source = backend_function_source(source, mutant)
    except (OSError, UnicodeError, RegistryError) as error:
        return [f"{mutant}: cannot read the mutated function ({error})"]
    expected = backend_fingerprint(
        path=record["path"],
        mutant=mutant,
        mutmut_version=record["mutmut_version"],
        function_source=function_source,
    )
    if expected != record["fingerprint"]:
        return [f"{mutant}: fingerprint mismatch, the mutated function changed"]
    return []


def accept_backend_equivalents(
    registry: Mapping[str, Any],
    statuses: Mapping[str, str],
    *,
    today: date,
    source_root: Path,
    mutmut_version: str | None,
) -> dict[str, str]:
    """Match every backend record with its mutant in a complete mutmut run.

    ``statuses`` maps each mutmut mutant name of the run to its terminal status
    text.  The result maps each accepted equivalent to that status.  Any record
    that is expired, stale, mismatched or names a status that can never be
    registered raises ``RegistryError`` listing every problem.
    """

    require_valid_registry(registry, today=today)
    accepted: dict[str, str] = {}
    errors: list[str] = []
    for record in backend_records(registry):
        status = statuses.get(record["mutant"])
        record_errors = _backend_record_errors(
            record,
            status,
            source_root=source_root,
            mutmut_version=mutmut_version,
        )
        errors.extend(record_errors)
        if not record_errors and status is not None:
            accepted[record["mutant"]] = status
    if errors:
        raise RegistryError("\n".join(errors))
    return accepted


def installed_mutmut_version() -> str | None:
    try:
        return importlib_metadata.version("mutmut")
    except importlib_metadata.PackageNotFoundError:
        return None


# ---------------------------------------------------------------------------
# Source verification and command line
# ---------------------------------------------------------------------------


def verify_sources(registry: Mapping[str, Any], *, source_root: Path) -> list[str]:
    """Check every fingerprint against the working tree (no mutation run)."""

    errors: list[str] = []
    for index, record in enumerate(registry[RECORDS_KEY]):
        field = f"{RECORDS_KEY}[{index}]"
        try:
            source = (source_root / record["path"]).read_text(encoding="utf-8")
            if record["lane"] == "frontend":
                expected = frontend_fingerprint(
                    path=record["path"],
                    mutator=record["mutator"],
                    replacement=record["replacement"],
                    start=record["start"],
                    end=record["end"],
                    source=source,
                )
            else:
                expected = backend_fingerprint(
                    path=record["path"],
                    mutant=record["mutant"],
                    mutmut_version=record["mutmut_version"],
                    function_source=backend_function_source(source, record["mutant"]),
                )
        except (OSError, UnicodeError, RegistryError) as error:
            errors.append(f"{field}: cannot compute the fingerprint ({error})")
            continue
        if expected != record["fingerprint"]:
            errors.append(f"{field}: fingerprint mismatch, the source changed")
    return errors


def _parse_point(text: str) -> dict[str, int]:
    line, separator, column = text.partition(":")
    if not separator or not line.isdecimal() or not column.isdecimal():
        raise argparse.ArgumentTypeError("expected LINE:COLUMN (zero-based)")
    return {"line": int(line), "column": int(column)}


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)

    validate = commands.add_parser("validate", help="validate the registry schema")
    validate.add_argument("--registry", type=Path, default=DEFAULT_REGISTRY)
    validate.add_argument("--today", type=date.fromisoformat, default=None)

    verify = commands.add_parser(
        "verify-sources", help="recompute every fingerprint from the working tree"
    )
    verify.add_argument("--registry", type=Path, default=DEFAULT_REGISTRY)
    verify.add_argument("--root", type=Path, default=REPOSITORY_ROOT)

    frontend = commands.add_parser(
        "fingerprint-frontend", help="print the fingerprint of a Stryker mutant"
    )
    frontend.add_argument("--path", required=True)
    frontend.add_argument("--mutator", required=True)
    frontend.add_argument("--replacement", required=True)
    frontend.add_argument("--start", type=_parse_point, required=True)
    frontend.add_argument("--end", type=_parse_point, required=True)
    frontend.add_argument("--root", type=Path, default=REPOSITORY_ROOT)

    backend = commands.add_parser(
        "fingerprint-backend", help="print the fingerprint of a mutmut mutant"
    )
    backend.add_argument("--path", required=True)
    backend.add_argument("--mutant", required=True)
    backend.add_argument("--mutmut-version", default=None)
    backend.add_argument("--root", type=Path, default=REPOSITORY_ROOT)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    arguments = _build_parser().parse_args(argv)
    try:
        if arguments.command == "validate":
            today = arguments.today or datetime.now(UTC).date()
            require_valid_registry(load_registry(arguments.registry), today=today)
            print("Mutation registry is valid.")
        elif arguments.command == "verify-sources":
            registry = load_registry(arguments.registry)
            require_valid_registry(registry, today=datetime.now(UTC).date())
            problems = verify_sources(registry, source_root=arguments.root)
            if problems:
                raise RegistryError("\n".join(problems))
            print("Mutation registry fingerprints match the sources.")
        elif arguments.command == "fingerprint-frontend":
            source = (arguments.root / arguments.path).read_text(encoding="utf-8")
            print(
                frontend_fingerprint(
                    path=arguments.path,
                    mutator=arguments.mutator,
                    replacement=arguments.replacement,
                    start=arguments.start,
                    end=arguments.end,
                    source=source,
                )
            )
        else:
            version = arguments.mutmut_version or installed_mutmut_version()
            if version is None:
                raise RegistryError("mutmut is not installed; pass --mutmut-version")
            source = (arguments.root / arguments.path).read_text(encoding="utf-8")
            print(
                backend_fingerprint(
                    path=arguments.path,
                    mutant=arguments.mutant,
                    mutmut_version=version,
                    function_source=backend_function_source(source, arguments.mutant),
                )
            )
    except (RegistryError, OSError, UnicodeError) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
