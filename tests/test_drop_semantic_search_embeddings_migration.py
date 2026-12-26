"""The revision that drops the embedding columns, and the downgrade that restores them."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import app.models as models
from app.core.db.retained_table_metadata import build_migration_metadata
from tests.test_bound_text_columns_migration import _statements

VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"
TABLES = ("events", "news", "vector_chunks")
TIMEOUTS = [
    "SET LOCAL lock_timeout = '10s'",
    "SET LOCAL statement_timeout = '60s'",
]


def _revision(filename: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        f"embedding_drop_{filename.split('_', 1)[0]}", VERSIONS / filename
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _migration() -> ModuleType:
    return _revision("202612260001_drop_semantic_search_embeddings.py")


def test_revision_follows_the_news_body_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612260001"
    assert migration.down_revision == "202612220005"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_only_drops_the_embedding_columns() -> None:
    assert _statements(_migration().upgrade) == [
        *TIMEOUTS,
        *(
            f"ALTER TABLE public.{table} DROP COLUMN IF EXISTS embedding"
            for table in TABLES
        ),
    ]


def test_no_model_or_retained_table_keeps_an_embedding() -> None:
    target = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    assert set(TABLES) <= set(target.tables)
    assert [
        table.name for table in target.tables.values() if "embedding" in table.columns
    ] == []


def test_downgrade_restores_every_column_and_index_of_the_baseline() -> None:
    statements = [" ".join(s.split()) for s in _statements(_migration().downgrade)]
    assert statements[:2] == TIMEOUTS
    assert statements[2:5] == [
        f"ALTER TABLE public.{table} ADD COLUMN IF NOT EXISTS "
        "embedding public.vector(1536)"
        for table in TABLES
    ]

    baseline = _revision("202611020000_mvp_baseline.py")
    created = [
        " ".join(statement.split()).replace(
            "CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ", 1
        )
        for statement in baseline._INDEXES
        if any(f" ix_{table}_embedding " in statement for table in TABLES)
    ]
    assert len(created) == len(TABLES)
    assert statements[5:] == created
