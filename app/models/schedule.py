import uuid
from datetime import datetime

from sqlalchemy import (
    UUID,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
)

# Removed postgresql UUID import
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db.base import Base
from app.models.constraints import max_length_check
from app.models.mixins import UUID7PrimaryKeyMixin


class Group(Base, UUID7PrimaryKeyMixin):
    __tablename__ = "groups"

    # Private ownership for the synthetic demo cohort; never exposed by group
    # API schemas.
    demo_seed_key: Mapped[str | None] = mapped_column(
        String(96), nullable=True, default=None
    )
    name: Mapped[str | None] = mapped_column(String(), index=True)
    course: Mapped[int | None] = mapped_column(Integer)
    faculty: Mapped[str | None] = mapped_column(String())

    __table_args__ = (
        UniqueConstraint("demo_seed_key", name="uq_groups_demo_seed_key"),
        max_length_check("groups", "name", 512),
        max_length_check("groups", "faculty", 256),
    )

    # Changed from lazy="selectin" to lazy="noload" — eagerly
    # loading all users per group on list endpoints risks OOM for large groups.
    users = relationship(
        "User", back_populates="group", passive_deletes=True, lazy="noload"
    )

    def __repr__(self) -> str:
        return f"<Group(id={self.id}, name='{self.name}')>"


class Schedule(Base, UUID7PrimaryKeyMixin):
    __tablename__ = "schedule"

    group_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("groups.id", ondelete="CASCADE"),
        index=True,
    )
    # creator_id tracks ownership for IDOR protection.
    # Nullable so pre-existing rows without an owner can still be managed by admins.
    creator_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    # The account of the person who teaches the lesson, for finding one's own
    # lessons. It grants no right: ownership stays with creator_id.
    teacher_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", name="fk_schedule_teacher_id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    subject: Mapped[str] = mapped_column(String(), nullable=False)
    teacher: Mapped[str | None] = mapped_column(String())
    room: Mapped[str | None] = mapped_column(String())
    weekday: Mapped[str] = mapped_column(String(), index=True, nullable=False)
    start_time: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), index=True, nullable=False
    )
    end_time: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), index=True, nullable=False
    )
    parity: Mapped[str] = mapped_column(
        String(), default="both", server_default="both", index=True
    )
    lesson_type: Mapped[str | None] = mapped_column(String(), default=None)

    __table_args__ = (
        CheckConstraint("end_time > start_time", name="ck_schedule_time_order"),
        # Weekday and parity are closed vocabularies, so these two checks also
        # bound the length of their columns.
        CheckConstraint(
            "weekday IN ('monday','tuesday','wednesday','thursday','friday','saturday','sunday')",
            name="ck_schedule_weekday_valid",
        ),
        CheckConstraint(
            "parity IN ('odd','even','both')",
            name="ck_schedule_parity_valid",
        ),
        # The request schema caps these fields at the same limits.
        max_length_check("schedule", "subject", 512),
        max_length_check("schedule", "teacher", 512),
        max_length_check("schedule", "room", 128),
        max_length_check("schedule", "lesson_type", 50),
        Index("ix_schedule_group_start_time", "group_id", "start_time"),
    )

    def __repr__(self) -> str:
        return (
            f"<Schedule(id={self.id}, group_id={self.group_id}, "
            f"subject='{self.subject[:20]}...', starts={self.start_time})>"
        )
