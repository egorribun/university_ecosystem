"""Drop the unused notification_queue_jobs table.

Revision ID: 202612270002
Revises: 202612270001

The notification dead-letter queue backed by ``notification_queue_jobs`` is no
longer used. The general dead-letter table ``dead_letter_jobs`` stays intact.
This revision drops only ``public.notification_queue_jobs`` and its indexes.

This is not a rolling upgrade while an earlier release still probes
``notification_queue_jobs`` in ``/healthz`` or runs its dead-letter cleanup
task. Stop every instance of the previous release, apply the revision, then
start the new release.

Downgrade recreates the empty table and its baseline indexes so an earlier
release can start again (revision 202611020000 gave it no row-level security,
foreign keys, triggers, or pg_cron jobs). It restores no rows.

The 10 second lock timeout and the 60 second statement timeout bound waiting
on the ``ACCESS EXCLUSIVE`` lock.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612270002"
down_revision: str = "202612270001"
branch_labels = None
depends_on = None

_DROP: tuple[str, ...] = ("DROP TABLE IF EXISTS public.notification_queue_jobs",)

# Table, unique constraint, and indexes as revision 202611020000 created them.
_RESTORE: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS public.notification_queue_jobs (
        kind character varying(50) NOT NULL,
        record_id uuid NOT NULL,
        locale character varying(16),
        enqueued_at timestamp with time zone DEFAULT now() NOT NULL,
        claimed_at timestamp with time zone,
        attempts integer DEFAULT 0 NOT NULL,
        last_error text,
        next_retry_at timestamp with time zone,
        dead_lettered boolean DEFAULT false NOT NULL,
        id uuid NOT NULL,
        CONSTRAINT ck_notification_queue_jobs_kind CHECK (((kind)::text = ANY (ARRAY[('event'::character varying)::text, ('news'::character varying)::text]))),
        CONSTRAINT notification_queue_jobs_pkey PRIMARY KEY (id),
        CONSTRAINT uq_notification_queue_jobs_kind_record UNIQUE (kind, record_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS ix_notification_queue_jobs_claimed_at "
    "ON public.notification_queue_jobs USING btree (claimed_at)",
    "CREATE INDEX IF NOT EXISTS ix_notification_queue_jobs_dead_lettered "
    "ON public.notification_queue_jobs USING btree (dead_lettered)",
    "CREATE INDEX IF NOT EXISTS ix_notification_queue_jobs_kind "
    "ON public.notification_queue_jobs USING btree (kind)",
    "CREATE INDEX IF NOT EXISTS ix_notification_queue_jobs_kind_record "
    "ON public.notification_queue_jobs USING btree (kind, record_id)",
    "CREATE INDEX IF NOT EXISTS ix_notification_queue_jobs_next_retry_at "
    "ON public.notification_queue_jobs USING btree (next_retry_at)",
    "CREATE INDEX IF NOT EXISTS ix_notification_queue_jobs_pending_claim "
    "ON public.notification_queue_jobs USING btree (next_retry_at, enqueued_at, id)",
)


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    for statement in _DROP:
        op.execute(statement)


def downgrade() -> None:
    _set_timeouts()
    for statement in _RESTORE:
        op.execute(statement)
