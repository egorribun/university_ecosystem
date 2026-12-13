"""Compare the schema the models create with the schema the migrations produce.

``alembic check`` cannot catch two kinds of drift: Alembic ignores a length that only
the models declare (a ``String(512)`` model column against an unbounded ``varchar``
column), and it does not compare CHECK constraints at all. This module reads both
facts straight from the PostgreSQL catalogs of two databases, one built from the
models and one built by ``alembic upgrade head``, so a disagreement fails a test
instead of reaching production.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass

import sqlalchemy as sa

from app.core.db import schema_drift

# Character columns of ordinary and partitioned parent tables (never partitions).
_TEXT_COLUMNS = sa.text(
    """
    SELECT c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod)
    FROM pg_catalog.pg_attribute AS a
    JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND a.attnum > 0 AND NOT a.attisdropped
      AND (pg_catalog.format_type(a.atttypid, a.atttypmod) LIKE 'character%'
           OR pg_catalog.format_type(a.atttypid, a.atttypmod) = 'text')
    """
)
_CHECKS = sa.text(
    """
    SELECT c.relname, con.conname, pg_catalog.pg_get_constraintdef(con.oid),
           con.convalidated
    FROM pg_catalog.pg_constraint AS con
    JOIN pg_catalog.pg_class AS c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE con.contype = 'c' AND n.nspname = 'public' AND NOT c.relispartition
    """
)

IGNORED_TABLES = frozenset({"alembic_version"})

# CHECK constraints that only the migrations create. The MFA and trusted-device
# columns are nullable in the catalog and protected by a validated ``IS NOT NULL``
# check that Alembic's drift filter already knows; the signing key check repeats its
# NOT NULL column.
ALLOWED_MIGRATION_ONLY_CHECKS = frozenset(
    constraint for _, _, constraint in schema_drift._CHECK_BACKED_COLUMNS
) | {"ck_active_sessions_signing_key_not_null"}

_ARRAY_ELEMENT_CAST = re.compile(r"\(('(?:[^']|'')*'::character varying)\)::text")
_BARE_ARRAY = re.compile(r"ANY \(ARRAY\[(.*)\]\)")


@dataclass(frozen=True)
class SchemaFacts:
    """Character column types and CHECK constraints of one database."""

    text_columns: Mapping[tuple[str, str], str]
    checks: Mapping[tuple[str, str], tuple[str, bool]]


def read_facts(connection: sa.Connection) -> SchemaFacts:
    """Read the character columns and CHECK constraints of the public schema."""
    return SchemaFacts(
        text_columns={
            (table, column): column_type
            for table, column, column_type in connection.execute(_TEXT_COLUMNS)
            if table not in IGNORED_TABLES
        },
        checks={
            (table, name): (definition, validated)
            for table, name, definition, validated in connection.execute(_CHECKS)
            if table not in IGNORED_TABLES
        },
    )


def normalize_check(definition: str) -> str:
    """Give the two deparsed spellings of ``col IN ('a', 'b')`` one form.

    PostgreSQL prints ``= ANY (ARRAY[('a'::character varying)::text, ...])`` for a
    constraint created through one cast path and ``= ANY ((ARRAY['a'::character
    varying, ...])::text[])`` for another. Both keep every value, so only the
    spelling of the array is unified. A trailing ``NOT VALID`` is reported through the
    validation flag instead.
    """
    unwrapped = _ARRAY_ELEMENT_CAST.sub(r"\1", definition.removesuffix(" NOT VALID"))
    return _BARE_ARRAY.sub(r"ANY ((ARRAY[\1])::text[])", unwrapped)


def disagreements(model: SchemaFacts, migrated: SchemaFacts) -> list[str]:
    """List every length or CHECK difference between the two databases."""
    found: list[str] = []
    for key in sorted(model.text_columns.keys() | migrated.text_columns.keys()):
        expected = model.text_columns.get(key, "absent")
        actual = migrated.text_columns.get(key, "absent")
        if expected != actual:
            found.append(
                f"column {key[0]}.{key[1]}: models {expected}, migrations {actual}"
            )
    for key in sorted(model.checks.keys() | migrated.checks.keys()):
        table, name = key
        if key not in model.checks:
            if name not in ALLOWED_MIGRATION_ONLY_CHECKS:
                found.append(f"check {table}.{name}: only the migrations create it")
            continue
        if key not in migrated.checks:
            found.append(f"check {table}.{name}: only the models declare it")
            continue
        expected_definition, _ = model.checks[key]
        actual_definition, validated = migrated.checks[key]
        if normalize_check(expected_definition) != normalize_check(actual_definition):
            found.append(
                f"check {table}.{name}: models {expected_definition}, "
                f"migrations {actual_definition}"
            )
        if not validated:
            found.append(f"check {table}.{name}: migrations leave it NOT VALID")
    return found
