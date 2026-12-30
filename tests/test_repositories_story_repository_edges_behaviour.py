"""Boundary behaviour tests for StoryRepository admin pagination."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.stories import Story
from app.repositories.story_repository import StoryRepository


def _build_stories(count: int, *, base_time: datetime) -> list[Story]:
    """Create stories inserted from oldest to newest with mixed states."""
    stories: list[Story] = []
    for index in reversed(range(count)):
        published_at = base_time - timedelta(hours=index)
        stories.append(
            Story(
                id=uuid.uuid4(),
                title=f"story-{index:03d}",
                short_text=f"summary-{index:03d}",
                is_active=index % 2 == 0,
                published_at=published_at,
                expires_at=published_at + timedelta(hours=24),
                created_at=published_at,
            )
        )
    return stories


@pytest.mark.asyncio
async def test_get_all_for_admin_default_limit_excludes_oldest_story(
    db_session: AsyncSession,
) -> None:
    repo = StoryRepository(db_session)
    base_time = datetime(2026, 1, 15, 12, 0, tzinfo=UTC)
    db_session.add_all(_build_stories(101, base_time=base_time))
    await db_session.flush()

    first_page = await repo.get_all_for_admin()
    assert len(first_page) == 100
    assert [story.title for story in first_page] == [
        f"story-{index:03d}" for index in range(100)
    ]

    second_page = await repo.get_all_for_admin(offset=100)
    assert [story.title for story in second_page] == ["story-100"]

    past_end = await repo.get_all_for_admin(offset=101)
    assert past_end == []

    all_rows = await repo.get_all_for_admin(limit=101)
    assert len(all_rows) == 101
    assert all_rows[-1].title == "story-100"


@pytest.mark.asyncio
async def test_get_all_for_admin_empty_and_exact_default_limit(
    db_session: AsyncSession,
) -> None:
    repo = StoryRepository(db_session)
    assert await repo.get_all_for_admin() == []

    base_time = datetime(2026, 1, 15, 12, 0, tzinfo=UTC)
    db_session.add_all(_build_stories(100, base_time=base_time))
    await db_session.flush()

    page = await repo.get_all_for_admin()
    assert len(page) == 100
    assert [story.title for story in page] == [
        f"story-{index:03d}" for index in range(100)
    ]
    assert await repo.get_all_for_admin(offset=100) == []
