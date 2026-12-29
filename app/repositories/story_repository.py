"""
Story repository for story data access operations.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from sqlalchemy import select

from app.models.stories import Story
from app.repositories.base import BaseRepository
from app.schemas.dtos import StoryDTO

if TYPE_CHECKING:
    import uuid


class StoryRepository(BaseRepository[Story, StoryDTO, dict[str, Any], dict[str, Any]]):
    """Repository for Story model operations."""

    @property
    def model(self) -> type[Story]:
        return Story

    @property
    def dto_class(self) -> type[StoryDTO]:
        return StoryDTO

    async def get_for_time_update(self, story_id: uuid.UUID) -> StoryDTO | None:
        """Read current timestamps while serializing partial interval updates."""
        result = await self.db.execute(
            select(Story)
            .where(Story.id == story_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        story = result.scalar_one_or_none()
        return self._to_dto(story) if story is not None else None

    async def get_active(self, *, skip: int = 0, limit: int = 20) -> list[StoryDTO]:
        """Get active, non-expired stories ordered by published_at descending."""
        now = datetime.now(UTC)
        result = await self.db.execute(
            select(Story)
            .where(
                Story.is_active.is_(True),
                Story.expires_at > now,
                Story.published_at <= now,
            )
            .order_by(Story.published_at.desc())
            .offset(skip)
            .limit(limit)
        )
        objs = result.scalars().all()
        return [self._to_dto(obj) for obj in objs]

    async def get_all_for_admin(
        self, *, offset: int = 0, limit: int = 100
    ) -> list[StoryDTO]:
        """Get all stories for administrators, newest first."""
        result = await self.db.execute(
            select(Story)
            .order_by(
                Story.published_at.desc(),
                Story.created_at.desc(),
                Story.id.desc(),
            )
            .offset(offset)
            .limit(limit)
        )
        objs = result.scalars().all()
        return [self._to_dto(obj) for obj in objs]


__all__ = ["StoryRepository"]
