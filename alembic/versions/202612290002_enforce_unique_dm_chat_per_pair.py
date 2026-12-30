"""Enforce a unique direct-message chat per user pair with chats.dm_key.

Revision ID: 202612290002
Revises: 202612290001

Adds the nullable ``chats.dm_key`` (``character varying``) column, a
``CHECK (dm_key IS NULL OR chat_type = 'dm')`` constraint, the length bound
``CHECK (length(dm_key) <= 73)`` (two UUIDs and a colon), the partial unique
index ``uq_chats_dm_key`` over non-null keys, and a batched backfill that
assigns canonical pair keys to existing direct chats.

Each phase is repeatable:

* Role guard: raises an error before any DDL (and inside the backfill block
  itself when executed directly) if row-level security filters
  ``public.chats`` or ``public.users`` for the current role and the role is not
  a member of ``ue_rls_bypass``.
* Phase 1 (transaction, ``lock_timeout = 10s``, ``statement_timeout = 60s``):
  adds ``chats.dm_key`` if absent (metadata-only, no table rewrite), drops any
  prior ``ck_chats_dm_key`` and ``ck_chats_dm_key_max_length``, and adds both as
  ``NOT VALID``.
  These metadata steps take a brief ``ACCESS EXCLUSIVE`` lock bounded by the
  10 second lock wait.
* Phase 2 (autocommit, ``lock_timeout = 10s``, ``statement_timeout = 15min``,
  restored to ``DEFAULT`` in ``finally``): validates both constraints under
  ``SHARE UPDATE EXCLUSIVE`` (reads and writes continue), drops any prior
  (including invalid) ``uq_chats_dm_key`` concurrently, builds it concurrently
  under ``SHARE UPDATE EXCLUSIVE``, and then fills ``dm_key`` in committed
  batches of 1000 rows (taking row locks only on each batch and releasing them
  on commit). The index comes first because every batch looks up which keys are
  already held.

Existing duplicate direct chats are left unmerged: only the oldest chat per
user pair by ``(created_at, id)`` receives ``dm_key``, and later duplicates (as
well as groups, direct chats involving inactive anonymized accounts, and chats
whose participant count is not exactly two distinct users) keep ``dm_key = NULL``.

If the revision is interrupted during validation, index creation, or backfill,
running the upgrade again resumes safely without rewriting filled rows; if a
key is already held by another row, the candidate row stays ``NULL``.

Downgrade drops ``uq_chats_dm_key`` concurrently outside a transaction (taking
``SHARE UPDATE EXCLUSIVE``, with a 10 second lock wait and 15 minute statement
timeout reset to ``DEFAULT`` in ``finally``), then drops both constraints
and ``chats.dm_key`` inside a transaction (brief ``ACCESS EXCLUSIVE`` lock,
10 second lock wait, and 60 second statement timeout).
"""

from __future__ import annotations

from alembic import op

revision: str = "202612290002"
down_revision: str = "202612290001"
branch_labels = None
depends_on = None

_REQUIRE_UNFILTERED_ROLE = """DO $$
BEGIN
  IF (
    pg_catalog.row_security_active('public.chats')
    OR pg_catalog.row_security_active('public.users')
  )
     AND NOT pg_catalog.pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') THEN
    RAISE EXCEPTION 'dm_key backfill needs a role that row-level security does not filter';
  END IF;
END $$"""

_BACKFILL_DM_KEYS = """DO $$
DECLARE
  updated integer;
BEGIN
  IF (
    pg_catalog.row_security_active('public.chats')
    OR pg_catalog.row_security_active('public.users')
  )
     AND NOT pg_catalog.pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') THEN
    RAISE EXCEPTION 'dm_key backfill needs a role that row-level security does not filter';
  END IF;
  LOOP
    WITH pair_chats AS (
      SELECT
        chat.id,
        chat.created_at,
        min(member.user_id::text) || ':' || max(member.user_id::text) AS computed_key
      FROM public.chats AS chat
      JOIN public.chat_participants AS member
        ON member.chat_id = chat.id
      WHERE chat.chat_type = 'dm'
        AND NOT EXISTS (
          SELECT 1
          FROM public.chat_participants AS cp
          JOIN public.users AS u
            ON u.id = cp.user_id
          WHERE cp.chat_id = chat.id
            AND u.is_active = false
            AND 'deleted' = u.hashed_password
        )
      GROUP BY chat.id, chat.created_at
      HAVING count(*) = 2
        AND count(DISTINCT member.user_id) = 2
    ),
    winners AS (
      SELECT DISTINCT ON (computed_key)
        id,
        computed_key
      FROM pair_chats
      ORDER BY computed_key, created_at, id
    ),
    batch AS (
      SELECT winner.id, winner.computed_key
      FROM winners AS winner
      JOIN public.chats AS target
        ON target.id = winner.id
      WHERE target.dm_key IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM public.chats AS held
          WHERE held.dm_key = winner.computed_key
        )
      ORDER BY winner.id
      LIMIT 1000
    )
    UPDATE public.chats AS chat
    SET dm_key = batch.computed_key
    FROM batch
    WHERE chat.id = batch.id
      AND chat.dm_key IS NULL;
    GET DIAGNOSTICS updated = ROW_COUNT;
    EXIT WHEN updated = 0;
    COMMIT;
  END LOOP;
END $$"""


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.execute(_REQUIRE_UNFILTERED_ROLE)
    op.execute(
        "ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS dm_key character varying"
    )
    op.execute("ALTER TABLE public.chats DROP CONSTRAINT IF EXISTS ck_chats_dm_key")
    op.execute(
        "ALTER TABLE public.chats ADD CONSTRAINT ck_chats_dm_key "
        "CHECK (dm_key IS NULL OR chat_type = 'dm') NOT VALID"
    )
    op.execute(
        "ALTER TABLE public.chats DROP CONSTRAINT IF EXISTS ck_chats_dm_key_max_length"
    )
    op.execute(
        "ALTER TABLE public.chats ADD CONSTRAINT ck_chats_dm_key_max_length "
        "CHECK (length(dm_key) <= 73) NOT VALID"
    )
    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            op.execute("ALTER TABLE public.chats VALIDATE CONSTRAINT ck_chats_dm_key")
            op.execute(
                "ALTER TABLE public.chats VALIDATE CONSTRAINT ck_chats_dm_key_max_length"
            )
            op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.uq_chats_dm_key")
            op.execute(
                "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_chats_dm_key "
                "ON public.chats (dm_key) WHERE dm_key IS NOT NULL"
            )
            op.execute(_BACKFILL_DM_KEYS)
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")


def downgrade() -> None:
    with op.get_context().autocommit_block():
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.uq_chats_dm_key")
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")
    _set_timeouts()
    op.execute("ALTER TABLE public.chats DROP CONSTRAINT IF EXISTS ck_chats_dm_key")
    op.execute(
        "ALTER TABLE public.chats DROP CONSTRAINT IF EXISTS ck_chats_dm_key_max_length"
    )
    op.execute("ALTER TABLE public.chats DROP COLUMN IF EXISTS dm_key")
