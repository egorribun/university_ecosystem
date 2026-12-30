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
indexes concurrently outside a transaction. On the partitioned
``notification_deliveries`` and ``notifications`` tables,
``CREATE INDEX IF NOT EXISTS`` omits ``ONLY`` so PostgreSQL propagates restored
indexes across existing partitions.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612290004"
down_revision: str = "202612290003"
branch_labels = None
depends_on = None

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
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS "
                "public.ix_chat_participants_chat_id_user_id"
            )
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS public.ix_user_push_topics_user_id"
            )
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS public.ix_dead_letter_jobs_status"
            )
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS public.ix_event_attendance_event_id"
            )
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS public.ix_event_attendance_user_id"
            )
            op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.ix_events_starts_at")
            op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.ix_grades_student_id")
            op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.ix_news_likes_news_id")
            op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.ix_news_likes_user_id")
            op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.ix_schedule_group_id")
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS public.ix_news_comments_news_id"
            )
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS public.ix_news_comments_news_created"
            )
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
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_messages_forwarded_from_message_id "
        "ON public.messages USING btree (forwarded_from_message_id)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_invite_codes_used_by_user_id "
        "ON public.invite_codes USING btree (used_by_user_id)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_delivered_at "
        "ON public.notification_deliveries USING btree (delivered_at)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_notification_id "
        "ON public.notification_deliveries USING btree (notification_id)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_notif_channel "
        "ON public.notification_deliveries USING btree (notification_id, channel)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_notifications_user_id "
        "ON public.notifications USING btree (user_id)"
    )

    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS "
                "ix_chat_participants_chat_id_user_id "
                "ON public.chat_participants USING btree (chat_id, user_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_user_push_topics_user_id "
                "ON public.user_push_topics USING btree (user_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_dead_letter_jobs_status "
                "ON public.dead_letter_jobs USING btree (status)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_event_attendance_event_id "
                "ON public.event_attendance USING btree (event_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_event_attendance_user_id "
                "ON public.event_attendance USING btree (user_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_events_starts_at "
                "ON public.events USING btree (starts_at)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_grades_student_id "
                "ON public.grades USING btree (student_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_news_likes_news_id "
                "ON public.news_likes USING btree (news_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_news_likes_user_id "
                "ON public.news_likes USING btree (user_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_schedule_group_id "
                "ON public.schedule USING btree (group_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_news_comments_news_id "
                "ON public.news_comments USING btree (news_id)"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_news_comments_news_created "
                "ON public.news_comments USING btree (news_id, created_at)"
            )
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")
