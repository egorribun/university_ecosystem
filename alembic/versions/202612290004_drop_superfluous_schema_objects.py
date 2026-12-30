"""Drop superfluous indexes, unused columns, and the retired user_stats table.

Revision ID: 202612290004
Revises: 202612290003

Drops twelve redundant indexes concurrently, then drops the retired
``public.user_stats`` table and five unused columns in a transactional phase:

* ``stored_events.trace_context``
* ``messages.forwarded_from_chat_id``
* ``messages.forwarded_from_message_id``
* ``invite_codes.used_by_user_id``
* ``notification_deliveries.delivered_at``

Upgrade phases:

* Phase 1 (autocommit, ``lock_timeout = 10s``, ``statement_timeout = 15min``,
  restored to ``DEFAULT`` in ``finally``): drops all twelve redundant indexes
  concurrently with ``IF EXISTS``.
* Phase 2 (transaction, ``lock_timeout = 10s``, ``statement_timeout = 60s``):
  drops ``public.user_stats``, the five unused columns with ``IF EXISTS``, and
  the three redundant indexes on the partitioned ``notifications`` and
  ``notification_deliveries`` tables without ``CONCURRENTLY``
  (``ix_notification_deliveries_notification_id``,
  ``ix_notification_deliveries_notif_channel``, and
  ``ix_notifications_user_id``, covered by prefix indexes
  ``ix_notification_deliveries_dedup``, ``ix_notifications_user_id_read``, and
  ``ix_notifications_user_created``).

Downgrade restores the empty table, columns, foreign keys (idempotently), and
non-concurrent indexes inside a transaction, then recreates the twelve dropped
indexes concurrently outside a transaction, dropping any ``INVALID`` index
among the twelve concurrently before recreating it while keeping valid indexes
intact. On the partitioned ``notification_deliveries`` and ``notifications``
tables, ``CREATE INDEX IF NOT EXISTS`` omits ``ONLY`` so PostgreSQL propagates
restored indexes across existing partitions.
"""

from __future__ import annotations

import hashlib

import sqlalchemy as sa

from alembic import op

revision: str = "202612290004"
down_revision: str = "202612290003"
branch_labels = None
depends_on = None

_CONCURRENT_INDEXES: tuple[tuple[str, str], ...] = (
    (
        "ix_chat_participants_chat_id_user_id",
        "public.chat_participants USING btree (chat_id, user_id)",
    ),
    (
        "ix_user_push_topics_user_id",
        "public.user_push_topics USING btree (user_id)",
    ),
    (
        "ix_dead_letter_jobs_status",
        "public.dead_letter_jobs USING btree (status)",
    ),
    (
        "ix_event_attendance_event_id",
        "public.event_attendance USING btree (event_id)",
    ),
    (
        "ix_event_attendance_user_id",
        "public.event_attendance USING btree (user_id)",
    ),
    (
        "ix_events_starts_at",
        "public.events USING btree (starts_at)",
    ),
    (
        "ix_grades_student_id",
        "public.grades USING btree (student_id)",
    ),
    (
        "ix_news_likes_news_id",
        "public.news_likes USING btree (news_id)",
    ),
    (
        "ix_news_likes_user_id",
        "public.news_likes USING btree (user_id)",
    ),
    (
        "ix_schedule_group_id",
        "public.schedule USING btree (group_id)",
    ),
    (
        "ix_news_comments_news_id",
        "public.news_comments USING btree (news_id)",
    ),
    (
        "ix_news_comments_news_created",
        "public.news_comments USING btree (news_id, created_at)",
    ),
)

_DOWNGRADE_CONCURRENT_INDEXES: tuple[tuple[str, str], ...] = (
    *_CONCURRENT_INDEXES,
    (
        "ix_messages_forwarded_from_message_id",
        "public.messages USING btree (forwarded_from_message_id)",
    ),
    (
        "ix_invite_codes_used_by_user_id",
        "public.invite_codes USING btree (used_by_user_id)",
    ),
)

_PARTITIONED_RESTORE_INDEXES: tuple[tuple[str, str, str, str], ...] = (
    (
        "ix_notification_deliveries_delivered_at",
        "notification_deliveries",
        "delivered_at",
        "delivered_at",
    ),
    (
        "ix_notification_deliveries_notification_id",
        "notification_deliveries",
        "notification_id",
        "notification_id",
    ),
    (
        "ix_notification_deliveries_notif_channel",
        "notification_deliveries",
        "notification_id, channel",
        "notif_channel",
    ),
    (
        "ix_notifications_user_id",
        "notifications",
        "user_id",
        "user_id",
    ),
)

_UNATTACHED_LEAVES_SQL = (
    "SELECT child_ns.nspname, child.relname "
    "FROM pg_catalog.pg_inherits AS rel_inh "
    "JOIN pg_catalog.pg_class AS parent ON parent.oid = rel_inh.inhparent "
    "JOIN pg_catalog.pg_namespace AS parent_ns "
    "ON parent_ns.oid = parent.relnamespace "
    "JOIN pg_catalog.pg_class AS child ON child.oid = rel_inh.inhrelid "
    "JOIN pg_catalog.pg_namespace AS child_ns "
    "ON child_ns.oid = child.relnamespace "
    "WHERE parent_ns.nspname = 'public' "
    "AND parent.relname = :table_name "
    "AND child.relispartition "
    "AND child.relkind = 'r' "
    "AND NOT EXISTS ("
    "SELECT 1 "
    "FROM pg_catalog.pg_inherits AS idx_inh "
    "JOIN pg_catalog.pg_class AS parent_idx "
    "ON parent_idx.oid = idx_inh.inhparent "
    "JOIN pg_catalog.pg_namespace AS parent_idx_ns "
    "ON parent_idx_ns.oid = parent_idx.relnamespace "
    "JOIN pg_catalog.pg_index AS child_idx "
    "ON child_idx.indexrelid = idx_inh.inhrelid "
    "WHERE parent_idx_ns.nspname = 'public' "
    "AND parent_idx.relname = :index_name "
    "AND child_idx.indrelid = child.oid) "
    "ORDER BY child_ns.nspname, child.relname"
)


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _leaf_index_name(schema: str, leaf_name: str, suffix: str) -> str:
    candidate = f"ix_{leaf_name}_{suffix}"
    if len(candidate.encode()) <= 63:
        return candidate
    digest = hashlib.sha256(f"{schema}.{leaf_name}.{suffix}".encode()).hexdigest()[:8]
    return f"ix_part_{digest}_{suffix}"[:63]


_INVALID_CONCURRENT_INDEXES_SQL = (
    "SELECT c.relname "
    "FROM pg_catalog.pg_index AS i "
    "JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid "
    "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace "
    "WHERE n.nspname = 'public' "
    "AND NOT i.indisvalid "
    "AND c.relname IN ("
    + ", ".join(f"'{name}'" for name, _ in _DOWNGRADE_CONCURRENT_INDEXES)
    + ")"
)

_CREATE_USER_STATS_TABLE = """CREATE TABLE IF NOT EXISTS public.user_stats (
    user_id uuid NOT NULL,
    attendance_percent double precision DEFAULT '0'::double precision NOT NULL,
    attendance_present integer DEFAULT 0 NOT NULL,
    attendance_total integer DEFAULT 0 NOT NULL,
    attendance_trend double precision DEFAULT '0'::double precision NOT NULL,
    grades_average double precision DEFAULT '0'::double precision NOT NULL,
    grades_trend double precision DEFAULT '0'::double precision NOT NULL,
    participation_events integer DEFAULT 0 NOT NULL,
    participation_hours double precision DEFAULT '0'::double precision NOT NULL,
    participation_groups integer DEFAULT 0 NOT NULL,
    participation_trend integer DEFAULT 0 NOT NULL,
    last_computed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_stats_pkey PRIMARY KEY (user_id)
)"""

_RESTORE_FK_STATEMENTS: tuple[str, ...] = (
    """DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'user_stats_user_id_fkey'
      AND conrelid = 'public.user_stats'::regclass
  ) THEN
    ALTER TABLE ONLY public.user_stats
      ADD CONSTRAINT user_stats_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
  END IF;
END $$""",
    """DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'messages_forwarded_from_chat_id_fkey'
      AND conrelid = 'public.messages'::regclass
  ) THEN
    ALTER TABLE ONLY public.messages
      ADD CONSTRAINT messages_forwarded_from_chat_id_fkey
      FOREIGN KEY (forwarded_from_chat_id) REFERENCES public.chats(id)
      ON DELETE SET NULL;
  END IF;
END $$""",
    """DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'messages_forwarded_from_message_id_fkey'
      AND conrelid = 'public.messages'::regclass
  ) THEN
    ALTER TABLE ONLY public.messages
      ADD CONSTRAINT messages_forwarded_from_message_id_fkey
      FOREIGN KEY (forwarded_from_message_id) REFERENCES public.messages(id)
      ON DELETE SET NULL;
  END IF;
END $$""",
    """DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_invite_codes_used_by_user_id'
      AND conrelid = 'public.invite_codes'::regclass
  ) THEN
    ALTER TABLE ONLY public.invite_codes
      ADD CONSTRAINT fk_invite_codes_used_by_user_id
      FOREIGN KEY (used_by_user_id) REFERENCES public.users(id)
      ON DELETE SET NULL;
  END IF;
END $$""",
)


def _set_local_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            for name, _ in _CONCURRENT_INDEXES:
                op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS public.{name}")
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")

    _set_local_timeouts()
    op.execute("DROP TABLE IF EXISTS public.user_stats")
    op.execute("ALTER TABLE public.stored_events DROP COLUMN IF EXISTS trace_context")
    op.execute(
        "ALTER TABLE public.messages DROP COLUMN IF EXISTS forwarded_from_chat_id"
    )
    op.execute(
        "ALTER TABLE public.messages DROP COLUMN IF EXISTS forwarded_from_message_id"
    )
    op.execute("ALTER TABLE public.invite_codes DROP COLUMN IF EXISTS used_by_user_id")
    op.execute(
        "ALTER TABLE public.notification_deliveries DROP COLUMN IF EXISTS delivered_at"
    )
    op.execute("DROP INDEX IF EXISTS public.ix_notification_deliveries_notification_id")
    op.execute("DROP INDEX IF EXISTS public.ix_notification_deliveries_notif_channel")
    op.execute("DROP INDEX IF EXISTS public.ix_notifications_user_id")


def downgrade() -> None:
    _set_local_timeouts()
    op.execute(_CREATE_USER_STATS_TABLE)
    op.execute(
        "ALTER TABLE public.stored_events ADD COLUMN IF NOT EXISTS trace_context json"
    )
    op.execute(
        "ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS "
        "forwarded_from_chat_id uuid"
    )
    op.execute(
        "ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS "
        "forwarded_from_message_id uuid"
    )
    op.execute(
        "ALTER TABLE public.invite_codes ADD COLUMN IF NOT EXISTS used_by_user_id uuid"
    )
    op.execute(
        "ALTER TABLE public.notification_deliveries ADD COLUMN IF NOT EXISTS "
        "delivered_at timestamp with time zone"
    )
    for statement in _RESTORE_FK_STATEMENTS:
        op.execute(statement)
    for index_name, table_name, cols, _ in _PARTITIONED_RESTORE_INDEXES:
        op.execute(
            f"CREATE INDEX IF NOT EXISTS {index_name} "
            f"ON ONLY public.{table_name} USING btree ({cols})"
        )

    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            invalid_indexes = {
                str(row[0])
                for row in op.get_bind()
                .execute(sa.text(_INVALID_CONCURRENT_INDEXES_SQL))
                .fetchall()
            }
            for name, target in _DOWNGRADE_CONCURRENT_INDEXES:
                if name in invalid_indexes:
                    op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS public.{name}")
                op.execute(
                    f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {name} ON {target}"
                )
            for index_name, table_name, cols, suffix in _PARTITIONED_RESTORE_INDEXES:
                leaves = (
                    op.get_bind()
                    .execute(
                        sa.text(_UNATTACHED_LEAVES_SQL),
                        {"table_name": table_name, "index_name": index_name},
                    )
                    .fetchall()
                )
                for schema, leaf_name in leaves:
                    leaf_index = _leaf_index_name(str(schema), str(leaf_name), suffix)
                    quoted_schema = _quote_ident(str(schema))
                    quoted_leaf = _quote_ident(str(leaf_name))
                    quoted_index = _quote_ident(leaf_index)
                    op.execute(
                        "DROP INDEX CONCURRENTLY IF EXISTS "
                        f"{quoted_schema}.{quoted_index}"
                    )
                    op.execute(
                        f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {quoted_index} "
                        f"ON {quoted_schema}.{quoted_leaf} USING btree ({cols})"
                    )
                    op.execute(
                        f"ALTER INDEX public.{index_name} "
                        f"ATTACH PARTITION {quoted_schema}.{quoted_index}"
                    )
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")
