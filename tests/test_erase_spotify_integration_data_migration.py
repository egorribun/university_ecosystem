"""The revision that erases the data of the removed Spotify integration."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import app.models as models
from app.core.db.retained_table_metadata import (
    RETAINED_TABLES,
    build_migration_metadata,
)
from tests.test_bound_text_columns_migration import _statements

VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"
TABLE = "spotify_integrations"


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "spotify_erase", VERSIONS / "202612220001_erase_spotify_integration_data.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_revision_follows_the_join_time_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612220001"
    assert migration.down_revision == "202612140001"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_only_deletes_the_rows() -> None:
    assert _statements(_migration().upgrade) == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        "DELETE FROM public.spotify_integrations",
    ]


def test_downgrade_changes_nothing() -> None:
    assert _statements(_migration().downgrade) == []


def test_only_migrations_own_the_emptied_table() -> None:
    assert TABLE not in models.Base.metadata.tables
    assert TABLE in RETAINED_TABLES
    retained = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    assert retained.tables[TABLE].info["retained_by_revision"] == "202611020000"
