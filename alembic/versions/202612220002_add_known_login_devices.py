"""Remember the devices that have signed in to an account.

Revision ID: 202612220002
Revises: 202612220001

While guessing from other addresses delays a whole account, a device that has
signed in to it does not wait (ADR-063). ``known_login_devices`` holds one row
per such device: a hash of its cookie bound to the account and tenant, the
account's security epoch, the wrong passwords presented with it and its expiry.
No address or user agent is stored.

The table is new, so nothing is backfilled and instances of an earlier release
keep working during a rolling update. Creating its foreign key takes a brief
``SHARE ROW EXCLUSIVE`` lock on ``users``; lock waits are limited to 10 seconds
and statements to 60 seconds. The table has no tenant column or row-level
security, like the other authentication tables; it reaches its tenant through
``user_id``.

Downgrade drops the table. Devices are then unknown until their next sign-in.
Stop the application first: an instance that reads the table fails without it.
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision: str = "202612220002"
down_revision: str = "202612220001"
branch_labels = None
depends_on = None

_TABLE = "known_login_devices"
_INDEXES: tuple[tuple[str, str, bool], ...] = (
    ("ix_known_login_devices_expires_at", "expires_at", False),
    ("ix_known_login_devices_token_hash", "token_hash", True),
    ("ix_known_login_devices_user_id", "user_id", False),
)


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def upgrade() -> None:
    _set_timeouts()
    op.create_table(
        _TABLE,
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("token_hash", sa.String(), nullable=False),
        sa.Column("mfa_epoch", sa.BigInteger(), server_default="0", nullable=False),
        sa.Column(
            "failed_attempts", sa.BigInteger(), server_default="0", nullable=False
        ),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id", name="known_login_devices_pkey"),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["public.users.id"],
            name="fk_known_login_devices_user_id",
            ondelete="CASCADE",
        ),
        sa.CheckConstraint(
            "length(token_hash) <= 64",
            name="ck_known_login_devices_token_hash_max_length",
        ),
        schema="public",
        if_not_exists=True,
    )
    for name, column, unique in _INDEXES:
        op.create_index(
            name,
            _TABLE,
            [column],
            unique=unique,
            schema="public",
            if_not_exists=True,
        )


def downgrade() -> None:
    _set_timeouts()
    op.drop_table(_TABLE, schema="public", if_exists=True)
