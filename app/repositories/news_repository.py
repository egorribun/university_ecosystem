"""
News repository for news data access operations.
"""

from __future__ import annotations

import inspect
import uuid
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from pgvector.sqlalchemy import Vector
from sqlalchemy import and_, exists, func, or_, select, type_coerce
from sqlalchemy.orm import selectinload
from sqlalchemy.orm.attributes import flag_dirty

import app.models as models
from app.core.cache import cached, news_cache
from app.core.config import settings
from app.core.events import NewsCommentCreated, NewsCreated, NewsUpdated
from app.core.protocols import AsyncDatabaseSession
from app.core.tenant import get_current_tenant
from app.models.news import News, NewsMediaAsset
from app.repositories.base import BaseRepository
from app.schemas.dtos import (
    NewsDTO,
    NewsInteractionsDTO,
    NewsListingDTO,
)
from app.schemas.dtos.news import NewsCommentListingDTO

if TYPE_CHECKING:
    from collections.abc import Sequence
    from datetime import datetime

    from app.core.protocols import AsyncDatabaseSession


def build_news_cache_key(self: Any, *, skip: int = 0, limit: int = 20) -> str:
    tenant_id = get_current_tenant() or "public"
    return f"news:published:{tenant_id}:{skip}:{limit}"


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

    @cached(cache_instance=news_cache, key_builder=build_news_cache_key, _l1_ttl=60)
    async def get_published(self, *, skip: int = 0, limit: int = 20) -> list[NewsDTO]:
        """Get public news ordered by creation date descending with caching.

        News has no draft lifecycle: persistence is the publication boundary,
        so every stored row is intentionally visible through this query.
        """
        result = await self.db.execute(
            select(News)
            .options(selectinload(News.author))
            .order_by(News.created_at.desc())
            .offset(skip)
            .limit(limit)
        )
        news_items = list(result.scalars().all())
        dtos = [self._to_dto(obj) for obj in news_items]
        return dtos

    async def search(
        self, query: str, *, skip: int = 0, limit: int = 20
    ) -> list[NewsDTO]:
        """Search news by title (case-insensitive)."""
        # CRIT-01 (audit 2026-03-11): Escape LIKE wildcards before embedding.
        safe_query = self._escape_like(query.strip().lower())
        pattern = f"%{safe_query}%"
        result = await self.db.execute(
            select(News)
            .options(selectinload(News.author))
            .where(func.lower(News.title).like(pattern, escape="\\"))
            .order_by(News.created_at.desc())
            .offset(skip)
            .limit(limit)
        )
        objs = result.scalars().all()
        return [self._to_dto(obj) for obj in objs]

    async def list_news(
        self,
        *,
        limit: int = 20,
        cursor: tuple[datetime, uuid.UUID | str]
        | tuple[datetime, str, float | None]
        | None = None,
        current_user_id: uuid.UUID | str | None = None,
        search_query: str | None = None,
        query_embedding: list[float] | None = None,
    ) -> Sequence[NewsListingDTO]:
        """
        List news items with aggregate counts (likes, comments) and user's like status.
        Optimized to avoid scalar subqueries by using batch fetching.
        """
        if current_user_id:
            current_user_id = self._cast_id(current_user_id)

        # 1. Fetch news objects with pagination/cursor/search
        stmt = select(News).options(selectinload(News.author))

        rank_expr = None
        if search_query:
            if (
                settings.semantic_search_enabled
                and query_embedding
                and any(abs(v) > 1e-9 for v in query_embedding)
            ):
                distance = type_coerce(News.embedding, Vector(1536)).cosine_distance(
                    query_embedding
                )
                rank_expr = func.nullif(distance, float("nan")).label("vector_dist")
            else:
                stmt = stmt.where(
                    or_(
                        News.title.bool_op("%")(search_query),
                        News.content.bool_op("%")(search_query),
                        News.title_en.bool_op("%")(search_query),
                        News.content_en.bool_op("%")(search_query),
                    )
                )

        if cursor:
            last_created_at, raw_id = cursor[:2]
            last_id = self._cast_cursor_id(raw_id)
            after_time = or_(
                News.created_at < last_created_at,
                and_(News.created_at == last_created_at, News.id < last_id),
            )
            if rank_expr is not None:
                if len(cursor) == 3:
                    last_distance = cursor[2]
                else:
                    anchor = (
                        await self.db.execute(
                            select(rank_expr).where(News.id == last_id)
                        )
                    ).first()
                    if anchor is None:
                        return []
                    last_distance = anchor[0]
                if last_distance is None:
                    stmt = stmt.where(and_(rank_expr.is_(None), after_time))
                else:
                    stmt = stmt.where(
                        or_(
                            rank_expr > last_distance,
                            rank_expr.is_(None),
                            and_(rank_expr == last_distance, after_time),
                        )
                    )
            else:
                stmt = stmt.where(after_time)

        if rank_expr is not None:
            # A total order is required for keyset pagination, including ties and
            # missing embeddings. Correct continuation takes precedence over ANN-only ordering.
            stmt = stmt.add_columns(rank_expr).order_by(
                rank_expr.asc().nulls_last(), News.created_at.desc(), News.id.desc()
            )
        else:
            stmt = stmt.order_by(News.created_at.desc(), News.id.desc())

        stmt = stmt.limit(limit)
        result = await self.db.execute(stmt)
        distances = {}
        news_items: Sequence[News]
        if rank_expr is not None:
            rows = result.all()
            news_items = [row[0] for row in rows]
            distances = {row[0].id: row[1] for row in rows}
        else:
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

        # RZ-W19-04: AsyncSession is NOT concurrency-safe — sequential queries required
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
                ranked=rank_expr is not None,
                distance=distances.get(item.id),
                news=self._to_dto(item),
                likes_count=likes_map.get(item.id, 0),
                comments_count=comments_map.get(item.id, 0),
                is_liked=is_liked_map.get(item.id, False),
            )
            for item in news_items
        ]

    async def get_with_interactions(
        self, news_id: uuid.UUID, current_user_id: uuid.UUID | None = None
    ) -> tuple[int, bool]:
        likes_stmt = select(func.count(models.NewsLike.id)).where(
            models.NewsLike.news_id == news_id
        )
        is_liked_stmt = (
            select(
                exists().where(
                    models.NewsLike.news_id == news_id,
                    models.NewsLike.user_id == current_user_id,
                )
            )
            if current_user_id
            else select(func.false())
        )

        # RZ-W19-04: AsyncSession is NOT concurrency-safe — sequential queries required
        likes_result = await self.db.execute(likes_stmt)
        is_liked_result = await self.db.execute(is_liked_stmt)

        likes_count = likes_result.scalar() or 0
        is_liked = is_liked_result.scalar() or False

        return likes_count, is_liked

    async def toggle_like(self, news_id: uuid.UUID, user_id: uuid.UUID) -> bool:
        """Atomic toggle like operation using dialect-aware ON CONFLICT DO NOTHING."""
        # RZ-004 Fix: Avoid SELECT ... FOR UPDATE on non-existent rows.
        # Use INSERT ON CONFLICT DO NOTHING for atomic seat-taking.
        stmt: Any
        get_bind = getattr(self.db, "get_bind", None)
        bind = (
            get_bind()
            if callable(get_bind) and not inspect.iscoroutinefunction(get_bind)
            else None
        )
        dialect_name = getattr(getattr(bind, "dialect", None), "name", None)
        if dialect_name == "sqlite":
            from sqlalchemy.dialects.sqlite import insert as sqlite_insert

            stmt = (
                sqlite_insert(models.NewsLike)
                .values(news_id=news_id, user_id=user_id)
                .on_conflict_do_nothing(index_elements=["user_id", "news_id"])
            )
        else:
            from sqlalchemy.dialects.postgresql import insert as pg_insert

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
    ) -> models.NewsComment:
        """Update a comment."""
        comment.content = content
        self.db.add(comment)
        await self.db.flush()
        return comment

    async def delete_comment(self, comment: models.NewsComment) -> None:
        """Delete a comment."""
        await self.db.delete(comment)

    async def get_interactions(
        self,
        news_id: uuid.UUID,
        current_user_id: uuid.UUID | None = None,
        *,
        limit: int = 50,
        offset: int = 0,
        cursor: tuple[datetime, uuid.UUID] | None = None,
    ) -> NewsInteractionsDTO:
        """Get likes count, current user's like status, and comments for a news item."""
        likes_stmt = select(func.count(models.NewsLike.id)).where(
            models.NewsLike.news_id == news_id
        )
        comments_stmt = (
            select(
                models.NewsComment.id,
                models.NewsComment.content,
                models.NewsComment.user_id,
                func.coalesce(
                    func.nullif(func.trim(models.UserProfile.full_name), ""), "User"
                ),
                models.NewsComment.created_at,
            )
            .join(models.User, models.NewsComment.user_id == models.User.id)
            .outerjoin(models.UserProfile, models.User.id == models.UserProfile.user_id)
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
        total_comments_stmt = select(func.count(models.NewsComment.id)).where(
            models.NewsComment.news_id == news_id
        )

        # RZ-W19-04: AsyncSession is NOT concurrency-safe — sequential queries required
        likes_res = await self.db.execute(likes_stmt)
        comments_res = await self.db.execute(comments_stmt)
        total_res = await self.db.execute(total_comments_stmt)

        likes_count = likes_res.scalar() or 0
        total_comments = total_res.scalar() or 0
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

    async def get_analytics_data(
        self, start_date: datetime | None = None, end_date: datetime | None = None
    ) -> tuple[Sequence[Any], Sequence[str]]:
        """Fetch raw news data for high-performance Polars analytics."""
        # PERF-032: Pre-aggregate likes and comments in independent subqueries
        # to eliminate the NewsLike x NewsComment cartesian join explosion.
        likes_subq = (
            select(
                models.NewsLike.news_id.label("news_id"),
                func.count(models.NewsLike.id).label("likes_count"),
            )
            .group_by(models.NewsLike.news_id)
            .subquery()
        )
        comments_subq = (
            select(
                models.NewsComment.news_id.label("news_id"),
                func.count(models.NewsComment.id).label("comments_count"),
            )
            .group_by(models.NewsComment.news_id)
            .subquery()
        )

        stmt = (
            select(
                models.News.id,
                models.News.title,
                models.News.created_at,
                func.coalesce(likes_subq.c.likes_count, 0).label("likes_count"),
                func.coalesce(comments_subq.c.comments_count, 0).label(
                    "comments_count"
                ),
                func.date_trunc("day", models.News.created_at).label("date"),
            )
            .outerjoin(likes_subq, likes_subq.c.news_id == models.News.id)
            .outerjoin(comments_subq, comments_subq.c.news_id == models.News.id)
        )
        if start_date:
            stmt = stmt.where(models.News.created_at >= start_date)
        if end_date:
            stmt = stmt.where(models.News.created_at <= end_date)

        result = await self.db.execute(stmt)
        return result.fetchall(), list(result.keys())


def get_news_repository(db: AsyncDatabaseSession) -> NewsRepository:
    """Factory function for dependency injection."""
    return NewsRepository(db)


__all__ = ["NewsRepository", "get_news_repository"]
