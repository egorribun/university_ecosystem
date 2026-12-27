"""GET /search: news and events come from the database, chats from their service.

The search SQL runs over the stand-ins of tests/helpers/fulltext_sqlite.py;
tests/integration/test_content_search_postgres.py proves it on PostgreSQL.
"""

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest
from dishka import Provider, Scope, make_async_container, provide
from httpx import AsyncClient
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import operators, visitors

import app.models as models
from app.api.deps import get_current_user_from_dishka
from app.core.protocols import AsyncDatabaseSession
from app.main import app
from app.repositories.text_search import MARK_CLOSE, MARK_OPEN, match_text
from app.services.chat.query_service import ChatQueryService
from tests.helpers.fulltext_sqlite import fulltext_stand_ins

_NEWS = uuid.UUID(int=(0x5A << 120) + 1)
_EVENT = uuid.UUID(int=(0x5A << 120) + 2)


class _Dependencies(Provider):
    def __init__(self, db: AsyncDatabaseSession) -> None:
        super().__init__()
        self._db = db

    @provide(scope=Scope.REQUEST)
    def db(self) -> AsyncDatabaseSession:
        return self._db

    @provide(scope=Scope.APP)
    def chat_svc(self) -> ChatQueryService:
        service = AsyncMock(spec=ChatQueryService)
        service.search_chats.return_value = []
        return service


@pytest.fixture
async def search_http(async_client: AsyncClient):
    """GET /search over the given database session, without any chat."""
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.role = "student"
    app.dependency_overrides[get_current_user_from_dishka] = lambda: user
    original = getattr(app.state, "dishka_container", None)
    containers = []

    async def _get(db: AsyncDatabaseSession, *, language: str = "ru", **params):
        app.state.dishka_container = make_async_container(_Dependencies(db))
        containers.append(app.state.dishka_container)
        return await async_client.get(
            "/search", params=params, headers={"Accept-Language": language}
        )

    try:
        yield _get
    finally:
        for container in containers:
            await container.close()
        app.state.dishka_container = original


@pytest.fixture
async def content(db_session: AsyncSession):
    """One news item and one event that hold the word "session"."""
    starts = datetime(2030, 1, 1, tzinfo=UTC)
    db_session.add(
        models.News(
            id=_NEWS,
            title="Зимняя session",
            title_en="Winter session",
            content="Расписание session",
            content_en="The session timetable",
            # On PostgreSQL a trigger and a generated column write the words.
            search_vector="зимняя session winter расписание the timetable",
        )
    )
    db_session.add(
        models.Event(
            id=_EVENT,
            title="Консультация",
            description=None,
            starts_at=starts,
            ends_at=starts + timedelta(hours=1),
            created_by=None,
            search_vector="консультация session",
        )
    )
    await db_session.flush()
    async with fulltext_stand_ins(db_session):
        yield db_session


_MARKED = f"{MARK_OPEN}session{MARK_CLOSE}"


@pytest.mark.asyncio
async def test_news_and_events_are_found_in_the_database(search_http, content):
    response = await search_http(content, q="session", type="all")

    assert response.status_code == 200
    # The answer can name the caller's own chats: no cache may keep it.
    assert response.headers["Cache-Control"] == "private, no-store"
    assert response.json() == {
        "query": "session",
        "results": {
            "news": [
                {
                    "id": str(_NEWS),
                    "type": "news",
                    "title": "Зимняя session",
                    "summary": f"Расписание {_MARKED}",
                    "score": 1.0,
                    "url": f"/news/{_NEWS}",
                }
            ],
            "events": [
                {
                    "id": str(_EVENT),
                    "type": "events",
                    "title": "Консультация",
                    "summary": "",
                    "score": 1.0,
                    "url": f"/events/{_EVENT}",
                }
            ],
            "chats": [],
        },
    }


@pytest.mark.asyncio
async def test_a_hit_is_shown_in_the_language_of_the_request(search_http, content):
    response = await search_http(content, q="session", type="news", language="en")

    (hit,) = response.json()["results"]["news"]
    assert hit["title"] == "Winter session"
    assert hit["summary"] == f"The {_MARKED} timetable"


def test_the_marks_are_the_ones_the_site_reads() -> None:
    # frontend SearchDialog splits every excerpt at exactly these.
    assert MARK_OPEN == "\x00MARK_OPEN\x00"
    assert MARK_CLOSE == "\x00MARK_CLOSE\x00"


@pytest.mark.asyncio
async def test_events_come_in_the_readers_language_and_up_to_the_limit(
    search_http, content
):
    starts = datetime(2030, 2, 1, tzinfo=UTC)
    content.add(
        models.Event(
            title="Экзамен",
            title_en="Exam session",
            description_en="A session room",
            starts_at=starts,
            ends_at=starts + timedelta(hours=1),
            search_vector="session session",
        )
    )
    await content.flush()

    response = await search_http(
        content, q="session", type="events", language="en", limit=1
    )

    (hit,) = response.json()["results"]["events"]
    assert hit["title"] == "Exam session"
    assert hit["summary"] == f"A {_MARKED} room"


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["news", "events"])
async def test_only_the_asked_group_is_searched(search_http, content, kind):
    response = await search_http(content, q="session", type=kind)

    assert list(response.json()["results"]) == [kind]


@pytest.mark.asyncio
async def test_an_unknown_type_searches_nothing(search_http, content):
    response = await search_http(content, q="session", type="invalid_type")

    assert response.json() == {"query": "session", "results": {}}


@pytest.mark.asyncio
async def test_the_limit_bounds_each_group(search_http, content):
    content.add(models.News(title="session", content="x", search_vector="session x"))
    await content.flush()

    response = await search_http(content, q="session", type="news", limit=1)

    assert len(response.json()["results"]["news"]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["news", "events", "all"])
async def test_a_failed_search_is_an_error_and_not_an_empty_group(search_http, kind):
    database = AsyncMock(spec=AsyncSession)
    database.execute.side_effect = OperationalError(
        "SELECT", {}, Exception("connection lost")
    )

    with pytest.raises(OperationalError):
        await search_http(database, q="session", type=kind)


@pytest.mark.asyncio
async def test_the_longest_search_is_answered(search_http, content):
    # 256 characters, the most that is accepted: 128 words.
    typed = ("session " + "z " * 124).ljust(256, "z")

    response = await search_http(content, q=typed, type="all")

    assert response.status_code == 200
    assert [hit["id"] for hit in response.json()["results"]["news"]] == [str(_NEWS)]
    assert [hit["id"] for hit in response.json()["results"]["events"]] == [str(_EVENT)]


@pytest.mark.asyncio
async def test_the_events_page_search_takes_any_number_of_words(
    async_client: AsyncClient, content
):
    # The events page sends what was typed or pasted: no length limit.
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.role = "student"
    app.dependency_overrides[get_current_user_from_dishka] = lambda: user
    await content.commit()

    response = await async_client.get("/events", params={"search": "session " * 3000})

    assert response.status_code == 200
    assert [row["id"] for row in response.json()["items"]] == [str(_EVENT)]


@pytest.mark.asyncio
async def test_an_events_cursor_that_cannot_be_read_is_answered_400(
    async_client: AsyncClient, content
):
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.role = "student"
    app.dependency_overrides[get_current_user_from_dishka] = lambda: user
    await content.commit()

    refused = await async_client.get("/events", params={"cursor": "opaque"})
    first_page = await async_client.get("/events", params={"cursor": ""})

    assert refused.status_code == 400
    assert first_page.status_code == 200


@pytest.mark.parametrize(("length", "scans"), [(512, 4), (513, 0)])
def test_only_a_search_that_fits_is_looked_for_inside_titles_and_places(
    length: int, scans: int
) -> None:
    event = models.Event
    places = (event.title, event.title_en, event.location, event.location_en)

    found = match_text(event.search_vector, places, "я" * length, any_word=False)

    parts = visitors.iterate(found.condition)
    assert sum(getattr(p, "operator", None) is operators.ilike_op for p in parts) == (
        scans
    )
