"""Keep a signed mark of the newest record of each audit hash chain.

Revision ID: 202612270030
Revises: 202612270020

``audit_chain_heads`` holds one row per chain of ``stored_events``: the sequence
and hash of its newest record, signed with the audit key (ADR-068). Verification
then reports a chain that no longer holds that record.

``ix_stored_events_chain_order`` holds the chain records of ``stored_events`` in
the order verification reads them, chain by chain. It is built concurrently, so
writes go on while it is built; outbox rows are not in it.

The table starts empty. A chain without a row is "not yet marked", which is never
an error; it gets its row with its next record, or when the schema owner runs
``python -m app.management.audit_chain mark``. Instances of an earlier release
keep working during a rolling update. Lock waits are limited to 10 seconds and
statements to 60 seconds.

On PostgreSQL a trigger lets a role that does not own the table write a row only
for a record that the same transaction inserted, and only forward. The runtime
roles' column grants are in ``bootstrap-narrow-grants.sql``, which partition
maintenance applies right after the migrations.

Downgrade drops the index and the table: the marks are lost, and after a later
upgrade the chains written with a mark are reported as missing for good unless
the marks were saved and loaded again (``docs/runbooks/audit-chain.md``). Stop
the application first: an instance that writes the table fails without it.
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision: str = "202612270030"
down_revision: str = "202612270020"
branch_labels = None
depends_on = None

_TABLE = "audit_chain_heads"
_CHAIN_INDEX = "ix_stored_events_chain_order"
# A record of this transaction carries its identifier, or after a savepoint the
# identifier of a subtransaction, which is higher (modulo 2^32). Of the higher ones
# that this transaction can see, only its own are still in progress.
_GUARD_FUNCTION = """
CREATE OR REPLACE FUNCTION public.audit_chain_heads_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $guard$
DECLARE
    top numeric;
BEGIN
    IF pg_has_role(
        current_user,
        (SELECT relowner FROM pg_class WHERE oid = TG_RELID),
        'MEMBER'
    ) THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.last_sequence <= OLD.last_sequence THEN
            RAISE EXCEPTION 'an audit chain head only moves forward'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
    END IF;
    top := pg_current_xact_id()::text::numeric;
    IF NOT EXISTS (
        SELECT 1
        FROM public.stored_events AS stored
        CROSS JOIN LATERAL (
            SELECT mod(
                stored.xmin::text::numeric - mod(top, 4294967296) + 4294967296,
                4294967296
            ) AS ahead
        ) AS gap
        WHERE stored.aggregate_type = NEW.aggregate_type
          AND stored.aggregate_id = NEW.aggregate_id
          AND stored.sequence_number = NEW.last_sequence
          AND stored.hash = NEW.last_hash
          AND CASE
              WHEN gap.ahead < 2147483648
              THEN pg_xact_status((top + gap.ahead)::text::xid8) = 'in progress'
              ELSE false
          END
    ) THEN
        RAISE EXCEPTION 'an audit chain head is written only with its record'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
END
$guard$
"""

_GUARD_TRIGGER = """
CREATE OR REPLACE TRIGGER audit_chain_heads_guard
BEFORE INSERT OR UPDATE ON public.audit_chain_heads
FOR EACH ROW EXECUTE FUNCTION public.audit_chain_heads_guard()
"""


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.create_table(
        _TABLE,
        sa.Column("aggregate_type", sa.String(), nullable=False),
        sa.Column("aggregate_id", sa.String(), nullable=False),
        sa.Column("last_sequence", sa.BigInteger(), nullable=False),
        sa.Column("last_hash", sa.String(), nullable=False),
        sa.Column("signature", sa.String(), nullable=False),
        sa.PrimaryKeyConstraint(
            "aggregate_type", "aggregate_id", name="audit_chain_heads_pkey"
        ),
        sa.CheckConstraint(
            "length(aggregate_type) <= 50",
            name="ck_audit_chain_heads_aggregate_type_max_length",
        ),
        sa.CheckConstraint(
            "length(aggregate_id) <= 100",
            name="ck_audit_chain_heads_aggregate_id_max_length",
        ),
        sa.CheckConstraint(
            "length(last_hash) <= 64",
            name="ck_audit_chain_heads_last_hash_max_length",
        ),
        sa.CheckConstraint(
            "length(signature) <= 67",
            name="ck_audit_chain_heads_signature_max_length",
        ),
        schema="public",
        if_not_exists=True,
    )
    op.execute(_GUARD_FUNCTION)
    op.execute(_GUARD_TRIGGER)

    with op.get_context().autocommit_block():
        # A statement outside a transaction has none to scope SET LOCAL to.
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            # An interrupted concurrent build leaves an invalid index behind.
            op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS public.{_CHAIN_INDEX}")
            # The condition is the filter of the verification's read
            # (app/services/audit_service.py): chain records, and rows whose
            # metadata still names an actor. The metadata is compared as text,
            # because a JSON operator raises on a document with \u0000.
            op.execute(
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_stored_events_chain_order "
                "ON public.stored_events "
                "(aggregate_type, aggregate_id, sequence_number, created_at, id) "
                "WHERE sequence_number IS NOT NULL OR prev_hash IS NOT NULL "
                "OR hash IS NOT NULL OR replace(CAST(metadata AS TEXT), "
                "'\"actor_id\"', '') != CAST(metadata AS TEXT)"
            )
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")


def downgrade() -> None:
    _set_timeouts()
    op.execute(f"DROP INDEX IF EXISTS public.{_CHAIN_INDEX}")
    op.drop_table(_TABLE, schema="public", if_exists=True)
    op.execute("DROP FUNCTION IF EXISTS public.audit_chain_heads_guard()")
