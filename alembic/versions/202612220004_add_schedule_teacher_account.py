"""Link a lesson to the account of the person who teaches it.

Revision ID: 202612220004
Revises: 202612220003

``schedule.teacher`` is free text, so a teacher's own lessons could not be found.
This revision adds the optional ``schedule.teacher_id``, a reference to
``users.id`` that is cleared when the account row is deleted. Rows that exist
already stay unlinked: a name is never matched to an account automatically.

The column is added without a default, so no table rewrite happens. The foreign
key is added ``NOT VALID`` and validated in a transaction of its own, and the
index is built concurrently; neither blocks writes while it reads the table.
Lock waits are limited to 10 seconds. If a phase is interrupted the revision is
not recorded and running the upgrade again repeats it safely: an index left
invalid by an interrupted build is dropped before it is built again.

Downgrade drops the column with its index and foreign key, so the links are lost.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612220004"
down_revision: str = "202612220003"
branch_labels = None
depends_on = None


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.execute("ALTER TABLE public.schedule ADD COLUMN IF NOT EXISTS teacher_id uuid")
    op.execute(
        "ALTER TABLE public.schedule DROP CONSTRAINT IF EXISTS fk_schedule_teacher_id"
    )
    op.execute(
        "ALTER TABLE public.schedule ADD CONSTRAINT fk_schedule_teacher_id "
        "FOREIGN KEY (teacher_id) REFERENCES public.users(id) "
        "ON DELETE SET NULL NOT VALID"
    )

    with op.get_context().autocommit_block():
        # A statement outside a transaction has none to scope SET LOCAL to.
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            op.execute(
                "ALTER TABLE public.schedule VALIDATE CONSTRAINT fk_schedule_teacher_id"
            )
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS public.ix_schedule_teacher_id"
            )
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_schedule_teacher_id "
                "ON public.schedule (teacher_id)"
            )
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")


def downgrade() -> None:
    _set_timeouts()
    op.execute("ALTER TABLE public.schedule DROP COLUMN IF EXISTS teacher_id")
