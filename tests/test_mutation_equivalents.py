"""Contract tests for the per-mutant equivalent registry (ADR-061)."""

from __future__ import annotations

import copy
import hashlib
import json
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import pytest
from jsonschema import Draft202012Validator

from scripts.quality import mutation_equivalents as equivalents

ROOT = Path(__file__).resolve().parents[1]
CASES_PATH = ROOT / "tests" / "fixtures" / "mutation_equivalents" / "cases.json"
REGISTRY_PATH = ROOT / "quality" / "mutation-exclusions.json"
SCHEMA_PATH = ROOT / "quality" / "mutation-exclusions.schema.json"
CASES: dict[str, Any] = json.loads(CASES_PATH.read_text(encoding="utf-8"))
TODAY = date.fromisoformat(CASES["today"])


def _expand(value: Any, bases: dict[str, Any]) -> Any:
    """Expand the compact notation of the shared conformance cases."""

    if isinstance(value, str) and len(value) == 2 and value[0] == "@":
        return value[1] * 64
    if isinstance(value, list):
        return [_expand(item, bases) for item in value]
    if isinstance(value, dict):
        if "$repeat" in value:
            text, count = value["$repeat"]
            return text * count
        if "$base" in value:
            record = copy.deepcopy(bases[value["$base"]])
            record.update(_expand(value.get("set", {}), bases))
            for key in value.get("drop", []):
                del record[key]
            return _expand(record, bases)
        return {key: _expand(item, bases) for key, item in value.items()}
    return value


def _registry(case: dict[str, Any]) -> Any:
    return _expand(case["registry"], CASES["bases"])


def _frontend(**overrides: Any) -> dict[str, Any]:
    record = _expand({"$base": "frontend"}, CASES["bases"])
    record.update(overrides)
    return record


def _backend(**overrides: Any) -> dict[str, Any]:
    record = _expand({"$base": "backend"}, CASES["bases"])
    record.update(overrides)
    return record


def _registry_of(*records: dict[str, Any]) -> dict[str, Any]:
    return {"version": 2, "equivalent_mutants": list(records)}


@pytest.mark.parametrize("case", CASES["cases"], ids=lambda case: case["name"])
def test_validator_returns_the_shared_conformance_errors(case: dict[str, Any]) -> None:
    errors = equivalents.validate_registry(_registry(case), today=TODAY)

    assert errors == case["errors"]


def test_every_conformance_case_has_a_distinct_name() -> None:
    names = [case["name"] for case in CASES["cases"]]

    assert len(names) == len(set(names))
    assert len(names) >= 80


def test_the_registry_is_capped_at_1000_records() -> None:
    records = [
        _frontend(
            start={"line": index, "column": 0},
            end={"line": index, "column": 4},
            fingerprint=f"{index:064x}",
        )
        for index in range(equivalents.MAX_RECORDS + 1)
    ]

    errors = equivalents.validate_registry(_registry_of(*records), today=TODAY)

    assert errors == ["equivalent_mutants must contain at most 1000 records"]
    assert equivalents.validate_registry(_registry_of(*records[:-1]), today=TODAY) == []


@pytest.mark.parametrize(
    ("today", "approved", "expires", "expected"),
    [
        ("2028-03-01", "2028-02-28", "2028-05-28", []),
        (
            "2028-03-01",
            "2028-02-28",
            "2028-05-29",
            [
                "equivalent_mutants[0].expires_on must be at most 90 days after approved_on"
            ],
        ),
        ("2027-03-01", "2027-02-28", "2027-05-29", []),
        (
            "2027-03-01",
            "2027-02-28",
            "2027-05-30",
            [
                "equivalent_mutants[0].expires_on must be at most 90 days after approved_on"
            ],
        ),
    ],
)
def test_validity_window_counts_real_calendar_days_across_leap_years(
    today: str, approved: str, expires: str, expected: list[str]
) -> None:
    registry = _registry_of(_frontend(approved_on=approved, expires_on=expires))

    assert (
        equivalents.validate_registry(registry, today=date.fromisoformat(today))
        == expected
    )


def test_the_committed_registry_is_valid_and_sorted() -> None:
    registry = equivalents.load_registry(REGISTRY_PATH)

    equivalents.require_valid_registry(registry, today=date.today())
    assert registry["version"] == equivalents.SCHEMA_VERSION == 2
    assert set(registry) == {"version", "equivalent_mutants"}


def test_the_json_schema_accepts_every_valid_conformance_registry() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema)
    checked = 0
    for case in CASES["cases"]:
        if case["errors"]:
            continue
        registry = _registry(case)
        assert list(validator.iter_errors(registry)) == [], case["name"]
        checked += 1

    assert checked >= 10


@pytest.mark.parametrize(
    "case_name",
    [
        "old version is rejected",
        "records must be a list",
        "unsupported top-level key",
        "frontend record needs its identity keys",
        "frontend record rejects backend keys",
        "backend record rejects frontend keys",
        "frontend path rejects wildcard",
        "frontend path rejects brace expansion",
        "backend path rejects wrong suffix",
        "frontend status 'Timeout' is not registrable",
        "backend status 'timeout' is not registrable",
        "backend mutant rejects not a mutmut name",
        "mutmut version '3.8' is rejected",
        "fingerprint rejects uppercase",
        "fingerprint rejects short",
        "reason must not be blank",
        "approver must not be blank",
        "dates must be ISO dates",
        "positions are non-negative integers",
    ],
)
def test_the_json_schema_rejects_structural_violations(case_name: str) -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    validator = Draft202012Validator(schema)
    case = next(case for case in CASES["cases"] if case["name"] == case_name)

    assert list(validator.iter_errors(_registry(case))) != []


def test_the_json_schema_caps_the_record_count() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))

    assert schema["properties"]["equivalent_mutants"]["maxItems"] == (
        equivalents.MAX_RECORDS
    )
    assert schema["properties"]["version"] == {"const": equivalents.SCHEMA_VERSION}


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------


def test_parse_rejects_duplicate_keys_constants_and_non_objects() -> None:
    with pytest.raises(equivalents.RegistryError, match="duplicate JSON key: version"):
        equivalents.parse_registry_text('{"version": 2, "version": 2}')
    with pytest.raises(equivalents.RegistryError, match="invalid JSON value: NaN"):
        equivalents.parse_registry_text('{"version": NaN}')
    with pytest.raises(equivalents.RegistryError, match="must be an object"):
        equivalents.parse_registry_text("[]")
    with pytest.raises(equivalents.RegistryError, match="invalid mutation registry"):
        equivalents.parse_registry_text("{")


@pytest.mark.parametrize(
    "vector", CASES["registry_texts"], ids=lambda vector: vector["name"]
)
def test_registry_texts_match_the_shared_vectors(vector: dict[str, Any]) -> None:
    if "error" in vector:
        with pytest.raises(equivalents.RegistryError) as raised:
            equivalents.parse_registry_text(vector["text"])
        assert vector["error"] in str(raised.value)
    else:
        assert equivalents.parse_registry_text(vector["text"]) == vector["parsed"]


def test_the_shared_text_vectors_cover_every_strictness_rule() -> None:
    errors = {
        vector["error"].split(":")[0]
        for vector in CASES["registry_texts"]
        if "error" in vector
    }

    assert len(CASES["registry_texts"]) >= 40
    assert {
        "duplicate JSON key",
        "numbers must be integers",
        "integer out of range",
        "mutation registry must be an object",
    } <= errors


def test_an_integer_with_a_huge_digit_count_is_rejected_without_converting_it() -> None:
    text = '{"line": ' + "9" * 100_000 + "}"

    with pytest.raises(equivalents.RegistryError, match="integer out of range"):
        equivalents.parse_registry_text(text)


def test_integers_outside_the_shared_range_are_not_plain_integers() -> None:
    limit = equivalents.MAX_SAFE_INTEGER

    assert limit == 2**53 - 1
    assert equivalents._is_plain_int(limit)
    assert equivalents._is_plain_int(-limit)
    assert not equivalents._is_plain_int(limit + 1)
    assert not equivalents._is_plain_int(True)
    assert not equivalents._is_plain_int(2.0)


@pytest.mark.parametrize("digit", ["\u0663", "\uff12", "\u09e8"])
def test_dates_and_versions_accept_ascii_digits_only(digit: str) -> None:
    record = {
        **CASES["bases"]["backend"],
        "approved_on": f"2026-12-1{digit}",
        "expires_on": "2027-01-0" + digit,
        "mutmut_version": f"3.{digit}.0",
    }

    errors = equivalents.validate_registry(
        {"version": 2, "equivalent_mutants": [record]}, today=date(2026, 12, 20)
    )

    assert "equivalent_mutants[0].approved_on must be an ISO date" in errors
    assert "equivalent_mutants[0].expires_on must be an ISO date" in errors
    assert any(error.endswith("must be a version such as 3.8.0") for error in errors)


def test_the_schema_patterns_use_ascii_digit_classes() -> None:
    schema = (ROOT / "quality" / "mutation-exclusions.schema.json").read_text(
        encoding="utf-8"
    )

    assert "\\d" not in schema
    assert '"maximum": 9007199254740991' in schema


@pytest.mark.parametrize(
    ("path", "lane", "expected"),
    [
        ("frontend/src/utils/example.ts", "frontend", True),
        ("frontend/src/pages/(app)/page+1.tsx", "frontend", True),
        ("app/services/news.py", "backend", True),
        ("app/services/news.py", "frontend", False),
        ("frontend/src/utils/example.ts", "backend", False),
        ("frontend/src/../../etc/passwd", "frontend", False),
        ("frontend/src/./a.ts", "frontend", False),
        ("app/services/*.py", "backend", False),
        ("app/{a,b}.py", "backend", False),
        ("/app/services/news.py", "backend", False),
        ("app/services/news.py\n", "backend", False),
        ("app/services/news.py", "other", False),
        ("app/" + "a/" * 200 + "b.py", "backend", False),
        (None, "backend", False),
        (7, "frontend", False),
    ],
)
def test_exact_repository_paths(path: object, lane: object, expected: bool) -> None:
    assert equivalents.is_exact_repository_path(path, lane) is expected


def test_record_source_paths_lists_each_exact_path_once_sorted() -> None:
    registry = {
        "version": 2,
        "equivalent_mutants": [
            {"lane": "frontend", "path": "frontend/src/b.ts"},
            {"lane": "backend", "path": "app/services/news.py"},
            {"lane": "backend", "path": "app/services/news.py"},
            {"lane": "frontend", "path": "frontend/src/a.ts"},
            {"lane": "frontend", "path": "frontend/src/../x.ts"},
            {"lane": "backend", "path": "app/*.py"},
            {"lane": "nowhere", "path": "app/x.py"},
            {"lane": "backend"},
            "not a record",
        ],
    }

    assert equivalents.record_source_paths(registry) == [
        "app/services/news.py",
        "frontend/src/a.ts",
        "frontend/src/b.ts",
    ]


@pytest.mark.parametrize(
    "registry",
    [
        equivalents.LEGACY_EMPTY_REGISTRY,
        {"version": 2, "equivalent_mutants": []},
        {"version": 2},
        {"version": 2, "equivalent_mutants": "x"},
        {"version": 1, "exclusions": [{"path": "frontend/src/a.ts"}]},
    ],
)
def test_record_source_paths_of_registries_without_records_is_empty(
    registry: dict[str, Any],
) -> None:
    assert equivalents.record_source_paths(registry) == []


def test_cli_record_paths_prints_one_path_per_line(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "registry.json"
    path.write_text(
        json.dumps(
            {
                "version": 2,
                "equivalent_mutants": [
                    {"lane": "backend", "path": "app/services/news.py"},
                    {"lane": "frontend", "path": "frontend/src/a.ts"},
                ],
            }
        ),
        encoding="utf-8",
    )

    assert equivalents.main(["record-paths", "--registry", str(path)]) == 0

    assert capsys.readouterr().out.split() == [
        "app/services/news.py",
        "frontend/src/a.ts",
    ]


def test_cli_record_paths_rejects_an_unreadable_registry(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "registry.json"
    path.write_text('{"version": 2, "version": 2}', encoding="utf-8")

    assert equivalents.main(["record-paths", "--registry", str(path)]) == 1

    captured = capsys.readouterr()
    assert "duplicate JSON key" in captured.err
    assert captured.out == ""


def test_load_reports_an_unreadable_file(tmp_path: Path) -> None:
    with pytest.raises(equivalents.RegistryError, match="unable to read"):
        equivalents.load_registry(tmp_path / "missing.json")


def test_require_valid_registry_lists_every_violation() -> None:
    registry = _registry_of(
        _frontend(status="Killed"), _frontend(lane="go", fingerprint="b" * 64)
    )

    with pytest.raises(equivalents.RegistryError) as error:
        equivalents.require_valid_registry(registry, today=TODAY)

    assert str(error.value).splitlines() == [
        "equivalent_mutants[0].status must be one of: NoCoverage, Survived",
        "equivalent_mutants[1].lane must be one of: backend, frontend",
    ]


# ---------------------------------------------------------------------------
# Fingerprints
# ---------------------------------------------------------------------------

FRONTEND_SOURCE = (
    "export function pick(flag: boolean) {\n"
    "  const seen = flag\n"
    "  return seen ? 1 : 2\n"
    "}\n"
)
FRONTEND_IDENTITY: dict[str, Any] = {
    "path": "frontend/src/utils/pick.ts",
    "mutator": "ConditionalExpression",
    "replacement": "true",
    "start": {"line": 2, "column": 9},
    "end": {"line": 2, "column": 13},
}


def test_frontend_payload_is_canonical_json_of_the_identity_and_its_lines() -> None:
    payload = equivalents.frontend_payload(source=FRONTEND_SOURCE, **FRONTEND_IDENTITY)

    assert payload == (
        '{"context":"  return seen ? 1 : 2","end":{"column":13,"line":2},'
        '"mutator":"ConditionalExpression","path":"frontend/src/utils/pick.ts",'
        '"replacement":"true","start":{"column":9,"line":2}}'
    )


def test_frontend_fingerprint_hashes_the_domain_tag_and_the_payload() -> None:
    payload = equivalents.frontend_payload(source=FRONTEND_SOURCE, **FRONTEND_IDENTITY)
    expected = hashlib.sha256(
        ("ue-mutation-equivalent/frontend/v2\n" + payload).encode("utf-8")
    ).hexdigest()

    assert (
        equivalents.frontend_fingerprint(source=FRONTEND_SOURCE, **FRONTEND_IDENTITY)
        == expected
    )


def test_frontend_fingerprint_changes_with_every_identity_field_and_the_lines() -> None:
    base = equivalents.frontend_fingerprint(source=FRONTEND_SOURCE, **FRONTEND_IDENTITY)
    variants: list[tuple[dict[str, Any], str]] = [
        ({"path": "frontend/src/utils/other.ts"}, FRONTEND_SOURCE),
        ({"mutator": "BooleanLiteral"}, FRONTEND_SOURCE),
        ({"replacement": "false"}, FRONTEND_SOURCE),
        ({"start": {"line": 2, "column": 10}}, FRONTEND_SOURCE),
        ({"end": {"line": 2, "column": 14}}, FRONTEND_SOURCE),
        ({}, FRONTEND_SOURCE.replace("seen ? 1 : 2", "seen ? 1 : 3")),
    ]
    for changes, source in variants:
        fields = {**FRONTEND_IDENTITY, **changes}
        changed = equivalents.frontend_fingerprint(source=source, **fields)
        assert changed != base, changes


def test_frontend_fingerprint_ignores_lines_outside_the_mutated_node() -> None:
    base = equivalents.frontend_fingerprint(source=FRONTEND_SOURCE, **FRONTEND_IDENTITY)
    edited = FRONTEND_SOURCE.replace("pick(flag: boolean)", "pick(flag: boolean, x: 1)")

    assert equivalents.frontend_fingerprint(source=edited, **FRONTEND_IDENTITY) == base


def test_frontend_context_covers_every_line_of_a_multi_line_node() -> None:
    assert equivalents.frontend_context(FRONTEND_SOURCE, 1, 2) == (
        "  const seen = flag\n  return seen ? 1 : 2"
    )


def test_the_cap_leaves_headroom_over_the_expected_frontend_candidates() -> None:
    # ADR-061: about 570 strong frontend candidates are expected before tests
    # kill some, so the cap must leave room for those and for the backend lane.
    assert equivalents.MAX_RECORDS == 1000
    assert equivalents.MAX_RECORDS >= 570 * 1.5


@pytest.mark.parametrize(
    "vector", CASES["frontend_contexts"], ids=lambda vector: vector["name"]
)
def test_frontend_context_follows_the_shared_line_model(vector: dict[str, Any]) -> None:
    if "error" in vector:
        with pytest.raises(equivalents.RegistryError, match=vector["error"]):
            equivalents.frontend_context(
                vector["source"], vector["start_line"], vector["end_line"]
            )
        return

    assert (
        equivalents.frontend_context(
            vector["source"], vector["start_line"], vector["end_line"]
        )
        == vector["context"]
    )


def test_the_line_model_vectors_cover_every_terminator() -> None:
    sources = "".join(vector["source"] for vector in CASES["frontend_contexts"])

    for terminator in ("\r\n", "\r", "\n", "\u2028", "\u2029"):
        assert terminator in sources
    assert len(CASES["frontend_contexts"]) >= 15


def test_a_lone_cr_or_a_separator_in_the_lines_changes_the_fingerprint() -> None:
    identity = {**FRONTEND_IDENTITY, "start": {"line": 0, "column": 0}}
    identity["end"] = {"line": 1, "column": 3}
    plain = equivalents.frontend_fingerprint(source="a\nb\nc", **identity)

    # Same lines, different characters between them: a template literal would
    # hold a different value, so the record must stop matching.
    assert equivalents.frontend_fingerprint(source="a\rb\nc", **identity) != plain
    assert equivalents.frontend_fingerprint(source="a\u2028b\nc", **identity) != plain
    # CRLF is only a line-ending convention of the checkout.
    assert equivalents.frontend_fingerprint(source="a\r\nb\nc", **identity) == plain


def test_reading_a_source_keeps_every_line_terminator(tmp_path: Path) -> None:
    target = tmp_path / "source.ts"
    target.write_bytes(b"a\rb\r\nc\xe2\x80\xa8d")

    assert equivalents.read_source_text(target) == "a\rb\r\nc\u2028d"


def test_frontend_context_of_a_file_with_a_lone_cr_matches_the_parser_line(
    tmp_path: Path,
) -> None:
    # Path.read_text would turn the lone CR into LF; the byte reader must not.
    target = tmp_path / "source.ts"
    target.write_bytes(b"const a = 1\rconst b = a + 1\rconst c = b")
    source = equivalents.read_source_text(target)

    assert equivalents.frontend_context(source, 1, 1) == "const b = a + 1"
    assert equivalents.frontend_context(source, 0, 2).count("\r") == 2


def test_frontend_context_normalizes_windows_line_endings() -> None:
    crlf = FRONTEND_SOURCE.replace("\n", "\r\n")

    assert equivalents.frontend_context(crlf, 1, 2) == equivalents.frontend_context(
        FRONTEND_SOURCE, 1, 2
    )


@pytest.mark.parametrize(("start", "end"), [(-1, 1), (3, 2), (0, 9)])
def test_frontend_context_rejects_locations_outside_the_file(
    start: int, end: int
) -> None:
    with pytest.raises(equivalents.RegistryError, match="outside the source file"):
        equivalents.frontend_context(FRONTEND_SOURCE, start, end)


BACKEND_SOURCE = '''\
import functools


def compute(value: int) -> int:
    return value + 1


@functools.cache
def cached(value: int) -> int:
    return value * 2


class Service:
    """Docstring."""

    def run(self, value: int) -> int:
        return value - 1

    async def stream(self) -> None:
        return None

    class Inner:
        def run(self) -> None:
            return None
'''


def test_backend_function_source_returns_the_exact_function_lines() -> None:
    mutant = "app.services.example.x_compute__mutmut_1"

    assert equivalents.backend_function_source(BACKEND_SOURCE, mutant) == (
        "def compute(value: int) -> int:\n    return value + 1"
    )


def test_backend_function_source_includes_decorators() -> None:
    mutant = "app.services.example.x_cached__mutmut_2"

    assert equivalents.backend_function_source(BACKEND_SOURCE, mutant) == (
        "@functools.cache\ndef cached(value: int) -> int:\n    return value * 2"
    )


def test_backend_function_source_finds_methods_and_async_methods() -> None:
    run = "app.services.example.x\u01c1Service\u01c1run__mutmut_1"
    stream = "app.services.example.x\u01c1Service\u01c1stream__mutmut_1"

    assert equivalents.backend_function_source(BACKEND_SOURCE, run) == (
        "    def run(self, value: int) -> int:\n        return value - 1"
    )
    assert equivalents.backend_function_source(BACKEND_SOURCE, stream) == (
        "    async def stream(self) -> None:\n        return None"
    )


@pytest.mark.parametrize(
    "mutant",
    [
        "app.services.example.x_missing__mutmut_1",
        "app.services.example.x\u01c1Missing\u01c1run__mutmut_1",
        "app.services.example.x\u01c1Service\u01c1missing__mutmut_1",
        # Only methods of top-level classes receive trampolines.
        "app.services.example.x\u01c1Inner\u01c1run__mutmut_1",
    ],
)
def test_backend_function_source_rejects_unknown_functions(mutant: str) -> None:
    with pytest.raises(equivalents.RegistryError, match="not defined exactly once"):
        equivalents.backend_function_source(BACKEND_SOURCE, mutant)


def test_backend_function_source_rejects_ambiguous_definitions() -> None:
    source = "def a() -> None:\n    pass\n\n\ndef a() -> None:\n    pass\n"

    with pytest.raises(equivalents.RegistryError, match="not defined exactly once"):
        equivalents.backend_function_source(source, "app.m.x_a__mutmut_1")


def test_backend_function_source_rejects_unparsable_source() -> None:
    with pytest.raises(equivalents.RegistryError, match="cannot be parsed"):
        equivalents.backend_function_source("def (:", "app.m.x_a__mutmut_1")


def test_parse_mutant_name_matches_the_shared_vectors() -> None:
    assert len(CASES["mutant_names"]) >= 20
    for vector in CASES["mutant_names"]:
        expected = None if vector["parsed"] is None else tuple(vector["parsed"])
        assert equivalents.parse_mutant_name(vector["name"]) == expected, vector["name"]
    assert equivalents.parse_mutant_name(7) is None


def test_split_backend_mutant_rejects_malformed_names() -> None:
    with pytest.raises(equivalents.RegistryError, match="not a mutmut mutant name"):
        equivalents.split_backend_mutant("app.m.compute")
    assert equivalents.split_backend_mutant("app.m.x_compute__mutmut_4") == (
        "app.m",
        None,
        "compute",
    )
    assert equivalents.split_backend_mutant("app.m.x\u01c1A\u01c1b__mutmut_4") == (
        "app.m",
        "A",
        "b",
    )


@pytest.mark.parametrize(
    ("path", "module"),
    [
        ("app/services/example.py", "app.services.example"),
        ("app/services/__init__.py", "app.services"),
        ("app/main.py", "app.main"),
    ],
)
def test_backend_expected_module_matches_mutmut_naming(path: str, module: str) -> None:
    assert equivalents.backend_expected_module(path) == module


def test_backend_fingerprint_hashes_domain_tag_and_payload() -> None:
    fields = {
        "path": "app/services/example.py",
        "mutant": "app.services.example.x_compute__mutmut_1",
        "mutmut_version": "3.8.0",
        "function_source": "def compute() -> None:\n    pass",
    }
    payload = equivalents.backend_payload(**fields)
    expected = hashlib.sha256(
        ("ue-mutation-equivalent/backend/v2\n" + payload).encode("utf-8")
    ).hexdigest()

    assert payload == (
        '{"function":"def compute() -> None:\\n    pass",'
        '"mutant":"app.services.example.x_compute__mutmut_1",'
        '"mutmut":"3.8.0","path":"app/services/example.py"}'
    )
    assert equivalents.backend_fingerprint(**fields) == expected
    for key, value in {
        "path": "app/services/other.py",
        "mutant": "app.services.example.x_compute__mutmut_2",
        "mutmut_version": "3.9.0",
        "function_source": "def compute() -> None:\n    return None",
    }.items():
        assert equivalents.backend_fingerprint(**{**fields, key: value}) != expected


# ---------------------------------------------------------------------------
# Backend gate
# ---------------------------------------------------------------------------

MUTANT = "app.services.example.x_compute__mutmut_3"


def _backend_tree(tmp_path: Path, source: str = BACKEND_SOURCE) -> Path:
    target = tmp_path / "app" / "services" / "example.py"
    target.parent.mkdir(parents=True)
    target.write_text(source, encoding="utf-8")
    return tmp_path


def _backend_record(tmp_path: Path, **overrides: Any) -> dict[str, Any]:
    source = (tmp_path / "app" / "services" / "example.py").read_text(encoding="utf-8")
    record = _backend(mutant=MUTANT, status="survived")
    record["fingerprint"] = equivalents.backend_fingerprint(
        path=record["path"],
        mutant=record["mutant"],
        mutmut_version=record["mutmut_version"],
        function_source=equivalents.backend_function_source(source, record["mutant"]),
    )
    record.update(overrides)
    return record


def _accept(
    tmp_path: Path,
    records: list[dict[str, Any]],
    statuses: dict[str, str],
    *,
    version: str | None = "3.8.0",
    today: date = TODAY,
) -> dict[str, str]:
    return equivalents.accept_backend_equivalents(
        _registry_of(*records),
        statuses,
        today=today,
        source_root=tmp_path,
        mutmut_version=version,
    )


def test_a_matching_survivor_is_accepted(tmp_path: Path) -> None:
    _backend_tree(tmp_path)

    accepted = _accept(
        tmp_path,
        [_backend_record(tmp_path)],
        {MUTANT: "survived", "app.services.example.x_cached__mutmut_1": "killed"},
    )

    assert accepted == {MUTANT: "survived"}


def test_a_no_tests_mutant_is_accepted_when_recorded_as_no_tests(
    tmp_path: Path,
) -> None:
    _backend_tree(tmp_path)

    accepted = _accept(
        tmp_path, [_backend_record(tmp_path, status="no tests")], {MUTANT: "no tests"}
    )

    assert accepted == {MUTANT: "no tests"}


def test_an_empty_registry_accepts_nothing(tmp_path: Path) -> None:
    assert _accept(tmp_path, [], {MUTANT: "survived"}) == {}


def test_frontend_records_are_ignored_by_the_backend_gate(tmp_path: Path) -> None:
    _backend_tree(tmp_path)

    accepted = _accept(tmp_path, [_frontend()], {MUTANT: "survived"})

    assert accepted == {}


@pytest.mark.parametrize(
    ("observed", "message"),
    [
        (None, "stale record, the mutant is not part of this run"),
        ("killed", "stale record, the mutant is now killed"),
        (
            "caught by type check",
            "stale record, the mutant is now caught by type check",
        ),
        ("timeout", "status timeout can never be registered as equivalent"),
        ("suspicious", "status suspicious can never be registered as equivalent"),
        ("segfault", "status segfault can never be registered as equivalent"),
        ("skipped", "status skipped can never be registered as equivalent"),
        (
            "no tests",
            "recorded status survived differs from the observed status no tests",
        ),
    ],
)
def test_a_record_that_cannot_apply_fails_the_gate(
    tmp_path: Path, observed: str | None, message: str
) -> None:
    _backend_tree(tmp_path)
    statuses = {} if observed is None else {MUTANT: observed}

    with pytest.raises(equivalents.RegistryError, match=message):
        _accept(tmp_path, [_backend_record(tmp_path)], statuses)


def test_an_expired_record_fails_the_gate(tmp_path: Path) -> None:
    _backend_tree(tmp_path)
    record = _backend_record(
        tmp_path, approved_on="2026-10-01", expires_on="2026-12-20"
    )

    with pytest.raises(equivalents.RegistryError, match="expires_on must be after"):
        _accept(tmp_path, [record], {MUTANT: "survived"})


def test_a_changed_function_fails_the_fingerprint(tmp_path: Path) -> None:
    _backend_tree(tmp_path)
    record = _backend_record(tmp_path)
    (tmp_path / "app" / "services" / "example.py").write_text(
        BACKEND_SOURCE.replace("return value + 1", "return value + 2"),
        encoding="utf-8",
    )

    with pytest.raises(equivalents.RegistryError, match="fingerprint mismatch"):
        _accept(tmp_path, [record], {MUTANT: "survived"})


def test_moving_the_function_inside_its_file_keeps_the_record(tmp_path: Path) -> None:
    _backend_tree(tmp_path)
    record = _backend_record(tmp_path)
    (tmp_path / "app" / "services" / "example.py").write_text(
        "X = 1\n\n\n" + BACKEND_SOURCE, encoding="utf-8"
    )

    assert _accept(tmp_path, [record], {MUTANT: "survived"}) == {MUTANT: "survived"}


def test_a_different_mutmut_version_fails_the_gate(tmp_path: Path) -> None:
    _backend_tree(tmp_path)

    for installed in ("3.9.0", None):
        with pytest.raises(
            equivalents.RegistryError, match="differs from the installed"
        ):
            _accept(
                tmp_path,
                [_backend_record(tmp_path)],
                {MUTANT: "survived"},
                version=installed,
            )


def test_a_missing_source_file_or_function_fails_the_gate(tmp_path: Path) -> None:
    _backend_tree(tmp_path)
    record = _backend_record(tmp_path)
    (tmp_path / "app" / "services" / "example.py").unlink()

    with pytest.raises(equivalents.RegistryError, match="cannot read the mutated"):
        _accept(tmp_path, [record], {MUTANT: "survived"})

    (tmp_path / "app" / "services" / "example.py").write_text(
        "X = 1\n", encoding="utf-8"
    )
    with pytest.raises(equivalents.RegistryError, match="not defined exactly once"):
        _accept(tmp_path, [record], {MUTANT: "survived"})


def test_the_gate_reports_every_problem_at_once(tmp_path: Path) -> None:
    _backend_tree(tmp_path)
    second = _backend_record(
        tmp_path,
        mutant="app.services.example.x_compute__mutmut_4",
        fingerprint="b" * 64,
    )

    with pytest.raises(equivalents.RegistryError) as error:
        _accept(
            tmp_path,
            [_backend_record(tmp_path), second],
            {MUTANT: "killed"},
        )

    lines = str(error.value).splitlines()
    assert len(lines) == 2
    assert "is now killed" in lines[0]
    assert "is not part of this run" in lines[1]


def test_an_invalid_registry_fails_before_any_matching(tmp_path: Path) -> None:
    _backend_tree(tmp_path)

    with pytest.raises(equivalents.RegistryError, match="fingerprint must be 64"):
        _accept(
            tmp_path,
            [_backend_record(tmp_path, fingerprint="short")],
            {MUTANT: "survived"},
        )


def test_installed_mutmut_version_reads_the_distribution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(equivalents.importlib_metadata, "version", lambda _: "9.8.7")
    assert equivalents.installed_mutmut_version() == "9.8.7"

    def missing(_: str) -> str:
        raise equivalents.importlib_metadata.PackageNotFoundError

    monkeypatch.setattr(equivalents.importlib_metadata, "version", missing)
    assert equivalents.installed_mutmut_version() is None


# ---------------------------------------------------------------------------
# Source verification and the command line
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("terminator", ["\n", "\r\n", "\r"])
def test_backend_function_source_counts_lines_like_the_python_tokenizer(
    terminator: str,
) -> None:
    source = terminator.join(BACKEND_SOURCE.split("\n"))

    assert equivalents.backend_function_source(
        source, "app.services.example.x_compute__mutmut_1"
    ) == ("def compute(value: int) -> int:\n    return value + 1")


def test_backend_function_source_does_not_split_at_str_splitlines_separators() -> None:
    source = 'def compute(value: int) -> int:\n    return "a\u2028b" + str(value)\n'

    assert equivalents.backend_function_source(
        source, "app.services.example.x_compute__mutmut_1"
    ) == ('def compute(value: int) -> int:\n    return "a\u2028b" + str(value)')


def test_a_partial_run_leaves_records_of_unselected_mutants_alone(
    tmp_path: Path,
) -> None:
    _backend_tree(tmp_path)
    record = _backend_record(tmp_path)
    statuses = {"app.services.example.x_cached__mutmut_1": "killed"}

    with pytest.raises(equivalents.RegistryError, match="not part of this run"):
        _accept(tmp_path, [record], statuses)

    assert (
        equivalents.accept_backend_equivalents(
            _registry_of(record),
            statuses,
            today=TODAY,
            source_root=tmp_path,
            mutmut_version="3.8.0",
            partial=True,
        )
        == {}
    )


@pytest.mark.parametrize(
    ("status", "message"),
    [
        ("killed", "the mutant is now killed"),
        ("caught by type check", "the mutant is now caught by type check"),
        ("timeout", "status timeout can never be registered as equivalent"),
        ("suspicious", "status suspicious can never be registered as equivalent"),
        ("no tests", "differs from the observed status no tests"),
    ],
)
def test_a_partial_run_still_judges_the_records_of_the_mutants_it_selected(
    tmp_path: Path, status: str, message: str
) -> None:
    _backend_tree(tmp_path)

    with pytest.raises(equivalents.RegistryError, match=message):
        equivalents.accept_backend_equivalents(
            _registry_of(_backend_record(tmp_path)),
            {MUTANT: status},
            today=TODAY,
            source_root=tmp_path,
            mutmut_version="3.8.0",
            partial=True,
        )


def test_a_partial_run_rejects_an_expired_or_mismatched_record(tmp_path: Path) -> None:
    _backend_tree(tmp_path)
    record = _backend_record(tmp_path)
    expired = date.fromisoformat(record["expires_on"])

    with pytest.raises(equivalents.RegistryError, match="must be after"):
        equivalents.accept_backend_equivalents(
            _registry_of(record),
            {MUTANT: "survived"},
            today=expired,
            source_root=tmp_path,
            mutmut_version="3.8.0",
            partial=True,
        )
    with pytest.raises(equivalents.RegistryError, match="fingerprint mismatch"):
        equivalents.accept_backend_equivalents(
            _registry_of({**record, "fingerprint": "f" * 64}),
            {MUTANT: "survived"},
            today=TODAY,
            source_root=tmp_path,
            mutmut_version="3.8.0",
            partial=True,
        )


def _write_lock(tmp_path: Path, *entries: tuple[str, str]) -> Path:
    body = "".join(
        f'[[package]]\nname = "{name}"\nversion = "{version}"\n\n'
        for name, version in entries
    )
    (tmp_path / "uv.lock").write_text("version = 1\n\n" + body, encoding="utf-8")
    return tmp_path


def test_locked_mutmut_version_reads_the_pin_of_a_checkout(tmp_path: Path) -> None:
    _write_lock(tmp_path, ("pytest", "9.0.0"), ("mutmut", "3.8.0"))

    assert equivalents.locked_mutmut_version(tmp_path) == "3.8.0"


@pytest.mark.parametrize(
    "entries",
    [
        (("pytest", "9.0.0"),),
        (("mutmut", "3.8.0"), ("mutmut", "3.9.0")),
        (),
    ],
)
def test_locked_mutmut_version_is_none_without_exactly_one_pin(
    tmp_path: Path, entries: tuple[tuple[str, str], ...]
) -> None:
    _write_lock(tmp_path, *entries)

    assert equivalents.locked_mutmut_version(tmp_path) is None


def test_locked_mutmut_version_is_none_for_a_missing_or_broken_lock(
    tmp_path: Path,
) -> None:
    assert equivalents.locked_mutmut_version(tmp_path) is None
    (tmp_path / "uv.lock").write_text("not = [valid", encoding="utf-8")
    assert equivalents.locked_mutmut_version(tmp_path) is None


# ---------------------------------------------------------------------------
# The Python frontend ledger (Stryker reports read outside the inventory)
# ---------------------------------------------------------------------------


def _ledger_mutant(**overrides: Any) -> dict[str, Any]:
    mutant: dict[str, Any] = {
        "label": "shard-000:1",
        "path": FRONTEND_IDENTITY["path"],
        "mutator": FRONTEND_IDENTITY["mutator"],
        "replacement": FRONTEND_IDENTITY["replacement"],
        "start": FRONTEND_IDENTITY["start"],
        "end": FRONTEND_IDENTITY["end"],
        "status": "Survived",
        "source": lambda: FRONTEND_SOURCE,
    }
    mutant.update(overrides)
    return mutant


def _ledger(
    *records: dict[str, Any], paths: set[str] | None = None, today: date = TODAY
) -> equivalents.FrontendLedger:
    return equivalents.FrontendLedger(_registry_of(*records), today=today, paths=paths)


def _fingerprinted(tmp_path: Path, **overrides: Any) -> dict[str, Any]:
    record = _frontend_tree(tmp_path)
    record.update({"status": "Survived", **overrides})
    return record


def test_the_ledger_accepts_an_exactly_matching_survivor(tmp_path: Path) -> None:
    ledger = _ledger(_fingerprinted(tmp_path))

    assert ledger.accept(**_ledger_mutant()) is True
    assert ledger.accepted_count == 1
    assert ledger.stale_records() == []


def test_the_ledger_accepts_a_no_coverage_mutant_only_for_a_no_coverage_record(
    tmp_path: Path,
) -> None:
    record = _fingerprinted(tmp_path, status="NoCoverage")
    ledger = _ledger(record)

    assert ledger.accept(**_ledger_mutant(status="NoCoverage")) is True
    with pytest.raises(equivalents.RegistryError, match="is for status NoCoverage"):
        _ledger(record).accept(**_ledger_mutant(status="Survived"))


def test_the_ledger_never_reads_a_source_without_a_record_for_the_mutant() -> None:
    def unreadable() -> str:
        raise AssertionError("the source must not be read")

    assert _ledger().accept(**_ledger_mutant(source=unreadable)) is False
    assert (
        _ledger(_frontend(**FRONTEND_IDENTITY)).accept(
            **_ledger_mutant(start={"line": 9, "column": 9}, source=unreadable)
        )
        is False
    )


@pytest.mark.parametrize("status", ["Timeout", "RuntimeError"])
def test_the_ledger_never_accepts_a_timeout_or_a_runtime_error(
    tmp_path: Path, status: str
) -> None:
    ledger = _ledger(_fingerprinted(tmp_path))

    with pytest.raises(
        equivalents.RegistryError,
        match=f"{status} can never be registered as equivalent",
    ):
        ledger.accept(**_ledger_mutant(status=status))


@pytest.mark.parametrize("status", ["Killed", "CompileError", "Ignored"])
def test_a_record_for_a_mutant_that_is_now_dead_is_stale(
    tmp_path: Path, status: str
) -> None:
    ledger = _ledger(_fingerprinted(tmp_path))

    assert ledger.accept(**_ledger_mutant(status=status)) is False
    assert ledger.accepted_count == 0
    [stale] = ledger.stale_records()
    assert stale.endswith(f"(the mutant is now {status})")


def test_a_record_that_no_mutant_used_is_stale(tmp_path: Path) -> None:
    record = _fingerprinted(tmp_path)

    [stale] = _ledger(record).stale_records()

    assert stale == (
        "frontend/src/utils/pick.ts:2:9 ConditionalExpression -> true "
        "(no such mutant in this run)"
    )


def test_the_ledger_rejects_a_changed_source(tmp_path: Path) -> None:
    ledger = _ledger(_fingerprinted(tmp_path))
    changed = FRONTEND_SOURCE.replace("1 : 2", "1 : 3")

    with pytest.raises(equivalents.RegistryError, match=r"fingerprint .* differs"):
        ledger.accept(**_ledger_mutant(source=lambda: changed))


def test_the_ledger_reports_an_unreadable_source(tmp_path: Path) -> None:
    def unreadable() -> str:
        raise FileNotFoundError("gone")

    with pytest.raises(equivalents.RegistryError, match="cannot read the mutated"):
        _ledger(_fingerprinted(tmp_path)).accept(**_ledger_mutant(source=unreadable))


def test_the_ledger_rejects_an_expired_or_invalid_registry(tmp_path: Path) -> None:
    record = _fingerprinted(tmp_path)
    expired = date.fromisoformat(record["expires_on"])

    with pytest.raises(equivalents.RegistryError, match="must be after"):
        _ledger(record, today=expired)
    with pytest.raises(equivalents.RegistryError, match="version must equal 2"):
        equivalents.FrontendLedger({"version": 1}, today=TODAY)


def test_a_partial_ledger_only_holds_the_records_of_its_files(tmp_path: Path) -> None:
    record = _fingerprinted(tmp_path)

    assert _ledger(record, paths={"frontend/src/other.ts"}).stale_records() == []
    assert len(_ledger(record, paths={record["path"]}).stale_records()) == 1


def test_backend_records_never_reach_the_frontend_ledger() -> None:
    ledger = _ledger(_backend(mutant=MUTANT, status="survived"))

    assert ledger.stale_records() == []
    assert ledger.accept(**_ledger_mutant()) is False


def _write_registry(tmp_path: Path, *records: dict[str, Any]) -> Path:
    path = tmp_path / "registry.json"
    path.write_text(json.dumps(_registry_of(*records)), encoding="utf-8")
    return path


def _frontend_tree(tmp_path: Path) -> dict[str, Any]:
    target = tmp_path / FRONTEND_IDENTITY["path"]
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(FRONTEND_SOURCE, encoding="utf-8")
    return _frontend(
        **FRONTEND_IDENTITY,
        fingerprint=equivalents.frontend_fingerprint(
            source=FRONTEND_SOURCE, **FRONTEND_IDENTITY
        ),
    )


def test_verify_sources_accepts_matching_records_of_both_lanes(tmp_path: Path) -> None:
    _backend_tree(tmp_path)
    registry = _registry_of(_backend_record(tmp_path), _frontend_tree(tmp_path))

    assert equivalents.verify_sources(registry, source_root=tmp_path) == []


def test_verify_sources_reports_drift_and_unreadable_sources(tmp_path: Path) -> None:
    _backend_tree(tmp_path)
    backend = _backend_record(tmp_path)
    frontend = _frontend_tree(tmp_path)
    (tmp_path / FRONTEND_IDENTITY["path"]).write_text(
        FRONTEND_SOURCE.replace("seen ? 1 : 2", "seen ? 5 : 2"), encoding="utf-8"
    )
    (tmp_path / "app" / "services" / "example.py").unlink()

    errors = equivalents.verify_sources(
        _registry_of(backend, frontend), source_root=tmp_path
    )

    assert len(errors) == 2
    assert errors[0].startswith("equivalent_mutants[0]: cannot compute the fingerprint")
    assert (
        errors[1] == "equivalent_mutants[1]: fingerprint mismatch, the source changed"
    )


def test_cli_validate_succeeds_for_the_committed_registry(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert equivalents.main(["validate"]) == 0
    assert capsys.readouterr().out == "Mutation registry is valid.\n"


def test_cli_validate_fails_with_every_violation(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = _write_registry(tmp_path, _frontend(status="Killed"))

    assert equivalents.main(["validate", "--registry", str(path)]) == 1
    assert "status must be one of" in capsys.readouterr().err


def test_cli_validate_takes_the_validation_day(tmp_path: Path) -> None:
    path = _write_registry(tmp_path, _frontend())

    assert (
        equivalents.main(["validate", "--registry", str(path), "--today", "2026-12-20"])
        == 0
    )
    assert (
        equivalents.main(["validate", "--registry", str(path), "--today", "2027-06-01"])
        == 1
    )


def test_cli_verify_sources_checks_the_working_tree(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    record = _frontend_tree(tmp_path)
    today = datetime.now(UTC).date()
    record["approved_on"] = today.isoformat()
    record["expires_on"] = date.fromordinal(today.toordinal() + 30).isoformat()
    path = _write_registry(tmp_path, record)

    arguments = ["verify-sources", "--registry", str(path), "--root", str(tmp_path)]
    assert equivalents.main(arguments) == 0
    assert "match the sources" in capsys.readouterr().out

    (tmp_path / FRONTEND_IDENTITY["path"]).write_text(
        FRONTEND_SOURCE.replace("seen ? 1 : 2", "seen ? 9 : 2"), encoding="utf-8"
    )
    assert equivalents.main(arguments) == 1
    assert "fingerprint mismatch" in capsys.readouterr().err


def test_cli_prints_the_frontend_fingerprint_of_a_mutant(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _frontend_tree(tmp_path)

    code = equivalents.main(
        [
            "fingerprint-frontend",
            "--path",
            FRONTEND_IDENTITY["path"],
            "--mutator",
            FRONTEND_IDENTITY["mutator"],
            "--replacement",
            FRONTEND_IDENTITY["replacement"],
            "--start",
            "2:9",
            "--end",
            "2:13",
            "--root",
            str(tmp_path),
        ]
    )

    assert code == 0
    assert capsys.readouterr().out.strip() == equivalents.frontend_fingerprint(
        source=FRONTEND_SOURCE, **FRONTEND_IDENTITY
    )


def test_cli_prints_the_backend_fingerprint_of_a_mutant(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _backend_tree(tmp_path)

    code = equivalents.main(
        [
            "fingerprint-backend",
            "--path",
            "app/services/example.py",
            "--mutant",
            MUTANT,
            "--mutmut-version",
            "3.8.0",
            "--root",
            str(tmp_path),
        ]
    )

    assert code == 0
    assert capsys.readouterr().out.strip() == equivalents.backend_fingerprint(
        path="app/services/example.py",
        mutant=MUTANT,
        mutmut_version="3.8.0",
        function_source=equivalents.backend_function_source(BACKEND_SOURCE, MUTANT),
    )


def test_cli_backend_fingerprint_needs_a_version_when_mutmut_is_absent(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(equivalents, "installed_mutmut_version", lambda: None)
    _backend_tree(tmp_path)

    code = equivalents.main(
        [
            "fingerprint-backend",
            "--path",
            "app/services/example.py",
            "--mutant",
            MUTANT,
            "--root",
            str(tmp_path),
        ]
    )

    assert code == 1
    assert "pass --mutmut-version" in capsys.readouterr().err


def test_cli_reports_unreadable_sources(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = equivalents.main(
        [
            "fingerprint-frontend",
            "--path",
            "frontend/src/missing.ts",
            "--mutator",
            "BooleanLiteral",
            "--replacement",
            "false",
            "--start",
            "0:0",
            "--end",
            "0:1",
            "--root",
            str(tmp_path),
        ]
    )

    assert code == 1
    assert capsys.readouterr().err.startswith("ERROR:")


def test_cli_rejects_a_malformed_position(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit):
        equivalents.main(
            [
                "fingerprint-frontend",
                "--path",
                "frontend/src/a.ts",
                "--mutator",
                "m",
                "--replacement",
                "r",
                "--start",
                "1-2",
                "--end",
                "1:3",
            ]
        )

    assert "LINE:COLUMN" in capsys.readouterr().err
