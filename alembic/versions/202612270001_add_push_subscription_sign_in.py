"""Record which sign-in registered a Web Push subscription.

Revision ID: 202612270001
Revises: 202612260001

Ending a session for security (a password change or reset, a confirmed email
change, ending other sessions) has to stop push to that device. This revision
adds the nullable ``push_subscriptions.session_id`` for that. It is not a
foreign key: an expired session must neither delete nor unlink a subscription.

Rows that exist already stay ``NULL``. The application treats them as
possibly belonging to any device, so the first such event of their account
deletes them; a browser registers again after its next sign-in.

The column is added without a default, so no table rewrite happens. Lock waits
are limited to 10 seconds.

Downgrade drops the column, so the links are lost and earlier releases keep the
rows.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612270001"
down_revision: str = "202612260001"
branch_labels = None
depends_on = None


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.execute(
        "ALTER TABLE public.push_subscriptions ADD COLUMN IF NOT EXISTS session_id uuid"
    )


def downgrade() -> None:
    _set_timeouts()
    op.execute("ALTER TABLE public.push_subscriptions DROP COLUMN IF EXISTS session_id")
