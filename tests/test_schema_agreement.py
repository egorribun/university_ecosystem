"""The model-versus-migration comparison reports every catalog difference."""

from __future__ import annotations

import pytest

from tests.fixtures.schema_agreement import (
    ALLOWED_MIGRATION_ONLY_CHECKS,
    REPORT_ONLY_KINDS,
    SchemaFacts,
    blocking,
    disagreements,
    normalize_check,
    split_index,
)

_ANY_BARE = (
    "CHECK (((kind)::text = ANY (ARRAY[('event'::character varying)::text, "
    "('news'::character varying)::text])))"
)
_ANY_CAST = (
    "CHECK (((kind)::text = ANY ((ARRAY['event'::character varying, "
    "'news'::character varying])::text[])))"
)
_LENGTH = "CHECK ((length((title)::text) <= 512))"


def _facts(
    columns: dict[tuple[str, str], str] | None = None,
    checks: dict[tuple[str, str], tuple[str, bool]] | None = None,
) -> SchemaFacts:
    objects = {("column", *key): value for key, value in (columns or {}).items()}
    return SchemaFacts(objects=objects, checks=checks or {})


def test_both_deparsed_spellings_of_an_in_list_compare_equal() -> None:
    assert normalize_check(_ANY_BARE) == normalize_check(_ANY_CAST) == _ANY_CAST


def test_a_different_value_list_stays_different_after_normalizing() -> None:
    other = _ANY_BARE.replace("'news'", "'story'")
    assert normalize_check(other) != normalize_check(_ANY_CAST)


def test_plain_definitions_are_left_alone() -> None:
    assert normalize_check(_LENGTH) == _LENGTH


def test_not_valid_is_reported_through_the_flag_not_the_definition() -> None:
    assert normalize_check(f"{_LENGTH} NOT VALID") == _LENGTH


def test_identical_schemas_agree() -> None:
    facts = _facts(
        {("events", "title"): "character varying"},
        {("events", "ck_events_title_max_length"): (_LENGTH, True)},
    )
    assert disagreements(facts, facts) == []


def test_a_length_only_the_models_declare_is_reported() -> None:
    model = _facts({("events", "title"): "character varying(512)"})
    migrated = _facts({("events", "title"): "character varying"})
    assert disagreements(model, migrated) == [
        "column events.title: models character varying(512), "
        "migrations character varying"
    ]


def test_a_column_missing_on_one_side_is_reported() -> None:
    model = _facts({("events", "title"): "character varying"})
    assert disagreements(model, _facts()) == [
        "column events.title: models character varying, migrations absent"
    ]
    assert disagreements(_facts(), model) == [
        "column events.title: models absent, migrations character varying"
    ]


def test_a_check_only_the_models_declare_is_reported() -> None:
    model = _facts(checks={("events", "ck_events_title_max_length"): (_LENGTH, True)})
    assert disagreements(model, _facts()) == [
        "check events.ck_events_title_max_length: only the models declare it"
    ]


def test_a_check_only_the_migrations_create_is_reported() -> None:
    migrated = _facts(
        checks={("events", "ck_events_title_max_length"): (_LENGTH, True)}
    )
    assert disagreements(_facts(), migrated) == [
        "check events.ck_events_title_max_length: only the migrations create it"
    ]


def test_the_allowed_migration_only_checks_are_not_reported() -> None:
    name = "ck_active_sessions_signing_key_not_null"
    assert name in ALLOWED_MIGRATION_ONLY_CHECKS
    assert "ck_mfa_challenges_flow_not_null" in ALLOWED_MIGRATION_ONLY_CHECKS
    migrated = _facts(
        checks={("active_sessions", name): ("CHECK ((signing_key IS NOT NULL))", True)}
    )
    assert disagreements(_facts(), migrated) == []


def test_a_changed_check_definition_is_reported() -> None:
    model = _facts(checks={("events", "ck_events_title_max_length"): (_LENGTH, True)})
    migrated = _facts(
        checks={
            ("events", "ck_events_title_max_length"): (
                _LENGTH.replace("512", "511"),
                True,
            )
        }
    )
    assert disagreements(model, migrated) == [
        f"check events.ck_events_title_max_length: models {_LENGTH}, "
        f"migrations {_LENGTH.replace('512', '511')}"
    ]


def test_a_check_left_not_valid_is_reported() -> None:
    model = _facts(checks={("events", "ck_events_title_max_length"): (_LENGTH, True)})
    migrated = _facts(
        checks={("events", "ck_events_title_max_length"): (_LENGTH, False)}
    )
    assert disagreements(model, migrated) == [
        "check events.ck_events_title_max_length: migrations leave it NOT VALID"
    ]


@pytest.mark.parametrize(
    ("definition", "expected"),
    [
        (
            "CREATE INDEX a ON ONLY public.t USING btree (x)",
            ("CREATE INDEX a ON public.t USING btree (x)", "none"),
        ),
        (
            "CREATE INDEX a ON public.t USING btree (x) WHERE (x IS NOT NULL)",
            ("CREATE INDEX a ON public.t USING btree (x)", "WHERE (x IS NOT NULL)"),
        ),
        (
            "CREATE INDEX a ON public.t USING hnsw (x) WITH (m='16') WHERE (x > 0)",
            (
                "CREATE INDEX a ON public.t USING hnsw (x)",
                "WITH (m='16') WHERE (x > 0)",
            ),
        ),
    ],
)
def test_an_index_definition_splits_into_structure_and_options(
    definition: str, expected: tuple[str, str]
) -> None:
    assert split_index(definition) == expected


def test_an_enum_label_is_blocking_only_when_the_migrations_lack_it() -> None:
    declared = SchemaFacts(
        objects={("enum label", "userrole", "student"): "declared"}, checks={}
    )
    missing = disagreements(declared, _facts())
    extra = disagreements(_facts(), declared)

    assert missing == [
        "enum label userrole.student: models declared, migrations absent"
    ]
    assert extra == [
        "extra enum label userrole.student: models absent, migrations declared"
    ]
    assert blocking(missing) == missing
    assert blocking(extra) == []


def test_only_the_report_only_kinds_are_dropped() -> None:
    lines = [f"{kind} events: models a, migrations b" for kind in REPORT_ONLY_KINDS]
    kept = [
        "index events.ix: models a, migrations b",
        "nullability events.title: models NOT NULL, migrations NULL",
    ]
    assert blocking(lines + kept) == kept
