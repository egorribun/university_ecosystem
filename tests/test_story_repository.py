"""Unit tests for StoryRepository (app/repositories/story_repository.py).

Hermetic against the SQLite test DB (``db_session`` fixture; ``stories`` is
auto-created via create_all — it is NOT partitioned). ``published_at`` /
``expires_at`` / ``created_at`` are set explicitly so the ``before_insert`` listener
(``_set_story_expiration``) never has to fill them, keeping ordering and the
active/expired windows deterministic.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.stories import Story
from app.repositories import story_repository
from app.repositories.story_repository import StoryRepository, get_story_repository


@pytest.fixture
def repo(db_session: AsyncSession) -> StoryRepository:
    return StoryRepository(db_session)


async def _add_story(
    db: AsyncSession,
    *,
    title: str,
    published_at: datetime,
    expires_at: datetime,
    short_text: str = "body",
    is_active: bool = True,
    created_by: uuid.UUID | None = None,
    created_at: datetime | None = None,
) -> Story:
    story = Story(
        title=title,
        short_text=short_text,
        is_active=is_active,
        published_at=published_at,
        expires_at=expires_at,
        created_by=created_by,
        created_at=created_at or published_at,
    )
    db.add(story)
    await db.flush()
    return story


@pytest.mark.asyncio
async def test_get_story_repository_factory_returns_instance(db_session):
    built = get_story_repository(db_session)
    assert isinstance(built, StoryRepository)
    assert built.db is db_session
    assert built.model is Story
    assert built.dto_class.__name__ == "StoryDTO"


@pytest.mark.asyncio
async def test_get_active_filters_inactive_expired_future_and_orders(repo, db_session):
    now = datetime.now(UTC)
    await _add_story(
        repo.db,
        title="v1",
        published_at=now - timedelta(hours=2),
        expires_at=now + timedelta(hours=10),
    )
    await _add_story(
        repo.db,
        title="v2",
        published_at=now - timedelta(hours=1),
        expires_at=now + timedelta(hours=10),
    )
    await _add_story(
        repo.db,
        title="inactive",
        is_active=False,
        published_at=now - timedelta(hours=1),
        expires_at=now + timedelta(hours=10),
    )
    await _add_story(
        repo.db,
        title="expired",
        published_at=now - timedelta(hours=5),
        expires_at=now - timedelta(hours=1),
    )
    await _add_story(
        repo.db,
        title="future",
        published_at=now + timedelta(hours=1),
        expires_at=now + timedelta(hours=10),
    )

    active = await repo.get_active()
    # is_active AND expires_at > now AND published_at <= now, ORDER BY published_at DESC.
    assert [s.title for s in active] == ["v2", "v1"]


@pytest.mark.asyncio
async def test_get_active_respects_skip_and_limit(repo, db_session):
    now = datetime.now(UTC)
    for i in range(3):
        await _add_story(
            repo.db,
            title=f"a{i}",
            published_at=now - timedelta(minutes=i),
            expires_at=now + timedelta(hours=10),
        )
    # published_at DESC → a0 (now-0), a1 (now-1), a2 (now-2). skip=1, limit=1 → a1.
    page = await repo.get_active(skip=1, limit=1)
    assert [s.title for s in page] == ["a1"]


@pytest.mark.asyncio
async def test_count_active_counts_active_nonexpired_including_future_published(
    repo, db_session
):
    now = datetime.now(UTC)
    await _add_story(
        repo.db,
        title="a",
        published_at=now - timedelta(hours=1),
        expires_at=now + timedelta(hours=10),
    )
    # count_active does NOT filter on published_at, so a future-published active
    # story IS counted (unlike get_active).
    await _add_story(
        repo.db,
        title="future-active",
        published_at=now + timedelta(hours=1),
        expires_at=now + timedelta(hours=10),
    )
    await _add_story(
        repo.db,
        title="expired",
        published_at=now - timedelta(hours=5),
        expires_at=now - timedelta(hours=1),
    )
    await _add_story(
        repo.db,
        title="inactive",
        is_active=False,
        published_at=now,
        expires_at=now + timedelta(hours=10),
    )
    assert await repo.count_active() == 2


@pytest.mark.asyncio
async def test_deactivate_hit_and_miss(repo, db_session):
    now = datetime.now(UTC)
    story = await _add_story(
        repo.db,
        title="d",
        published_at=now,
        expires_at=now + timedelta(hours=10),
    )
    assert await repo.deactivate(story.id) is True
    fetched = await repo.get(story.id)
    assert fetched is not None
    assert fetched.is_active is False
    assert await repo.deactivate(uuid.uuid4()) is False


_FROZEN_NOW = datetime(2026, 9, 30, 12, tzinfo=UTC)


class _FrozenClock(datetime):
    @classmethod
    def now(cls, tz=None):
        # A caller that asks for local time gets a clock that is a day ahead.
        if tz is UTC:
            return _FROZEN_NOW
        return _FROZEN_NOW.replace(tzinfo=None) + timedelta(days=1)


@pytest.mark.asyncio
async def test_a_story_is_live_from_publication_up_to_but_not_at_expiry(
    repo, monkeypatch
):
    monkeypatch.setattr(story_repository, "datetime", _FrozenClock)
    hour = timedelta(hours=1)
    for title, published_at, expires_at in [
        ("published now", _FROZEN_NOW, _FROZEN_NOW + hour),
        ("expires now", _FROZEN_NOW - hour, _FROZEN_NOW),
        ("expires later today", _FROZEN_NOW - 2 * hour, _FROZEN_NOW + hour),
    ]:
        await _add_story(
            repo.db, title=title, published_at=published_at, expires_at=expires_at
        )

    assert [story.title for story in await repo.get_active()] == [
        "published now",
        "expires later today",
    ]
    assert await repo.count_active() == 2


@pytest.mark.asyncio
async def test_the_first_page_holds_twenty_stories(repo):
    now = datetime.now(UTC)
    for minute in range(21):
        await _add_story(
            repo.db,
            title=f"page-{minute}",
            published_at=now - timedelta(minutes=minute + 1),
            expires_at=now + timedelta(hours=1),
        )

    assert [story.title for story in await repo.get_active()] == [
        f"page-{minute}" for minute in range(20)
    ]


@pytest.mark.asyncio
async def test_an_empty_table_has_no_stories_to_count_or_to_update(repo):
    assert await repo.count_active() == 0
    assert await repo.get_for_time_update(uuid.uuid4()) is None
