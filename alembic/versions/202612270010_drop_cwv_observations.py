"""Drop the stored browser speed measurements.

Revision ID: 202612270010
Revises: 202612270003

Nothing reads browser speed measurements any more. The revision drops the table
``cwv_observations``, which only their intake used; a database that never had it
passes. Revision 202612260001 stays as it was released to main, so a database
that already applied it gets the drop from this revision.

This is not a rolling upgrade: an instance of an earlier release writes to the
table on every report it accepts, so after this revision those requests fail.
Stop every instance, apply the revision, then start the new release.

Downgrade recreates the table, empty, as revision 202611020000 created it (it had
no row-level security, foreign keys or triggers). It brings no row back; restore
the rows from a backup.

The 10 second lock timeout and the 60 second statement timeout keep a busy
database from queueing behind the ``ACCESS EXCLUSIVE`` lock.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612270010"
down_revision: str = "202612270003"
branch_labels = None
depends_on = None

# The table and its indexes as revision 202611020000 created them.
_RESTORE: tuple[str, ...] = (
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
    "CREATE INDEX IF NOT EXISTS ix_cwv_created_at "
    "ON public.cwv_observations USING btree (created_at)",
    "CREATE INDEX IF NOT EXISTS ix_cwv_release_deployment_observed "
    "ON public.cwv_observations USING btree (release_sha, "
    "frontend_image_digest, deployment_run_id, deployment_run_attempt, "
    "observed_at)",
)


def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")
    op.execute("DROP TABLE IF EXISTS public.cwv_observations")


def downgrade() -> None:
    """Recreate the table without rows.

    The dropped measurements cannot return.
    """
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")
    for statement in _RESTORE:
        op.execute(statement)
