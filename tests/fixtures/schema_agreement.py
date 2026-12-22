"""Compare the schema the models create with the schema the migrations produce.

``alembic check`` does not see a length that only the models declare, CHECK
constraints, primary keys, index predicates or enum labels. This module reads such
facts straight from the PostgreSQL catalogs of two databases, one built from the
models and one built by ``alembic upgrade head``, so a disagreement fails a test
instead of reaching production. Constraint names are not compared (the baseline
names many of them differently), only what the constraints enforce.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

import sqlalchemy as sa

from app.core.db import schema_drift

# Columns of ordinary and partitioned parent tables (never partitions).
_COLUMNS = sa.text(
    """
    SELECT c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
           a.attnotnull, a.attgenerated::text, a.attidentity::text,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid)
    FROM pg_catalog.pg_attribute AS a
    JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attrdef AS d
      ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND a.attnum > 0 AND NOT a.attisdropped
    """
)
# Primary key, unique, foreign key and exclusion constraints, without the copies
# PostgreSQL creates on partitions. The definition says when one is NOT VALID.
_KEYS = sa.text(
    """
    SELECT c.relname, con.contype::text, pg_catalog.pg_get_constraintdef(con.oid)
    FROM pg_catalog.pg_constraint AS con
    JOIN pg_catalog.pg_class AS c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE con.contype IN ('p', 'u', 'f', 'x') AND con.conparentid = 0
      AND n.nspname = 'public' AND NOT c.relispartition
    """
)
# Indexes that do not back one of the constraints above.
_INDEXES = sa.text(
    """
    SELECT c.relname, i.relname, pg_catalog.pg_get_indexdef(x.indexrelid),
           x.indisvalid
    FROM pg_catalog.pg_index AS x
    JOIN pg_catalog.pg_class AS c ON c.oid = x.indrelid
    JOIN pg_catalog.pg_class AS i ON i.oid = x.indexrelid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS con
        WHERE con.conindid = x.indexrelid AND con.contype IN ('p', 'u', 'x')
      )
    """
)
_ENUM_LABELS = sa.text(
    """
    SELECT t.typname, e.enumlabel
    FROM pg_catalog.pg_enum AS e
    JOIN pg_catalog.pg_type AS t ON t.oid = e.enumtypid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
    ORDER BY t.typname, e.enumsortorder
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
_KEY_KINDS = {
    "p": "primary key",
    "u": "unique constraint",
    "f": "foreign key",
    "x": "exclusion constraint",
}

IGNORED_TABLES = frozenset({"alembic_version"})

# Every difference between the current models and migrations, with why it does no
# harm. The PostgreSQL proof fails on any other line, and on a listed line that no
# longer appears, so this list changes together with the model or migration.
KNOWN_DIFFERENCES = (
    # The baseline declares legacy upper-case labels that no application code writes.
    "enum userrole: models student, teacher, admin, superuser, anonymous, "
    "migrations STUDENT, TEACHER, ADMIN, SUPERUSER, "
    "student, teacher, admin, superuser, anonymous",
    # m=16 and ef_construction=64 are the pgvector defaults the migrations get.
    "index options events.ix_events_embedding: "
    "models WITH (m='16', ef_construction='64'), migrations none",
    # The same pgvector defaults.
    "index options news.ix_news_embedding: "
    "models WITH (m='16', ef_construction='64'), migrations none",
    # The migrations index every job: the same queries, only a larger index.
    "index options notification_queue_jobs.ix_notification_queue_jobs_pending_claim: "
    "models WHERE ((dead_lettered = false) AND (claimed_at IS NULL)), migrations none",
    # A lookup by creator_id never asks for the NULL rows this predicate leaves out.
    "index options schedule.ix_schedule_creator_id: "
    "models none, migrations WHERE (creator_id IS NOT NULL)",
    # Generated from COALESCEd columns only, so the value is never NULL.
    "nullability events.search_vector: models NOT NULL, migrations NULL",
    # A table partitioned by attempted_at needs it in the key; ids are UUIDv7.
    "primary key failed_login_attempts: "
    "models PRIMARY KEY (id), migrations PRIMARY KEY (id, attempted_at)",
    # The same columns in another order, so the same rows are unique.
    "primary key notification_deliveries: "
    "models PRIMARY KEY (attempted_at, id), migrations PRIMARY KEY (id, attempted_at)",
    # The same columns in another order, so the same rows are unique.
    "primary key notifications: "
    "models PRIMARY KEY (created_at, id), migrations PRIMARY KEY (id, created_at)",
)

# CHECK constraints that only the migrations create. The MFA and trusted-device
# columns are nullable in the catalog and protected by a validated ``IS NOT NULL``
# check that Alembic's drift filter already knows; the signing key check repeats its
# NOT NULL column.
ALLOWED_MIGRATION_ONLY_CHECKS = frozenset(
    constraint for _, _, constraint in schema_drift._CHECK_BACKED_COLUMNS
) | {"ck_active_sessions_signing_key_not_null"}

_ARRAY_ELEMENT_CAST = re.compile(r"\(('(?:[^']|'')*'::character varying)\)::text")
_BARE_ARRAY = re.compile(r"ANY \(ARRAY\[(.*)\]\)")
# pg_get_indexdef prints storage parameters and the partial predicate last.
_INDEX_OPTIONS = re.compile(r" (?:WITH|WHERE) \(.*$")


@dataclass(frozen=True)
class SchemaFacts:
    """Catalog objects, keyed ``(kind, table or type, name)``, and CHECKs."""

    objects: Mapping[tuple[str, str, str], str]
    checks: Mapping[tuple[str, str], tuple[str, bool]]


def split_index(definition: str) -> tuple[str, str]:
    """Split ``pg_get_indexdef`` output into the index itself and its options."""
    definition = definition.replace(" ON ONLY ", " ON ", 1)
    options = _INDEX_OPTIONS.search(definition)
    if options is None:
        return definition, "none"
    return definition[: options.start()], options.group().strip()


def read_facts(connection: sa.Connection) -> SchemaFacts:
    """Read the tables, enum types and CHECK constraints of the public schema."""
    objects: dict[tuple[str, str, str], str] = {}
    check_backed = schema_drift.validated_mfa_check_columns(connection)
    for row in connection.execute(_COLUMNS):
        table, column, column_type, not_null, generated, identity, default = row
        objects["column", table, column] = column_type
        required = not_null or (table, column) in check_backed
        objects["nullability", table, column] = "NOT NULL" if required else "NULL"
        parts = (
            "generated" if generated else "",
            f"identity {identity}" if identity else "",
            "now()" if default == "CURRENT_TIMESTAMP" else default or "",
        )
        objects["default", table, column] = " ".join(filter(None, parts)) or "none"
    for table, constraint_type, definition in connection.execute(_KEYS):
        kind = _KEY_KINDS[constraint_type]
        if kind == "primary key":
            objects[kind, table, ""] = definition
        else:
            # Count them: two identical constraints are a difference too.
            key = (kind, table, definition)
            objects[key] = str(int(objects.get(key, "0")) + 1)
    for table, name, definition, valid in connection.execute(_INDEXES):
        structure, options = split_index(definition)
        objects["index", table, name] = structure if valid else f"{structure} INVALID"
        objects["index options", table, name] = options
    for type_name, label in connection.execute(_ENUM_LABELS):
        key = ("enum", type_name, "")
        objects[key] = f"{objects[key]}, {label}" if key in objects else label
    return SchemaFacts(
        objects={
            key: value for key, value in objects.items() if key[1] not in IGNORED_TABLES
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
    """List every difference between the two databases, each line led by its kind."""
    found: list[str] = []
    for key in sorted(model.objects.keys() | migrated.objects.keys()):
        expected = model.objects.get(key, "absent")
        actual = migrated.objects.get(key, "absent")
        if expected != actual:
            kind, table, name = key
            # A constraint is keyed by its definition, anything else by its name.
            separator = " " if kind in _KEY_KINDS.values() else "."
            subject = separator.join(filter(None, (table, name)))
            found.append(f"{kind} {subject}: models {expected}, migrations {actual}")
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


def unexplained(found: Sequence[str]) -> list[str]:
    """Return the unlisted differences and the listed ones that are gone."""
    return [line for line in found if line not in KNOWN_DIFFERENCES] + [
        f"listed but not found: {line}"
        for line in KNOWN_DIFFERENCES
        if line not in found
    ]


def python_default_disagreements(
    metadata: sa.MetaData, connection: sa.Connection
) -> tuple[int, list[str]]:
    """Compare every scalar ORM ``default=`` with the migrated server default.

    PostgreSQL evaluates both sides as the column type, so ``'0'::double precision``
    equals ``0``. A column without a server default is a matter of the ADR-036
    policy, which ``scripts/quality/audit_model_defaults.py`` checks. Returns the
    number of compared columns and the differences.
    """
    server_defaults = {
        (row[0], row[1]): row[6]
        for row in connection.execute(_COLUMNS)
        if row[6] is not None and not row[4]
    }
    compared = 0
    found: list[str] = []
    for table in metadata.sorted_tables:
        for column in table.columns:
            server = server_defaults.get((table.name, column.name))
            default = column.default
            if server is None or default is None or not default.is_scalar:
                continue
            values = (
                sa.literal_column(server),
                sa.literal(default.arg, column.type),
            )
            actual, expected = connection.execute(
                sa.select(
                    *(sa.cast(sa.cast(value, column.type), sa.Text) for value in values)
                )
            ).one()
            compared += 1
            if expected != actual:
                found.append(
                    f"python default {table.name}.{column.name}: "
                    f"models {expected}, migrations {actual}"
                )
    return compared, found
