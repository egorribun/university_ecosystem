import uuid
from datetime import UTC, datetime
from typing import Any

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    UUID,
    Boolean,
    CheckConstraint,
    Computed,
    DateTime,
    ForeignKey,
    Index,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import TSVECTOR
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db.base import Base
from app.core.events import EventEmitterMixin
from app.models.constraints import max_length_check
from app.models.mixins import UserFK, UUID7PrimaryKeyMixin


class Event(Base, EventEmitterMixin, UUID7PrimaryKeyMixin):
    __tablename__ = "events"

    title: Mapped[str] = mapped_column(String(), nullable=False, index=True)
    title_en: Mapped[str | None] = mapped_column(String())
    description: Mapped[str | None] = mapped_column(Text)
    description_en: Mapped[str | None] = mapped_column(Text)
    location: Mapped[str | None] = mapped_column(String())
    location_en: Mapped[str | None] = mapped_column(String())
    event_type: Mapped[str | None] = mapped_column(String(), index=True)
    event_type_en: Mapped[str | None] = mapped_column(String())
    starts_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, index=True
    )
    ends_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, index=True
    )
    # RZ-W19-20: SET NULL instead of CASCADE — events should outlive their creators
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    search_vector: Mapped[Any] = mapped_column(
        Text().with_variant(TSVECTOR(), "postgresql"),
        Computed(
            "to_tsvector('simple'::regconfig, "
            "coalesce(title, ''::character varying)::text || ' '::text || "
            "coalesce(description, ''::text) || ' '::text || "
            "coalesce(location, ''::character varying)::text || ' '::text || "
            "coalesce(title_en, ''::character varying)::text || ' '::text || "
            "coalesce(description_en, ''::text) || ' '::text || "
            "coalesce(location_en, ''::character varying)::text || ' '::text || "
            "coalesce(about, ''::text) || ' '::text || "
            "coalesce(about_en, ''::text) "
            ")",
            persisted=True,
        ),
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        index=True,
    )
    is_active: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", index=True
    )
    speaker: Mapped[str | None] = mapped_column(String())
    image_url: Mapped[str | None] = mapped_column(String())
    about: Mapped[str | None] = mapped_column(Text)
    about_en: Mapped[str | None] = mapped_column(Text)
    embedding: Mapped[Any | None] = mapped_column(
        Text().with_variant(Vector(1536), "postgresql"), nullable=True
    )

    __table_args__ = (
        CheckConstraint("ends_at > starts_at", name="ck_event_time_order"),
        # The request schemas cap these fields at the same limits.
        max_length_check("events", "title", 512),
        max_length_check("events", "title_en", 512),
        max_length_check("events", "location", 512),
        max_length_check("events", "location_en", 512),
        max_length_check("events", "event_type", 128),
        max_length_check("events", "event_type_en", 128),
        max_length_check("events", "speaker", 512),
        max_length_check("events", "image_url", 2048),
        Index(
            "ix_events_embedding",
            embedding,
            postgresql_using="hnsw",
            postgresql_with={"m": 16, "ef_construction": 64},
            postgresql_ops={"embedding": "vector_cosine_ops"},
        ),
        Index("ix_events_starts_at_is_active", "starts_at", "is_active"),
        # AUD-278: full-text GIN index behind Event.search_vector search, restored
        # by revision 202603280001 on every upgrade path.
        Index(
            "ix_events_search_vector",
            "search_vector",
            postgresql_using="gin",
        ),
    )
    # RZ-23-01 (audit 2026-03-25 Wave 23): Changed lazy="selectin" → lazy="noload".
    # lazy="selectin" fires unconditional secondary SELECTs on every Event load,
    # even when .files/.attendance are never accessed (list pages, calendar views).
    # With lazy="noload" the decision is explicit: query paths that need these
    # collections add .options(selectinload(Event.files)) themselves.
    files = relationship(
        "EventFile",
        cascade="all, delete-orphan",
        passive_deletes=True,
        lazy="noload",
    )
    attendance = relationship(
        "EventAttendance",
        cascade="all, delete-orphan",
        passive_deletes=True,
        lazy="noload",
    )
    organizer = relationship("User", lazy="noload")  # DEBT-W19: avoid implicit load

    def __repr__(self) -> str:
        return (
            f"<Event(id={self.id}, title='{self.title[:20]}...', "
            f"starts_at={self.starts_at})>"
        )


class EventAttendance(Base, EventEmitterMixin, UUID7PrimaryKeyMixin, UserFK):
    __tablename__ = "event_attendance"

    event_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("events.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    registered_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        index=True,
    )
    qr_secret: Mapped[str] = mapped_column(String())
    qr_hmac: Mapped[str] = mapped_column(String())

    __table_args__ = (
        UniqueConstraint("user_id", "event_id", name="uq_event_attendance_user_event"),
        Index("ix_event_attendance_event_user", "event_id", "user_id"),
        max_length_check("event_attendance", "qr_secret", 255),
        max_length_check("event_attendance", "qr_hmac", 255),
    )

    def __repr__(self) -> str:
        return (
            f"<EventAttendance(id={self.id}, user_id={self.user_id}, "
            f"event_id={self.event_id})>"
        )


class EventFile(Base, UUID7PrimaryKeyMixin):
    __tablename__ = "event_files"

    event_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("events.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    file_url: Mapped[str] = mapped_column(String())
    description: Mapped[str | None] = mapped_column(String())

    __table_args__ = (
        max_length_check("event_files", "file_url", 2048),
        max_length_check("event_files", "description", 2048),
    )

    def __repr__(self) -> str:
        return (
            f"<EventFile(id={self.id}, eid={self.event_id}, "
            f"url='{self.file_url[:20]}...')>"
        )
