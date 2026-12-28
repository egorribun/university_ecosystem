"""Drop the data of semantic search, of the profile cover and of browser speed measurements.

Revision ID: 202612260001
Revises: 202612220005

Semantic search was removed (ADR-064), profile covers can no longer be
uploaded or shown, and nothing reads browser speed measurements any more. The
revision drops what only they used: the columns ``events.embedding`` and
``news.embedding`` with their indexes, the tables ``vector_chunks`` and
``cwv_observations`` and the column ``user_profiles.cover_url``. No other row
or column is touched.

This is not a rolling upgrade. An instance of an earlier release maps
``user_profiles.cover_url``, ``cwv_observations`` and the embedding columns,
so after this revision it fails on every request that loads a user, a news
item, an event or browser speed intake. An instance of this release refuses to
start before the revision is applied. Stop every instance, apply the revision,
then start the new release.

Downgrade recreates the structure, empty, so that an earlier release starts
again (``cwv_observations`` had no row-level security, foreign keys or
triggers in revision 202611020000). It brings no row and no value back;
restore them from a backup. The ``vector`` extension stays installed in both
directions, because revision 202611020000 creates it.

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
    "DROP TABLE IF EXISTS public.cwv_observations",
)

# The columns, the tables and the indexes as revision 202611020000 created them.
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
    """
    CREATE TABLE IF NOT EXISTS public.cwv_observations (
        id uuid NOT NULL,
        metric character varying(3) NOT NULL,
        unit character varying(5) NOT NULL,
        value double precision NOT NULL,
        metric_id character varying(32) NOT NULL,
        collector_id character varying(32) NOT NULL,
        navigation_id character varying(128) NOT NULL,
        session_id character varying(128) NOT NULL,
        device_class character varying(7) NOT NULL,
        route_group character varying(48) NOT NULL,
        observed_at timestamp with time zone NOT NULL,
        sampling_bucket timestamp with time zone NOT NULL,
        release_sha character varying(40) NOT NULL,
        frontend_image_digest character varying(71) NOT NULL,
        deployment_run_id bigint NOT NULL,
        deployment_run_attempt integer NOT NULL,
        envelope_nonce character varying(128) NOT NULL,
        created_at timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT ck_cwv_device_class CHECK (device_class IN ('mobile','desktop')),
        CONSTRAINT ck_cwv_observation_metric CHECK (metric IN ('LCP','INP','CLS')),
        CONSTRAINT ck_cwv_value_nonnegative CHECK ((value >= (0)::double precision)),
        CONSTRAINT cwv_observations_pkey PRIMARY KEY (id),
        CONSTRAINT cwv_observations_metric_id_key UNIQUE (metric_id),
        CONSTRAINT uq_cwv_manual_sample_bucket UNIQUE (release_sha, deployment_run_id, deployment_run_attempt, collector_id, route_group, metric, sampling_bucket),
        CONSTRAINT uq_cwv_navigation_metric UNIQUE (navigation_id, metric),
        CONSTRAINT uq_cwv_nonce_metric UNIQUE (envelope_nonce, metric)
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
    "CREATE INDEX IF NOT EXISTS ix_cwv_created_at "
    "ON public.cwv_observations USING btree (created_at)",
    "CREATE INDEX IF NOT EXISTS ix_cwv_release_deployment_observed "
    "ON public.cwv_observations USING btree (release_sha, "
    "frontend_image_digest, deployment_run_id, deployment_run_attempt, "
    "observed_at)",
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
