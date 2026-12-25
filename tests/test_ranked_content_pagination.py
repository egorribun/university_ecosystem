"""Execute pagination SQL against deterministic PostgreSQL-expression stand-ins.

SQLite UDFs supply precomputed relevance/distance; real SQL performs filtering,
ordering and LIMIT. This tests continuation, not PostgreSQL FTS/vector scoring.
"""

import math
import re
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from sqlalchemy import delete, event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.ext.compiler import compiles, deregister
from sqlalchemy.sql.elements import BinaryExpression

from app.core.config import settings
from app.models import Event, News
from app.repositories.event_repository import EventRepository
from app.repositories.news_repository import NewsRepository
from app.repositories.unit_of_work import uow_from_session
from app.services.event_service import EventService
from app.services.news_service import NewsService
from app.utils.pagination import encode_datetime_cursor


@pytest.fixture
async def ranked_database(db_session):
    def compile_binary(element, compiler, **kwargs):
        operator = getattr(element.operator, "opstring", None)
        if operator in {"@@", "<=>"}:
            function = "fts_match" if operator == "@@" else "vector_distance"
            return f"{function}({compiler.process(element.left, **kwargs)}, {compiler.process(element.right, **kwargs)})"
        return compiler.visit_binary(element, **kwargs)

    compiles(BinaryExpression, "sqlite")(compile_binary)
    connection = await db_session.connection()

    def install(driver, _record=None):
        driver.create_function("plainto_tsquery", 2, lambda _language, query: query)
        driver.create_function("ts_rank", 2, lambda score, _query: float(score or 0))
        driver.create_function("fts_match", 2, lambda _document, _query: 1)
        driver.create_function(
            "vector_distance",
            2,
            lambda distance, _query: float(distance) if distance is not None else None,
        )

    await connection.run_sync(lambda conn: install(conn.connection.dbapi_connection))
    engine = db_session.bind.sync_engine
    event.listen(engine, "connect", install)
    try:
        yield db_session
    finally:
        event.remove(engine, "connect", install)
        deregister(BinaryExpression)


async def _seed(db, user, kind):
    now = datetime.now(UTC)
    dates = [now + timedelta(days=i) for i in [3, 3, 2, 4, 1, 1]]
    scores = (
        ["3", "3", "2", "1", "0", "0"]
        if kind == "event"
        else ["0.1", "0.1", "0.2", "0.3", None, None]
    )
    records = []
    for position, (date, score) in enumerate(zip(dates, scores, strict=True), 1):
        if kind == "event":
            row = Event(
                id=UUID(int=(0xA << 124) + position),
                title=f"Result {position}",
                search_vector=score,
                starts_at=date,
                ends_at=date + timedelta(hours=1),
                created_by=user.id,
            )
        else:
            row = News(
                id=UUID(int=(0xA << 124) + position),
                title=f"Result {position}",
                content="Content",
                created_at=date,
                embedding=score,
            )
        db.add(row)
        records.append(row)
    await db.commit()
    return records


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["event", "news"])
@pytest.mark.parametrize("delete_anchor", [False, True])
async def test_ranked_pages_cover_every_result_once(
    ranked_database, user_factory, monkeypatch, kind, delete_anchor
):
    user = await user_factory()
    records = await _seed(ranked_database, user, kind)
    monkeypatch.setattr(settings, "semantic_search_enabled", kind == "news")
    vector = AsyncMock()
    vector.get_embedding.return_value = [1.0, 0.0]
    uow = uow_from_session(ranked_database)
    service = EventService(uow, vector) if kind == "event" else NewsService(uow, vector)
    fetch = service.get_events if kind == "event" else service.list_news
    ids = []
    cursor = None
    for page_index in range(7):
        page = await fetch(search="query", limit=1, cursor=cursor)
        ids.extend(item.id for item in page.items)
        if page_index == 0 and delete_anchor:
            await ranked_database.execute(
                delete(Event if kind == "event" else News).where(
                    (Event if kind == "event" else News).id == page.items[0].id
                )
            )
            await ranked_database.commit()
        if not page.has_more:
            break
        assert page.next_cursor != cursor
        cursor = page.next_cursor
    expected = [row.id for row in records]
    if kind == "news":
        expected[:2] = reversed(expected[:2])  # descending UUID tie-breaker
        expected[-2:] = reversed(expected[-2:])
    assert ids == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["event", "news"])
async def test_legacy_datetime_cursor_resolves_relevance_anchor(
    ranked_database, user_factory, monkeypatch, kind
):
    user = await user_factory()
    records = await _seed(ranked_database, user, kind)
    monkeypatch.setattr(settings, "semantic_search_enabled", kind == "news")
    vector = AsyncMock()
    vector.get_embedding.return_value = [1.0, 0.0]
    uow = uow_from_session(ranked_database)
    service = EventService(uow, vector) if kind == "event" else NewsService(uow, vector)
    fetch = service.get_events if kind == "event" else service.list_news
    anchor = records[0] if kind == "event" else records[1]
    cursor = encode_datetime_cursor(
        anchor.starts_at if kind == "event" else anchor.created_at, str(anchor.id)
    )
    page = await fetch(search="query", limit=10, cursor=cursor)
    expected = (
        [row.id for row in records[1:]]
        if kind == "event"
        else [records[0].id, records[2].id, records[3].id, records[5].id, records[4].id]
    )
    assert [item.id for item in page.items] == expected


@pytest.mark.asyncio
async def test_legacy_event_cursor_uses_the_matching_unique_rank_anchor(
    ranked_database, user_factory, monkeypatch
):
    user = await user_factory()
    records = await _seed(ranked_database, user, "event")
    monkeypatch.setattr(settings, "semantic_search_enabled", False)
    vector = AsyncMock()
    vector.get_embedding.return_value = [1.0, 0.0]
    service = EventService(uow_from_session(ranked_database), vector)
    anchor = records[2]
    cursor = encode_datetime_cursor(anchor.starts_at, str(anchor.id))

    page = await service.get_events(search="query", limit=10, cursor=cursor)

    assert [item.id for item in page.items] == [
        records[3].id,
        records[4].id,
        records[5].id,
    ]


@pytest.mark.asyncio
async def test_event_hybrid_rank_prefers_the_closer_embedding(
    ranked_database, user_factory, monkeypatch
):
    user = await user_factory()
    now = datetime.now(UTC)
    closer = Event(
        id=UUID(int=(0xB << 124) + 1),
        title="Equal text rank",
        search_vector="1",
        embedding="0.1",
        starts_at=now + timedelta(days=2),
        ends_at=now + timedelta(days=3),
        created_by=user.id,
    )
    farther = Event(
        id=UUID(int=(0xB << 124) + 2),
        title="Equal text rank",
        search_vector="1",
        embedding="0.8",
        starts_at=now + timedelta(days=1),
        ends_at=now + timedelta(days=2),
        created_by=user.id,
    )
    ranked_database.add_all([closer, farther])
    await ranked_database.commit()

    monkeypatch.setattr(settings, "semantic_search_enabled", True)
    vector = AsyncMock()
    vector.get_embedding.return_value = [1.0, 0.0]
    service = EventService(uow_from_session(ranked_database), vector)

    page = await service.get_events(search="query", limit=10)

    assert [item.id for item in page.items] == [closer.id, farther.id]


@pytest.mark.asyncio
async def test_event_hybrid_rank_can_overcome_a_stronger_text_match(
    ranked_database, user_factory, monkeypatch
):
    user = await user_factory()
    now = datetime.now(UTC)
    stronger_text = Event(
        id=UUID(int=(0xD << 124) + 1),
        title="Stronger text match",
        search_vector="0.9",
        embedding="0.8",
        starts_at=now + timedelta(days=2),
        ends_at=now + timedelta(days=3),
        created_by=user.id,
    )
    stronger_semantic = Event(
        id=UUID(int=(0xD << 124) + 2),
        title="Stronger semantic match",
        search_vector="0.1",
        embedding="0.1",
        starts_at=now + timedelta(days=1),
        ends_at=now + timedelta(days=2),
        created_by=user.id,
    )
    ranked_database.add_all([stronger_text, stronger_semantic])
    await ranked_database.commit()

    monkeypatch.setattr(settings, "semantic_search_enabled", True)
    vector = AsyncMock()
    vector.get_embedding.return_value = [1.0, 0.0]
    service = EventService(uow_from_session(ranked_database), vector)

    page = await service.get_events(search="query", limit=2)

    assert [item.id for item in page.items] == [
        stronger_semantic.id,
        stronger_text.id,
    ], "hybrid_rank_cross_signal_weight_contract"


@pytest.mark.asyncio
async def test_hybrid_event_search_excludes_weak_nonmatching_vector_results(
    ranked_database, user_factory, monkeypatch
):
    user = await user_factory()
    now = datetime.now(UTC)
    text_match = Event(
        id=UUID(int=(0xC << 124) + 1),
        title="Full text match",
        search_vector="1",
        embedding="0.9",
        starts_at=now + timedelta(days=2),
        ends_at=now + timedelta(days=3),
        created_by=user.id,
    )
    weak_vector_only = Event(
        id=UUID(int=(0xC << 124) + 2),
        title="Below threshold",
        search_vector="0",
        embedding="0.5",
        starts_at=now + timedelta(days=1),
        ends_at=now + timedelta(days=2),
        created_by=user.id,
    )
    ranked_database.add_all([text_match, weak_vector_only])
    await ranked_database.commit()

    connection = await ranked_database.connection()

    def set_fts_match(sync_connection, function):
        connection_driver = sync_connection.connection.dbapi_connection
        connection_driver.create_function("fts_match", 2, function)

    await connection.run_sync(
        lambda sync_connection: set_fts_match(
            sync_connection, lambda document, _query: int(document == "1")
        )
    )
    try:
        monkeypatch.setattr(settings, "semantic_search_enabled", True)
        vector = AsyncMock()
        vector.get_embedding.return_value = [1.0, 0.0]
        service = EventService(uow_from_session(ranked_database), vector)

        page = await service.get_events(search="query", limit=10)
    finally:
        await connection.run_sync(
            lambda sync_connection: set_fts_match(
                sync_connection, lambda _document, _query: 1
            )
        )

    assert [item.id for item in page.items] == [text_match.id], (
        "hybrid_vector_threshold_filter_contract"
    )


def test_ranked_cursor_round_trip_preserves_nulls_and_precision():
    from app.utils.pagination import (
        decode_ranked_datetime_cursor,
        encode_ranked_datetime_cursor,
    )

    moment = datetime(2026, 10, 2, 12, 3, 4, 567891, tzinfo=UTC)
    for score in (None, 0.0, 1.23456789012345):
        cursor = encode_ranked_datetime_cursor(moment, str(UUID(int=42)), score)
        assert decode_ranked_datetime_cursor(cursor) == (
            moment,
            str(UUID(int=42)),
            score,
        )


@pytest.mark.parametrize(
    "cursor",
    [
        None,
        "",
        "legacy",
        "r1:",
        "r1:wrong:bad",
        "r1:nan:1:id",
        "r1:inf:1:id",
        "r1:1.0:bad:id",
    ],
)
def test_ranked_cursor_rejects_invalid_values(cursor):
    from app.utils.pagination import decode_ranked_datetime_cursor

    assert decode_ranked_datetime_cursor(cursor) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["event", "news"])
async def test_missing_legacy_anchor_has_no_next_page(
    ranked_database, monkeypatch, kind
):
    monkeypatch.setattr(settings, "semantic_search_enabled", True)
    vector = AsyncMock()
    vector.get_embedding.return_value = [1.0, 0.0]
    uow = uow_from_session(ranked_database)
    service = EventService(uow, vector) if kind == "event" else NewsService(uow, vector)
    fetch = service.get_events if kind == "event" else service.list_news
    cursor = encode_datetime_cursor(datetime.now(UTC), str(UUID(int=42)))
    result = await fetch(search="query", cursor=cursor)
    assert result.items == []
    assert not result.has_more


@pytest.mark.asyncio
async def test_hybrid_rank_retains_full_text_rows_without_embeddings(
    ranked_database, user_factory, monkeypatch
):
    user = await user_factory()
    records = await _seed(ranked_database, user, "event")
    monkeypatch.setattr(settings, "semantic_search_enabled", True)
    vector = AsyncMock()
    vector.get_embedding.return_value = [1.0, 0.0]
    service = EventService(uow_from_session(ranked_database), vector)
    first = await service.get_events(search="query", limit=2)
    second = await service.get_events(
        search="query", limit=10, cursor=first.next_cursor
    )
    assert [item.id for item in first.items + second.items] == [
        row.id for row in records
    ]


@pytest.mark.parametrize("score", [float("nan"), float("inf"), -float("inf")])
def test_ranked_cursor_never_encodes_nonfinite_score(score):
    from app.utils.pagination import encode_ranked_datetime_cursor

    with pytest.raises(ValueError, match="finite"):
        encode_ranked_datetime_cursor(datetime.now(UTC), str(UUID(int=42)), score)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["event", "news"])
async def test_native_query_binds_pgvector_nan_as_postgresql_float(monkeypatch, kind):
    from unittest.mock import MagicMock

    from app.repositories.event_repository import EventRepository
    from app.repositories.news_repository import NewsRepository

    monkeypatch.setattr(settings, "semantic_search_enabled", True)
    db = AsyncMock()
    result = MagicMock()
    result.all.return_value = []
    db.execute.return_value = result
    repo = EventRepository(db) if kind == "event" else NewsRepository(db)
    fetch = repo.search_events if kind == "event" else repo.list_news
    await fetch(search_query="query", query_embedding=[1.0] * 1536)
    statement = db.execute.call_args.args[0]
    from sqlalchemy.dialects.postgresql import asyncpg

    # SQLite collapses NaN and None to NULL; this checks the PostgreSQL wire binding.
    compiled = statement.compile(dialect=asyncpg.dialect())
    normalization = re.search(r"nullif\([^,]+, \$(\d+)::FLOAT\)", str(compiled))
    assert normalization is not None, str(compiled)
    parameter_name = compiled.positiontup[int(normalization.group(1)) - 1]
    assert math.isnan(compiled.params[parameter_name])


@pytest.mark.asyncio
async def test_ranked_news_cursor_uses_same_order_for_tied_scores(
    ranked_database: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = datetime.now(UTC).replace(microsecond=0)
    older = News(
        id=UUID(int=(0xA << 124) + 2),
        title="Older tied result",
        content="Content",
        created_at=now - timedelta(days=2),
        embedding="0.1",
    )
    newer = News(
        id=UUID(int=(0xA << 124) + 1),
        title="Newer tied result",
        content="Content",
        created_at=now - timedelta(days=1),
        embedding="0.1",
    )
    ranked_database.add_all([older, newer])
    await ranked_database.commit()
    monkeypatch.setattr(settings, "semantic_search_enabled", True)
    vector = AsyncMock()
    vector.get_embedding.return_value = [1.0, 0.0]
    service = NewsService(uow_from_session(ranked_database), vector)

    ids = []
    cursor = None
    for _ in range(3):
        page = await service.list_news(search="query", limit=1, cursor=cursor)
        ids.extend(item.id for item in page.items)
        if not page.has_more:
            break
        assert page.next_cursor != cursor
        cursor = page.next_cursor

    assert ids == [newer.id, older.id]


_RANK_NOW = datetime(2026, 10, 17, 12, tzinfo=UTC)


def _rank_uid(number):
    return UUID(int=(0xF << 124) + number)


@pytest.fixture
async def strict_ranked_database(ranked_database):
    """Stand-ins that depend on the query, unlike the permissive ones above.

    A document is "<words> <text score>"; an embedding is its cosine distance.
    """

    def tsquery(language, query):
        # PostgreSQL reads configuration names without case.
        return query if language and language.lower() == "simple" else None

    def match(document, query):
        if document is None or query is None:
            return None
        return int(query in document.split())

    def text_rank(document, query):
        if document is None or query is None:
            return None
        return float(document.split()[-1]) if query in document.split() else 0.0

    def distance(embedding, query):
        if embedding is None or query is None:
            return None
        return float(embedding)

    def install(driver, _record=None):
        driver.create_function("plainto_tsquery", 2, tsquery)
        driver.create_function("fts_match", 2, match)
        driver.create_function("ts_rank", 2, text_rank)
        driver.create_function("vector_distance", 2, distance)

    connection = await ranked_database.connection()
    await connection.run_sync(lambda conn: install(conn.connection.dbapi_connection))
    engine = ranked_database.bind.sync_engine
    event.listen(engine, "connect", install)
    try:
        yield ranked_database
    finally:
        event.remove(engine, "connect", install)


async def _add_ranked(db, user, rows):
    for number, hours, document, embedding in rows:
        starts_at = _RANK_NOW + timedelta(hours=hours)
        db.add(
            Event(
                id=_rank_uid(number),
                title=f"Ranked {number}",
                search_vector=document,
                embedding=embedding,
                starts_at=starts_at,
                ends_at=starts_at + timedelta(hours=1),
                created_by=user.id,
            )
        )
        await db.flush()


# (id, start hour, document, embedding distance)
_HYBRID_ROWS = [
    (1, 1, "rust 0.5", None),
    (2, 4, "go 0.9", "0.2"),
    (3, 2, None, "0.3"),
    (4, 5, "go 1", "0.4"),  # similarity exactly 0.6 is not enough
    (5, 6, "go 1", None),
    (6, 3, "rust 2", "0.9"),
]
_TEXT_ONLY = [(6, 2.0), (1, 0.5)]
_HYBRID = [(6, 2.2), (2, 1.6), (3, 1.4), (1, 0.5)]


@pytest.mark.parametrize(
    ("semantic", "embedding", "expected"),
    [
        (True, [1.0, 0.0], _HYBRID),
        (True, None, _TEXT_ONLY),
        (True, [1e-9, 0.0], _TEXT_ONLY),
        (False, [1.0, 0.0], _TEXT_ONLY),
    ],
    ids=["hybrid", "no-embedding", "zero-embedding", "semantic-off"],
)
async def test_event_search_ranks_and_counts_the_same_matches(
    strict_ranked_database,
    user_factory,
    monkeypatch,
    semantic,
    embedding,
    expected,
):
    user = await user_factory()
    await _add_ranked(strict_ranked_database, user, _HYBRID_ROWS)
    monkeypatch.setattr(settings, "semantic_search_enabled", semantic)
    repo = EventRepository(strict_ranked_database)

    rows = await repo.search_events(
        search_query="rust", query_embedding=embedding, now=_RANK_NOW
    )

    assert [row.event.id for row in rows] == [_rank_uid(n) for n, _ in expected]
    assert [row.rank for row in rows] == pytest.approx([r for _, r in expected])
    assert await repo.count_search_events(
        search_query="rust", query_embedding=embedding, now=_RANK_NOW
    ) == len(expected)


@pytest.mark.parametrize(
    ("order", "expected"),
    [("starts_at_asc", [1, 3, 6, 2]), ("starts_at_desc", [2, 6, 3, 1])],
)
async def test_requested_time_order_replaces_relevance_order(
    strict_ranked_database, user_factory, monkeypatch, order, expected
):
    user = await user_factory()
    await _add_ranked(strict_ranked_database, user, _HYBRID_ROWS)
    monkeypatch.setattr(settings, "semantic_search_enabled", True)

    rows = await EventRepository(strict_ranked_database).search_events(
        search_query="rust", query_embedding=[1.0, 0.0], order=order, now=_RANK_NOW
    )

    assert [row.event.id for row in rows] == [_rank_uid(n) for n in expected]


async def test_equal_relevance_is_ordered_by_start_then_id(
    strict_ranked_database, user_factory, monkeypatch
):
    user = await user_factory()
    await _add_ranked(
        strict_ranked_database,
        user,
        [(20, 2, "rust 1", None), (30, 1, "rust 1", None), (10, 2, "rust 1", None)],
    )
    monkeypatch.setattr(settings, "semantic_search_enabled", False)

    rows = await EventRepository(strict_ranked_database).search_events(
        search_query="rust", now=_RANK_NOW
    )

    assert [row.event.id for row in rows] == [_rank_uid(n) for n in (30, 10, 20)]


# (id, publication hour, embedding distance)
_NEWS_ROWS = [
    (1, 1, "0.3"),
    (2, 5, "0.2"),
    (3, 4, "0.5"),
    (4, 2, None),
    (5, 3, None),
    (6, 6, "0.3"),
]
_BY_DISTANCE = [(2, 0.2), (6, 0.3), (1, 0.3), (3, 0.5), (5, None), (4, None)]


async def _add_ranked_news(db):
    for number, hours, embedding in _NEWS_ROWS:
        db.add(
            News(
                id=_rank_uid(number),
                title="rust",
                content="Body",
                created_at=_RANK_NOW + timedelta(hours=hours),
                embedding=embedding,
            )
        )
        await db.flush()


@pytest.mark.parametrize("page_size", [1, 2, 6])
@pytest.mark.parametrize("carry_distance", [True, False])
async def test_news_relevance_pages_cover_every_item_once(
    strict_ranked_database, monkeypatch, page_size, carry_distance
):
    await _add_ranked_news(strict_ranked_database)
    monkeypatch.setattr(settings, "semantic_search_enabled", True)
    repo = NewsRepository(strict_ranked_database)

    seen = []
    cursor = None
    for _ in range(len(_BY_DISTANCE) + 1):
        page = await repo.list_news(
            search_query="rust",
            query_embedding=[1.0, 0.0],
            limit=page_size,
            cursor=cursor,
        )
        if not page:
            break
        assert all(row.ranked for row in page)
        seen.extend((row.news.id, row.distance) for row in page)
        last = page[-1]
        hours = next(h for n, h, _ in _NEWS_ROWS if _rank_uid(n) == last.news.id)
        cursor = (_RANK_NOW + timedelta(hours=hours), str(last.news.id))
        if carry_distance:
            cursor = (*cursor, last.distance)

    assert seen == [(_rank_uid(n), distance) for n, distance in _BY_DISTANCE]
