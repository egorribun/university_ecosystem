"""The revision that erases the data of the removed login history."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import sqlalchemy as sa

from app.core.db.retained_table_metadata import build_migration_metadata
from tests.test_bound_text_columns_migration import _statements

VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "login_history_erase", VERSIONS / "202612270003_erase_login_history.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_revision_follows_the_queue_retirement_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612270003"
    assert migration.down_revision == "202612270002"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_erases_the_rows_and_records_it_on_the_table() -> None:
    assert _statements(_migration().upgrade) == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        "TRUNCATE TABLE public.login_history",
        "COMMENT ON TABLE public.login_history IS "
        "'The data of the removed login history was erased; "
        "a later revision drops this table.'",
    ]


def test_migration_metadata_declares_the_comment_the_upgrade_sets() -> None:
    """``alembic check`` fails when the database has a comment nothing declares."""
    metadata = sa.MetaData()
    sa.Table("users", metadata, sa.Column("id", sa.UUID(), primary_key=True))
    retained = build_migration_metadata(metadata, dialect_name="postgresql")
    comment = retained.tables["login_history"].comment

    assert _statements(_migration().upgrade)[-1] == (
        f"COMMENT ON TABLE public.login_history IS '{comment}'"
    )


def test_downgrade_only_removes_the_table_comment() -> None:
    assert _statements(_migration().downgrade) == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        "COMMENT ON TABLE public.login_history IS NULL",
    ]
