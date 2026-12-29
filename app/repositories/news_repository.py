"""
News repository for news data access operations.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any, cast

from sqlalchemy import Uuid, and_, delete, func, literal_column, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import selectinload
from sqlalchemy.orm.attributes import flag_dirty

import app.models as models
from app.core.events import NewsCommentCreated, NewsCreated, NewsUpdated
from app.core.protocols import AsyncDatabaseSession
from app.core.tenant import get_current_tenant
from app.models.news import News, NewsMediaAsset
from app.repositories.base import BaseRepository
from app.repositories.text_search import SearchHit, best_hits, match_text
from app.schemas.dtos import (
    NewsDTO,
    NewsInteractionsDTO,
    NewsListingDTO,
)
from app.schemas.dtos.news import NewsCommentListingDTO

if TYPE_CHECKING:
    from collections.abc import Sequence
    from datetime import datetime

    from sqlalchemy.engine import CursorResult

    from app.core.protocols import AsyncDatabaseSession


class NewsRepository(BaseRepository[News, NewsDTO, dict[str, Any], dict[str, Any]]):
    """Repository for News model operations."""

    def __init__(self, db: AsyncDatabaseSession):
        super().__init__(db)

    async def create(
        self, obj_in: dict[str, Any], *, locale: str | None = None
    ) -> NewsDTO:
        result = await super().create(obj_in)
        record = await self._get_orm(result.id)
        assert record is not None  # noqa: S101
        record.record_event(
            NewsCreated(news_id=record.id, title=record.title, locale=locale)
        )
        # Capture in this transaction so rollback cannot retain an emitter.
        flag_dirty(record)
        await self.db.flush()
        return result

    async def register_news_media_asset(
        self, storage_url: str, owner_user_id: uuid.UUID
    ) -> None:
        """Record an image returned by the trusted news upload storage path."""
        self.db.add(
            NewsMediaAsset(storage_url=storage_url, owner_user_id=owner_user_id)
        )
        await self.db.flush()

    async def claim_news_media_asset(
        self,
        storage_url: str,
        *,
        owner_user_id: uuid.UUID,
        news_id: uuid.UUID,
    ) -> bool:
        """Atomically bind one uploader-owned image to at most one news row."""
        result = await self.db.execute(
            select(NewsMediaAsset)
            .where(NewsMediaAsset.storage_url == storage_url)
            .with_for_update()
        )
        asset = result.scalar_one_or_none()
        if asset is None or asset.owner_user_id != owner_user_id:
            return False
        if asset.news_id is not None and asset.news_id != news_id:
            return False

        asset.news_id = news_id
        await self.db.flush()
        return True

    async def replace_news_media_asset(
        self,
        storage_url: str | None,
        *,
        owner_user_id: uuid.UUID | None,
        news_id: uuid.UUID,
    ) -> bool:
        """Validate and lock the requested image before releasing the current one."""
        requested_asset: NewsMediaAsset | None = None
        if storage_url is not None:
            if owner_user_id is None:
                return False
            result = await self.db.execute(
                select(NewsMediaAsset)
                .where(NewsMediaAsset.storage_url == storage_url)
                .with_for_update()
            )
            requested_asset = result.scalar_one_or_none()
            if (
                requested_asset is None
                or requested_asset.owner_user_id != owner_user_id
            ):
                return False
            if (
                requested_asset.news_id is not None
                and requested_asset.news_id != news_id
            ):
                return False

        # Keep the requested row lock while clearing the unique current association.
        await self.release_news_media_asset(news_id)
        if requested_asset is not None:
            requested_asset.news_id = news_id
            await self.db.flush()
        return True

    async def release_news_media_asset(self, news_id: uuid.UUID) -> None:
        """Release the current association without deleting the stored object."""
        result = await self.db.execute(
            select(NewsMediaAsset)
            .where(NewsMediaAsset.news_id == news_id)
            .with_for_update()
        )
        asset = result.scalar_one_or_none()
        if asset is not None:
            asset.news_id = None
            await self.db.flush()

    async def get_orm_for_update(self, id: Any) -> News | None:
        """Lock the row and re-read it: an edit is compared with what is stored."""
        stmt = (
            select(News)
            .where(News.id == self._cast_id(id))
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        return (await self.db.execute(stmt)).scalar_one_or_none()

    async def update(self, id: Any, obj_in: dict[str, Any]) -> NewsDTO | None:
        result = await super().update(id, obj_in)
        if result is not None:
            record = await self._get_orm(result.id)
            assert record is not None  # noqa: S101
            record.record_event(NewsUpdated(news_id=record.id, title=record.title))
            # Capture in this transaction so rollback cannot retain an emitter.
            flag_dirty(record)
            await self.db.flush()
        return result

    @property
    def model(self) -> type[News]:
        return News

    @property
    def dto_class(self) -> type[NewsDTO]:
        return NewsDTO

    async def search(self, typed: str, *, english: bool, limit: int) -> list[SearchHit]:
        """News that hold any of the typed words, the best first."""
        tenant = get_current_tenant()
        # Row-level security alone leaves the planner no index for this search.
        # Naming the tenant of the request lets it read ix_news_tenant_id. The
        # column belongs to the migrations, so no model maps it.
        own = literal_column("news.tenant_id", Uuid())
        return await best_hits(
            self.db,
            key=News.id,
            title=(News.title, News.title_en),
            body=(News.content, News.content_en),
            newest=News.created_at,
            found=match_text(
                News.search_vector,
                (News.title, News.title_en),
                typed,
                any_word=True,
            ),
            where=(own == uuid.UUID(tenant),) if tenant else (),
            english=english,
            limit=limit,
        )

    async def list_news(
        self,
        *,
        limit: int = 20,
        cursor: tuple[datetime, uuid.UUID | str] | None = None,
        current_user_id: uuid.UUID | str | None = None,
    ) -> Sequence[NewsListingDTO]:
        """
        List news items with aggregate counts (likes, comments) and user's like status.
        Optimized to avoid scalar subqueries by using batch fetching.
        """
        if current_user_id:
            current_user_id = self._cast_id(current_user_id)

        # 1. Fetch news objects, newest first
        stmt = select(News).options(selectinload(News.author))

        if cursor:
            last_created_at, raw_id = cursor
            last_id = self._cast_cursor_id(raw_id)
            stmt = stmt.where(
                or_(
                    News.created_at < last_created_at,
                    and_(News.created_at == last_created_at, News.id < last_id),
                )
            )

        stmt = stmt.order_by(News.created_at.desc(), News.id.desc()).limit(limit)
        result = await self.db.execute(stmt)
        news_items = result.scalars().all()

        if not news_items:
            return []

        news_ids = [item.id for item in news_items]

        # 2. Batch fetch likes and comments counts
        # Using a single query with LEFT JOIN and GROUP BY is possible, but
        # multiple aggregate joins can lead to Cartesian product issues if not careful.
        # Batching via subqueries or separate grouped selects is often cleaner.

        likes_stmt = (
            select(models.NewsLike.news_id, func.count(models.NewsLike.id))
            .where(models.NewsLike.news_id.in_(news_ids))
            .group_by(models.NewsLike.news_id)
        )
        comments_stmt = (
            select(models.NewsComment.news_id, func.count(models.NewsComment.id))
            .where(models.NewsComment.news_id.in_(news_ids))
            .group_by(models.NewsComment.news_id)
        )

        # AsyncSession is NOT concurrency-safe — sequential queries required
        likes_res = await self.db.execute(likes_stmt)
        comments_res = await self.db.execute(comments_stmt)

        likes_map = {row[0]: row[1] for row in likes_res.all()}
        comments_map = {row[0]: row[1] for row in comments_res.all()}

        # 3. Batch fetch current user's like status
        is_liked_map = {}
        if current_user_id:
            liked_stmt = select(models.NewsLike.news_id).where(
                models.NewsLike.news_id.in_(news_ids),
                models.NewsLike.user_id == current_user_id,
            )
            liked_res = await self.db.execute(liked_stmt)
            is_liked_map = {news_id: True for (news_id,) in liked_res.all()}

        # 4. Assemble DTOs
        from app.schemas.dtos.news import NewsListingDTO

        return [
            NewsListingDTO(
                news=self._to_dto(item),
                likes_count=likes_map.get(item.id, 0),
                comments_count=comments_map.get(item.id, 0),
                is_liked=is_liked_map.get(item.id, False),
            )
            for item in news_items
        ]

    async def toggle_like(self, news_id: uuid.UUID, user_id: uuid.UUID) -> bool:
        """Atomic toggle like operation using ON CONFLICT DO NOTHING."""
        # Avoid SELECT... FOR UPDATE on non-existent rows.
        # Use INSERT ON CONFLICT DO NOTHING for atomic seat-taking.
        # SQLite compiles the PostgreSQL construct to the same statement.
        stmt = (
            pg_insert(models.NewsLike)
            .values(news_id=news_id, user_id=user_id)
            .on_conflict_do_nothing(index_elements=["user_id", "news_id"])
        )
        result = await self.db.execute(stmt)

        if result.rowcount == 0:  # type: ignore[attr-defined]
            # Row existed, so this is a 'remove like' action.
            from sqlalchemy import delete

            del_stmt = delete(models.NewsLike).where(
                models.NewsLike.news_id == news_id, models.NewsLike.user_id == user_id
            )
            await self.db.execute(del_stmt)
            return False

        return True

    async def get_comment(self, comment_id: uuid.UUID) -> models.NewsComment | None:
        """Get a comment by ID."""
        return await self.db.get(models.NewsComment, comment_id)

    async def create_comment(
        self,
        news_id: uuid.UUID,
        user_id: uuid.UUID,
        content: str,
        *,
        locale: str | None = None,
    ) -> models.NewsComment:
        """Create a comment and record its durable notification source event."""
        comment = models.NewsComment(news_id=news_id, user_id=user_id, content=content)
        self.db.add(comment)
        await self.db.flush()
        comment.record_event(NewsCommentCreated(comment_id=comment.id, locale=locale))
        flag_dirty(comment)
        await self.db.flush()
        return comment

    async def update_comment(
        self, comment: models.NewsComment, content: str
    ) -> models.NewsComment | None:
        """Update a comment atomically, returning None if it no longer exists."""
        stmt = (
            update(models.NewsComment)
            .where(models.NewsComment.id == comment.id)
            .values(content=content)
        )
        result = cast("CursorResult[Any]", await self.db.execute(stmt))
        if result.rowcount == 0:
            return None
        comment.content = content
        return comment

    async def delete_comment(self, comment: models.NewsComment) -> bool:
        """Delete a comment atomically, returning False if it no longer exists."""
        stmt = delete(models.NewsComment).where(models.NewsComment.id == comment.id)
        result = cast("CursorResult[Any]", await self.db.execute(stmt))
        return bool(result.rowcount)

    async def get_interactions(
        self,
        news_id: uuid.UUID,
        current_user_id: uuid.UUID | None = None,
        *,
        limit: int = 50,
        offset: int = 0,
        cursor: tuple[datetime, uuid.UUID] | None = None,
        unnamed_user: str = "User",
    ) -> NewsInteractionsDTO:
        """Get likes count, current user's like status, and comments for a news item."""
        likes_stmt = select(func.count(models.NewsLike.id)).where(
            models.NewsLike.news_id == news_id
        )
        total_comments_stmt = select(func.count(models.NewsComment.id)).where(
            models.NewsComment.news_id == news_id
        )

        # AsyncSession is NOT concurrency-safe — sequential queries required
        likes_res = await self.db.execute(likes_stmt)
        comments: list[dict[str, Any]] = []
        if limit > 0:
            comments_stmt = (
                select(
                    models.NewsComment.id,
                    models.NewsComment.content,
                    models.NewsComment.user_id,
                    func.coalesce(
                        func.nullif(func.trim(models.UserProfile.full_name), ""),
                        unnamed_user,
                    ),
                    models.NewsComment.created_at,
                )
                .join(models.User, models.NewsComment.user_id == models.User.id)
                .outerjoin(
                    models.UserProfile, models.User.id == models.UserProfile.user_id
                )
                .where(models.NewsComment.news_id == news_id)
            )
            if cursor is not None:
                created_at, comment_id = cursor
                comments_stmt = comments_stmt.where(
                    or_(
                        models.NewsComment.created_at > created_at,
                        and_(
                            models.NewsComment.created_at == created_at,
                            models.NewsComment.id > comment_id,
                        ),
                    )
                )
            comments_stmt = (
                comments_stmt.order_by(
                    models.NewsComment.created_at.asc(), models.NewsComment.id.asc()
                )
                .limit(limit)
                .offset(offset)
            )
            comments_res = await self.db.execute(comments_stmt)
            comments = [
                {
                    "id": row[0],
                    "content": row[1],
                    "user_id": row[2],
                    "user_name": row[3],
                    "created_at": row[4],
                }
                for row in comments_res.all()
            ]
        total_res = await self.db.execute(total_comments_stmt)

        likes_count = likes_res.scalar() or 0
        total_comments = total_res.scalar() or 0

        is_liked = False
        if current_user_id:
            liked_stmt = select(models.NewsLike.id).where(
                models.NewsLike.news_id == news_id,
                models.NewsLike.user_id == current_user_id,
            )
            is_liked = (await self.db.execute(liked_stmt)).scalar() is not None

        return NewsInteractionsDTO(
            likes_count=likes_count,
            is_liked=is_liked,
            comments=[NewsCommentListingDTO.model_validate(c) for c in comments],
            comments_count=total_comments,
        )


__all__ = ["NewsRepository"]
