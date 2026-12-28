"""Search of news and events in PostgreSQL, as the runtime role under row-level security.

The schema is the migration head: the news trigger and the generated event column
that hold the searched words exist only there.
"""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import AsyncIterator, Callable, Iterator
from types import SimpleNamespace

import pytest
import pytest_asyncio
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.core.db.listeners import register_tenant_listeners
from app.core.tenant import set_current_tenant
from app.models import Event, News
from app.repositories.event_repository import EventRepository
from app.repositories.news_repository import NewsRepository
from app.repositories.text_search import MARK_CLOSE, MARK_OPEN, SearchHit
from app.schemas.news import NewsCreate
from app.utils.pagination import (
    decode_ranked_datetime_cursor,
    encode_ranked_datetime_cursor,
)
from tests.fixtures import owned_baseline_postgres as owned
from tests.fixtures.rls_runtime_role import (
    RUNTIME_ROLE_FLAGS_QUERY,
    runtime_role_statements,
)
from tests.integration import test_migration_roundtrip as roundtrip
from tests.integration.test_chat_membership_http_postgres import _committed_head

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

# Same opt-in as the other owned-PostgreSQL proofs: it needs the local Docker daemon.
pytestmark = [
    *roundtrip.pytestmark,
    pytest.mark.timeout(300, method="thread", func_only=False),
]
_TENANT_A = uuid.UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
_TENANT_B = uuid.UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
_NOW = dt.datetime.now(dt.UTC)


def _id(number: int) -> uuid.UUID:
    return uuid.UUID(int=(0x5EA << 112) + number)


# number: (tenant, days ago, title, content, title_en, content_en)
_NEWS = {
    1: (_TENANT_A, 1, "Открытые лекции по физике", "Приходите слушать.", None, None),
    2: (_TENANT_A, 2, "Объявление", "В пятницу будет лекция о сетях.", None, None),
    3: (
        _TENANT_A,
        3,
        "Совет студентов",
        "Студенты выбирают старосту.",
        "Student council",
        "Students elect a new head.",
    ),
    4: (_TENANT_A, 4, "Ёлка в холле", "Новогодний праздник.", None, None),
    5: (
        _TENANT_A,
        5,
        "Расписание группы ИВТ-21",
        "Пары переносятся в ауд. А-101.",
        None,
        None,
    ),
    6: (
        _TENANT_A,
        6,
        "Итоги",
        "Научно-практическая конференция по квантовой электронике.",
        None,
        None,
    ),
    7: (_TENANT_B, 1, "Лекция другого университета", "students", "Foreign", None),
}
# number: (tenant, days ahead, active, title, description, location, type, title_en, description_en)
_EVENTS = {
    11: (
        _TENANT_A,
        3,
        True,
        "Лекция по истории",
        "Открытое занятие.",
        "ауд. Б-204",
        "Лекция",
        "History lecture",
        "An open lesson for students.",
    ),
    12: (
        _TENANT_A,
        2,
        True,
        "Семинар",
        "Разбираем лекции прошлой недели.",
        "Главный корпус",
        "Семинар",
        None,
        None,
    ),
    13: (_TENANT_A, 4, False, "Скрытая лекция", "Нет.", None, None, None, None),
    14: (_TENANT_A, -9, True, "Прошедшая лекция", "Была.", None, None, None, None),
    15: (
        _TENANT_A,
        5,
        True,
        "День карьеры",
        "Компании ждут.",
        "Холл",
        "Встреча",
        "Career day",
        "Companies meet students.",
    ),
    16: (
        _TENANT_B,
        3,
        True,
        "Чужая лекция по истории",
        "-",
        "ауд. Б-204",
        "Лекция",
        None,
        None,
    ),
}


def _seed(connection: sa.Connection) -> None:
    for tenant, name in ((_TENANT_A, "search-a"), (_TENANT_B, "search-b")):
        connection.execute(
            sa.text("INSERT INTO tenants (id, name, slug) VALUES (:id, :n, :n)"),
            {"id": tenant, "n": name},
        )
    for number, (tenant, ago, title, content, title_en, content_en) in _NEWS.items():
        connection.execute(
            sa.text(
                "INSERT INTO news (id, tenant_id, created_at, title, content, title_en, "
                "content_en) VALUES (:id, :tenant, :created, :title, :content, "
                ":title_en, :content_en)"
            ),
            {
                "id": _id(number),
                "tenant": tenant,
                "created": _NOW - dt.timedelta(days=ago),
                "title": title,
                "content": content,
                "title_en": title_en,
                "content_en": content_en,
            },
        )
    for number, row in _EVENTS.items():
        tenant, ahead, active, title, description, location, kind, title_en, about = row
        starts = _NOW + dt.timedelta(days=ahead)
        connection.execute(
            sa.text(
                "INSERT INTO events (id, tenant_id, starts_at, ends_at, is_active, "
                "title, description, location, event_type, title_en, description_en) "
                "VALUES (:id, :tenant, :starts, :ends, :active, :title, :description, "
                ":location, :kind, :title_en, :description_en)"
            ),
            {
                "id": _id(number),
                "tenant": tenant,
                "starts": starts,
                "ends": starts + dt.timedelta(hours=2),
                "active": active,
                "title": title,
                "description": description,
                "location": location,
                "kind": kind,
                "title_en": title_en,
                "description_en": about,
            },
        )


@pytest.fixture(scope="module")
def search_database(request: pytest.FixtureRequest) -> Iterator[SimpleNamespace]:
    server = request.getfixturevalue("owned_baseline_server")
    with _committed_head(server) as baseline:
        role = "search_reader_" + uuid.uuid4().hex
        credential = uuid.uuid4().hex + uuid.uuid4().hex
        admin = sa.create_engine(
            baseline.url,
            poolclass=sa.pool.NullPool,
            hide_parameters=True,
            connect_args={"connect_timeout": 5},
        )
        try:
            with admin.begin() as connection:
                for statement in runtime_role_statements(role, credential):
                    connection.exec_driver_sql(statement)
                flags = connection.execute(
                    sa.text(RUNTIME_ROLE_FLAGS_QUERY), {"role": role}
                ).one()
                assert tuple(flags) == (False, False, False)
                _seed(connection)
            yield SimpleNamespace(
                app_url=baseline.url.set(
                    drivername="postgresql+asyncpg",
                    username=role,
                    password=credential,
                    query={},
                )
            )
        finally:
            admin.dispose()


@pytest_asyncio.fixture
async def session_of(
    search_database: SimpleNamespace,
) -> AsyncIterator[Callable[..., AsyncSession]]:
    """Open a session of the runtime role inside the given tenant."""
    register_tenant_listeners()
    engine = create_async_engine(search_database.app_url, pool_size=1, max_overflow=0)
    opened = []

    def open_session(tenant: uuid.UUID = _TENANT_A) -> AsyncSession:
        # Bound inside the test's task, the way a request binds it.
        set_current_tenant(tenant)
        session = AsyncSession(engine, expire_on_commit=False)
        opened.append(session)
        return session

    try:
        yield open_session
    finally:
        for session in opened:
            await session.close()
        await engine.dispose()


def _numbers(hits: list[SearchHit]) -> list[int]:
    return [hit.id.int & 0xFFFF for hit in hits]


async def _news(session: AsyncSession, text: str, limit: int = 10) -> list[int]:
    repository = NewsRepository(session)
    return _numbers(await repository.search(text, english=False, limit=limit))


async def _events(session: AsyncSession, text: str) -> list[int]:
    repository = EventRepository(session)
    return _numbers(await repository.search(text, english=False, limit=10))


@pytest.mark.parametrize(
    ("typed", "found"),
    [
        # Word forms of both languages.
        ("лекция", [1, 2]),
        ("лекциями", [1, 2]),
        ("electing", [3]),
        ("студент", [3]),
        # ё and е are one letter.
        ("елка", [4]),
        ("ЁЛКА", [4]),
        # Group and room codes, typed with or without the hyphen.
        ("ИВТ-21", [5]),
        ("ивт 21", [5]),
        ("А-101", [5]),
        ("101", [5]),
        # A half-typed last word, in a title or in a body.
        ("Открытые лек", [1, 2]),
        ("конфер", [6]),
        ("квантовой электр", [6]),
        # Typos are not forgiven.
        ("лекцыя", []),
        # Any of the words is enough, as before.
        ("лекция ёлка", [1, 2, 4]),
        # Stop words and single letters still look at the titles.
        ("по", [1]),
        ("в", [2, 3, 4, 5]),
        # Nothing to search for, and LIKE wildcards are ordinary characters.
        ("-", []),
        ("%", []),
        ("_", []),
    ],
)
async def test_news_search_as_typed(session_of, typed: str, found: list[int]) -> None:
    assert sorted(await _news(session_of(), typed)) == found


async def test_a_title_match_is_listed_before_a_body_match(session_of) -> None:
    session = session_of()

    assert await _news(session, "лекция") == [1, 2]
    assert await _news(session, "лекция", limit=1) == [1]


@pytest.mark.parametrize(
    ("typed", "found"),
    [
        # Hidden events never, past ones stay searchable.
        ("лекция", [11, 12, 14]),
        ("lectures", [11]),
        ("students", [11, 15]),
        ("б-204", [11]),
        ("204", [11]),
        ("главный корп", [12]),
        ("встреча", [15]),
        # A stop word finds titles and places, not bodies.
        ("по", [11]),
    ],
)
async def test_event_search_as_typed(session_of, typed: str, found: list[int]) -> None:
    assert sorted(await _events(session_of(), typed)) == found


async def test_each_tenant_finds_only_its_own_rows(session_of) -> None:
    foreign = session_of(_TENANT_B)

    assert await _news(foreign, "лекция") == [7]
    assert await _news(foreign, "students") == [7]
    assert await _news(foreign, "ёлка") == []
    assert await _events(foreign, "лекция") == [16]
    assert await _events(foreign, "students") == []
    rows = await EventRepository(foreign).search_events(search_query="лекция")
    assert [row.event.id for row in rows] == [_id(16)]


async def test_a_deactivated_or_deleted_row_is_not_found(
    session_of: Callable[..., AsyncSession],
) -> None:
    db = session_of()
    news, events = NewsRepository(db), EventRepository(db)
    db.add(News(id=_id(108), title="Спелеология", content="Текст"))
    db.add(
        Event(
            id=_id(109),
            title="Спелеология",
            starts_at=_NOW + dt.timedelta(days=1),
            ends_at=_NOW + dt.timedelta(days=1, hours=1),
            is_active=True,
        )
    )
    await db.flush()
    assert await _news(db, "спелеология") == [108]
    assert await _events(db, "спелеология") == [109]

    await events.update(_id(109), {"is_active": False})
    assert await _events(db, "спелеология") == []

    await events.update(_id(109), {"is_active": True})
    assert await events.delete(_id(109))
    assert await news.delete(_id(108))
    assert await _events(db, "спелеология") == []
    assert await _news(db, "спелеология") == []
    await db.rollback()


async def test_a_hit_is_shown_in_the_readers_language_with_marked_words(
    session_of,
) -> None:
    repository = NewsRepository(session_of())

    [english] = await repository.search("elect", english=True, limit=5)
    assert english.title == "Student council"
    assert f"Students {MARK_OPEN}elect{MARK_CLOSE} a new head" in english.summary
    assert english.score > 0

    [russian] = await repository.search("выбирают", english=False, limit=5)
    assert russian.title == "Совет студентов"
    assert f"{MARK_OPEN}выбирают{MARK_CLOSE}" in russian.summary

    # Without an English text the stored one is shown.
    [fallback] = await repository.search("ёлка", english=True, limit=5)
    assert (fallback.title, fallback.summary) == (
        "Ёлка в холле",
        "Новогодний праздник.",
    )


async def test_events_listing_needs_every_word_and_counts_the_same_rows(
    session_of,
) -> None:
    repository = EventRepository(session_of())

    async def listed(typed: str, **kwargs: object) -> list[int]:
        rows = await repository.search_events(search_query=typed, **kwargs)
        assert await repository.count_search_events(
            search_query=typed, is_active=kwargs.get("is_active", True)
        ) == len(rows)
        return [row.event.id.int & 0xFFFF for row in rows]

    assert await listed("лекции истории") == [11]
    assert await listed("лекции физики") == []
    assert await listed("лекция", order="starts_at_asc") == [12, 11]
    assert await listed("лекция", is_active=False) == [14]
    assert await listed("open less") == [11]
    assert await listed("по", order="starts_at_asc") == [11]
    assert await listed("-") == []


async def test_ranked_events_listing_pages_without_repeating(session_of) -> None:
    repository = EventRepository(session_of())

    [first] = await repository.search_events(search_query="лекция", limit=1)
    [second] = await repository.search_events(
        search_query="лекция",
        limit=1,
        cursor=(first.event.starts_at, str(first.event.id), first.rank),
    )
    rest = await repository.search_events(
        search_query="лекция",
        cursor=(second.event.starts_at, str(second.event.id), second.rank),
    )

    assert [first.event.id, second.event.id] == [_id(11), _id(12)]
    assert first.rank > second.rank
    assert rest == []


async def test_changed_texts_are_searched_at_once(session_of) -> None:
    session = session_of()
    for statement in (
        "UPDATE news SET content = :text WHERE id = :news",
        "UPDATE events SET description = :text WHERE id = :event",
    ):
        await session.execute(
            sa.text(statement),
            {"text": "Теперь о спектроскопии.", "news": _id(2), "event": _id(12)},
        )

    assert await _news(session, "спектроскопия") == [2]
    assert await _events(session, "спектроскопия") == [12]
    await session.rollback()


async def test_searches_of_many_words_are_answered(
    session_of: Callable[..., AsyncSession],
) -> None:
    db = session_of()
    news, events = NewsRepository(db), EventRepository(db)

    # The most /search accepts (128 words), any of them.
    typed = ("лекция " + "z " * 124).ljust(256, "z")
    assert await news.search(typed, english=False, limit=5)
    # The events page has no limit and needs every word.
    listed = await events.search_events(search_query="лекция " * 3000)
    assert {row.event.id for row in listed} == {_id(11), _id(12)}


def _different_words(length: int, last: str) -> str:
    """A text of exactly ``length`` characters in which no word repeats."""
    words: list[str] = []
    size = len(last)
    number = 0
    while size + len(f"ы{number} ") <= length:
        words.append(f"ы{number}")
        size += len(words[-1]) + 1
        number += 1
    return " ".join([*words, last]).ljust(length)


async def test_the_longest_news_text_is_saved_and_found_to_its_end(
    session_of: Callable[..., AsyncSession],
) -> None:
    accepted = NewsCreate(
        title="Самая длинная",
        content=_different_words(50_000, "хвострусский"),
        content_en=_different_words(50_000, "tailenglish"),
    )
    db = session_of()
    db.add(News(id=_id(90), **accepted.model_dump()))
    await db.flush()

    assert await _news(db, "хвострусский") == [90]
    assert await _news(db, "tailenglish") == [90]
    await db.rollback()


async def test_a_text_over_the_search_limit_is_still_saved(
    session_of: Callable[..., AsyncSession],
) -> None:
    # A row no request can write: more different words than one vector holds.
    huge = _different_words(1_600_000, "последнее")
    db = session_of()
    db.add(News(id=_id(91), title="Архив", content=huge))
    await db.flush()

    assert await _news(db, "ы7") == [91]
    await db.rollback()


async def test_the_excerpt_keeps_what_the_author_typed_between_angle_brackets(
    session_of: Callable[..., AsyncSession],
) -> None:
    # A search engine reads "<A>" as an HTML tag; for the author it is text.
    typed = "Обобщения: List<A>, Map<K, V> и <script>x</script> тут"
    db = session_of()
    db.add(
        Event(
            id=_id(92),
            title="Лекторий",
            description=typed,
            starts_at=_NOW + dt.timedelta(days=1),
            ends_at=_NOW + dt.timedelta(days=1, hours=1),
            is_active=True,
        )
    )
    await db.flush()

    repository = EventRepository(db)
    (hit,) = await repository.search("обобщения", english=False, limit=5)
    assert hit.summary.replace(MARK_OPEN, "").replace(MARK_CLOSE, "") == typed
    assert f"{MARK_OPEN}Обобщения{MARK_CLOSE}" in hit.summary
    await db.rollback()


# The word asked for is not a part of the word written: only the search words,
# rebuilt by the trigger on the edit, can match them.
@pytest.mark.parametrize(
    ("column", "written", "asked"),
    [
        ("title", "Олимпиады", "олимпиада"),
        ("title_en", "Scholarship", "scholarships"),
        ("content", "Олимпиады", "олимпиада"),
        ("content_en", "Scholarship", "scholarships"),
    ],
)
async def test_an_edited_news_text_is_searched_by_its_new_words(
    session_of: Callable[..., AsyncSession], column: str, written: str, asked: str
) -> None:
    db = session_of()
    item = News(id=_id(93), title="Объявление", content="Текст")
    db.add(item)
    await db.flush()
    assert await _news(db, asked) == []

    setattr(item, column, written)
    await db.flush()

    assert await _news(db, asked) == [93]
    await db.rollback()


async def test_a_title_word_comes_before_a_newer_text_word(
    session_of: Callable[..., AsyncSession],
) -> None:
    db = session_of()
    # Written first and newer: neither age nor the order of the rows helps.
    db.add(
        News(
            id=_id(94),
            title="Объявление",
            content="Открыта астрономия",
            created_at=_NOW,
        )
    )
    await db.flush()
    db.add(
        News(
            id=_id(95),
            title="Астрономия",
            content="Текст",
            created_at=_NOW - dt.timedelta(days=30),
        )
    )
    await db.flush()

    assert await _news(db, "астрономия") == [95, 94]
    # The order is that of the matches, however the database joins the page.
    await db.execute(sa.text("SET LOCAL enable_nestloop = off"))
    assert await _news(db, "астрономия") == [95, 94]
    await db.rollback()


async def _excerpt(session: AsyncSession, description: str, asked: str) -> str:
    """The excerpt of one event with this description; nothing stays behind."""
    session.add(
        Event(
            id=_id(96),
            title="Объявление",
            description=description,
            starts_at=_NOW + dt.timedelta(days=1),
            ends_at=_NOW + dt.timedelta(days=1, hours=1),
            is_active=True,
        )
    )
    await session.flush()
    hits = await EventRepository(session).search(asked, english=False, limit=20)
    await session.rollback()
    return "".join(hit.summary for hit in hits if hit.id == _id(96))


def _unmarked(summary: str) -> str:
    return summary.replace(MARK_OPEN, "").replace(MARK_CLOSE, "")


@pytest.mark.parametrize(
    ("description", "asked", "marked"),
    [
        ("Зачёт по физике принимают в среду", "зачет", "Зачёт"),
        ("Собрание группы ИВТ-21 перенесено", "21", "21"),
        ("Открытые лекции идут всю неделю", "лекция", "лекции"),
        ("Набор на курсы программирования открыт", "про", "программирования"),
        ("A short talk about the History of art", "his", "History"),
        ("Набор на курсы программирования открыт", "«программ»", "программирования"),
    ],
)
async def test_the_excerpt_marks_the_word_that_matched(
    session_of: Callable[..., AsyncSession], description: str, asked: str, marked: str
) -> None:
    summary = await _excerpt(session_of(), description, asked)

    assert f"{MARK_OPEN}{marked}{MARK_CLOSE}" in summary
    assert _unmarked(summary) == description


async def test_the_excerpt_reaches_a_match_far_into_the_text(
    session_of: Callable[..., AsyncSession],
) -> None:
    text = " ".join(["достопримечательности"] * 30) + " астрономия"

    summary = await _excerpt(session_of(), text, "астрономия")

    assert summary.endswith(f"{MARK_OPEN}астрономия{MARK_CLOSE}")
    assert len(_unmarked(summary)) <= 200
    assert _unmarked(summary).startswith("достопримечательности ")


async def test_the_excerpt_reaches_a_match_behind_a_long_unbroken_run(
    session_of: Callable[..., AsyncSession],
) -> None:
    text = "Ссылка " + "x" * 260 + " астрономия"

    summary = await _excerpt(session_of(), text, "астрономия")

    assert f"{MARK_OPEN}астрономия{MARK_CLOSE}" in summary
    assert len(_unmarked(summary)) <= 200


async def test_the_excerpt_never_ends_with_an_empty_mark(
    session_of: Callable[..., AsyncSession],
) -> None:
    # The second match starts where the 200 characters end.
    filler = " ".join(["я" * 46] * 3 + ["я" * 44])
    text = f"астрономия {filler} астрономия"

    summary = await _excerpt(session_of(), text, "астрономия")

    assert summary.startswith(f"{MARK_OPEN}астрономия{MARK_CLOSE} ")
    assert f"{MARK_OPEN}{MARK_CLOSE}" not in summary


async def test_control_characters_of_the_text_are_not_read_as_marks(
    session_of: Callable[..., AsyncSession],
) -> None:
    typed = "Смотрите \x02это\x03 и \x04тег\x05 здесь"

    summary = await _excerpt(session_of(), typed, "смотрите")

    assert summary == f"{MARK_OPEN}Смотрите{MARK_CLOSE} это и тег здесь"


async def test_a_text_that_does_not_match_is_shown_from_its_start(
    session_of: Callable[..., AsyncSession],
) -> None:
    # Found by its title, so the excerpt is the start of the text as typed.
    text = "Расписание <b>меняется</b>: " + "подробности позже " * 20

    summary = await _excerpt(session_of(), text, "объявление")

    assert summary == text[:200]


@pytest.mark.parametrize("asked", ["10:30", "a&b", "O'Brien", "c++", "«программист»"])
async def test_punctuation_typed_with_a_word_is_never_an_operator(
    session_of: Callable[..., AsyncSession], asked: str
) -> None:
    db = session_of()
    assert await _news(db, asked) == []
    assert await _events(db, f"лекция {asked}") != []


async def test_a_letter_with_two_dots_matches_by_its_words(
    session_of: Callable[..., AsyncSession],
) -> None:
    db = session_of()
    # In the texts only: a title would also be found as a plain part of it.
    db.add(News(id=_id(97), title="Объявление", content="Приём зачётов открыт"))
    db.add(
        Event(
            id=_id(98),
            title="Объявление",
            description="Ёжик в тумане",
            starts_at=_NOW + dt.timedelta(days=1),
            ends_at=_NOW + dt.timedelta(days=1, hours=1),
            is_active=True,
        )
    )
    await db.flush()

    assert await _news(db, "ЗАЧЕТЫ") == [97]
    assert await _events(db, "ЕЖИК") == [98]
    await db.rollback()


async def test_a_long_text_is_cut_to_the_words_around_the_match(
    session_of: Callable[..., AsyncSession],
) -> None:
    summary = await _excerpt(session_of(), "астрономия " + "и " * 150, "астрономия")

    assert summary.startswith(f"{MARK_OPEN}астрономия{MARK_CLOSE} и")
    assert len(_unmarked(summary)) < 100


async def test_equal_ranks_page_through_the_cursor_once_each(
    session_of: Callable[..., AsyncSession],
) -> None:
    db = session_of()
    for number, days in ((99, 1), (100, 2)):
        db.add(
            Event(
                id=_id(number),
                title="Семинар",
                description="Квантовая оптика и квантовая связь",
                starts_at=_NOW + dt.timedelta(days=days),
                ends_at=_NOW + dt.timedelta(days=days, hours=1),
                is_active=True,
            )
        )
    await db.flush()
    repository = EventRepository(db)

    seen: list[uuid.UUID] = []
    cursor = None
    for _ in range(3):
        rows = await repository.search_events(
            search_query="квантовая", limit=1, cursor=cursor, now=_NOW
        )
        if not rows:
            break
        (row,) = rows
        seen.append(row.event.id)
        # Through the text of the cursor, as a request carries it.
        cursor = decode_ranked_datetime_cursor(
            encode_ranked_datetime_cursor(
                row.event.starts_at, str(row.event.id), row.rank
            )
        )
    assert seen == [_id(99), _id(100)]
    await db.rollback()


async def test_a_place_or_type_counts_more_than_the_text_and_every_field_is_read(
    session_of: Callable[..., AsyncSession],
) -> None:
    db = session_of()
    fields: list[dict[str, str]] = [
        {"description": "сейсмология"},
        {"event_type": "сейсмология"},
        {"about": "гляциология"},
        {"about_en": "glaciology"},
        {"location_en": "Speleology hall"},
        {"about_en": "spectroscopy"},
        {"event_type_en": "Spectroscopy"},
    ]
    for number, words in enumerate(fields, start=101):
        db.add(
            Event(
                id=_id(number),
                title="Встреча",
                # The match in the text is newer: only its weight puts it second.
                starts_at=_NOW + dt.timedelta(days=200 - number),
                ends_at=_NOW + dt.timedelta(days=200 - number, hours=1),
                is_active=True,
                **words,
            )
        )
    await db.flush()

    assert await _events(db, "сейсмология") == [102, 101]
    assert await _events(db, "гляциология") == [103]
    assert await _events(db, "glaciology") == [104]
    assert await _events(db, "speleology") == [105]
    assert await _events(db, "spectroscopies") == [107, 106]
    await db.rollback()


async def test_a_stop_word_of_an_english_title_is_found_as_plain_text(
    session_of: Callable[..., AsyncSession],
) -> None:
    db = session_of()
    db.add(News(id=_id(106), title="Объявление", title_en="Of", content="Текст"))
    await db.flush()

    assert await _news(db, "of") == [106]
    await db.rollback()


async def test_a_long_english_text_over_the_limit_is_still_saved(
    session_of: Callable[..., AsyncSession],
) -> None:
    db = session_of()
    db.add(
        News(
            id=_id(107),
            title="Архив",
            content="Текст",
            content_en=_different_words(1_600_000, "последнее"),
        )
    )
    await db.flush()

    assert await _news(db, "ы7") == [107]
    await db.rollback()
