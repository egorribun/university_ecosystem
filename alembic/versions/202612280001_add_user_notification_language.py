"""Keep the language an account's notifications are written in.

Revision ID: 202612280001
Revises: 202612270010

Mails and pushes are written in the recipient's language. Until now it was known
only from sign-ins and registered browsers, so it was lost when they were gone.
This revision adds the nullable ``users.notification_language``, ``ru`` or
``en``. Rows that exist already stay ``NULL``; the next sign-in or a switch on
the site fills them. The column is not called ``language``: request handling
reads an attribute of that name from the user ahead of the request's header.

The column is added without a default, so no table rewrite happens. The check is
added ``NOT VALID`` and validated in a transaction of its own, which does not
block reads or writes. Lock waits are limited to 10 seconds. An interrupted
upgrade is not recorded and running it again repeats it safely.

Downgrade drops the column with its check, so the stored languages are lost.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612280001"
down_revision: str = "202612270010"
branch_labels = None
depends_on = None


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.execute(
        "ALTER TABLE public.users "
        "ADD COLUMN IF NOT EXISTS notification_language character varying"
    )
    op.execute(
        "ALTER TABLE public.users "
        "DROP CONSTRAINT IF EXISTS ck_users_notification_language"
    )
    op.execute(
        "ALTER TABLE public.users ADD CONSTRAINT ck_users_notification_language "
        "CHECK (notification_language IN ('ru','en')) NOT VALID"
    )

    with op.get_context().autocommit_block():
        # A statement outside a transaction has none to scope SET LOCAL to.
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '60s'")
        try:
            op.execute(
                "ALTER TABLE public.users "
                "VALIDATE CONSTRAINT ck_users_notification_language"
            )
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")


def downgrade() -> None:
    _set_timeouts()
    op.execute("ALTER TABLE public.users DROP COLUMN IF EXISTS notification_language")
