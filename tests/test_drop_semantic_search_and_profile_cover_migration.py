"""The revision that drops unused data, and the downgrade that restores its shape."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import app.models as models
from app.core.db.retained_table_metadata import build_migration_metadata
from tests.test_bound_text_columns_migration import _statements

VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"
TIMEOUTS = [
    "SET LOCAL lock_timeout = '10s'",
    "SET LOCAL statement_timeout = '60s'",
]


def _revision(filename: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        f"data_drop_{filename.split('_', 1)[0]}", VERSIONS / filename
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _migration() -> ModuleType:
    return _revision("202612260001_drop_semantic_search_and_profile_cover.py")


def _flat(statement: str) -> str:
    return " ".join(statement.split()).replace("( ", "(").replace(" )", ")")


def test_revision_follows_the_news_body_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612260001"
    assert migration.down_revision == "202612220005"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_drops_exactly_the_named_objects() -> None:
    assert _statements(_migration().upgrade) == [
        *TIMEOUTS,
        "ALTER TABLE public.events DROP COLUMN IF EXISTS embedding",
        "ALTER TABLE public.news DROP COLUMN IF EXISTS embedding",
        "DROP TABLE IF EXISTS public.vector_chunks",
        "ALTER TABLE public.user_profiles DROP COLUMN IF EXISTS cover_url",
        "DROP TABLE IF EXISTS public.cwv_observations",
    ]


def test_no_model_or_retained_table_keeps_a_dropped_object() -> None:
    target = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    assert {"events", "news", "user_profiles"} <= set(target.tables)
    assert "vector_chunks" not in target.tables
    assert "cwv_observations" not in target.tables
    assert "cover_url" not in target.tables["user_profiles"].columns
    assert [
        table.name for table in target.tables.values() if "embedding" in table.columns
    ] == []


def test_downgrade_restores_the_structure_of_the_baseline() -> None:
    statements = [_flat(s) for s in _statements(_migration().downgrade)]
    assert statements[:2] == TIMEOUTS
    assert statements[2:5] == [
        "ALTER TABLE public.events "
        "ADD COLUMN IF NOT EXISTS embedding public.vector(1536)",
        "ALTER TABLE public.news "
        "ADD COLUMN IF NOT EXISTS embedding public.vector(1536)",
        "ALTER TABLE public.user_profiles "
        "ADD COLUMN IF NOT EXISTS cover_url character varying(2048)",
    ]

    baseline = _revision("202611020000_mvp_baseline.py")
    [profiles] = [
        s for s in baseline._TABLES if "CREATE TABLE public.user_profiles (" in s
    ]
    assert "cover_url character varying(2048)," in profiles
    [chunks] = [
        _flat(s) for s in baseline._TABLES if "CREATE TABLE public.vector_chunks (" in s
    ]
    assert statements[5] == chunks.replace(
        "CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ", 1
    )

    [cwv_table] = [
        _flat(s)
        for s in baseline._TABLES
        if "CREATE TABLE public.cwv_observations (" in s
    ]
    cwv_unique = [
        _flat(s).split(" ADD CONSTRAINT ", 1)[1]
        for s in baseline._CONSTRAINTS
        if "ALTER TABLE ONLY public.cwv_observations " in _flat(s)
    ]
    assert len(cwv_unique) == 4
    expected_cwv = (
        cwv_table.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ", 1)[:-1]
        + ", "
        + ", ".join(f"CONSTRAINT {constraint}" for constraint in cwv_unique)
        + ")"
    )
    assert statements[6] == expected_cwv
    for section in (
        baseline._ROW_LEVEL_SECURITY,
        baseline._POLICIES,
        baseline._FOREIGN_KEYS,
        baseline._TRIGGERS,
        baseline._PG_CRON_STATEMENTS,
    ):
        assert not [item for item in section if "cwv_observations" in item]

    indexes = [
        _flat(s).replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ", 1)
        for s in baseline._INDEXES
        if any(
            marker in s
            for marker in (
                " ix_events_embedding ",
                " ix_news_embedding ",
                " ON public.vector_chunks ",
                " ON public.cwv_observations ",
            )
        )
    ]
    assert len(indexes) == 13
    assert sorted(statements[7:]) == sorted(indexes)
