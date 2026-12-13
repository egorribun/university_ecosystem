import uuid
from datetime import UTC, datetime
from typing import Any

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    UUID,
    DateTime,
    ForeignKey,
    Index,
    String,
    Text,
    UniqueConstraint,
    func,
)

# Removed postgresql UUID import
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db.base import Base
from app.core.events import EventEmitterMixin
from app.models.constraints import max_length_check
from app.models.mixins import UserFK, UUID7PrimaryKeyMixin


class News(Base, EventEmitterMixin, UUID7PrimaryKeyMixin):
    __tablename__ = "news"

    title: Mapped[str] = mapped_column(String(), nullable=False, index=True)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    author_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        index=True,
    )
    title_en: Mapped[str | None] = mapped_column(String())
    content_en: Mapped[str | None] = mapped_column(Text)
    image_url: Mapped[str | None] = mapped_column(String())
    embedding: Mapped[Any | None] = mapped_column(
        Text().with_variant(Vector(1536), "postgresql"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        index=True,
    )

    # TD-20-05 (audit 2026-03-24): Explicit noload prevents N+1 on list endpoints.
    author = relationship("User", lazy="noload")

    __table_args__ = (
        Index(
            "ix_news_embedding",
            embedding,
            postgresql_using="hnsw",
            postgresql_with={"m": 16, "ef_construction": 64},
            postgresql_ops={"embedding": "vector_cosine_ops"},
        ),
        # The request schema caps these fields at the same limits.
        max_length_check("news", "title", 512),
        max_length_check("news", "title_en", 512),
        max_length_check("news", "image_url", 2048),
    )

    # PERF-W19-OOM: changed from lazy="selectin" to lazy="noload" — selectin on
    # these collections caused O(N) eager loads on list endpoints, risking OOM.
    # Callers that need likes/comments must explicitly joinedload or selectinload.
    likes = relationship(
        "NewsLike",
        back_populates="news",
        cascade="all, delete-orphan",
        lazy="noload",
    )
    comments = relationship(
        "NewsComment",
        back_populates="news",
        cascade="all, delete-orphan",
        lazy="noload",
    )

    def __repr__(self) -> str:
        return f"<News(id={self.id}, title='{self.title[:30]}...')>"


class NewsMediaAsset(Base, UUID7PrimaryKeyMixin):
    """A generated news image and its uploader/current news association."""

    __tablename__ = "news_media_assets"
    __table_args__ = (
        UniqueConstraint("storage_url", name="uq_news_media_asset_storage_url"),
        UniqueConstraint("news_id", name="uq_news_media_asset_news_id"),
        Index("ix_news_media_assets_owner_user_id", "owner_user_id"),
    )

    storage_url: Mapped[str] = mapped_column(String(2048), nullable=False)
    owner_user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    news_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("news.id", ondelete="SET NULL"),
        nullable=True,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        nullable=False,
    )


class NewsLike(Base, UUID7PrimaryKeyMixin, UserFK):
    __tablename__ = "news_likes"
    __table_args__ = (
        UniqueConstraint("user_id", "news_id", name="uq_news_like_user_news"),
        Index("ix_news_likes_news_created", "news_id", "created_at"),
    )

    news_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("news.id", ondelete="CASCADE"),
        index=True,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        index=True,
    )

    # TD-20-05: noload on back-references — load explicitly when needed.
    news = relationship("News", back_populates="likes", lazy="noload")
    user = relationship("User", lazy="noload")

    def __repr__(self) -> str:
        return (
            f"<NewsLike(id={self.id}, news_id={self.news_id}, user_id={self.user_id})>"
        )


class NewsComment(Base, EventEmitterMixin, UUID7PrimaryKeyMixin, UserFK):
    __tablename__ = "news_comments"
    __table_args__ = (Index("ix_news_comments_news_created", "news_id", "created_at"),)

    news_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("news.id", ondelete="CASCADE"),
        index=True,
    )
    content: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(UTC),
        server_default=func.now(),
        index=True,
    )

    # TD-20-05: noload on back-references — load explicitly when needed.
    news = relationship("News", back_populates="comments", lazy="noload")
    user = relationship("User", lazy="noload")

    def __repr__(self) -> str:
        return (
            f"<NewsComment(id={self.id}, news_id={self.news_id}, "
            f"content='{self.content[:20]}...')>"
        )
