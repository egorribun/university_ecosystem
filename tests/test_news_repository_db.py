"""Real-DB tests for NewsRepository comment + interaction methods.

The existing ``test_news_repository_coverage.py`` exercises the list/search/cache
paths against a mocked session. This file complements it with the
comment-CRUD + ``get_interactions`` methods, which are clearer to assert against
the owned ``db_session`` (the ``comments_stmt`` join + coalesce shaping is
fiddly to mock). The unit lane uses SQLite; the PostgreSQL integration lane also
selects both cross-session comment durability tests. ``news`` / ``news_comments`` / ``news_likes`` are auto-created
via create_all. Real users come from ``user_factory``.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import event as sa_event
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

import app.models as models
from app.core.events import register_event_listeners
from app.models.domain_events import StoredEvent
from app.repositories.news_repository import NewsRepository
from app.repositories.unit_of_work import uow_from_session
from app.schemas.dtos import NewsDTO
from app.services.news_service import NewsService


@pytest.fixture
def news_repo_db(db_session: AsyncSession) -> NewsRepository:
    return NewsRepository(db_session)


async def _add_news(db: AsyncSession, *, title: str = "Title", content: str = "Body"):
    news = models.News(title=title, content=content)
    db.add(news)
    await db.flush()
    return news


@pytest.mark.asyncio
async def test_comment_crud_and_get(news_repo_db, db_session, user_factory):
    user = await user_factory()
    news = await _add_news(db_session)

    comment = await news_repo_db.create_comment(news.id, user.id, "Hello")
    assert comment.content == "Hello"

    fetched = await news_repo_db.get_comment(comment.id)
    assert fetched is not None
    assert fetched.content == "Hello"

    updated = await news_repo_db.update_comment(comment, "Edited")
    assert updated.content == "Edited"

    await news_repo_db.delete_comment(comment)
    await db_session.flush()
    assert await news_repo_db.get_comment(comment.id) is None


@pytest.mark.asyncio
async def test_comment_writes_do_not_reselect_the_noload_author(
    news_repo_db, db_session, user_factory
):
    """``NewsComment.user`` is ``lazy="noload"`` and no comment response reads it.

    ``refresh(comment, ["user"])`` selected the row id again and still left the
    author unloaded, so a create or an edit writes the row without a SELECT.
    """
    user = await user_factory()
    news = await _add_news(db_session)
    statements: list[str] = []

    def record(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(" ".join(statement.split()))

    engine = db_session.bind.sync_engine
    sa_event.listen(engine, "before_cursor_execute", record)
    try:
        comment = await news_repo_db.create_comment(news.id, user.id, "Hello")
        await news_repo_db.update_comment(comment, "Edited")
    finally:
        sa_event.remove(engine, "before_cursor_execute", record)

    comment_statements = [
        statement.split(" ", 1)[0]
        for statement in statements
        if "news_comments" in statement
    ]
    assert comment_statements == ["INSERT", "UPDATE"]


@pytest.mark.asyncio
async def test_get_interactions_with_like_and_comment(
    news_repo_db, db_session, user_factory
):
    user = await user_factory()
    news = await _add_news(db_session, title="Interactive")
    await news_repo_db.create_comment(news.id, user.id, "Nice piece")
    db_session.add(models.NewsLike(news_id=news.id, user_id=user.id))
    await db_session.flush()

    dto = await news_repo_db.get_interactions(news.id, current_user_id=user.id)
    assert dto.likes_count == 1
    assert dto.is_liked is True
    assert dto.comments_count == 1
    assert len(dto.comments) == 1

    # Anonymous viewer → is_liked False branch (no current_user_id).
    anon = await news_repo_db.get_interactions(news.id)
    assert anon.likes_count == 1
    assert anon.is_liked is False


@pytest.mark.parametrize(
    ("full_name", "profile_missing", "expected_name"),
    [
        (None, True, "User"),
        (None, False, "User"),
        ("", False, "User"),
        ("   ", False, "User"),
        ("Visible Author", False, "Visible Author"),
    ],
    ids=(
        "profile-row-missing",
        "null-name",
        "empty-name",
        "whitespace-name",
        "named-author",
    ),
)
@pytest.mark.asyncio
async def test_anonymous_interactions_never_use_email_as_comment_name(
    news_repo_db, db_session, user_factory, full_name, profile_missing, expected_name
):
    user = await user_factory(full_name=full_name)
    if profile_missing:
        assert user.profile is not None
        await db_session.delete(user.profile)
        await db_session.flush()

    news = await _add_news(db_session, title="Public comment names")
    await news_repo_db.create_comment(news.id, user.id, "Visible comment")

    # No current_user_id models the public/anonymous interactions request.
    dto = await news_repo_db.get_interactions(news.id)

    assert dto.comments_count == 1
    assert len(dto.comments) == 1
    assert dto.comments[0].user_id == user.id
    assert dto.comments[0].user_name == expected_name
    assert user.email not in {comment.user_name for comment in dto.comments}


@pytest.mark.asyncio
async def test_get_interactions_empty_news(news_repo_db, db_session):
    news = await _add_news(db_session, title="Quiet")
    dto = await news_repo_db.get_interactions(news.id)
    assert dto.likes_count == 0
    assert dto.comments_count == 0
    assert dto.comments == []


@pytest.mark.asyncio
async def test_list_news_marks_user_liked(news_repo_db, db_session, user_factory):
    user = await user_factory()
    news = await _add_news(db_session, title="Listed")
    db_session.add(models.NewsLike(news_id=news.id, user_id=user.id))
    await db_session.flush()

    listing = await news_repo_db.list_news(current_user_id=user.id)
    assert len(listing) >= 1
    target = next(item for item in listing if item.news.id == news.id)
    assert target.likes_count == 1
    # current_user_id branch populates is_liked_map.
    assert target.is_liked is True


@pytest.mark.asyncio
async def test_update_persists_headline_in_news_updated_outbox_event(
    db_session: AsyncSession,
) -> None:
    await register_event_listeners()
    news = models.News(title="Original headline", content="Article body")
    db_session.add(news)
    await db_session.flush()

    updated_title = "Updated headline"
    updated = await NewsRepository(db_session).update(news.id, {"title": updated_title})
    assert updated is not None
    assert updated.title == updated_title

    await db_session.commit()
    event = await db_session.scalar(
        select(StoredEvent).where(
            StoredEvent.aggregate_type == "News",
            StoredEvent.aggregate_id == str(news.id),
            StoredEvent.event_type == "news.updated",
        )
    )

    assert event is not None
    assert event.payload["news_id"] == str(news.id)
    assert event.payload["title"] == updated_title


@pytest.mark.asyncio
async def test_comment_service_commits_create_and_edit_across_sessions(
    db_session: AsyncSession,
    user_factory,
):
    user = await user_factory()
    news = await _add_news(db_session, title="Durable comments")
    user_id = user.id
    news_id = news.id
    await db_session.commit()

    sessions = async_sessionmaker(db_session.bind, expire_on_commit=False)

    async with sessions() as writer:
        service = NewsService(uow_from_session(writer), AsyncMock())
        created = await service.create_comment(news_id, user_id, "Committed comment")
        comment_id = created.id

    async with sessions() as reader:
        persisted = await reader.scalar(
            select(models.NewsComment).where(models.NewsComment.id == comment_id)
        )
        assert persisted is not None
        assert persisted.content == "Committed comment"

    async with sessions() as writer:
        service = NewsService(uow_from_session(writer), AsyncMock())
        updated = await service.update_comment(comment_id, user_id, "Committed edit")
        assert updated.content == "Committed edit"

    async with sessions() as reader:
        persisted = await reader.scalar(
            select(models.NewsComment).where(models.NewsComment.id == comment_id)
        )
        assert persisted is not None
        assert persisted.content == "Committed edit"


@pytest.mark.asyncio
async def test_comment_delete_commits_across_sessions_and_preserves_creation_outbox(
    db_session: AsyncSession,
    user_factory,
):
    await register_event_listeners()
    user = await user_factory()
    news = await _add_news(db_session, title="Durable comment deletion")
    user_id = user.id
    news_id = news.id
    await db_session.commit()

    sessions = async_sessionmaker(db_session.bind, expire_on_commit=False)
    async with sessions() as writer:
        service = NewsService(uow_from_session(writer), AsyncMock())
        created = await service.create_comment(
            news_id, user_id, "Committed before deletion", locale="en"
        )
        comment_id = created.id

    event_query = select(StoredEvent).where(
        StoredEvent.aggregate_type == "NewsComment",
        StoredEvent.aggregate_id == str(comment_id),
    )
    async with sessions() as reader:
        persisted = await reader.get(models.NewsComment, comment_id)
        events = list((await reader.scalars(event_query)).all())

    assert persisted is not None
    assert persisted.content == "Committed before deletion"
    assert len(events) == 1
    assert events[0].event_type == "news.comment_created"
    assert events[0].status == "pending"
    assert events[0].payload == {
        "_schema_version": 1,
        "comment_id": str(comment_id),
        "locale": "en",
    }

    async with sessions() as writer:
        service = NewsService(uow_from_session(writer), AsyncMock())
        await service.delete_comment(comment_id, user_id)

    async with sessions() as reader:
        assert await reader.get(models.NewsComment, comment_id) is None
        events_after_delete = list((await reader.scalars(event_query)).all())

    assert len(events_after_delete) == 1
    assert events_after_delete[0].id == events[0].id
    assert events_after_delete[0].event_type == "news.comment_created"
    assert events_after_delete[0].status == "pending"


@pytest.mark.asyncio
async def test_anonymous_reader_gets_the_like_count(
    news_repo_db, db_session, user_factory
):
    """``SELECT false()`` is not SQL on PostgreSQL or SQLite: nothing is asked."""
    user = await user_factory()
    news = await _add_news(db_session)
    await news_repo_db.toggle_like(news.id, user.id)

    assert await news_repo_db.get_with_interactions(news.id) == (1, False)
    assert await news_repo_db.get_with_interactions(news.id, user.id) == (1, True)


@pytest.mark.asyncio
@pytest.mark.parametrize("listing", ["published", "search"])
async def test_pages_of_news_from_one_instant_are_ordered_by_id(
    news_repo_db, db_session, listing
):
    """Rows of one instant need a tie-break, or pages repeat and skip them."""
    instant = datetime(2030, 1, 1, tzinfo=UTC)
    # Neither insertion order nor its reverse is the expected one.
    for number in (3, 1, 5, 2, 4):
        db_session.add(
            models.News(
                id=uuid.UUID(int=number),
                title=f"Same instant {number}",
                content="Body",
                created_at=instant,
            )
        )
    await db_session.flush()

    async def page(skip: int) -> list[NewsDTO]:
        if listing == "search":
            return await news_repo_db.search("same instant", skip=skip, limit=2)
        return await news_repo_db.get_published(skip=skip, limit=2)

    listed = [item.id.int for skip in (0, 2, 4) for item in await page(skip)]

    assert listed == [5, 4, 3, 2, 1]


@pytest.mark.asyncio
async def test_toggle_like_adds_once_and_removes_on_the_second_call(
    news_repo_db, db_session, user_factory
):
    user = await user_factory()
    news = await _add_news(db_session)

    assert await news_repo_db.toggle_like(news.id, user.id) is True
    assert await news_repo_db.get_with_interactions(news.id, user.id) == (1, True)
    assert await news_repo_db.toggle_like(news.id, user.id) is False
    assert await news_repo_db.get_with_interactions(news.id, user.id) == (0, False)
