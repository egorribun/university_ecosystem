"""Behavioral tests for retained table comments and ownership checks."""

from __future__ import annotations

import pytest
import sqlalchemy as sa

from app.core.db.retained_table_metadata import build_migration_metadata


def _runtime_metadata() -> sa.MetaData:
    metadata = sa.MetaData()
    sa.Table("users", metadata, sa.Column("id", sa.UUID(), primary_key=True))
    return metadata


def test_retained_tables_preserve_exact_comments_and_revision_metadata() -> None:
    metadata = build_migration_metadata(_runtime_metadata(), dialect_name="postgresql")

    notification_queue_jobs = metadata.tables["notification_queue_jobs"]
    login_history = metadata.tables["login_history"]

    assert notification_queue_jobs.comment == (
        "The rows of the removed notification queue administration were erased; "
        "a later revision drops this table."
    )
    assert login_history.comment == (
        "The data of the removed login history was erased; "
        "a later revision drops this table."
    )
    assert notification_queue_jobs.info["retained_by_revision"] == "202611020000"
    assert login_history.info["retained_by_revision"] == "202611020000"


def test_competing_retained_column_reports_exact_ownership_error() -> None:
    runtime = _runtime_metadata()
    sa.Table(
        "recovery_codes",
        runtime,
        sa.Column("id", sa.UUID(), primary_key=True),
        sa.Column("used_at", sa.DateTime(timezone=True)),
    )

    with pytest.raises(ValueError) as exc_info:
        build_migration_metadata(runtime, dialect_name="postgresql")

    assert str(exc_info.value) == (
        "Retained column has competing runtime ownership: recovery_codes.used_at"
    )
