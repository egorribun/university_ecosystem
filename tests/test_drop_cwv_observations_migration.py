"""The revision that drops browser speed measurements, and the downgrade."""

from __future__ import annotations

from types import ModuleType

import app.models as models
from app.core.db.retained_table_metadata import build_migration_metadata
from tests.test_bound_text_columns_migration import _statements
from tests.test_drop_semantic_search_and_profile_cover_migration import (
    TIMEOUTS,
    _flat,
    _revision,
)


def _migration() -> ModuleType:
    return _revision("202612270010_drop_cwv_observations.py")


def test_revision_follows_the_login_history_erasure() -> None:
    migration = _migration()
    assert migration.revision == "202612270010"
    assert migration.down_revision == "202612270003"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_drops_only_the_measurement_table() -> None:
    assert _statements(_migration().upgrade) == [
        *TIMEOUTS,
        "DROP TABLE IF EXISTS public.cwv_observations",
    ]


def test_no_model_or_retained_table_keeps_the_dropped_table() -> None:
    target = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    assert "cwv_observations" not in target.tables


def test_downgrade_restores_the_table_of_the_baseline() -> None:
    statements = [_flat(s) for s in _statements(_migration().downgrade)]
    assert statements[:2] == TIMEOUTS

    baseline = _revision("202611020000_mvp_baseline.py")
    [table] = [
        _flat(s)
        for s in baseline._TABLES
        if "CREATE TABLE public.cwv_observations (" in s
    ]
    unique = [
        _flat(s).split(" ADD CONSTRAINT ", 1)[1]
        for s in baseline._CONSTRAINTS
        if "ALTER TABLE ONLY public.cwv_observations " in _flat(s)
    ]
    assert len(unique) == 4
    assert statements[2] == (
        table.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ", 1)[:-1]
        + ", "
        + ", ".join(f"CONSTRAINT {constraint}" for constraint in unique)
        + ")"
    )
    indexes = [
        _flat(s).replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ", 1)
        for s in baseline._INDEXES
        if " ON public.cwv_observations " in s
    ]
    assert len(indexes) == 2
    assert sorted(statements[3:]) == sorted(indexes)
    for section in (
        baseline._ROW_LEVEL_SECURITY,
        baseline._POLICIES,
        baseline._FOREIGN_KEYS,
        baseline._TRIGGERS,
        baseline._PG_CRON_STATEMENTS,
    ):
        assert not [item for item in section if "cwv_observations" in item]
