"""The bounds and CHECK constraints revision agrees with the models and orders its DDL."""

from __future__ import annotations

import importlib.util
import io
from pathlib import Path
from types import ModuleType

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

import app.models as models

ROOT = Path(__file__).resolve().parents[1]
VERSIONS = ROOT / "alembic" / "versions"
MIGRATION_PATH = VERSIONS / "202612130001_bound_text_columns_and_add_checks.py"

# Columns whose closed vocabulary CHECK already bounds the length.
VOCABULARY_COLUMNS = frozenset(
    {
        ("schedule", "weekday"),
        ("schedule", "parity"),
        ("invite_codes", "role"),
        ("users", "notification_language"),
    }
)

# Tables a later revision drops (202612220002), so no model maps them any more.
DROPPED_TABLES = frozenset({"spotify_integrations"})

# Checks a later revision replaces (202612290003), so the model carries the new text.
_SUPERSEDED_CHECKS = frozenset({("schedule", "ck_schedule_weekday_valid")})


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "bound_text_columns_successor", MIGRATION_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _statements(operation: object) -> list[str]:
    assert callable(operation)
    output = io.StringIO()
    # The named paramstyle is what Alembic's offline mode uses; it keeps ``%`` as is.
    context = MigrationContext.configure(
        dialect_name="postgresql",
        dialect_opts={"paramstyle": "named"},
        opts={"as_sql": True, "output_buffer": output},
    )
    with Operations.context(context):
        operation()
    return [
        " ".join(statement.split())
        for statement in output.getvalue().split(";\n\n")
        if statement.strip()
    ]


def _model_checks() -> dict[tuple[str, str], str]:
    return {
        (table.name, constraint.name): constraint.sqltext.text
        for table in models.Base.metadata.tables.values()
        for constraint in table.constraints
        if isinstance(constraint, sa.CheckConstraint) and constraint.name
    }


def test_successor_follows_the_push_binding_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612130001"
    assert migration.down_revision == "202611200001"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_locks_checks_and_then_adds_each_constraint_in_order() -> None:
    migration = _migration()
    statements = _statements(migration.upgrade)
    constraints = migration._constraints()

    assert statements[:2] == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
    ]
    tables = sorted({table for table, _, _ in constraints})
    locks = statements[2 : 2 + len(tables)]
    assert locks == [
        f"LOCK TABLE public.{table} IN ACCESS EXCLUSIVE MODE" for table in tables
    ]
    preflight = statements[2 + len(tables)]
    assert preflight.startswith("DO $$ DECLARE")
    ddl = statements[3 + len(tables) :]
    expected: list[str] = []
    for table, name, condition in constraints:
        expected += [
            f"ALTER TABLE public.{table} DROP CONSTRAINT IF EXISTS {name}",
            f"ALTER TABLE public.{table} ADD CONSTRAINT {name} "
            f"CHECK ({' '.join(condition.split())}) NOT VALID",
        ]
    assert ddl[: len(expected)] == expected


def test_every_validation_runs_after_the_adding_transaction_commits() -> None:
    """Squawk's constraint-missing-not-valid rule: ADD ... NOT VALID and VALIDATE
    CONSTRAINT must not share a transaction, or the validation scan keeps the
    ACCESS EXCLUSIVE lock that the ADD took."""
    migration = _migration()
    statements = _statements(migration.upgrade)
    constraints = migration._constraints()

    commit = statements.index("COMMIT")
    assert statements.count("COMMIT") == 1
    assert statements.count("BEGIN") == 1
    added = [i for i, s in enumerate(statements) if "NOT VALID" in s]
    validated = [i for i, s in enumerate(statements) if "VALIDATE CONSTRAINT" in s]
    assert len(added) == len(validated) == len(constraints)
    assert max(added) < commit < min(validated)
    # Validation statements are standalone, between the commit and the next BEGIN.
    assert statements[commit + 1 :] == [
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '60s'",
        *(
            f"ALTER TABLE public.{table} VALIDATE CONSTRAINT {name}"
            for table, name, _ in constraints
        ),
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
    ]


def test_preflight_raises_before_any_change_and_quotes_its_data() -> None:
    migration = _migration()
    sql = migration._preflight_sql()

    for table, column, limit in migration._LENGTH_LIMITS:
        assert f"('{table}', '{column}', {limit})" in sql
    # A condition keeps its own quotes by doubling them inside the VALUES literal.
    assert "'url LIKE ''http://%'' OR url LIKE ''https://%'''" in sql
    assert "__LENGTH_ROWS__" not in sql
    assert "__CHECK_ROWS__" not in sql
    assert sql.count("RAISE EXCEPTION") == 2
    assert "ALTER TABLE" not in sql
    assert migration._literal("it's") == "'it''s'"


def test_downgrade_drops_only_what_the_upgrade_adds() -> None:
    migration = _migration()
    statements = _statements(migration.downgrade)
    constraints = migration._constraints()

    assert statements[:2] == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
    ]
    assert statements[2:] == [
        f"ALTER TABLE public.{table} DROP CONSTRAINT IF EXISTS {name}"
        for table, name, _ in reversed(constraints)
    ]
    assert not any("ADD CONSTRAINT" in statement for statement in statements)


def test_every_constraint_matches_the_model_declaration() -> None:
    migration = _migration()
    model_checks = _model_checks()

    for table, name, condition in migration._constraints():
        if table in DROPPED_TABLES or (table, name) in _SUPERSEDED_CHECKS:
            continue
        assert model_checks[(table, name)] == condition
        assert len(name) <= 63


def test_every_model_check_is_created_by_a_revision() -> None:
    migration = _migration()
    created = {(table, name) for table, name, _ in migration._constraints()}
    sources = "\n".join(
        path.read_text(encoding="utf-8") for path in VERSIONS.glob("*.py")
    )

    missing = [
        f"{table}.{name}"
        for (table, name) in _model_checks()
        if (table, name) not in created and name not in sources
    ]
    assert missing == []


@pytest.mark.parametrize(
    ("table", "column", "limit"),
    [bound for bound in _migration()._LENGTH_LIMITS if bound[0] not in DROPPED_TABLES],
)
def test_bounded_column_is_an_unbounded_string_with_a_matching_check(
    table: str, column: str, limit: int
) -> None:
    mapped = models.Base.metadata.tables[table].c[column]
    assert type(mapped.type) is sa.String
    assert mapped.type.length is None
    assert _model_checks()[(table, f"ck_{table}_{column}_max_length")] == (
        f"length({column}) <= {limit}"
    )


def test_no_text_column_is_left_without_a_bound() -> None:
    """A new ``String()`` column needs a length CHECK (and so a migration) or a vocabulary CHECK."""
    checks = _model_checks()
    unbounded = [
        f"{table.name}.{column.name}"
        for table in models.Base.metadata.tables.values()
        for column in table.columns
        if type(column.type) is sa.String
        and column.type.length is None
        and (table.name, f"ck_{table.name}_{column.name}_max_length") not in checks
        and (table.name, column.name) not in VOCABULARY_COLUMNS
    ]
    assert unbounded == []


@pytest.mark.parametrize(("table", "column"), sorted(VOCABULARY_COLUMNS))
def test_vocabulary_column_is_bounded_by_its_domain_check(
    table: str, column: str
) -> None:
    mapped = models.Base.metadata.tables[table].c[column]
    assert mapped.type.length is None
    vocabulary_checks = [
        text
        for (check_table, _), text in _model_checks().items()
        if check_table == table and text.startswith(f"{column} IN (")
    ]
    assert len(vocabulary_checks) == 1


def test_no_model_column_keeps_a_length_the_baseline_never_applied() -> None:
    """A ``String(n)`` model column needs the same ``varchar(n)`` in the baseline DDL."""
    spec = importlib.util.spec_from_file_location(
        "baseline_for_lengths", VERSIONS / "202611020000_mvp_baseline.py"
    )
    assert spec is not None and spec.loader is not None
    baseline = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(baseline)
    created = {
        statement.split(" (", 1)[0].removeprefix("CREATE TABLE public."): statement
        for statement in (*baseline._TABLES, *baseline._DELIVERY_ONCE_TABLE)
        if statement.startswith("CREATE TABLE public.")
    }
    bounded = [
        (table.name, column.name, column.type.length)
        for table in models.Base.metadata.tables.values()
        for column in table.columns
        if type(column.type) is sa.String and column.type.length is not None
    ]

    assert bounded, "the models no longer declare any bounded String column"
    unapplied = [
        f"{table}.{column}({length})"
        for table, column, length in bounded
        if table in created
        and f"    {column} character varying" in created[table]
        and f"    {column} character varying({length})" not in created[table]
    ]
    assert unapplied == []
