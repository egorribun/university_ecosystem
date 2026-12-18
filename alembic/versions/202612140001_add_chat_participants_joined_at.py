"""Record when each member joined a chat, so a group passes to its earliest member.

Revision ID: 202612140001
Revises: 202612130001

``chat_participants`` had no join time, so a group whose owner left went to the
lowest user id (the oldest account) whatever the members' history. This revision
adds ``joined_at timestamptz NOT NULL DEFAULT now()``. Rows that exist already
take their chat's ``created_at``; new memberships take ``now()``. The application
orders heirs by ``joined_at`` and then by user id.

The revision runs in three phases, each its own transaction:

1. Preflight and column. The catalog must hold ``chat_participants`` (uuid
   ``chat_id``/``user_id``), ``chats.created_at`` as ``timestamptz``, and a
   ``joined_at`` that is ``timestamptz`` if it exists. The column is added
   ``NOT NULL DEFAULT '-infinity'`` in one metadata-only step under a short
   ``ACCESS EXCLUSIVE`` lock: a constant default needs no table rewrite and no
   ``CHECK``-then-``SET NOT NULL`` validation, and the column is never NULL. Until
   the last phase ``-infinity`` marks a row whose join time is not known yet.
2. Backfill outside any transaction, in batches of 1,000 rows that commit
   separately and hold no lock between batches. A marked row takes its chat's
   ``created_at`` (the migration time if the chat is missing). The statement budget
   for the whole backfill is 15 minutes.
3. In the last transaction, together with the version stamp, the table is locked
   once more. A row still marked was written after the backfill by an application
   instance that predates the column, so it is a new member and takes ``now()``.
   Then the default becomes ``now()``, the value new memberships get.

Lock waits are limited to 10 seconds and statements to 60 seconds, except the
backfill. If a phase is interrupted the revision is not recorded and running the
upgrade again resumes: the column is added only if missing, the backfill touches
only marked rows, and the last phase repeats safely.

Downgrade drops the column. Join times are lost, so a group's heir goes back to
the lowest user id; a later upgrade backfills from ``created_at`` again. Stop the
application first: an instance that orders heirs by ``joined_at`` fails once the
column is gone.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612140001"
down_revision: str = "202612130001"
branch_labels = None
depends_on = None

_BACKFILL_TIMEOUT = "15min"


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


# Static SQL: nothing is interpolated.
_PREFLIGHT = """DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(expected.table_name || '.' || expected.column_name, ', ')
  INTO missing
  FROM (VALUES
    ('chat_participants', 'chat_id', 'pg_catalog.uuid'),
    ('chat_participants', 'user_id', 'pg_catalog.uuid'),
    ('chats', 'id', 'pg_catalog.uuid'),
    ('chats', 'created_at', 'pg_catalog.timestamptz')
  ) AS expected(table_name, column_name, type_name)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = pg_catalog.to_regclass(
        format('public.%I', expected.table_name))
      AND attribute.attname = expected.column_name
      AND attribute.attnum > 0 AND NOT attribute.attisdropped
      AND attribute.atttypid = expected.type_name::pg_catalog.regtype
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'joined_at preflight: missing or mistyped: %', missing;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.chat_participants'::regclass
      AND attribute.attname = 'joined_at'
      AND attribute.attnum > 0 AND NOT attribute.attisdropped
      AND attribute.atttypid <> 'pg_catalog.timestamptz'::pg_catalog.regtype
  ) THEN
    RAISE EXCEPTION 'joined_at preflight: chat_participants.joined_at is not timestamptz';
  END IF;
END $$"""

# One statement, many batches: COMMIT ends each batch, which needs a connection
# outside a transaction block (the autocommit block in upgrade()).
_BACKFILL = """DO $$
DECLARE
  updated integer;
BEGIN
  LOOP
    UPDATE public.chat_participants AS member
    SET joined_at = COALESCE(
      (SELECT NULLIF(chat.created_at, '-infinity'::timestamptz)
       FROM public.chats AS chat WHERE chat.id = member.chat_id),
      now())
    WHERE member.joined_at = '-infinity'::timestamptz
      AND member.ctid IN (
        SELECT pending.ctid FROM public.chat_participants AS pending
        WHERE pending.joined_at = '-infinity'::timestamptz
        LIMIT 1000);
    GET DIAGNOSTICS updated = ROW_COUNT;
    EXIT WHEN updated = 0;
    COMMIT;
  END LOOP;
END $$"""


def upgrade() -> None:
    _set_timeouts()
    op.execute("LOCK TABLE public.chat_participants IN ACCESS EXCLUSIVE MODE")
    op.execute(_PREFLIGHT)
    op.execute(
        "ALTER TABLE public.chat_participants "
        "ADD COLUMN IF NOT EXISTS joined_at timestamp with time zone "
        "DEFAULT '-infinity'::timestamp with time zone NOT NULL"
    )

    with op.get_context().autocommit_block():
        # A statement outside a transaction has none to scope SET LOCAL to.
        op.execute("SET lock_timeout = '10s'")
        op.execute(f"SET statement_timeout = '{_BACKFILL_TIMEOUT}'")
        try:
            op.execute(_BACKFILL)
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")

    _set_timeouts()
    op.execute("LOCK TABLE public.chat_participants IN ACCESS EXCLUSIVE MODE")
    op.execute(
        "UPDATE public.chat_participants SET joined_at = now() "
        "WHERE joined_at = '-infinity'::timestamp with time zone"
    )
    op.execute(
        "ALTER TABLE public.chat_participants ALTER COLUMN joined_at SET DEFAULT now()"
    )


def downgrade() -> None:
    _set_timeouts()
    op.execute("ALTER TABLE public.chat_participants DROP COLUMN IF EXISTS joined_at")
