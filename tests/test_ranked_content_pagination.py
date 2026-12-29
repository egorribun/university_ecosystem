"""Execute pagination SQL against deterministic PostgreSQL-expression stand-ins.

SQLite UDFs supply precomputed relevance; real SQL performs filtering, ordering
and LIMIT. This tests continuation, not PostgreSQL FTS scoring.
"""

from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest
from sqlalchemy import delete, event
from sqlalchemy.ext.compiler import compiles, deregister
from sqlalchemy.sql.elements import BinaryExpression

from app.models import Event
from app.repositories.event_repository import EventRepository
from app.repositories.unit_of_work import uow_from_session
from app.services.event_service import EventService
from app.utils.pagination import encode_datetime_cursor


def _translate(text, old, new):
    return None if text is None else text.translate(str.maketrans(old, new))


@pytest.fixture
async def ranked_database(db_session):
    def compile_binary(element, compiler, **kwargs):
        operator = getattr(element.operator, "opstring", None)
        if operator == "@@":
            return f"fts_match({compiler.process(element.left, **kwargs)}, {compiler.process(element.right, **kwargs)})"
        return compiler.visit_binary(element, **kwargs)

    compiles(BinaryExpression, "sqlite")(compile_binary)
    connection = await db_session.connection()

    def install(driver, _record=None):
        driver.create_function("plainto_tsquery", 2, lambda _language, query: query)
        driver.create_function(
            "to_tsquery", 2, lambda _language, query: query.removesuffix(":*")
        )
        driver.create_function("translate", 3, _translate)
        driver.create_function("ts_rank", 2, lambda score, _query: float(score or 0))
        driver.create_function("fts_match", 2, lambda _document, _query: 1)

    await connection.run_sync(lambda conn: install(conn.connection.dbapi_connection))
    engine = db_session.bind.sync_engine
    event.listen(engine, "connect", install)
    try:
        yield db_session
    finally:
        event.remove(engine, "connect", install)
        deregister(BinaryExpression)


async def _seed(db, user):
    now = datetime.now(UTC)
    dates = [now + timedelta(days=i) for i in [3, 3, 2, 4, 1, 1]]
    scores = ["3", "3", "2", "1", "0", "0"]
    records = []
    for position, (date, score) in enumerate(zip(dates, scores, strict=True), 1):
        row = Event(
            id=UUID(int=(0xA << 124) + position),
            title=f"Result {position}",
            search_vector=score,
            starts_at=date,
            ends_at=date + timedelta(hours=1),
            created_by=user.id,
        )
        db.add(row)
        records.append(row)
    await db.commit()
    return records


@pytest.mark.asyncio
@pytest.mark.parametrize("delete_anchor", [False, True])
async def test_ranked_pages_cover_every_result_once(
    ranked_database, user_factory, delete_anchor
):
    user = await user_factory()
    records = await _seed(ranked_database, user)
    service = EventService(uow_from_session(ranked_database))
    ids = []
    cursor = None
    for page_index in range(7):
        page = await service.get_events(search="query", limit=1, cursor=cursor)
        ids.extend(item.id for item in page.items)
        if page_index == 0 and delete_anchor:
            await ranked_database.execute(
                delete(Event).where(Event.id == page.items[0].id)
            )
            await ranked_database.commit()
        if not page.has_more:
            break
        assert page.next_cursor != cursor
        cursor = page.next_cursor
    assert ids == [row.id for row in records]


@pytest.mark.asyncio
async def test_legacy_datetime_cursor_resolves_relevance_anchor(
    ranked_database, user_factory
):
    user = await user_factory()
    records = await _seed(ranked_database, user)
    service = EventService(uow_from_session(ranked_database))
    cursor = encode_datetime_cursor(records[0].starts_at, str(records[0].id))
    page = await service.get_events(search="query", limit=10, cursor=cursor)
    assert [item.id for item in page.items] == [row.id for row in records[1:]]


@pytest.mark.asyncio
async def test_legacy_event_cursor_uses_the_matching_unique_rank_anchor(
    ranked_database, user_factory
):
    user = await user_factory()
    records = await _seed(ranked_database, user)
    service = EventService(uow_from_session(ranked_database))
    anchor = records[2]
    cursor = encode_datetime_cursor(anchor.starts_at, str(anchor.id))

    page = await service.get_events(search="query", limit=10, cursor=cursor)

    assert [item.id for item in page.items] == [
        records[3].id,
        records[4].id,
        records[5].id,
    ]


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
async def test_missing_legacy_anchor_has_no_next_page(ranked_database):
    service = EventService(uow_from_session(ranked_database))
    cursor = encode_datetime_cursor(datetime.now(UTC), str(UUID(int=42)))
    result = await service.get_events(search="query", cursor=cursor)
    assert result.items == []
    assert not result.has_more


@pytest.mark.parametrize("score", [float("nan"), float("inf"), -float("inf")])
def test_ranked_cursor_never_encodes_nonfinite_score(score):
    from app.utils.pagination import encode_ranked_datetime_cursor

    with pytest.raises(ValueError, match="finite"):
        encode_ranked_datetime_cursor(datetime.now(UTC), str(UUID(int=42)), score)


_RANK_NOW = datetime(2026, 10, 17, 12, tzinfo=UTC)


def _rank_uid(number):
    return UUID(int=(0xF << 124) + number)


@pytest.fixture
async def strict_ranked_database(ranked_database):
    """Stand-ins that depend on the query, unlike the permissive ones above.

    A document is "<words> <text score>".
    """

    def tsquery(language, query):
        # PostgreSQL reads configuration names without case.
        return query if language and language.lower() == "russian" else None

    def match(document, query):
        if document is None or query is None:
            return None
        return int(query in document.split())

    def text_rank(document, query):
        if document is None or query is None:
            return None
        return float(document.split()[-1]) if query in document.split() else 0.0

    def install(driver, _record=None):
        driver.create_function("plainto_tsquery", 2, tsquery)
        driver.create_function(
            "to_tsquery",
            2,
            lambda language, query: tsquery(language, query.removesuffix(":*")),
        )
        driver.create_function("translate", 3, _translate)
        driver.create_function("fts_match", 2, match)
        driver.create_function("ts_rank", 2, text_rank)

    connection = await ranked_database.connection()
    await connection.run_sync(lambda conn: install(conn.connection.dbapi_connection))
    engine = ranked_database.bind.sync_engine
    event.listen(engine, "connect", install)
    try:
        yield ranked_database
    finally:
        event.remove(engine, "connect", install)


async def _add_ranked(db, user, rows):
    for number, hours, document in rows:
        starts_at = _RANK_NOW + timedelta(hours=hours)
        db.add(
            Event(
                id=_rank_uid(number),
                title=f"Ranked {number}",
                search_vector=document,
                starts_at=starts_at,
                ends_at=starts_at + timedelta(hours=1),
                created_by=user.id,
            )
        )
        await db.flush()


# (id, start hour, document)
_RANK_ROWS = [
    (1, 1, "rust 0.5"),
    (2, 4, "go 0.9"),
    (3, 2, None),
    (5, 6, "rust 1"),
    (6, 3, "rust 2"),
]
_MATCHES = [(6, 2.0), (5, 1.0), (1, 0.5)]


async def test_event_search_ranks_and_counts_the_same_matches(
    strict_ranked_database, user_factory
):
    user = await user_factory()
    await _add_ranked(strict_ranked_database, user, _RANK_ROWS)
    repo = EventRepository(strict_ranked_database)

    rows = await repo.search_events(search_query="rust", now=_RANK_NOW)

    assert [row.event.id for row in rows] == [_rank_uid(n) for n, _ in _MATCHES]
    assert [row.rank for row in rows] == pytest.approx([r for _, r in _MATCHES])
    assert await repo.count_search_events(search_query="rust", now=_RANK_NOW) == len(
        _MATCHES
    )


@pytest.mark.parametrize(
    ("order", "expected"),
    [("starts_at_asc", [1, 6, 5]), ("starts_at_desc", [5, 6, 1])],
)
async def test_requested_time_order_replaces_relevance_order(
    strict_ranked_database, user_factory, order, expected
):
    user = await user_factory()
    await _add_ranked(strict_ranked_database, user, _RANK_ROWS)

    rows = await EventRepository(strict_ranked_database).search_events(
        search_query="rust", order=order, now=_RANK_NOW
    )

    assert [row.event.id for row in rows] == [_rank_uid(n) for n in expected]


async def test_equal_relevance_is_ordered_by_start_then_id(
    strict_ranked_database, user_factory
):
    user = await user_factory()
    await _add_ranked(
        strict_ranked_database,
        user,
        [(20, 2, "rust 1"), (30, 1, "rust 1"), (10, 2, "rust 1")],
    )

    rows = await EventRepository(strict_ranked_database).search_events(
        search_query="rust", now=_RANK_NOW
    )

    assert [row.event.id for row in rows] == [_rank_uid(n) for n in (30, 10, 20)]
