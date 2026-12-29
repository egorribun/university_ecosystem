"""Erase the stored login history.

Revision ID: 202612270003
Revises: 202612270002

The login history was removed: nothing but its writer used ``login_history``,
which held the address, the user agent and the location of each sign-in. No model
maps the table any more, and this revision erases its rows. The empty table
stays, so instances of an earlier release that still serve traffic during a
rolling update keep working; rows they add meanwhile stay until a later revision
drops the table. A comment on the table records the erasure.

The columns that the application only ever wrote are not mapped any more either.
They stay as they are for the same reason, and the later revision drops them
with the table.

``TRUNCATE`` frees the space at once, however many sign-ins were stored. The
10 second lock timeout and the 60 second statement timeout bound waiting on its
``ACCESS EXCLUSIVE`` lock, which blocks only this table.

Downgrade removes the comment. The erased rows cannot return.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612270003"
down_revision: str = "202612270002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")
    op.execute("TRUNCATE TABLE public.login_history")
    op.execute(
        "COMMENT ON TABLE public.login_history IS "
        "'The data of the removed login history was erased; "
        "a later revision drops this table.'"
    )


def downgrade() -> None:
    """Remove the comment, which the table did not have before.

    The erased rows cannot return.
    """
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")
    op.execute("COMMENT ON TABLE public.login_history IS NULL")
