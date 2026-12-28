"""The revision that erases the rows of the removed notification queue."""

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
        "notification_queue_retire",
        VERSIONS / "202612270002_retire_notification_queue_jobs.py",
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _retained() -> sa.MetaData:
    metadata = sa.MetaData()
    sa.Table("users", metadata, sa.Column("id", sa.UUID(), primary_key=True))
    return build_migration_metadata(metadata, dialect_name="postgresql")


def test_revision_follows_the_push_sign_in_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612270002"
    assert migration.down_revision == "202612270001"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_erases_the_rows_and_records_it_on_the_table() -> None:
    assert _statements(_migration().upgrade) == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        "TRUNCATE TABLE public.notification_queue_jobs",
        "COMMENT ON TABLE public.notification_queue_jobs IS "
        "'The rows of the removed notification queue administration were erased; "
        "a later revision drops this table.'",
    ]


def test_migration_metadata_declares_the_comment_the_upgrade_sets() -> None:
    """``alembic check`` fails when the database has a comment nothing declares."""
    comment = _retained().tables["notification_queue_jobs"].comment

    assert _statements(_migration().upgrade)[-1] == (
        f"COMMENT ON TABLE public.notification_queue_jobs IS '{comment}'"
    )


def test_the_table_keeps_the_columns_an_earlier_release_reads() -> None:
    table = _retained().tables["notification_queue_jobs"]

    assert [(column.name, column.nullable) for column in table.columns] == [
        ("kind", False),
        ("record_id", False),
        ("locale", True),
        ("enqueued_at", False),
        ("claimed_at", True),
        ("attempts", False),
        ("last_error", True),
        ("next_retry_at", True),
        ("dead_lettered", False),
        ("id", False),
    ]
    assert {index.name for index in table.indexes} == {
        "ix_notification_queue_jobs_claimed_at",
        "ix_notification_queue_jobs_dead_lettered",
        "ix_notification_queue_jobs_kind",
        "ix_notification_queue_jobs_kind_record",
        "ix_notification_queue_jobs_next_retry_at",
        "ix_notification_queue_jobs_pending_claim",
    }


def test_downgrade_only_removes_the_table_comment() -> None:
    assert _statements(_migration().downgrade) == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        "COMMENT ON TABLE public.notification_queue_jobs IS NULL",
    ]
