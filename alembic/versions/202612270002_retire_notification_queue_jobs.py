"""Erase the rows of the unused notification queue table.

Revision ID: 202612270002
Revises: 202612270001

The administration of dead-lettered notification jobs was removed: nothing else
read ``notification_queue_jobs``, and nothing wrote to it. No model maps the
table any more, and this revision erases its rows. The empty table stays, so
instances of an earlier release that still serve traffic during a rolling update
keep working (their ``/healthz`` probe, admin list and nightly cleanup read the
table); a later revision drops it. A comment on the table records the erasure.
The general dead-letter table ``dead_letter_jobs`` stays intact.

``TRUNCATE`` frees the space at once. The 10 second lock timeout and the 60
second statement timeout bound waiting on its ``ACCESS EXCLUSIVE`` lock, which
blocks only this table.

Downgrade removes the comment. The erased rows cannot return.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612270002"
down_revision: str = "202612270001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")
    op.execute("TRUNCATE TABLE public.notification_queue_jobs")
    op.execute(
        "COMMENT ON TABLE public.notification_queue_jobs IS "
        "'The rows of the removed notification queue administration were erased; "
        "a later revision drops this table.'"
    )


def downgrade() -> None:
    """Remove the comment, which the table did not have before.

    The erased rows cannot return.
    """
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")
    op.execute("COMMENT ON TABLE public.notification_queue_jobs IS NULL")
