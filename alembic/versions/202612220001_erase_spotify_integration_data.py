"""Erase the stored data of the removed Spotify integration.

Revision ID: 202612220001
Revises: 202612140001

No model maps ``spotify_integrations`` any more. This revision deletes its rows:
the OAuth tokens, the provider account id and display name, and the last playing
track. The empty table stays, so instances of an earlier release that still serve
traffic during a rolling update keep working. A comment on the table records the
erasure. A later revision drops the table.
"""

from __future__ import annotations

from alembic import op

revision = "202612220001"
down_revision = "202612140001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")
    op.execute("DELETE FROM public.spotify_integrations")
    op.execute(
        "COMMENT ON TABLE public.spotify_integrations IS "
        "'The data of the removed Spotify integration was erased; "
        "a later revision drops this table.'"
    )


def downgrade() -> None:
    """Remove the comment, which the table did not have before.

    The erased rows cannot return.
    """
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")
    op.execute("COMMENT ON TABLE public.spotify_integrations IS NULL")
