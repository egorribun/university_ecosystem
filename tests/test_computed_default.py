"""Alembic compares the model against the migrated search expression."""

from __future__ import annotations

import importlib.util
import warnings
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from alembic.autogenerate.api import AutogenContext
from alembic.autogenerate.compare.server_defaults import _compare_computed_default
from alembic.migration import MigrationContext
from alembic.operations.ops import AlterColumnOp
from sqlalchemy.dialects import postgresql

import app.models as models
from app.core.db.retained_table_metadata import build_migration_metadata

_LAST_CHANGE = (
    Path(__file__).resolve().parents[1]
    / "alembic"
    / "versions"
    / "202612270020_search_news_and_events_in_postgresql.py"
)


def _migrated_search_expression() -> str:
    """The expression that the migrations leave on ``events.search_vector``."""
    spec = importlib.util.spec_from_file_location("search_migration", _LAST_CHANGE)
    assert spec is not None and spec.loader is not None
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    return migration._EVENT_WORDS


def _computed_comparison_warnings(model_column: sa.Column[Any]) -> list[str]:
    metadata = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    context = MigrationContext.configure(dialect=postgresql.dialect())
    autogen = AutogenContext(context, metadata=metadata)
    migrated_column = sa.Column(
        "search_vector",
        postgresql.TSVECTOR(),
        sa.Computed(_migrated_search_expression(), persisted=True),
    )
    with warnings.catch_warnings(record=True) as recorded:
        warnings.simplefilter("always")
        _compare_computed_default(
            autogen,
            AlterColumnOp("events", "search_vector"),
            None,
            "events",
            "search_vector",
            migrated_column,
            model_column,
        )
    return [str(item.message) for item in recorded]


def test_event_search_computed_default_matches_migrations_in_alembic() -> None:
    metadata = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    assert (
        _computed_comparison_warnings(metadata.tables["events"].c.search_vector) == []
    )


def test_computed_comparator_reports_changed_search_input() -> None:
    metadata = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    original = metadata.tables["events"].c.search_vector.computed
    assert original is not None
    expression = str(original.sqltext)
    changed = expression.replace("coalesce(about_en,", "coalesce(about,")
    assert changed != expression
    model_column = sa.Column(
        "search_vector", postgresql.TSVECTOR(), sa.Computed(changed, persisted=True)
    )
    assert _computed_comparison_warnings(model_column) == [
        "Computed default on events.search_vector cannot be modified"
    ]
