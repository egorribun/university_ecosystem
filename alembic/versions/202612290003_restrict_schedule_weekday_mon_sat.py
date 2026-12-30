"""Restrict schedule lessons to Monday through Saturday.

Revision ID: 202612290003
Revises: 202612290002

Timetable lessons are scheduled only from Monday through Saturday. This
revision replaces ``ck_schedule_weekday_valid`` with the six-day check.

Role guard: the upgrade stops before the lock if row-level security filters
``public.schedule`` for the current role and the role is not a member of
``ue_rls_bypass``; such a role would count no rows at all.

Preflight: the table is locked ``ACCESS EXCLUSIVE`` while a ``DO $$`` block
counts any row whose weekday falls outside Monday through Saturday. If any
exist, the upgrade aborts with an exception before changing the constraint and
never deletes or rewrites existing rows.

The updated check is added ``NOT VALID`` inside the locked transaction and then
validated in a separate autocommit statement so reads and writes can proceed
during validation. Lock waits are limited to 10 seconds and statements to
60 seconds in both phases; session settings are reset after validation.

Downgrade restores the previous seven-day ``ck_schedule_weekday_valid`` check
with the same ``NOT VALID`` and separate validation sequence.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612290003"
down_revision: str = "202612290002"
branch_labels = None
depends_on = None

_SIX_DAY_CHECK = (
    "weekday IN ('monday','tuesday','wednesday','thursday','friday','saturday')"
)
_SEVEN_DAY_CHECK = "weekday IN ('monday','tuesday','wednesday','thursday','friday','saturday','sunday')"
_REQUIRE_UNFILTERED_ROLE = """DO $$
BEGIN
  IF pg_catalog.row_security_active('public.schedule')
     AND NOT pg_catalog.pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') THEN
    RAISE EXCEPTION 'schedule weekday preflight needs a role that row-level security does not filter';
  END IF;
END $$"""
_PREFLIGHT_SQL = """DO $$
DECLARE
  offending_rows bigint;
BEGIN
  SELECT count(*)
  INTO offending_rows
  FROM public.schedule
  WHERE weekday NOT IN ('monday','tuesday','wednesday','thursday','friday','saturday');
  IF offending_rows > 0 THEN
    RAISE EXCEPTION
      'schedule weekday preflight: % rows violate ck_schedule_weekday_valid (only monday through saturday are allowed); remove or update them before migrating',
      offending_rows;
  END IF;
END $$"""


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def _validate_weekday_check() -> None:
    with op.get_context().autocommit_block():
        # A statement outside a transaction has none to scope SET LOCAL to.
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '60s'")
        try:
            op.execute(
                "ALTER TABLE public.schedule "
                "VALIDATE CONSTRAINT ck_schedule_weekday_valid"
            )
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")


def upgrade() -> None:
    _set_timeouts()
    op.execute(_REQUIRE_UNFILTERED_ROLE)
    op.execute("LOCK TABLE public.schedule IN ACCESS EXCLUSIVE MODE")
    op.execute(_PREFLIGHT_SQL)
    op.execute(
        "ALTER TABLE public.schedule "
        "DROP CONSTRAINT IF EXISTS ck_schedule_weekday_valid"
    )
    op.execute(
        "ALTER TABLE public.schedule ADD CONSTRAINT ck_schedule_weekday_valid "
        f"CHECK ({_SIX_DAY_CHECK}) NOT VALID"
    )
    _validate_weekday_check()


def downgrade() -> None:
    _set_timeouts()
    op.execute(
        "ALTER TABLE public.schedule "
        "DROP CONSTRAINT IF EXISTS ck_schedule_weekday_valid"
    )
    op.execute(
        "ALTER TABLE public.schedule ADD CONSTRAINT ck_schedule_weekday_valid "
        f"CHECK ({_SEVEN_DAY_CHECK}) NOT VALID"
    )
    _validate_weekday_check()
