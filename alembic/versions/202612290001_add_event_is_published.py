"""Track whether an event has ever been published.

Revision ID: 202612290001
Revises: 202612280001

Adds the nullable ``events.is_published`` boolean without a default so no table
rewrite happens. Existing rows stay ``NULL`` and are treated as published
forever; only drafts created unpublished and never published can be removed by
the daily cleanup.

Lock waits are limited to 10 seconds. Downgrade drops the column.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612290001"
down_revision: str = "202612280001"
branch_labels = None
depends_on = None


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.execute(
        "ALTER TABLE public.events ADD COLUMN IF NOT EXISTS is_published boolean"
    )


def downgrade() -> None:
    _set_timeouts()
    op.execute("ALTER TABLE public.events DROP COLUMN IF EXISTS is_published")
