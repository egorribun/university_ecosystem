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
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import event as sa_event
from sqlalchemy import select, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.ext.compiler import compiles, deregister
from sqlalchemy.sql.elements import BinaryExpression

import app.models as models
from app.core.config import settings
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


_NOW = datetime(2026, 10, 17, 12, tzinfo=UTC)
# Publication hour by id number. Ids and hours contradict each other and three
# rows share one hour, so only a complete sort gives the expected order.
_HOURS = {30: 3, 10: 2, 50: 2, 20: 2, 40: 1}
_NEWEST_FIRST = [30, 50, 20, 10, 40]


def _uid(number: int) -> uuid.UUID:
    return uuid.UUID(int=(0xE << 124) + number)


def _item(number: int, *, hours: int = 0, **fields: Any) -> models.News:
    fields.setdefault("title", f"News {number}")
    fields.setdefault("content", "Body")
    return models.News(
        id=_uid(number), created_at=_NOW + timedelta(hours=hours), **fields
    )


def _on_sqlite(db: AsyncSession) -> bool:
    """SQLite lacks a few PostgreSQL functions; fixtures stand in for them there."""
    return db.get_bind().dialect.name == "sqlite"


async def _store(db: AsyncSession, *rows: Any) -> None:
    for row in rows:
        db.add(row)
        await db.flush()


@pytest.mark.parametrize("page_size", [1, 2])
async def test_news_pages_follow_time_then_id_without_gaps_or_repeats(
    news_repo_db, db_session, page_size
):
    await _store(db_session, *[_item(n, hours=_HOURS[n]) for n in (20, 40, 50, 30, 10)])

    seen: list[uuid.UUID] = []
    cursor = None
    for _ in range(len(_NEWEST_FIRST) + 1):
        page = await news_repo_db.list_news(limit=page_size, cursor=cursor)
        if not page:
            break
        seen.extend(row.news.id for row in page)
        last = page[-1].news.id
        hours = _HOURS[last.int - _uid(0).int]
        cursor = (_NOW + timedelta(hours=hours), str(last))

    assert seen == [_uid(n) for n in _NEWEST_FIRST]


async def test_news_listing_counts_each_item_and_only_the_readers_likes(
    news_repo_db, db_session, user_factory
):
    reader, other = await user_factory(), await user_factory()
    await _store(db_session, *[_item(n, hours=4 - n) for n in (1, 2, 3)])
    await _store(
        db_session,
        models.NewsLike(news_id=_uid(1), user_id=reader.id),
        models.NewsLike(news_id=_uid(1), user_id=other.id),
        models.NewsLike(news_id=_uid(2), user_id=other.id),
        *[
            models.NewsComment(news_id=_uid(number), user_id=other.id, content="c")
            for number in (2, 2, 2, 1)
        ],
    )

    mine = await news_repo_db.list_news(current_user_id=str(reader.id))
    anonymous = await news_repo_db.list_news()

    for rows, liked in ((mine, [True, False, False]), (anonymous, [False] * 3)):
        assert [(row.news.id, row.likes_count, row.comments_count) for row in rows] == [
            (_uid(1), 2, 1),
            (_uid(2), 1, 3),
            (_uid(3), 0, 0),
        ]
        assert [row.is_liked for row in rows] == liked
        assert [(row.ranked, row.distance) for row in rows] == [(False, None)] * 3


@pytest.fixture
async def search_operators(db_session: AsyncSession):
    """Stand in on SQLite for the PostgreSQL search operators of the news query.

    ``%`` (pg_trgm) is a substring of the column; an embedding is stored as its
    cosine distance from the query. PostgreSQL uses its own operators.
    """
    functions = {"%": "trigram_match", "<=>": "vector_distance"}

    def compile_binary(element, compiler, **kwargs):
        name = functions.get(getattr(element.operator, "opstring", None))
        if name is None:
            return compiler.visit_binary(element, **kwargs)
        left = compiler.process(element.left, **kwargs)
        right = compiler.process(element.right, **kwargs)
        return f"{name}({left}, {right})"

    def match(document, query):
        if document is None or query is None:
            return None
        return int(query in document)

    def distance(embedding, query):
        if embedding is None or query is None:
            return None
        return float(embedding)

    def install(conn):
        driver = conn.connection.dbapi_connection
        driver.create_function("trigram_match", 2, match)
        driver.create_function("vector_distance", 2, distance)

    async def enable() -> None:
        """Call after the last commit: the settings belong to this transaction."""
        if not _on_sqlite(db_session):
            return
        connection = await db_session.connection()
        await connection.execution_options(compiled_cache=None)
        await connection.run_sync(install)
        compiles(BinaryExpression, "sqlite")(compile_binary)

    try:
        yield enable
    finally:
        deregister(BinaryExpression)


async def test_news_text_search_reads_both_languages_of_title_and_body(
    news_repo_db, db_session, search_operators
):
    await _store(
        db_session,
        _item(1, hours=1, title="rust day"),
        _item(2, hours=2, content="about rust"),
        _item(3, hours=3, title_en="rust night"),
        _item(4, hours=4, content_en="more rust"),
        _item(5, hours=5, title="go", content="go", title_en="go"),
    )
    await search_operators()

    rows = await news_repo_db.list_news(search_query="rust")

    assert [row.news.id for row in rows] == [_uid(n) for n in (4, 3, 2, 1)]


def _query_vector(first: float) -> list[float]:
    """A query embedding of the column's 1536 dimensions."""
    return [first, *[0.0] * 1535]


@pytest.mark.parametrize(
    ("semantic", "embedding", "expected"),
    [
        (True, _query_vector(1.0), [3, 2, 1]),
        (True, _query_vector(1e-9), [2, 1]),
        (True, None, [2, 1]),
        (False, _query_vector(1.0), [2, 1]),
    ],
    ids=["semantic", "zero-embedding", "no-embedding", "semantic-off"],
)
async def test_news_search_ranks_by_meaning_only_with_a_usable_embedding(
    news_repo_db,
    db_session,
    search_operators,
    monkeypatch,
    semantic,
    embedding,
    expected,
):
    """By meaning the nearest item leads, whatever its words are."""

    def at_distance(distance: float) -> Any:
        """A stored embedding that far from ``_query_vector(1.0)`` by cosine."""
        if _on_sqlite(db_session):
            return str(distance)
        near = 1.0 - distance
        return [near, (1.0 - near**2) ** 0.5, *[0.0] * 1534]

    await _store(
        db_session,
        _item(1, hours=1, title="rust", embedding=at_distance(0.5)),
        _item(2, hours=2, title="rust", embedding=at_distance(0.3)),
        _item(3, hours=3, title="go", embedding=at_distance(0.1)),
    )
    await search_operators()
    monkeypatch.setattr(settings, "semantic_search_enabled", semantic)

    rows = await news_repo_db.list_news(search_query="rust", query_embedding=embedding)

    assert [row.news.id for row in rows] == [_uid(n) for n in expected]


async def test_news_reads_stop_at_twenty_rows_by_default(news_repo_db, db_session):
    await _store(db_session, *[_item(n, hours=n) for n in range(1, 22)])
    newest = [_uid(n) for n in range(21, 1, -1)]

    assert [row.news.id for row in await news_repo_db.list_news()] == newest
    assert [item.id for item in await news_repo_db.search("news")] == newest


async def test_title_search_pages_newest_first(news_repo_db, db_session):
    await _store(
        db_session,
        *[_item(n, hours=hours) for n, hours in ((3, 1), (1, 3), (4, 2), (2, 4))],
    )

    first = await news_repo_db.search("news", limit=3)
    rest = await news_repo_db.search("news", skip=3, limit=3)

    assert [item.id for item in first] == [_uid(n) for n in (2, 1, 4)]
    assert [item.id for item in rest] == [_uid(3)]


@pytest.fixture
async def case_sensitive_like(db_session: AsyncSession):
    """Make SQLite compare LIKE patterns with case, as PostgreSQL always does."""
    if not _on_sqlite(db_session):
        yield
        return
    await db_session.execute(text("PRAGMA case_sensitive_like = ON"))
    try:
        yield
    finally:
        await db_session.execute(text("PRAGMA case_sensitive_like = OFF"))


@pytest.mark.parametrize(
    ("query", "expected"),
    [("Rust", [1]), ("  ЛЕКЦИЯ ", [2]), ("0%", [3]), ("a_c", [5])],
)
async def test_news_title_search_ignores_case_and_takes_wildcards_literally(
    news_repo_db, db_session, case_sensitive_like, query, expected
):
    titles = ["RUST Day", "лекция о сетях", "Sale 50%", "Room 0 seats", "a_c", "abc"]
    await _store(
        db_session, *[_item(n, title=title) for n, title in enumerate(titles, 1)]
    )

    found = await news_repo_db.search(query)

    assert [item.id for item in found] == [_uid(n) for n in expected]


async def test_interactions_page_comments_oldest_first_and_stay_on_one_item(
    news_repo_db, db_session, user_factory
):
    author = await user_factory()
    await _store(db_session, _item(1), _item(2))
    # Comment id by creation hour: three comments share one hour.
    hours = {90: 1, 70: 2, 50: 2, 60: 2, 40: 3}
    await _store(
        db_session,
        *[
            models.NewsComment(
                id=_uid(number),
                news_id=_uid(1),
                user_id=author.id,
                content=str(number),
                created_at=_NOW + timedelta(hours=hours[number]),
            )
            for number in (60, 40, 70, 90, 50)
        ],
    )
    oldest_first = [_uid(n) for n in (90, 50, 60, 70, 40)]

    seen: list[uuid.UUID] = []
    cursor = None
    for _ in range(len(oldest_first) + 1):
        page = await news_repo_db.get_interactions(_uid(1), limit=2, cursor=cursor)
        assert page.comments_count == 5
        if not page.comments:
            break
        seen.extend(comment.id for comment in page.comments)
        cursor = (page.comments[-1].created_at, page.comments[-1].id)
    skipped = await news_repo_db.get_interactions(_uid(1), limit=2, offset=1)
    other = await news_repo_db.get_interactions(_uid(2))

    assert seen == oldest_first
    assert [comment.id for comment in skipped.comments] == oldest_first[1:3]
    assert (other.comments, other.comments_count) == ([], 0)


async def test_interactions_return_fifty_comments_by_default(
    news_repo_db, db_session, user_factory
):
    author = await user_factory()
    await _store(db_session, _item(1))
    db_session.add_all(
        [
            models.NewsComment(news_id=_uid(1), user_id=author.id, content="c")
            for _ in range(51)
        ]
    )
    await db_session.flush()

    result = await news_repo_db.get_interactions(_uid(1))

    assert (len(result.comments), result.comments_count) == (50, 51)


async def test_like_state_belongs_to_one_reader_and_one_item(
    news_repo_db, db_session, user_factory
):
    reader, other = await user_factory(), await user_factory()
    await _store(db_session, _item(1), _item(2), _item(3))
    await _store(
        db_session,
        models.NewsLike(news_id=_uid(1), user_id=other.id),
        models.NewsLike(news_id=_uid(2), user_id=reader.id),
    )

    listed = []
    for number, user_id in ((1, reader.id), (2, reader.id), (2, None), (3, None)):
        result = await news_repo_db.get_interactions(_uid(number), user_id)
        listed.append((result.likes_count, result.is_liked))
    summary = news_repo_db.get_with_interactions

    assert listed == [(1, False), (1, True), (1, False), (0, False)]
    assert await summary(_uid(1), reader.id) == (1, False)
    assert await summary(_uid(2), reader.id) == (1, True)
    assert await summary(_uid(3), reader.id) == (0, False)


class _ReportsPostgres:
    """The real session, reporting the server dialect to the repository."""

    def __init__(self, session: AsyncSession):
        self.execute = session.execute

    def get_bind(self):
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))


@pytest.fixture(params=["sqlite", "postgresql"])
def like_writer(request, db_session) -> NewsRepository:
    if request.param == "sqlite":
        return NewsRepository(db_session)
    return NewsRepository(_ReportsPostgres(db_session))


async def test_second_like_removes_only_that_readers_like_of_that_item(
    like_writer, db_session, user_factory
):
    reader, other = await user_factory(), await user_factory()
    await _store(db_session, _item(1), _item(2))
    pairs = [(_uid(n), user.id) for n in (1, 2) for user in (reader, other)]
    for news_id, user_id in pairs:
        assert await like_writer.toggle_like(news_id, user_id) is True

    async def stored() -> list[tuple[uuid.UUID, uuid.UUID]]:
        rows = await db_session.execute(
            select(models.NewsLike.news_id, models.NewsLike.user_id)
        )
        return sorted(tuple(row) for row in rows)

    assert await stored() == sorted(pairs)
    assert await like_writer.toggle_like(_uid(1), reader.id) is False
    assert await stored() == sorted(set(pairs) - {(_uid(1), reader.id)})


async def test_like_refused_by_another_constraint_is_not_read_as_already_liked(
    like_writer, db_session, user_factory
):
    """Only the reader's own earlier like may turn an insert into a removal."""
    reader, other = await user_factory(), await user_factory()
    await _store(db_session, _item(1))
    await like_writer.toggle_like(_uid(1), reader.id)
    await db_session.execute(
        text("CREATE UNIQUE INDEX one_like_per_item ON news_likes (news_id)")
    )
    try:
        with pytest.raises(IntegrityError):
            async with db_session.begin_nested():
                await like_writer.toggle_like(_uid(1), other.id)
    finally:
        await db_session.execute(text("DROP INDEX one_like_per_item"))


async def test_like_statement_can_be_built_for_the_server_dialect():
    execute = AsyncMock(return_value=SimpleNamespace(rowcount=1))
    server = _ReportsPostgres(SimpleNamespace(execute=execute))

    assert await NewsRepository(server).toggle_like(_uid(1), _uid(2)) is True
    execute.await_args.args[0].compile(dialect=postgresql.dialect())


@pytest.fixture
async def day_truncation(db_session: AsyncSession):
    """Stand in on SQLite for ``date_trunc``, which reads units without case."""

    def date_trunc(unit, value):
        if unit is None or value is None:
            return None
        if unit.lower() != "day":
            raise ValueError("unsupported unit")
        return value[:10]

    async def enable() -> None:
        if not _on_sqlite(db_session):
            return
        connection = await db_session.connection()
        await connection.run_sync(
            lambda conn: conn.connection.dbapi_connection.create_function(
                "date_trunc", 2, date_trunc
            )
        )

    return enable


@pytest.mark.parametrize(
    ("bounds", "expected"),
    [
        ({}, [1, 2, 3, 4]),
        ({"start_date": _NOW}, [2, 3, 4]),
        ({"end_date": _NOW + timedelta(days=1)}, [1, 2, 3]),
        ({"start_date": _NOW, "end_date": _NOW}, [2]),
    ],
)
async def test_analytics_report_counts_each_item_within_inclusive_dates(
    news_repo_db, db_session, user_factory, day_truncation, bounds, expected
):
    first, second = await user_factory(), await user_factory()
    hours = {1: -24, 2: 0, 3: 24, 4: 48}
    await _store(db_session, *[_item(n, hours=hours[n]) for n in (3, 1, 4, 2)])
    await _store(
        db_session,
        models.NewsLike(news_id=_uid(2), user_id=first.id),
        models.NewsLike(news_id=_uid(2), user_id=second.id),
        models.NewsLike(news_id=_uid(3), user_id=first.id),
        *[
            models.NewsComment(news_id=_uid(number), user_id=first.id, content="c")
            for number in (1, 2, 2, 2)
        ],
    )
    await day_truncation()

    rows, keys = await news_repo_db.get_analytics_data(**bounds)

    assert list(keys) == [
        "id",
        "title",
        "created_at",
        "likes_count",
        "comments_count",
        "date",
    ]
    # SQLite answers without a zone and with the day as text; PostgreSQL keeps
    # the zone and truncates to midnight.
    report = {
        row[0]: (
            row[1],
            row[2].replace(tzinfo=None),
            row[3],
            row[4],
            str(row[5])[:10],
        )
        for row in rows
    }
    counts = {1: (0, 1), 2: (2, 3), 3: (1, 0), 4: (0, 0)}
    assert len(rows) == len(expected)
    assert report == {
        _uid(n): (
            f"News {n}",
            (_NOW + timedelta(hours=hours[n])).replace(tzinfo=None),
            *counts[n],
            (_NOW + timedelta(hours=hours[n])).date().isoformat(),
        )
        for n in expected
    }


async def test_news_image_has_one_owner_and_at_most_one_item(
    news_repo_db, db_session, user_factory
):
    owner, stranger = await user_factory(), await user_factory()
    await _store(db_session, _item(1), _item(2))
    first, second = (
        models.NewsMediaAsset(storage_url=url, owner_user_id=owner.id)
        for url in ("/static/news_images/a.jpg", "/static/news_images/b.jpg")
    )
    await _store(db_session, first, second)

    async def bound() -> tuple[uuid.UUID | None, uuid.UUID | None]:
        await db_session.refresh(first)
        await db_session.refresh(second)
        return first.news_id, second.news_id

    async def claim(url: str, user_id: uuid.UUID, number: int) -> bool:
        return await news_repo_db.claim_news_media_asset(
            url, owner_user_id=user_id, news_id=_uid(number)
        )

    async def replace(url: str | None, user_id: uuid.UUID, number: int) -> bool:
        return await news_repo_db.replace_news_media_asset(
            url, owner_user_id=user_id, news_id=_uid(number)
        )

    assert await claim("/static/news_images/none.jpg", owner.id, 1) is False
    assert await claim(first.storage_url, stranger.id, 1) is False
    assert await bound() == (None, None)
    assert await claim(first.storage_url, owner.id, 1) is True
    assert await claim(first.storage_url, owner.id, 1) is True
    # A second writer finds the image already taken.
    assert await claim(first.storage_url, owner.id, 2) is False
    assert await replace(first.storage_url, owner.id, 2) is False
    assert await bound() == (_uid(1), None)
    assert await replace(second.storage_url, stranger.id, 1) is False
    assert await replace(second.storage_url, owner.id, 1) is True
    assert await bound() == (None, _uid(1))
    assert await replace(None, owner.id, 1) is True
    assert await bound() == (None, None)


async def test_news_creation_is_announced_with_the_item_and_language(
    db_session: AsyncSession,
):
    await register_event_listeners()

    created = await NewsRepository(db_session).create(
        {"title": "Open day", "content": "Body"}, locale="en"
    )
    await db_session.commit()

    payloads = (
        await db_session.scalars(
            select(StoredEvent.payload).where(StoredEvent.event_type == "news.created")
        )
    ).all()
    assert [(p["news_id"], p["title"], p["locale"]) for p in payloads] == [
        (str(created.id), "Open day", "en")
    ]
