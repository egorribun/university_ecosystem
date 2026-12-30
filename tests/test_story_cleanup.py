"""Tests for story_cleanup service.

Coverage targets:
- StoryCleanupConfig: interval normalization
- cleanup_expired_stories: with patched delete
- start_story_cleanup_scheduler: scheduler creation/stop
"""

from datetime import UTC, datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.core.database import async_session
from app.models import Story
from app.services import event_image_cleanup, story_cleanup
from app.services.storage import StoredObject
from app.services.story_cleanup import (
    cleanup_expired_stories,
)
from tests.helpers.log_events import captured_log_events

# ============================================================
# StoryCleanupConfig tests
# ============================================================


# ============================================================
# cleanup_expired_stories tests
# ============================================================


@pytest.mark.asyncio
async def test_cleanup_expired_stories_with_db():
    """Test cleanup with injected db session."""
    mock_db = AsyncMock()
    mock_db.commit = AsyncMock()

    mock_result = MagicMock()
    mock_result.rowcount = 5
    mock_db.execute.return_value = mock_result

    result = await cleanup_expired_stories(db=mock_db, now=datetime.now(UTC))

    assert result == 5
    mock_db.commit.assert_called_once()


@pytest.mark.asyncio
async def test_cleanup_expired_stories_no_deleted():
    """Test cleanup when no stories deleted."""
    mock_db = AsyncMock()
    mock_db.commit = AsyncMock()

    mock_result = MagicMock()
    mock_result.rowcount = 0
    mock_db.execute.return_value = mock_result

    result = await cleanup_expired_stories(db=mock_db, now=datetime.now(UTC))

    assert result == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "now",
    [
        datetime(2026, 6, 1, 12, 0),
        datetime(2026, 6, 1, 15, 0, tzinfo=timezone(timedelta(hours=3))),
    ],
    ids=["naive", "other-zone"],
)
async def test_cleanup_expired_stories_compares_expiry_in_utc(now: datetime):
    mock_db = AsyncMock()
    mock_db.execute.return_value = MagicMock(rowcount=2)

    result = await cleanup_expired_stories(db=mock_db, now=now)

    assert result == 2
    mock_db.commit.assert_awaited_once_with()
    bound_cutoff = next(
        iter(mock_db.execute.await_args.args[0].compile().params.values())
    )
    assert bound_cutoff.tzinfo is UTC
    assert bound_cutoff == datetime(2026, 6, 1, 12, 0, tzinfo=UTC) - timedelta(days=90)


@pytest.mark.asyncio
async def test_cleanup_expired_stories_creates_session():
    """Test cleanup creates session when none provided."""
    mock_db = AsyncMock()
    mock_db.commit = AsyncMock()

    mock_result = MagicMock()
    mock_result.rowcount = 3
    mock_db.execute.return_value = mock_result

    with patch("app.services.story_cleanup.async_session") as mock_factory:
        mock_factory.return_value.__aenter__.return_value = mock_db
        mock_factory.return_value.__aexit__.return_value = None

        result = await cleanup_expired_stories()

    assert result == 3


# ============================================================
# start_story_cleanup_scheduler tests
# ============================================================


# ============================================================
# Against a real database, with a fixed clock
# ============================================================

_NOW = datetime(2026, 5, 4, 12, 0, tzinfo=UTC)


class _Clock(datetime):
    """A fixed clock on a host whose local time is five hours ahead of UTC."""

    @classmethod
    def now(cls, tz=None):
        if tz is None:
            return (_NOW + timedelta(hours=5)).replace(tzinfo=None)
        return _NOW.astimezone(tz)


async def _store(story_factory, **expiries: datetime) -> None:
    for name, expires_at in expiries.items():
        await story_factory(
            title=name,
            published_at=expires_at - timedelta(days=1),
            expires_at=expires_at,
        )


async def _titles() -> set[str]:
    async with async_session() as session:
        return set((await session.execute(select(Story.title))).scalars())


async def test_stories_expiring_up_to_this_instant_are_removed_and_counted(
    story_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    await _store(
        story_factory,
        past=_NOW - timedelta(days=90, seconds=1),
        due=_NOW - timedelta(days=90),
        retained=_NOW - timedelta(days=90) + timedelta(seconds=1),
        recent_ended=_NOW - timedelta(seconds=1),
        live=_NOW + timedelta(seconds=1),
    )
    monkeypatch.setattr(story_cleanup, "datetime", _Clock)

    with captured_log_events(story_cleanup) as events:
        async with async_session() as session:
            assert await cleanup_expired_stories(db=session) == 2
        async with async_session() as session:
            assert await cleanup_expired_stories(db=session) == 0

    assert await _titles() == {"retained", "recent_ended", "live"}
    assert events == [
        {
            "event": "Removed %s expired stories",
            "positional_args": (2,),
            "log_level": "info",
        }
    ]


async def test_own_session_uses_the_requested_instant(story_factory) -> None:
    earlier = _NOW - timedelta(days=1)
    await _store(
        story_factory,
        gone=earlier - timedelta(days=90),
        kept=earlier - timedelta(days=90) + timedelta(hours=1),
    )

    assert await cleanup_expired_stories(now=earlier) == 1

    assert await _titles() == {"kept"}


async def test_cleanup_leaves_the_callers_loaded_objects_alone(story_factory) -> None:
    await _store(story_factory, past=_NOW - timedelta(days=90, seconds=1))

    async with async_session() as session:
        story = (await session.execute(select(Story))).scalar_one()
        await cleanup_expired_stories(db=session, now=_NOW)

        assert story in session


async def test_driver_result_without_a_row_count_counts_as_nothing_removed() -> None:
    db = AsyncMock()
    db.execute.return_value = object()

    assert await cleanup_expired_stories(db=db, now=_NOW) == 0

    db.commit.assert_awaited_once_with()


class _SingleObjectStorage:
    def __init__(self, obj: StoredObject) -> None:
        self._obj = obj

    async def list_objects(
        self, prefix: str, *, limit: int, start_after: str | None = None
    ) -> list[StoredObject]:
        return (
            [self._obj]
            if limit > 0
            and self._obj.key.startswith(prefix)
            and (start_after is None or self._obj.key > start_after)
            else []
        )


async def test_event_image_cleanup_keeps_upload_referenced_by_retained_ended_story(
    story_factory,
) -> None:
    key = f"tmp/event_images/event_{uuid4()}_{'a' * 32}.jpg"
    stored = StoredObject(key=key, last_modified=_NOW - timedelta(days=30), size=10)
    storage = _SingleObjectStorage(stored)
    await story_factory(
        title="retained-with-image",
        short_text=f"See /static/{key}",
        published_at=_NOW - timedelta(days=32),
        expires_at=_NOW - timedelta(days=30),
    )

    async with async_session() as session:
        assert await cleanup_expired_stories(db=session, now=_NOW) == 0
        assert await event_image_cleanup.is_referenced(session, key) is True
        assert (
            await event_image_cleanup.find_unreferenced_event_images(
                session, storage, cutoff=_NOW, limit=10
            )
            == []
        )

    async with async_session() as session:
        assert (
            await cleanup_expired_stories(db=session, now=_NOW + timedelta(days=61))
            == 1
        )
        assert await event_image_cleanup.is_referenced(session, key) is False
        assert await event_image_cleanup.find_unreferenced_event_images(
            session, storage, cutoff=_NOW, limit=10
        ) == [stored]
