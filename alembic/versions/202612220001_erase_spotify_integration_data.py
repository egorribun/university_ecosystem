"""Erase the stored data of the removed Spotify integration.

Revision ID: 202612220001
Revises: 202612140001

No model maps ``spotify_integrations`` any more. This revision deletes its rows:
the OAuth tokens, the provider account id and display name, and the last playing
track. The empty table stays, so instances of an earlier release that still serve
traffic during a rolling update keep working. A later revision drops the table.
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


def downgrade() -> None:
    """Nothing to reverse: the schema is unchanged and erased rows cannot return."""
