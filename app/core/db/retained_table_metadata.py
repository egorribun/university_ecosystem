"""Migration-owned schemas retained after their runtime models were retired.

Keep these definitions in Alembic's target metadata until a separately reviewed
maintenance migration removes the physical tables. They remain subject to normal
autogenerate drift checks; application metadata must not reclaim them implicitly.
"""

from __future__ import annotations

from typing import Any, cast

import sqlalchemy as sa

RETAINED_TABLES = frozenset({"login_history", "notification_queue_jobs", "user_stats"})

# The squashed MVP baseline is the single revision that owns every migration-owned
# object below. It replaces the historical revisions these annotations used to name.
_BASELINE_REVISION = "202611020000"

# The MVP baseline still owns these columns after the runtime
# models stopped mapping them. Keep their FK and index in Alembic metadata so
# later autogenerate checks do not propose destructive removals. ADR-053 transfers
# only users.tenant_id back to runtime ownership, with exact shape validation.
MIGRATION_OWNED_TENANT_TABLES = (
    "groups",
    "schedule",
    "events",
    "chats",
    "messages",
    "news",
    "stories",
    "notifications",
)
_MIGRATION_OWNED_TENANT_REVISION = _BASELINE_REVISION

# Baseline columns that the application only ever wrote, so no model maps them.
# They stay until the revision that drops the login history, so that an earlier
# release keeps working during a rolling update.
_RETAINED_COLUMNS: tuple[tuple[str, str, sa.types.TypeEngine[Any]], ...] = (
    ("failed_login_attempts", "user_agent", sa.String(512)),
    ("mfa_email_deliveries", "sent_at", sa.DateTime(timezone=True)),
    ("mfa_totp_enrollments", "last_used_code_hash", sa.String(64)),
    ("mfa_totp_enrollments", "last_used_at", sa.DateTime(timezone=True)),
    ("recovery_codes", "used_at", sa.DateTime(timezone=True)),
    ("trusted_devices", "last_used_at", sa.DateTime(timezone=True)),
    ("trusted_devices", "ip_hash", sa.String(64)),
    ("trusted_devices", "ua_hash", sa.String(64)),
)

# These indexes are created by the MVP baseline rather than runtime models.
# Register only indexes that the baseline creates for the selected dialect.
_MIGRATION_OWNED_HOT_INDEXES: tuple[
    tuple[str, str, tuple[str, ...], tuple[str, ...], str], ...
] = (
    (
        "ix_chat_participants_user_id_chat_id",
        "chat_participants",
        ("user_id", "chat_id"),
        (),
        _BASELINE_REVISION,
    ),
    (
        "ix_chat_participants_chat_id_user_id",
        "chat_participants",
        ("chat_id", "user_id"),
        (),
        _BASELINE_REVISION,
    ),
    (
        "ix_messages_unread_chat_sender",
        "messages",
        ("chat_id", "sender_id"),
        ("read_status",),
        _BASELINE_REVISION,
    ),
    (
        "idx_messages_chat_pagination_covering",
        "messages",
        ("chat_id", "created_at", "id"),
        ("sender_id", "read_status"),
        _BASELINE_REVISION,
    ),
    (
        "idx_news_comment_cursor",
        "news_comments",
        ("news_id", "created_at", "id"),
        (),
        _BASELINE_REVISION,
    ),
    (
        "ix_stored_events_pending_created",
        "stored_events",
        ("created_at", "id"),
        ("processed_at",),
        _BASELINE_REVISION,
    ),
    (
        "ix_stored_events_pending_aggregate_created",
        "stored_events",
        ("aggregate_id", "created_at", "id"),
        ("processed_at",),
        _BASELINE_REVISION,
    ),
    (
        "ix_stored_events_aggregate_uuid",
        "stored_events",
        ("aggregate_id_uuid", "sequence_number"),
        ("processed_at",),
        _BASELINE_REVISION,
    ),
)
_POSTGRESQL_ONLY_HOT_INDEXES = frozenset(
    {
        "ix_chat_participants_user_id_chat_id",
        "ix_chat_participants_chat_id_user_id",
        "ix_messages_unread_chat_sender",
        "idx_messages_chat_pagination_covering",
    }
)


def build_migration_metadata(
    runtime_metadata: sa.MetaData, *, dialect_name: str
) -> sa.MetaData:
    """Copy active schemas and add migration-owned schemas for one dialect."""
    if dialect_name not in {"postgresql", "sqlite"}:
        raise ValueError(f"Unsupported migration metadata dialect: {dialect_name}")
    conflicts = RETAINED_TABLES.intersection(runtime_metadata.tables)
    if conflicts:
        raise ValueError(
            f"Retained tables have competing runtime ownership: {sorted(conflicts)}"
        )
    _validate_runtime_user_tenant_column(runtime_metadata)
    audit_table = runtime_metadata.tables.get("data_access_logs")
    if audit_table is not None:
        # Reject malformed runtime declarations before SQLAlchemy can reconcile
        # inconsistent column flags while copying their primary-key constraint.
        _validate_data_access_log_primary_key(audit_table)
    metadata = sa.MetaData(naming_convention=runtime_metadata.naming_convention)
    for table in runtime_metadata.tables.values():
        table.to_metadata(metadata)
    if audit_table is not None:
        # SQLAlchemy 2.0 does not copy conditional DDL in Table.to_metadata().
        _copy_primary_key_ddl_condition(
            audit_table.primary_key, metadata.tables["data_access_logs"].primary_key
        )
    _project_data_access_log_primary_key(metadata, dialect_name=dialect_name)
    _register_retained_tables(metadata)
    _register_retained_columns(metadata)
    _register_migration_owned_tenant_columns(metadata)
    _register_migration_owned_hot_indexes(metadata, dialect_name=dialect_name)
    for name in RETAINED_TABLES:
        metadata.tables[name].info["retained_by_revision"] = _BASELINE_REVISION
    return metadata


def _validate_data_access_log_primary_key(table: sa.Table) -> None:
    required = {"id", "created_at"}
    if not required.issubset(table.c.keys()):
        raise ValueError("Audit-log metadata is missing a primary-key column")
    names = tuple(column.name for column in table.primary_key.columns)
    recognized = (frozenset({"id"}), frozenset(required))
    if frozenset(names) not in recognized:
        raise ValueError("Audit-log metadata has an unrecognized primary key")
    flagged = frozenset(column.name for column in table.c if column.primary_key)
    if flagged != frozenset(names):
        raise ValueError("Audit-log primary-key flags disagree with its constraint")


def _copy_primary_key_ddl_condition(
    source: sa.PrimaryKeyConstraint, target: sa.PrimaryKeyConstraint
) -> None:
    conditional_ddl = getattr(source, "_ddl_if", None)
    if conditional_ddl is not None:
        target.ddl_if(
            dialect=conditional_ddl.dialect,
            callable_=conditional_ddl.callable_,
            state=conditional_ddl.state,
        )


def _project_data_access_log_primary_key(
    metadata: sa.MetaData, *, dialect_name: str
) -> None:
    """Project only the two existing audit-log PK shapes onto a metadata clone."""
    table = metadata.tables.get("data_access_logs")
    if table is None:
        return
    _validate_data_access_log_primary_key(table)
    previous = table.primary_key
    names = tuple(column.name for column in previous.columns)
    target = ("id", "created_at") if dialect_name == "postgresql" else ("id",)
    if names == target:
        return

    # to_metadata() already copied this table. Never change the runtime mapper.
    nullable = {column.name: column.nullable for column in table.c}
    for column in table.c:
        column.primary_key = column.name in target
    # The inherited Constraint API accepts a deferred-name sentinel, but the
    # PrimaryKeyConstraint annotation is narrower than its runtime contract.
    replacement = sa.PrimaryKeyConstraint(
        *(table.c[name] for name in target),
        name=cast(str | None, previous.name),
        deferrable=previous.deferrable,
        initially=previous.initially,
        info=dict(previous.info),
        **dict(previous.dialect_kwargs),
    )
    replacement.comment = previous.comment
    # Preserve the same propagated DDL listeners as Table.to_metadata().
    previous._schema_item_copy(replacement)
    _copy_primary_key_ddl_condition(previous, replacement)
    table.append_constraint(replacement)
    # PK attachment can infer NOT NULL. Preserve the original declaration so
    # nullability drift remains visible rather than being silently repaired.
    for column in table.c:
        column.nullable = nullable[column.name]


def _validate_runtime_user_tenant_column(metadata: sa.MetaData) -> None:
    """Transfer only the existing users tenant column, never normalize drift."""
    table = metadata.tables.get("users")
    if table is None or "tenants" not in metadata.tables:
        # Isolated metadata fixtures need not model the tenant registry.
        return
    diagnostic = "Runtime users tenant schema differs from the MVP baseline"
    if "tenant_id" not in table.c:
        raise ValueError(diagnostic)
    column = table.c.tenant_id
    if (
        not isinstance(column.type, sa.UUID)
        or not column.type.as_uuid
        or column.nullable is not True
        or column.primary_key
        or column.unique not in (None, False)
        or column.default is not None
        or column.server_default is not None
        or column.computed is not None
        or column.identity is not None
    ):
        raise ValueError(diagnostic)
    foreign_keys = tuple(column.foreign_keys)
    if len(foreign_keys) != 1:
        raise ValueError(diagnostic)
    foreign_key = foreign_keys[0]
    if (
        foreign_key.target_fullname != "tenants.id"
        or foreign_key.ondelete != "CASCADE"
        or foreign_key.onupdate is not None
        or foreign_key.deferrable is not None
        or foreign_key.initially is not None
        or foreign_key.match is not None
        or foreign_key.use_alter
    ):
        raise ValueError(diagnostic)
    indexes = [
        index
        for index in table.indexes
        if index.name == "ix_users_tenant_id"
        or any(expression is column for expression in index.expressions)
    ]
    if len(indexes) != 1:
        raise ValueError(diagnostic)
    index = indexes[0]
    if (
        index.name != "ix_users_tenant_id"
        or index.unique
        or len(index.expressions) != 1
        or index.expressions[0] is not column
        or dict(index.dialect_kwargs)
    ):
        raise ValueError(diagnostic)


def _register_retained_columns(metadata: sa.MetaData) -> None:
    """Keep the unmapped columns, and their index, in the migration metadata."""
    for table_name, column_name, column_type in _RETAINED_COLUMNS:
        table = metadata.tables.get(table_name)
        if table is None:
            # Small isolated metadata fixtures may not model the table.
            continue
        if column_name in table.c:
            raise ValueError(
                "Retained column has competing runtime ownership: "
                f"{table_name}.{column_name}"
            )
        table.append_column(sa.Column(column_name, column_type, nullable=True))
    devices = metadata.tables.get("trusted_devices")
    if devices is not None:
        sa.Index("ix_trusted_devices_last_used_at", devices.c.last_used_at)


def _register_migration_owned_tenant_columns(metadata: sa.MetaData) -> None:
    """Retain the tenant schema owned by the MVP baseline revision."""
    if "tenants" not in metadata.tables:
        # Small isolated metadata fixtures may not model the tenant registry.
        return
    for table_name in MIGRATION_OWNED_TENANT_TABLES:
        table = metadata.tables.get(table_name)
        if table is None:
            continue
        if "tenant_id" in table.c:
            raise ValueError(
                "Migration-owned tenant_id has competing runtime ownership: "
                f"{table_name}"
            )
        index_name = f"ix_{table_name}_tenant_id"
        if any(index.name == index_name for index in table.indexes):
            raise ValueError(
                "Migration-owned tenant index has competing runtime ownership: "
                f"{index_name}"
            )
        tenant_id = sa.Column(
            "tenant_id",
            sa.UUID(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=True,
            info={"migration_owned_by_revision": _MIGRATION_OWNED_TENANT_REVISION},
        )
        table.append_column(tenant_id)
        sa.Index(index_name, tenant_id)


def _register_migration_owned_hot_indexes(
    metadata: sa.MetaData, *, dialect_name: str
) -> None:
    selected = tuple(
        spec
        for spec in _MIGRATION_OWNED_HOT_INDEXES
        if dialect_name == "postgresql" or spec[0] not in _POSTGRESQL_ONLY_HOT_INDEXES
    )
    names = {spec[0] for spec in selected}
    conflicts = {
        str(index.name)
        for table in metadata.tables.values()
        for index in table.indexes
        if index.name in names
    }
    if conflicts:
        raise ValueError(
            "Migration-owned hot index has competing runtime ownership: "
            f"{sorted(conflicts)}"
        )

    for index_name, table_name, column_names, extra_columns, revision in selected:
        table = metadata.tables.get(table_name)
        if table is None:
            # Do not hide removal of a runtime table from normal drift detection.
            continue
        missing = set(column_names + extra_columns).difference(table.c.keys())
        if missing:
            raise ValueError(
                "Migration-owned hot index is missing required column: "
                f"{table_name}.{sorted(missing)}"
            )

        columns = [
            table.c[name].desc()
            if index_name == "idx_messages_chat_pagination_covering"
            and name in {"created_at", "id"}
            else table.c[name]
            for name in column_names
        ]
        postgresql_where: sa.ColumnElement[bool] | None = None
        sqlite_where: sa.ColumnElement[bool] | None = None
        postgresql_include: tuple[str, ...] | None = None
        if index_name == "ix_messages_unread_chat_sender":
            postgresql_where = table.c.read_status == sa.false()
        elif index_name in {
            "ix_stored_events_pending_created",
            "ix_stored_events_pending_aggregate_created",
        }:
            if dialect_name == "postgresql":
                postgresql_where = table.c.processed_at.is_(None)
            else:
                sqlite_where = table.c.processed_at.is_(None)
        elif (
            index_name == "ix_stored_events_aggregate_uuid"
            and dialect_name == "postgresql"
        ):
            postgresql_where = sa.and_(
                table.c.processed_at.is_(None),
                table.c.aggregate_id_uuid.is_not(None),
            )
        if index_name == "idx_messages_chat_pagination_covering":
            postgresql_include = ("sender_id", "read_status")
        sa.Index(
            index_name,
            *columns,
            info={"migration_owned_by_revision": revision},
            postgresql_where=postgresql_where,
            sqlite_where=sqlite_where,
            postgresql_include=postgresql_include,
        )


def _register_retained_tables(metadata: sa.MetaData) -> None:
    sa.Table(
        "user_stats",
        metadata,
        # The type comes from the foreign key to users.id.
        sa.Column("user_id"),
        sa.Column(
            "attendance_percent", sa.Float(), server_default="0.0", nullable=False
        ),
        sa.Column(
            "attendance_present", sa.Integer(), server_default="0", nullable=False
        ),
        sa.Column("attendance_total", sa.Integer(), server_default="0", nullable=False),
        sa.Column("attendance_trend", sa.Float(), server_default="0.0", nullable=False),
        sa.Column("grades_average", sa.Float(), server_default="0.0", nullable=False),
        sa.Column("grades_trend", sa.Float(), server_default="0.0", nullable=False),
        sa.Column(
            "participation_events", sa.Integer(), server_default="0", nullable=False
        ),
        sa.Column(
            "participation_hours", sa.Float(), server_default="0.0", nullable=False
        ),
        sa.Column(
            "participation_groups", sa.Integer(), server_default="0", nullable=False
        ),
        sa.Column(
            "participation_trend", sa.Integer(), server_default="0", nullable=False
        ),
        sa.Column(
            "last_computed_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("user_id"),
    )
    # The administration of the notification queue was removed and revision
    # 202612270002 erased the rows.
    notification_queue_jobs = sa.Table(
        "notification_queue_jobs",
        metadata,
        sa.Column("kind", sa.String(50), nullable=False),
        sa.Column("record_id", sa.UUID(), nullable=False),
        sa.Column("locale", sa.String(16)),
        sa.Column(
            "enqueued_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column("claimed_at", sa.DateTime(timezone=True)),
        sa.Column(
            "attempts", sa.Integer(), server_default=sa.text("0"), nullable=False
        ),
        sa.Column("last_error", sa.Text()),
        sa.Column("next_retry_at", sa.DateTime(timezone=True)),
        sa.Column(
            "dead_lettered",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column("id", sa.UUID(), nullable=False),
        sa.CheckConstraint(
            "kind IN ('event', 'news')", name="ck_notification_queue_jobs_kind"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "kind", "record_id", name="uq_notification_queue_jobs_kind_record"
        ),
        # Revision 202612270002 set it; the drift check compares comments.
        comment=(
            "The rows of the removed notification queue administration were erased; "
            "a later revision drops this table."
        ),
    )
    for name in ("claimed_at", "dead_lettered", "kind", "next_retry_at"):
        sa.Index(f"ix_notification_queue_jobs_{name}", notification_queue_jobs.c[name])
    sa.Index(
        "ix_notification_queue_jobs_kind_record",
        notification_queue_jobs.c.kind,
        notification_queue_jobs.c.record_id,
    )
    sa.Index(
        "ix_notification_queue_jobs_pending_claim",
        notification_queue_jobs.c.next_retry_at,
        notification_queue_jobs.c.enqueued_at,
        notification_queue_jobs.c.id,
    )
    # The login history was removed and revision 202612270003 erased its rows.
    login_history = sa.Table(
        "login_history",
        metadata,
        sa.Column("ip_address", sa.String(45), nullable=False),
        sa.Column("user_agent", sa.String(512)),
        sa.Column("country", sa.String(2)),
        sa.Column("city", sa.String(128)),
        sa.Column("latitude", sa.Numeric(9, 6)),
        sa.Column("longitude", sa.Numeric(9, 6)),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "is_suspicious", sa.Boolean(), server_default="false", nullable=False
        ),
        sa.Column("id", sa.UUID(), nullable=False),
        # The type comes from the foreign key to users.id.
        sa.Column("user_id", nullable=False),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        # Revision 202612270003 set it; the drift check compares comments.
        comment=(
            "The data of the removed login history was erased; "
            "a later revision drops this table."
        ),
    )
    sa.Index("ix_login_history_created_at", login_history.c.created_at)
    sa.Index("ix_login_history_user_id", login_history.c.user_id)
