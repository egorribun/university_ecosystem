"""Index notification_deliveries.notification_created_at on parent and leaves.

Revision ID: 202612290005
Revises: 202612290004

Partition-manager cleanup deletes rows from ``public.notification_deliveries``
by ``notification_created_at``, while the table is partitioned by
``attempted_at``. Without a btree index on ``notification_created_at``, every
retention delete scans every leaf partition.

Short-lock rollout:
1. Inside a transaction with bounded timeouts (10s lock, 60s statement), create
   an ``ON ONLY`` partitioned index shell on ``public.notification_deliveries``
   without scanning existing leaf partitions.
2. In an autocommit block (10s lock timeout, 15min statement timeout), discover
   unattached leaf partitions via ``pg_inherits``, build each leaf index with
   ``CREATE INDEX CONCURRENTLY IF NOT EXISTS`` using a deterministic name at
   most 63 UTF-8 bytes long, and attach it with ``ALTER INDEX ... ATTACH
   PARTITION``. Session timeouts are always reset in a ``finally`` block.

Downgrade drops the parent index (and its attached leaf indexes) with bounded
timeouts (10s lock, 60s statement).
"""

from __future__ import annotations

import hashlib

import sqlalchemy as sa
from alembic import op

revision: str = "202612290005"
down_revision: str = "202612290004"
branch_labels = None
depends_on = None

_INDEX_NAME = "ix_notification_deliveries_notification_created_at"
_PARENT_INDEX_SQL = (
    f"CREATE INDEX IF NOT EXISTS {_INDEX_NAME} "
    "ON ONLY public.notification_deliveries USING btree (notification_created_at)"
)
_UNATTACHED_LEAVES_SQL = """
SELECT child_ns.nspname, child.relname
FROM pg_catalog.pg_inherits AS rel_inh
JOIN pg_catalog.pg_class AS parent
  ON parent.oid = rel_inh.inhparent
JOIN pg_catalog.pg_namespace AS parent_ns
  ON parent_ns.oid = parent.relnamespace
JOIN pg_catalog.pg_class AS child
  ON child.oid = rel_inh.inhrelid
JOIN pg_catalog.pg_namespace AS child_ns
  ON child_ns.oid = child.relnamespace
WHERE parent_ns.nspname = 'public'
  AND parent.relname = 'notification_deliveries'
  AND child.relispartition
  AND child.relkind = 'r'
  AND NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_inherits AS idx_inh
    JOIN pg_catalog.pg_class AS parent_idx
      ON parent_idx.oid = idx_inh.inhparent
    JOIN pg_catalog.pg_namespace AS parent_idx_ns
      ON parent_idx_ns.oid = parent_idx.relnamespace
    JOIN pg_catalog.pg_index AS child_idx
      ON child_idx.indexrelid = idx_inh.inhrelid
    WHERE parent_idx_ns.nspname = 'public'
      AND parent_idx.relname = 'ix_notification_deliveries_notification_created_at'
      AND child_idx.indrelid = child.oid
  )
ORDER BY child_ns.nspname, child.relname
"""


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _leaf_index_name(schema: str, leaf_name: str) -> str:
    candidate = f"ix_{leaf_name}_notification_created_at"
    if len(candidate.encode()) <= 63:
        return candidate
    digest = hashlib.sha256(f"{schema}.{leaf_name}".encode()).hexdigest()[:8]
    return f"ix_notif_deliv_{digest}_created_at"


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.execute(_PARENT_INDEX_SQL)
    with op.get_context().autocommit_block():
        # A statement outside a transaction has none to scope SET LOCAL to.
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            leaves = op.get_bind().execute(sa.text(_UNATTACHED_LEAVES_SQL)).fetchall()
            for schema, leaf_name in leaves:
                leaf_index = _leaf_index_name(str(schema), str(leaf_name))
                quoted_schema = _quote_ident(str(schema))
                quoted_leaf = _quote_ident(str(leaf_name))
                quoted_index = _quote_ident(leaf_index)
                # An interrupted build leaves an invalid index that the next
                # statement would keep and attach.
                op.execute(
                    f"DROP INDEX CONCURRENTLY IF EXISTS {quoted_schema}.{quoted_index}"
                )
                op.execute(
                    f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {quoted_index} "
                    f"ON {quoted_schema}.{quoted_leaf} "
                    "USING btree (notification_created_at)"
                )
                op.execute(
                    f"ALTER INDEX public.{_INDEX_NAME} "
                    f"ATTACH PARTITION {quoted_schema}.{quoted_index}"
                )
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")


def downgrade() -> None:
    _set_timeouts()
    op.execute(f"DROP INDEX IF EXISTS public.{_INDEX_NAME}")
