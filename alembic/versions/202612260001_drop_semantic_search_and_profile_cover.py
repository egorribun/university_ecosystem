"""Drop the data of semantic search and of the profile cover.

Revision ID: 202612260001
Revises: 202612220005

Semantic search was removed (ADR-064) and profile covers can no longer be
uploaded or shown. The revision drops what only they used: the columns
``events.embedding`` and ``news.embedding`` with their indexes, the table
``vector_chunks`` and the column ``user_profiles.cover_url``. No other row or
column is touched.

This is not a rolling upgrade. An instance of an earlier release maps
``user_profiles.cover_url`` and the embedding columns, so after this revision it
fails on every request that loads a user, a news item or an event. An instance
of this release refuses to start before the revision is applied. Stop every
instance, apply the revision, then start the new release.

Downgrade recreates the structure, empty, so that an earlier release starts
again. It brings no row and no value back; restore them from a backup. The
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

# Dropping a column or a table drops its indexes.
_DROP: tuple[str, ...] = (
    "ALTER TABLE public.events DROP COLUMN IF EXISTS embedding",
    "ALTER TABLE public.news DROP COLUMN IF EXISTS embedding",
    "DROP TABLE IF EXISTS public.vector_chunks",
    "ALTER TABLE public.user_profiles DROP COLUMN IF EXISTS cover_url",
)

# The columns, the table and the indexes as revision 202611020000 created them.
_RESTORE: tuple[str, ...] = (
    "ALTER TABLE public.events ADD COLUMN IF NOT EXISTS embedding public.vector(1536)",
    "ALTER TABLE public.news ADD COLUMN IF NOT EXISTS embedding public.vector(1536)",
    "ALTER TABLE public.user_profiles "
    "ADD COLUMN IF NOT EXISTS cover_url character varying(2048)",
    """
    CREATE TABLE IF NOT EXISTS public.vector_chunks (
        tenant_id uuid NOT NULL,
        course_id character varying(256),
        document_id character varying(256) NOT NULL,
        chunk_index integer DEFAULT 0 NOT NULL,
        content text NOT NULL,
        embedding public.vector(1536),
        payload json,
        is_active boolean DEFAULT true NOT NULL,
        created_at timestamp with time zone DEFAULT now() NOT NULL,
        updated_at timestamp with time zone,
        id uuid NOT NULL,
        CONSTRAINT vector_chunks_pkey PRIMARY KEY (id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS ix_events_embedding ON public.events "
    "USING hnsw (embedding public.vector_cosine_ops)",
    "CREATE INDEX IF NOT EXISTS ix_news_embedding ON public.news "
    "USING hnsw (embedding public.vector_cosine_ops)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_chunk_index "
    "ON public.vector_chunks USING btree (chunk_index)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_course_id "
    "ON public.vector_chunks USING btree (course_id)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_created_at "
    "ON public.vector_chunks USING btree (created_at)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_document_id "
    "ON public.vector_chunks USING btree (document_id)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_embedding "
    "ON public.vector_chunks USING btree (embedding)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_is_active "
    "ON public.vector_chunks USING btree (is_active)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_tenant_course "
    "ON public.vector_chunks USING btree (tenant_id, course_id)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_tenant_doc "
    "ON public.vector_chunks USING btree (tenant_id, document_id)",
    "CREATE INDEX IF NOT EXISTS ix_vector_chunks_tenant_id "
    "ON public.vector_chunks USING btree (tenant_id)",
)


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    for statement in _DROP:
        op.execute(statement)


def downgrade() -> None:
    _set_timeouts()
    for statement in _RESTORE:
        op.execute(statement)
