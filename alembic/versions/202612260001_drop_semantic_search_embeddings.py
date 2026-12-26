"""Drop the semantic search embeddings.

Revision ID: 202612260001
Revises: 202612220005

Semantic search was removed (ADR-064). Three columns held its derived vectors:
``events.embedding``, ``news.embedding`` and ``vector_chunks.embedding``. The
revision drops them together with their indexes. News, events and the rows of
``vector_chunks`` are not touched.

Apply it only when no instance of a release that still had semantic search is
serving: such an instance maps these columns and fails once they are gone.

Downgrade adds the columns and indexes back, empty, so that an earlier release
starts again; that release computes a vector anew when a record is saved. The
``vector`` extension stays installed in both directions, because revision
202611020000 creates it.

The 10 second lock timeout and the 60 second statement timeout keep a busy
database from queueing behind the ``ACCESS EXCLUSIVE`` locks.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612260001"
down_revision: str = "202612220005"
branch_labels = None
depends_on = None

# Dropping a column drops the index on it.
_DROP_COLUMNS: tuple[str, ...] = (
    "ALTER TABLE public.events DROP COLUMN IF EXISTS embedding",
    "ALTER TABLE public.news DROP COLUMN IF EXISTS embedding",
    "ALTER TABLE public.vector_chunks DROP COLUMN IF EXISTS embedding",
)

# The columns and indexes as revision 202611020000 created them.
_RESTORE: tuple[str, ...] = (
    "ALTER TABLE public.events ADD COLUMN IF NOT EXISTS embedding public.vector(1536)",
    "ALTER TABLE public.news ADD COLUMN IF NOT EXISTS embedding public.vector(1536)",
    "ALTER TABLE public.vector_chunks "
    "ADD COLUMN IF NOT EXISTS embedding public.vector(1536)",
    "CREATE INDEX IF NOT EXISTS ix_events_embedding ON public.events "
    "USING hnsw (embedding public.vector_cosine_ops)",
    "CREATE INDEX IF NOT EXISTS ix_news_embedding ON public.news "
    "USING hnsw (embedding public.vector_cosine_ops)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_embedding ON public.vector_chunks "
    "USING btree (embedding)",
)


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    for statement in _DROP_COLUMNS:
        op.execute(statement)


def downgrade() -> None:
    _set_timeouts()
    for statement in _RESTORE:
        op.execute(statement)
