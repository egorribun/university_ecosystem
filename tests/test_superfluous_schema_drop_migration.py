"""The superfluous schema drop revision orders its DDL and matches the models."""

from __future__ import annotations

import importlib.util
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest
import sqlalchemy as sa

from app import models
from app.core.db.retained_table_metadata import (
    RETAINED_TABLES,
    build_migration_metadata,
)
from tests.test_bound_text_columns_migration import _statements

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT / "alembic" / "versions" / "202612290004_drop_superfluous_schema_objects.py"
)

DROPPED_INDEXES: tuple[tuple[str, str, str], ...] = (
    ("ix_chat_participants_chat_id_user_id", "chat_participants", "chat_id, user_id"),
    ("ix_user_push_topics_user_id", "user_push_topics", "user_id"),
    ("ix_dead_letter_jobs_status", "dead_letter_jobs", "status"),
    ("ix_event_attendance_event_id", "event_attendance", "event_id"),
    ("ix_event_attendance_user_id", "event_attendance", "user_id"),
    ("ix_events_starts_at", "events", "starts_at"),
    ("ix_grades_student_id", "grades", "student_id"),
    ("ix_news_likes_news_id", "news_likes", "news_id"),
    ("ix_news_likes_user_id", "news_likes", "user_id"),
    ("ix_schedule_group_id", "schedule", "group_id"),
    ("ix_news_comments_news_id", "news_comments", "news_id"),
    ("ix_news_comments_news_created", "news_comments", "news_id, created_at"),
)

PARTITIONED_DROPPED_INDEXES: tuple[tuple[str, str, str], ...] = (
    (
        "ix_notification_deliveries_notification_id",
        "notification_deliveries",
        "notification_id",
    ),
    (
        "ix_notification_deliveries_notif_channel",
        "notification_deliveries",
        "notification_id, channel",
    ),
    ("ix_notifications_user_id", "notifications", "user_id"),
)

USER_STATS_CLAUSES: tuple[str, ...] = (
    "user_id uuid NOT NULL",
    "attendance_percent double precision DEFAULT '0'::double precision NOT NULL",
    "attendance_present integer DEFAULT 0 NOT NULL",
    "attendance_total integer DEFAULT 0 NOT NULL",
    "attendance_trend double precision DEFAULT '0'::double precision NOT NULL",
    "grades_average double precision DEFAULT '0'::double precision NOT NULL",
    "grades_trend double precision DEFAULT '0'::double precision NOT NULL",
    "participation_events integer DEFAULT 0 NOT NULL",
    "participation_hours double precision DEFAULT '0'::double precision NOT NULL",
    "participation_groups integer DEFAULT 0 NOT NULL",
    "participation_trend integer DEFAULT 0 NOT NULL",
    "last_computed_at timestamp with time zone DEFAULT now() NOT NULL",
    "CONSTRAINT user_stats_pkey PRIMARY KEY (user_id)",
)

RESTORED_COLUMNS: tuple[str, ...] = (
    "ALTER TABLE public.stored_events ADD COLUMN IF NOT EXISTS trace_context json",
    "ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS forwarded_from_chat_id uuid",
    (
        "ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS "
        "forwarded_from_message_id uuid"
    ),
    "ALTER TABLE public.invite_codes ADD COLUMN IF NOT EXISTS used_by_user_id uuid",
    (
        "ALTER TABLE public.notification_deliveries ADD COLUMN IF NOT EXISTS "
        "delivered_at timestamp with time zone"
    ),
)

RESTORED_FKS: tuple[tuple[str, str, str], ...] = (
    (
        "user_stats_user_id_fkey",
        "public.user_stats",
        "FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE",
    ),
    (
        "messages_forwarded_from_chat_id_fkey",
        "public.messages",
        "FOREIGN KEY (forwarded_from_chat_id) REFERENCES public.chats(id) "
        "ON DELETE SET NULL",
    ),
    (
        "messages_forwarded_from_message_id_fkey",
        "public.messages",
        "FOREIGN KEY (forwarded_from_message_id) REFERENCES public.messages(id) "
        "ON DELETE SET NULL",
    ),
    (
        "fk_invite_codes_used_by_user_id",
        "public.invite_codes",
        "FOREIGN KEY (used_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL",
    ),
)

RESTORED_INDEXES: dict[str, str] = {
    "ix_messages_forwarded_from_message_id": (
        "CREATE INDEX IF NOT EXISTS ix_messages_forwarded_from_message_id "
        "ON public.messages USING btree (forwarded_from_message_id)"
    ),
    "ix_invite_codes_used_by_user_id": (
        "CREATE INDEX IF NOT EXISTS ix_invite_codes_used_by_user_id "
        "ON public.invite_codes USING btree (used_by_user_id)"
    ),
    "ix_notification_deliveries_delivered_at": (
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_delivered_at "
        "ON public.notification_deliveries USING btree (delivered_at)"
    ),
    "ix_notification_deliveries_notification_id": (
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_notification_id "
        "ON public.notification_deliveries USING btree (notification_id)"
    ),
    "ix_notification_deliveries_notif_channel": (
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_notif_channel "
        "ON public.notification_deliveries USING btree (notification_id, channel)"
    ),
    "ix_notifications_user_id": (
        "CREATE INDEX IF NOT EXISTS ix_notifications_user_id "
        "ON public.notifications USING btree (user_id)"
    ),
}

EXPECTED_DOWNGRADE_CONCURRENT_INDEXES: tuple[tuple[str, str], ...] = (
    *(
        (name, f"public.{table} USING btree ({cols})")
        for name, table, cols in DROPPED_INDEXES
    ),
    (
        "ix_messages_forwarded_from_message_id",
        "public.messages USING btree (forwarded_from_message_id)",
    ),
    (
        "ix_invite_codes_used_by_user_id",
        "public.invite_codes USING btree (used_by_user_id)",
    ),
)


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "drop_superfluous_schema_objects", MIGRATION_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _find_index(statements: list[str], predicate: object) -> int:
    assert callable(predicate)
    matches = [idx for idx, stmt in enumerate(statements) if predicate(stmt)]
    assert len(matches) == 1, matches
    return matches[0]


def _normalize_sql(statement: object) -> str:
    return " ".join(str(statement).split())


class _FakeResult:
    def __init__(self, rows: list[tuple[str, ...]]) -> None:
        self._rows = rows

    def fetchall(self) -> list[tuple[str, ...]]:
        return self._rows


class _FakeBind:
    def __init__(self, fake_op: _FakeOp) -> None:
        self._fake_op = fake_op

    def execute(
        self, statement: object, *args: object, **kwargs: object
    ) -> _FakeResult:
        sql = _normalize_sql(statement)
        self._fake_op.events.append(("bind_execute", sql))
        if "pg_inherits" in sql:
            params = args[0] if args and isinstance(args[0], dict) else {}
            index_name = params.get("index_name", "")
            return _FakeResult(list(self._fake_op.leaf_rows.get(str(index_name), [])))
        return _FakeResult(list(self._fake_op.invalid_rows))


class _FakeContext:
    def __init__(self, fake_op: _FakeOp) -> None:
        self._fake_op = fake_op

    @contextmanager
    def autocommit_block(self) -> Iterator[None]:
        self._fake_op.events.append(("autocommit_enter", ""))
        try:
            yield
        finally:
            self._fake_op.events.append(("autocommit_exit", ""))


class _FakeOp:
    def __init__(
        self,
        invalid_rows: list[tuple[str]] | None = None,
        leaf_rows: dict[str, list[tuple[str, str]]] | None = None,
        fail_on: str | None = None,
    ) -> None:
        self.invalid_rows: list[tuple[str]] = invalid_rows or []
        self.leaf_rows: dict[str, list[tuple[str, str]]] = leaf_rows or {}
        self.fail_on = fail_on
        self.events: list[tuple[str, str]] = []
        self._bind = _FakeBind(self)
        self._context = _FakeContext(self)

    def execute(self, statement: object, *args: object, **kwargs: object) -> None:
        sql = _normalize_sql(statement)
        self.events.append(("execute", sql))
        if self.fail_on is not None and self.fail_on in sql:
            raise RuntimeError("boom")

    def get_bind(self) -> _FakeBind:
        return self._bind

    def get_context(self) -> _FakeContext:
        return self._context


def test_revision_metadata() -> None:
    migration = _migration()

    assert migration.revision == "202612290004"
    assert migration.down_revision == "202612290003"
    assert migration.branch_labels is None
    assert migration.depends_on is None
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_drops_indexes_concurrently_then_table_and_columns() -> None:
    statements = _statements(_migration().upgrade)

    assert statements == [
        "COMMIT",
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '15min'",
        *(
            f"DROP INDEX CONCURRENTLY IF EXISTS public.{name}"
            for name, _, _ in DROPPED_INDEXES
        ),
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        "DROP TABLE IF EXISTS public.user_stats",
        "ALTER TABLE public.stored_events DROP COLUMN IF EXISTS trace_context",
        "ALTER TABLE public.messages DROP COLUMN IF EXISTS forwarded_from_chat_id",
        "ALTER TABLE public.messages DROP COLUMN IF EXISTS forwarded_from_message_id",
        "ALTER TABLE public.invite_codes DROP COLUMN IF EXISTS used_by_user_id",
        "ALTER TABLE public.notification_deliveries DROP COLUMN IF EXISTS delivered_at",
        *(
            f"DROP INDEX IF EXISTS public.{name}"
            for name, _, _ in PARTITIONED_DROPPED_INDEXES
        ),
    ]
    assert statements.count("COMMIT") == statements.count("BEGIN") == 1


def test_upgrade_resets_session_timeouts_if_autocommit_step_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    executed: list[str] = []

    def _execute(statement: object) -> None:
        normalized = " ".join(str(statement).split())
        executed.append(normalized)
        if "DROP INDEX CONCURRENTLY" in normalized:
            raise RuntimeError("boom")

    monkeypatch.setattr(migration.op, "execute", _execute)
    monkeypatch.setattr(
        migration.op,
        "get_context",
        lambda: SimpleNamespace(autocommit_block=nullcontext),
    )

    with pytest.raises(RuntimeError, match="boom"):
        migration.upgrade()

    assert executed[-3].startswith("DROP INDEX CONCURRENTLY IF EXISTS ")
    assert executed[-2:] == [
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
    ]


def test_downgrade_restores_table_columns_fks_then_indexes_concurrently(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    fake_op = _FakeOp(invalid_rows=[])
    monkeypatch.setattr(migration, "op", fake_op)

    migration.downgrade()

    assert fake_op.events.count(("autocommit_enter", "")) == 1
    assert fake_op.events.count(("autocommit_exit", "")) == 1
    enter_idx = fake_op.events.index(("autocommit_enter", ""))
    exit_idx = fake_op.events.index(("autocommit_exit", ""))
    assert enter_idx < exit_idx == len(fake_op.events) - 1
    assert all(kind == "execute" for kind, _ in fake_op.events[:enter_idx])
    phase1 = [sql for _, sql in fake_op.events[:enter_idx]]
    autocommit_events = fake_op.events[enter_idx + 1 : exit_idx]

    assert phase1[:2] == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
    ]
    assert all(
        "ADD CONSTRAINT" not in stmt or stmt.startswith("DO $$") for stmt in phase1
    )

    user_stats_idx = _find_index(
        phase1,
        lambda stmt: stmt.startswith("CREATE TABLE IF NOT EXISTS public.user_stats ("),
    )
    user_stats_sql = phase1[user_stats_idx]
    for clause in USER_STATS_CLAUSES:
        assert clause in user_stats_sql

    column_indices = {
        stmt: _find_index(phase1, lambda candidate, target=stmt: candidate == target)
        for stmt in RESTORED_COLUMNS
    }
    assert all(idx > user_stats_idx for idx in column_indices.values())

    fk_indices: dict[str, int] = {}
    for fk_name, table_name, fk_clause in RESTORED_FKS:
        fk_idx = _find_index(
            phase1,
            lambda stmt, name=fk_name: stmt.startswith("DO $$") and name in stmt,
        )
        fk_sql = phase1[fk_idx]
        assert "pg_constraint" in fk_sql
        assert f"ALTER TABLE {table_name}" in fk_sql or (
            f"ALTER TABLE ONLY {table_name}" in fk_sql
        )
        assert f"ADD CONSTRAINT {fk_name} {fk_clause}" in fk_sql
        fk_indices[fk_name] = fk_idx

    assert user_stats_idx < fk_indices["user_stats_user_id_fkey"]
    assert (
        column_indices[RESTORED_COLUMNS[1]]
        < fk_indices["messages_forwarded_from_chat_id_fkey"]
    )
    assert (
        column_indices[RESTORED_COLUMNS[2]]
        < fk_indices["messages_forwarded_from_message_id_fkey"]
    )
    assert (
        column_indices[RESTORED_COLUMNS[3]]
        < fk_indices["fk_invite_codes_used_by_user_id"]
    )

    phase1_creates = [stmt for stmt in phase1 if stmt.startswith("CREATE INDEX")]
    delivered_at_create_sql = (
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_delivered_at "
        "ON ONLY public.notification_deliveries USING btree (delivered_at)"
    )
    assert phase1_creates == [
        delivered_at_create_sql,
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_notification_id "
        "ON ONLY public.notification_deliveries USING btree (notification_id)",
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_notif_channel "
        "ON ONLY public.notification_deliveries USING btree (notification_id, channel)",
        "CREATE INDEX IF NOT EXISTS ix_notifications_user_id "
        "ON ONLY public.notifications USING btree (user_id)",
    ]
    delivered_at_index_idx = _find_index(
        phase1,
        lambda stmt: stmt == delivered_at_create_sql,
    )
    assert column_indices[RESTORED_COLUMNS[4]] < delivered_at_index_idx
    for name in (
        "ix_messages_forwarded_from_message_id",
        "ix_invite_codes_used_by_user_id",
    ):
        assert not any(name in stmt for stmt in phase1_creates)
    assert autocommit_events[:2] == [
        ("execute", "SET lock_timeout = '10s'"),
        ("execute", "SET statement_timeout = '15min'"),
    ]
    assert autocommit_events[-2:] == [
        ("execute", "SET lock_timeout = DEFAULT"),
        ("execute", "SET statement_timeout = DEFAULT"),
    ]
    assert not any(
        sql.startswith("DROP INDEX CONCURRENTLY")
        for kind, sql in autocommit_events
        if kind == "execute"
    )
    assert any(
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_messages_forwarded_from_message_id "
        "ON public.messages USING btree (forwarded_from_message_id)" == sql
        for kind, sql in autocommit_events
        if kind == "execute"
    )
    assert any(
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_invite_codes_used_by_user_id "
        "ON public.invite_codes USING btree (used_by_user_id)" == sql
        for kind, sql in autocommit_events
        if kind == "execute"
    )
    assert any(
        "pg_inherits" in sql
        for kind, sql in autocommit_events
        if kind == "bind_execute"
    )


@pytest.mark.parametrize(
    ("invalid_rows", "leaf_rows", "fail_on", "expected_prefix"),
    [
        (
            [("ix_events_starts_at",)],
            {},
            "DROP INDEX CONCURRENTLY",
            "DROP INDEX CONCURRENTLY IF EXISTS ",
        ),
        (
            [],
            {},
            "CREATE INDEX CONCURRENTLY",
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS ",
        ),
        (
            [],
            {
                "ix_notification_deliveries_delivered_at": [
                    ("public", "notification_deliveries_2026_05")
                ]
            },
            "ATTACH PARTITION",
            "ALTER INDEX public.ix_notification_deliveries_delivered_at "
            "ATTACH PARTITION ",
        ),
    ],
)
def test_downgrade_resets_session_timeouts_if_autocommit_step_fails(
    monkeypatch: pytest.MonkeyPatch,
    invalid_rows: list[tuple[str]],
    leaf_rows: dict[str, list[tuple[str, str]]],
    fail_on: str,
    expected_prefix: str,
) -> None:
    migration = _migration()
    fake_op = _FakeOp(invalid_rows=invalid_rows, leaf_rows=leaf_rows, fail_on=fail_on)
    monkeypatch.setattr(migration, "op", fake_op)

    with pytest.raises(RuntimeError, match="boom"):
        migration.downgrade()

    executed = [sql for kind, sql in fake_op.events if kind == "execute"]
    assert executed[-3].startswith(expected_prefix)
    assert executed[-2:] == [
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
    ]
    assert fake_op.events[-1] == ("autocommit_exit", "")


def test_downgrade_drops_only_invalid_concurrent_indexes_before_rebuild(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    invalid_names = (
        "ix_events_starts_at",
        "ix_grades_student_id",
        "ix_messages_forwarded_from_message_id",
    )
    fake_op = _FakeOp(invalid_rows=[(name,) for name in invalid_names])
    monkeypatch.setattr(migration, "op", fake_op)

    migration.downgrade()

    enter_idx = fake_op.events.index(("autocommit_enter", ""))
    exit_idx = fake_op.events.index(("autocommit_exit", ""))
    assert enter_idx < exit_idx
    autocommit_events = fake_op.events[enter_idx + 1 : exit_idx]

    assert autocommit_events[:2] == [
        ("execute", "SET lock_timeout = '10s'"),
        ("execute", "SET statement_timeout = '15min'"),
    ]
    assert autocommit_events[-2:] == [
        ("execute", "SET lock_timeout = DEFAULT"),
        ("execute", "SET statement_timeout = DEFAULT"),
    ]

    query_kind, query_sql = autocommit_events[2]
    assert query_kind == "bind_execute"
    assert "pg_catalog.pg_index" in query_sql
    assert "indisvalid" in query_sql
    assert "public" in query_sql
    for name, _ in EXPECTED_DOWNGRADE_CONCURRENT_INDEXES:
        assert name in query_sql

    ddl_events = [event for event in autocommit_events[3:-2] if event[0] == "execute"]
    invalid_set = set(invalid_names)
    expected_ddl: list[tuple[str, str]] = []
    for name, target in EXPECTED_DOWNGRADE_CONCURRENT_INDEXES:
        if name in invalid_set:
            expected_ddl.append(
                ("execute", f"DROP INDEX CONCURRENTLY IF EXISTS public.{name}")
            )
        expected_ddl.append(
            ("execute", f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {name} ON {target}")
        )
    assert ddl_events == expected_ddl


def test_downgrade_attaches_short_and_long_partition_leaves_concurrently(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    long_leaf = "notification_deliveries_" + "2026_05_" + ("x" * 40)
    fake_op = _FakeOp(
        leaf_rows={
            "ix_notification_deliveries_delivered_at": [
                ("public", "notification_deliveries_2026_05"),
                ("public", long_leaf),
            ],
            "ix_notifications_user_id": [("public", "notifications_2026_05")],
        }
    )
    monkeypatch.setattr(migration, "op", fake_op)

    migration.downgrade()

    sqls = [sql for kind, sql in fake_op.events if kind == "execute"]
    short_delivery_attach_idx = _find_index(
        sqls,
        lambda sql: sql
        == (
            "ALTER INDEX public.ix_notification_deliveries_delivered_at "
            'ATTACH PARTITION "public"."ix_notification_deliveries_2026_05_delivered_at"'
        ),
    )
    assert sqls[short_delivery_attach_idx - 2 : short_delivery_attach_idx + 1] == [
        "DROP INDEX CONCURRENTLY IF EXISTS "
        '"public"."ix_notification_deliveries_2026_05_delivered_at"',
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS "
        '"ix_notification_deliveries_2026_05_delivered_at" '
        'ON "public"."notification_deliveries_2026_05" USING btree (delivered_at)',
        "ALTER INDEX public.ix_notification_deliveries_delivered_at "
        'ATTACH PARTITION "public"."ix_notification_deliveries_2026_05_delivered_at"',
    ]
    notif_attach_idx = _find_index(
        sqls,
        lambda sql: sql
        == (
            "ALTER INDEX public.ix_notifications_user_id "
            'ATTACH PARTITION "public"."ix_notifications_2026_05_user_id"'
        ),
    )
    assert sqls[notif_attach_idx - 2 : notif_attach_idx + 1] == [
        'DROP INDEX CONCURRENTLY IF EXISTS "public"."ix_notifications_2026_05_user_id"',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS "ix_notifications_2026_05_user_id" '
        'ON "public"."notifications_2026_05" USING btree (user_id)',
        "ALTER INDEX public.ix_notifications_user_id "
        'ATTACH PARTITION "public"."ix_notifications_2026_05_user_id"',
    ]
    long_attaches = [
        (idx, sql)
        for idx, sql in enumerate(sqls)
        if sql.startswith(
            "ALTER INDEX public.ix_notification_deliveries_delivered_at ATTACH PARTITION"
        )
        and "2026_05_delivered_at" not in sql
    ]
    assert len(long_attaches) == 1
    long_attach_idx, long_attach_sql = long_attaches[0]
    attached_name = long_attach_sql.split(".")[-1].strip('"')
    assert len(attached_name.encode("utf-8")) <= 63
    assert sqls[long_attach_idx - 2 : long_attach_idx + 1] == [
        f'DROP INDEX CONCURRENTLY IF EXISTS "public"."{attached_name}"',
        f'CREATE INDEX CONCURRENTLY IF NOT EXISTS "{attached_name}" '
        f'ON "public"."{long_leaf}" USING btree (delivered_at)',
        long_attach_sql,
    ]


@pytest.mark.parametrize("dialect_name", ["postgresql", "sqlite"])
def test_migration_metadata_omits_user_stats_and_dropped_indexes(
    dialect_name: str,
) -> None:
    assert "user_stats" not in RETAINED_TABLES
    metadata = build_migration_metadata(models.Base.metadata, dialect_name=dialect_name)
    assert "user_stats" not in metadata.tables

    all_index_names = {
        index.name for table in metadata.tables.values() for index in table.indexes
    }
    dropped_names = {
        name for name, _, _ in (*DROPPED_INDEXES, *PARTITIONED_DROPPED_INDEXES)
    }
    assert dropped_names.isdisjoint(all_index_names)

    chat_participants_indexes = {
        index.name for index in metadata.tables["chat_participants"].indexes
    }
    assert "ix_chat_participants_chat_id_user_id" not in chat_participants_indexes

    news_comments_indexes = {
        index.name for index in metadata.tables["news_comments"].indexes
    }
    assert "ix_news_comments_news_id" not in news_comments_indexes
    assert "ix_news_comments_news_created" not in news_comments_indexes

    notification_deliveries_indexes = {
        index.name for index in metadata.tables["notification_deliveries"].indexes
    }
    assert (
        "ix_notification_deliveries_notification_id"
        not in notification_deliveries_indexes
    )
    assert (
        "ix_notification_deliveries_notif_channel"
        not in notification_deliveries_indexes
    )

    notifications_indexes = {
        index.name for index in metadata.tables["notifications"].indexes
    }
    assert "ix_notifications_user_id" not in notifications_indexes


def test_models_drop_unused_columns_and_declare_comment_cursor_index() -> None:
    assert "trace_context" not in models.StoredEvent.__table__.c
    assert "forwarded_from_chat_id" not in models.Message.__table__.c
    assert "forwarded_from_message_id" not in models.Message.__table__.c
    assert "used_by_user_id" not in models.InviteCode.__table__.c
    assert "delivered_at" not in models.NotificationDelivery.__table__.c

    comment_indexes = {
        index.name: index for index in models.NewsComment.__table__.indexes
    }
    assert "idx_news_comment_cursor" in comment_indexes
    cursor_index = comment_indexes["idx_news_comment_cursor"]
    assert cursor_index.unique is False
    assert [col.name for col in cursor_index.columns] == [
        "news_id",
        "created_at",
        "id",
    ]


@pytest.mark.parametrize(
    ("table", "expected_fk_name"),
    [
        (models.EventAttendance.__table__, "fk_event_attendance_user_id"),
        (models.NewsLike.__table__, "fk_news_likes_user_id"),
        (models.Notification.__table__, "fk_notifications_user_id"),
    ],
)
def test_models_preserve_user_foreign_keys_with_cascade(
    table: sa.Table, expected_fk_name: str
) -> None:
    assert table.c.user_id.nullable is False
    foreign_keys = list(table.c.user_id.foreign_keys)
    assert len(foreign_keys) == 1
    foreign_key = foreign_keys[0]
    assert foreign_key.constraint is not None
    assert foreign_key.constraint.name == expected_fk_name
    assert foreign_key.target_fullname == "users.id"
    assert foreign_key.ondelete == "CASCADE"


def test_dropped_partitioned_indexes_are_covered_by_retained_prefix_indexes() -> None:
    delivery_indexes = {
        index.name: index for index in models.NotificationDelivery.__table__.indexes
    }
    assert "ix_notification_deliveries_dedup" in delivery_indexes
    dedup_index = delivery_indexes["ix_notification_deliveries_dedup"]
    assert dedup_index.unique is False
    assert dedup_index.dialect_options["postgresql"].get("where") is None
    assert [col.name for col in dedup_index.columns] == [
        "notification_id",
        "channel",
        "subscription_id",
    ]

    notification_indexes = {
        index.name: index for index in models.Notification.__table__.indexes
    }
    for index_name, expected_columns in (
        ("ix_notifications_user_id_read", ["user_id", "read"]),
        ("ix_notifications_user_created", ["user_id", "created_at"]),
    ):
        assert index_name in notification_indexes
        retained_index = notification_indexes[index_name]
        assert retained_index.unique is False
        assert retained_index.dialect_options["postgresql"].get("where") is None
        assert [col.name for col in retained_index.columns] == expected_columns


@pytest.mark.asyncio
async def test_sqlite_database_fixture_omits_duplicate_notif_channel_index() -> None:
    from sqlalchemy.ext.asyncio import create_async_engine

    from tests.fixtures.database.database import create_sqlite_schema

    fixture_source = (
        ROOT / "tests" / "fixtures" / "database" / "database.py"
    ).read_text(encoding="utf-8")
    assert "ix_notification_deliveries_notif_channel" not in fixture_source
    assert 'for idx in ("starts_at", ' not in fixture_source

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        await create_sqlite_schema(engine)
        async with engine.connect() as conn:
            index_rows = (
                await conn.exec_driver_sql("PRAGMA index_list('events')")
            ).all()
            index_names = {row[1] for row in index_rows}
            assert "ix_events_starts_at_is_active" in index_names
    finally:
        await engine.dispose()
