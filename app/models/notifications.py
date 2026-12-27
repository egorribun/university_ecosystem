import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import (
    JSON,
    UUID,
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)

# Removed postgresql UUID import
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.sql.compiler import SQLCompiler
from sqlalchemy.sql.elements import ColumnElement

from app.core.db.base import Base
from app.models.constraints import max_length_check
from app.models.mixins import UserFK, UUID7PrimaryKeyMixin


class Notification(Base, UUID7PrimaryKeyMixin, UserFK):
    __tablename__ = "notifications"

    title: Mapped[str] = mapped_column(String(), nullable=False, index=True)
    title_en: Mapped[str | None] = mapped_column(String())
    body: Mapped[str | None] = mapped_column(Text)
    body_en: Mapped[str | None] = mapped_column(Text)
    type: Mapped[str | None] = mapped_column(String(), index=True)
    url: Mapped[str | None] = mapped_column(String())
    dedupe_key: Mapped[str | None] = mapped_column(String(255), index=True)
    read: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", index=True
    )
    read_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    created_at: Mapped[datetime] = mapped_column(  # Was Mapped[DateTime]
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        index=True,
        nullable=False,
        primary_key=True,
    )

    __table_args__ = (
        Index("ix_notifications_user_created", "user_id", "created_at"),
        Index("ix_notifications_dupe_check", "user_id", "title", "url", "created_at"),
        Index("ix_notifications_user_dedupe", "user_id", "dedupe_key"),
        Index("ix_notifications_user_id_read", "user_id", "read"),
        # Unread cursor index restored by the MVP baseline. The partitioned
        # parent index propagates to every monthly partition.
        Index(
            "idx_notifications_user_unread_created",
            "user_id",
            text("created_at DESC"),
            postgresql_where=text("read = false"),
        ),
        # A generated title is a template prefix plus a source title of up to 512
        # characters (event, news item or class subject), so it gets twice that.
        max_length_check("notifications", "title", 1024),
        max_length_check("notifications", "title_en", 1024),
        max_length_check("notifications", "type", 128),
        max_length_check("notifications", "url", 2048),
        {"postgresql_partition_by": "RANGE (created_at)"},
    )

    # Explicit noload prevents N+1.
    user = relationship("User", back_populates="notifications", lazy="noload")
    deliveries = relationship(
        "NotificationDelivery",
        back_populates="notification",
        cascade="all, delete-orphan",
        passive_deletes=True,
        lazy="noload",
    )

    def __init__(self, **kwargs: Any) -> None:
        kwargs.pop("_allow_system_managed_assignment", None)
        super().__init__(**kwargs)

    def __repr__(self) -> str:
        return (
            f"<Notification(id={self.id}, user_id={self.user_id}, "
            f"title='{self.title[:20]}...')>"
        )


class NotificationQueueJob(Base, UUID7PrimaryKeyMixin):
    __tablename__ = "notification_queue_jobs"

    kind: Mapped[str] = mapped_column(String(50), nullable=False, index=True)
    record_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    locale: Mapped[str | None] = mapped_column(String(16))
    enqueued_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        nullable=False,
    )
    claimed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    attempts: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default=text("0")
    )
    last_error: Mapped[str | None] = mapped_column(Text)
    next_retry_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    dead_lettered: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=text("false"),
        index=True,
    )

    __table_args__ = (
        CheckConstraint(
            "kind IN ('event', 'news')",
            name="ck_notification_queue_jobs_kind",
        ),
        UniqueConstraint(
            "kind", "record_id", name="uq_notification_queue_jobs_kind_record"
        ),
        Index("ix_notification_queue_jobs_kind_record", "kind", "record_id"),
        Index(
            "ix_notification_queue_jobs_pending_claim",
            "next_retry_at",
            "enqueued_at",
            "id",
            sqlite_where=text("dead_lettered = 0 AND claimed_at IS NULL"),
            postgresql_where=text("dead_lettered = false AND claimed_at IS NULL"),
        ),
    )

    def __repr__(self) -> str:
        # Fixed missing opening bracket and class name in format string
        return f"<NotificationQueueJob(kind='{self.kind}', record_id={self.record_id})>"

    def __init__(self, **kwargs: Any) -> None:
        kwargs.pop("_allow_system_managed_assignment", None)
        super().__init__(**kwargs)


class NotificationDelivery(Base, UUID7PrimaryKeyMixin):
    __tablename__ = "notification_deliveries"

    notification_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        index=True,
    )
    notification_created_at: Mapped[datetime] = mapped_column(  # Was Mapped[DateTime]
        DateTime(timezone=True), nullable=False
    )
    channel: Mapped[str] = mapped_column(
        String(),
        nullable=False,
        default="inapp",
        server_default="inapp",
        index=True,
    )
    # Subscription_id records which push subscription received this delivery.
    # NULL = in-app notification or skipped-no-subscription rows.
    subscription_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        nullable=True,
        index=True,
    )
    status: Mapped[str] = mapped_column(
        String(),
        nullable=False,
        default="delivered",
        server_default="delivered",
        index=True,
    )
    attempted_at: Mapped[datetime] = mapped_column(  # Was Mapped[DateTime]
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        nullable=False,
        index=True,
        primary_key=True,
    )
    delivered_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    status_code: Mapped[int | None] = mapped_column(Integer)
    detail: Mapped[str | None] = mapped_column(Text)

    notification = relationship(
        "Notification", back_populates="deliveries", lazy="noload"
    )

    __table_args__ = (
        ForeignKeyConstraint(
            ["notification_id", "notification_created_at"],
            ["notifications.id", "notifications.created_at"],
            ondelete="CASCADE",
        ),
        Index("ix_notification_deliveries_notif_channel", "notification_id", "channel"),
        # Dedup index for fast duplicate detection. It is non-unique on
        # every dialect. Delivery-once is enforced by NotificationDeliveryOnce,
        # keyed on (notification_id, subscription_id, channel), not by
        # a constraint that includes attempted_at.
        Index(
            "ix_notification_deliveries_dedup",
            "notification_id",
            "channel",
            "subscription_id",
        ),
        max_length_check("notification_deliveries", "channel", 50),
        max_length_check("notification_deliveries", "status", 50),
        {"postgresql_partition_by": "RANGE (attempted_at)"},
    )

    def __repr__(self) -> str:
        # Fixed missing opening bracket and class name in format string
        return (
            f"<NotificationDelivery(channel='{self.channel}', status='{self.status}')>"
        )

    def __init__(self, **kwargs: Any) -> None:
        kwargs.pop("_allow_system_managed_assignment", None)
        super().__init__(**kwargs)


class NotificationDeliveryOnce(Base, UUID7PrimaryKeyMixin):
    """Claim ledger that admits one Web Push send per notification and subscription.

    ``notification_deliveries`` uniqueness includes ``attempted_at``, so repeated
    attempts for the same pair were admitted. This ledger has no timestamp in its key.
    Delivery inserts a claim with ``ON CONFLICT DO NOTHING`` before sending, skips pairs
    that are already claimed, and releases a claim whose send did not succeed. It keeps
    the claim of a send that was never answered but may have arrived.
    ``NULLS NOT DISTINCT`` makes a NULL subscription equal to another NULL.
    """

    __tablename__ = "notification_delivery_once"

    notification_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), nullable=False
    )
    subscription_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), nullable=True
    )
    channel: Mapped[str] = mapped_column(String(50), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        nullable=False,
    )

    __table_args__ = (
        UniqueConstraint(
            "notification_id",
            "subscription_id",
            "channel",
            name="uq_notification_delivery_once_claim",
            postgresql_nulls_not_distinct=True,
        ),
    )


class _EmptyJsonArrayDefault(ColumnElement[Any]):
    """Server default for an empty JSON array, spelled for each dialect.

    PostgreSQL reports the migrated default as ``'[]'::json``, which alembic's
    server-default comparison must reproduce exactly. The SQLite unit-test schema
    rejects the ``::`` cast and takes the plain literal.
    """

    inherit_cache = True


@compiles(_EmptyJsonArrayDefault)
def _compile_empty_json_array_default(
    element: _EmptyJsonArrayDefault, compiler: SQLCompiler, **kw: Any
) -> str:
    return "'[]'"


@compiles(_EmptyJsonArrayDefault, "postgresql")
def _compile_empty_json_array_default_postgresql(
    element: _EmptyJsonArrayDefault, compiler: SQLCompiler, **kw: Any
) -> str:
    return "'[]'::json"


class PushSubscription(Base, UUID7PrimaryKeyMixin, UserFK):
    __tablename__ = "push_subscriptions"

    endpoint: Mapped[str] = mapped_column(Text, nullable=False, index=True, unique=True)
    p256dh: Mapped[str] = mapped_column(String(200), nullable=False)
    auth: Mapped[str] = mapped_column(String(200), nullable=False)
    # NULL is the initial generation; registrations advance it atomically.
    binding_version: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # The sign-in that registered the browser.  Not a foreign key: the row must
    # outlive an expired session, and goes when one is ended for security.  NULL
    # on rows stored before the column existed.
    session_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        nullable=False,
        index=True,
    )
    user_agent: Mapped[str | None] = mapped_column(String(512))
    last_seen_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    topics: Mapped[list[Any]] = mapped_column(
        JSON,
        nullable=False,
        default=list,
        # Matches the catalog default installed by revision f9d2b1f5e2d0.
        server_default=_EmptyJsonArrayDefault(),
    )

    user = relationship("User", back_populates="push_subscriptions", lazy="noload")

    def __repr__(self) -> str:
        return (
            f"<PushSubscription(id={self.id}, user_id={self.user_id}, "
            f"endpoint='{self.endpoint[:20]}...')>"
        )

    def __init__(self, **kwargs: Any) -> None:
        kwargs.pop("_allow_system_managed_assignment", None)
        super().__init__(**kwargs)


class UserPushTopic(Base):
    __tablename__ = "user_push_topics"

    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        primary_key=True,
        index=True,
    )
    topics: Mapped[list[Any]] = mapped_column(JSON, nullable=False, default=list)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        onupdate=lambda: datetime.now(UTC),
    )

    user = relationship("User", back_populates="push_topic_preferences", lazy="noload")

    def __repr__(self) -> str:
        return f"<UserPushTopic(user_id={self.user_id}, topics={self.topics})>"
