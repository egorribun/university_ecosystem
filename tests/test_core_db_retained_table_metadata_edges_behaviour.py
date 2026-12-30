"""Behavioural tests for migration metadata built from retained schemas."""

from __future__ import annotations

import pytest
import sqlalchemy as sa
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext

from app.core.db.retained_table_metadata import build_migration_metadata


def test_competing_retained_column_raises_exact_ownership_error() -> None:
    runtime_metadata = sa.MetaData()
    sa.Table(
        "failed_login_attempts",
        runtime_metadata,
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("user_agent", sa.String(512)),
    )

    with pytest.raises(ValueError) as exc_info:
        build_migration_metadata(runtime_metadata, dialect_name="postgresql")

    assert (
        str(exc_info.value) == "Retained column has competing runtime ownership: "
        "failed_login_attempts.user_agent"
    )


def test_retained_tables_and_columns_keep_explicit_index_names_under_custom_convention() -> (
    None
):
    runtime_metadata = sa.MetaData(
        naming_convention={"ix": "custom_ix_%(table_name)s_%(column_0_name)s"}
    )
    sa.Table("users", runtime_metadata, sa.Column("id", sa.UUID(), primary_key=True))
    sa.Table(
        "trusted_devices",
        runtime_metadata,
        sa.Column("id", sa.Integer(), primary_key=True),
    )

    migration_metadata = build_migration_metadata(
        runtime_metadata, dialect_name="postgresql"
    )

    assert {
        index.name for index in migration_metadata.tables["trusted_devices"].indexes
    } == {"ix_trusted_devices_last_used_at"}
    assert {
        index.name
        for index in migration_metadata.tables["notification_queue_jobs"].indexes
    } == {
        "ix_notification_queue_jobs_claimed_at",
        "ix_notification_queue_jobs_dead_lettered",
        "ix_notification_queue_jobs_kind",
        "ix_notification_queue_jobs_next_retry_at",
        "ix_notification_queue_jobs_kind_record",
        "ix_notification_queue_jobs_pending_claim",
    }
    assert {
        index.name for index in migration_metadata.tables["login_history"].indexes
    } == {
        "ix_login_history_created_at",
        "ix_login_history_user_id",
    }


def test_retained_tables_preserve_exact_comments_and_boolean_nullability() -> None:
    runtime_metadata = sa.MetaData()
    sa.Table("users", runtime_metadata, sa.Column("id", sa.UUID(), primary_key=True))

    migration_metadata = build_migration_metadata(
        runtime_metadata, dialect_name="postgresql"
    )

    queue_jobs = migration_metadata.tables["notification_queue_jobs"]
    assert queue_jobs.comment == (
        "The rows of the removed notification queue administration were erased; "
        "a later revision drops this table."
    )
    for col_name in (
        "kind",
        "record_id",
        "enqueued_at",
        "attempts",
        "dead_lettered",
        "id",
    ):
        assert queue_jobs.c[col_name].nullable is False
    for col_name in ("locale", "claimed_at", "last_error", "next_retry_at"):
        assert queue_jobs.c[col_name].nullable is True

    login_history = migration_metadata.tables["login_history"]
    assert login_history.comment == (
        "The data of the removed login history was erased; "
        "a later revision drops this table."
    )
    for col_name in (
        "ip_address",
        "status",
        "created_at",
        "is_suspicious",
        "id",
        "user_id",
    ):
        assert login_history.c[col_name].nullable is False
    for col_name in ("user_agent", "country", "city", "latitude", "longitude"):
        assert login_history.c[col_name].nullable is True


def test_explicit_column_nullability_is_detected_by_alembic_drift_comparison() -> None:
    runtime_metadata = sa.MetaData()
    sa.Table("users", runtime_metadata, sa.Column("id", sa.UUID(), primary_key=True))
    sa.Table(
        "failed_login_attempts",
        runtime_metadata,
        sa.Column("id", sa.Integer(), primary_key=True),
    )

    target = build_migration_metadata(runtime_metadata, dialect_name="sqlite")

    db_meta = sa.MetaData()
    sa.Table(
        "failed_login_attempts",
        db_meta,
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "user_agent",
            sa.String(512),
            sa.Computed("'x'", persisted=True),
            nullable=False,
        ),
    )
    sa.Table(
        "notification_queue_jobs",
        db_meta,
        sa.Column(
            "id",
            sa.String(36),
            sa.Computed("'x'", persisted=True),
            nullable=True,
        ),
        sa.Column("kind", sa.String(50), nullable=False),
    )
    sa.Table(
        "login_history",
        db_meta,
        sa.Column(
            "id",
            sa.String(36),
            sa.Computed("'x'", persisted=True),
            nullable=True,
        ),
        sa.Column("status", sa.String(20), nullable=False),
    )

    engine = sa.create_engine("sqlite:///:memory:")
    try:
        with engine.connect() as conn:
            db_meta.create_all(conn)
            diffs = compare_metadata(MigrationContext.configure(conn), target)
    finally:
        engine.dispose()

    modify_nullable: set[tuple[object, object, object, object]] = set()
    for diff in diffs:
        entries = diff if isinstance(diff, list) else [diff]
        for entry in entries:
            if isinstance(entry, tuple) and entry and entry[0] == "modify_nullable":
                modify_nullable.add((entry[2], entry[3], entry[5], entry[6]))

    assert {
        ("failed_login_attempts", "user_agent", False, True),
        ("notification_queue_jobs", "id", True, False),
        ("login_history", "id", True, False),
    } <= modify_nullable
