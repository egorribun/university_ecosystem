import uuid as _uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    CheckConstraint,
    DateTime,
    Index,
    Integer,
    String,
    func,
    text,
)
from sqlalchemy import UUID as SAUUID
from sqlalchemy.orm import Mapped, mapped_column

from app.core.db.base import Base
from app.models.constraints import max_length_check
from app.models.mixins import UUID7PrimaryKeyMixin


class StoredEvent(Base, UUID7PrimaryKeyMixin):
    """
    Persistent store for domain events.
    Captures state changes for auditability and asynchronous processing
    (CQRS/Projections).
    """

    __tablename__ = "stored_events"

    event_type: Mapped[str] = mapped_column(String(100), index=True, nullable=False)
    aggregate_type: Mapped[str] = mapped_column(String(50), index=True, nullable=False)
    aggregate_id: Mapped[str] = mapped_column(String(100), index=True, nullable=False)
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    metadata_: Mapped[dict[str, Any] | None] = mapped_column(
        "metadata", JSON, nullable=True
    )
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default="1"
    )

    # Cryptographic HMAC Hash-Chaining fields
    prev_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    hash: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)

    # Outbox Pattern fields
    subject: Mapped[str | None] = mapped_column(String(255), index=True, nullable=True)
    status: Mapped[str] = mapped_column(
        String(20),
        nullable=False,
        default="pending",
        server_default="pending",
        index=True,
    )
    trace_context: Mapped[dict[str, str] | None] = mapped_column(JSON, nullable=True)

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        nullable=False,
        index=True,
    )
    processed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True, index=True
    )
    error_count: Mapped[int] = mapped_column(
        Integer, default=0, server_default="0", nullable=False, index=True
    )
    last_error: Mapped[str | None] = mapped_column(String(), nullable=True)

    # Per-aggregate causal ordering fields (migration 202603140003).
    # aggregate_id_uuid stores the UUID form of aggregate_id (when the ID is a
    # UUID) so the outbox worker can use DISTINCT ON (aggregate_id_uuid) ORDER BY
    # aggregate_id_uuid, sequence_number to guarantee per-aggregate ordering
    # across multiple workers without losing parallelism between aggregates.
    # Both columns are nullable so existing rows are unaffected.
    aggregate_id_uuid: Mapped[_uuid.UUID | None] = mapped_column(
        SAUUID(as_uuid=True), nullable=True, index=True, name="aggregate_id_uuid"
    )
    sequence_number: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    __table_args__ = (
        CheckConstraint(
            "status IN ('pending','processed','failed')",
            name="ck_stored_events_status_valid",
        ),
        # The outbox worker stores at most 500 characters of an error.
        max_length_check("stored_events", "last_error", 4096),
        # Outbox poll index restored by the MVP baseline.
        Index("ix_stored_events_pending", "status", "created_at"),
        # The audit verification reads the chains in this order (ADR-068). Its
        # condition is the filter of that read, so the outbox rows stay out.
        Index(
            "ix_stored_events_chain_order",
            "aggregate_type",
            "aggregate_id",
            "sequence_number",
            "created_at",
            "id",
            postgresql_where=text(
                "sequence_number IS NOT NULL OR prev_hash IS NOT NULL "
                "OR hash IS NOT NULL OR replace(CAST(metadata AS TEXT), "
                "'\"actor_id\"', '') != CAST(metadata AS TEXT)"
            ),
        ),
    )

    # The outbox partial indexes are migration-owned rather than runtime-model
    # indexes. Alembic's cloned metadata represents their dialect-specific DDL
    # in app/core/db/retained_table_metadata.py (migration 202603140002):
    #   ix_stored_events_pending_created          (created_at, id) WHERE processed_at IS NULL
    #   ix_stored_events_pending_aggregate_created (aggregate_id, created_at, id) WHERE processed_at IS NULL
    #
    # Composite partial index for per-aggregate causal ordering
    # (migration 202603140003):
    #   ix_stored_events_aggregate_uuid (aggregate_id_uuid, sequence_number) WHERE processed_at IS NULL AND aggregate_id_uuid IS NOT NULL

    def __repr__(self) -> str:
        return (
            f"<StoredEvent(type={self.event_type}, "
            f"aggregate={self.aggregate_type}:{self.aggregate_id})>"
        )


class AuditChainHead(Base):
    """The signed mark of the newest record of one hash chain (ADR-068).

    Cutting records off the end of a chain leaves a shorter chain that still
    links up; the mark names the record the chain must still hold. It is written
    in the transaction of that record, and the migrated PostgreSQL schema refuses
    a runtime login any other write.
    """

    __tablename__ = "audit_chain_heads"

    aggregate_type: Mapped[str] = mapped_column(String(), primary_key=True)
    aggregate_id: Mapped[str] = mapped_column(String(), primary_key=True)
    last_sequence: Mapped[int] = mapped_column(BigInteger, nullable=False)
    last_hash: Mapped[str] = mapped_column(String(), nullable=False)
    signature: Mapped[str] = mapped_column(String(), nullable=False)

    __table_args__ = (
        max_length_check("audit_chain_heads", "aggregate_type", 50),
        max_length_check("audit_chain_heads", "aggregate_id", 100),
        max_length_check("audit_chain_heads", "last_hash", 64),
        max_length_check("audit_chain_heads", "signature", 67),
    )
