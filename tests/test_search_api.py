import uuid
from unittest.mock import AsyncMock, MagicMock

import elastic_transport
import pytest
from dishka import Provider, Scope, make_async_container, provide
from elasticsearch import ApiError
from httpx import AsyncClient

import app.models as models
from app.api import search as search_api
from app.api.deps import get_current_user_from_dishka
from app.main import app
from app.services.chat.query_service import ChatQueryService
from app.services.search import SearchService
from app.services.search_listing import SearchListingService
from tests.helpers.log_events import captured_log_events


def _listing_of_everything() -> SearchListingService:
    """Every hit counts as listed: these documents have no rows behind them."""
    service = AsyncMock(spec=SearchListingService)
    service.keep_listed.side_effect = lambda _search_type, hits: hits
    return service


class _NoChatsProvider(Provider):
    @provide(scope=Scope.APP)
    def chat_svc(self) -> ChatQueryService:
        service = AsyncMock(spec=ChatQueryService)
        service.search_chats.return_value = []
        return service

    @provide(scope=Scope.APP)
    def listing(self) -> SearchListingService:
        return _listing_of_everything()


@pytest.fixture
def mock_user():
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.role = "student"
    return user


@pytest.fixture
def mock_search_service():
    service = AsyncMock(spec=SearchService)
    return service


@pytest.mark.asyncio
async def test_unified_search_all_success(
    async_client: AsyncClient, mock_user, mock_search_service
):
    # Mock search service responses for news and events
    mock_search_service.search.side_effect = [
        # News results
        {
            "total": 1,
            "hits": [
                {
                    "id": "news-1",
                    "score": 1.2,
                    "source": {
                        "title": "News Title",
                        "content": "Some interesting news content here",
                    },
                    "highlights": {
                        "content": ["Some interesting <mark>news</mark> content here"]
                    },
                }
            ],
        },
        # Events results
        {
            "total": 1,
            "hits": [
                {
                    "id": "event-1",
                    "score": 0.9,
                    "source": {
                        "title": "Event Title",
                        "description": "Fun event description",
                    },
                    "highlights": {},
                }
            ],
        },
    ]

    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user

    class TestProvider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return mock_search_service

    original_container = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = make_async_container(
        TestProvider(), _NoChatsProvider()
    )

    try:
        resp = await async_client.get(
            "/search",
            params={"q": "test", "type": "all", "limit": 5},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["query"] == "test"
        assert "news" in data["results"]
        assert "events" in data["results"]
        assert data["results"]["chats"] == []
        # The answer can name the caller's own chats: no cache may keep it.
        assert resp.headers["Cache-Control"] == "private, no-store"

        news_results = data["results"]["news"]
        assert len(news_results) == 1
        assert news_results[0]["id"] == "news-1"
        assert news_results[0]["type"] == "news"
        assert news_results[0]["title"] == "News Title"
        assert (
            news_results[0]["summary"]
            == "Some interesting <mark>news</mark> content here"
        )
        assert news_results[0]["score"] == 1.2
        assert news_results[0]["url"] == "/news/news-1"

        event_results = data["results"]["events"]
        assert len(event_results) == 1
        assert event_results[0]["id"] == "event-1"
        assert event_results[0]["type"] == "events"
        assert event_results[0]["title"] == "Event Title"
        assert event_results[0]["summary"] == "Fun event description"
        assert event_results[0]["score"] == 0.9
        assert event_results[0]["url"] == "/events/event-1"

    finally:
        # Cleaned up by conftest
        pass
        if hasattr(app.state, "dishka_container"):
            await app.state.dishka_container.close()
        app.state.dishka_container = original_container


@pytest.mark.asyncio
async def test_unified_search_only_news(
    async_client: AsyncClient, mock_user, mock_search_service
):
    mock_search_service.search.return_value = {
        "total": 1,
        "hits": [
            {
                "id": "news-2",
                "score": 2.0,
                "source": {"title": "Only News Title", "content": "Only news content"},
                "highlights": {},
            }
        ],
    }

    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user

    class TestProvider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return mock_search_service

    original_container = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = make_async_container(
        TestProvider(), _NoChatsProvider()
    )

    try:
        resp = await async_client.get(
            "/search",
            params={"q": "news-only", "type": "news", "limit": 10},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert "news" in data["results"]
        assert "events" not in data["results"]
        assert len(data["results"]["news"]) == 1
        assert data["results"]["news"][0]["id"] == "news-2"

    finally:
        # Cleaned up by conftest
        pass
        if hasattr(app.state, "dishka_container"):
            await app.state.dishka_container.close()
        app.state.dishka_container = original_container


@pytest.mark.asyncio
async def test_unified_search_connection_error_fallback(
    async_client: AsyncClient, mock_user, mock_search_service
):
    # Simulate ConnectionError
    mock_search_service.search.side_effect = ConnectionError(
        "Failed to connect to Elasticsearch"
    )

    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user

    class TestProvider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return mock_search_service

    original_container = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = make_async_container(
        TestProvider(), _NoChatsProvider()
    )

    try:
        resp = await async_client.get(
            "/search",
            params={"q": "error", "type": "all"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["results"]["news"] == []
        assert data["results"]["events"] == []

    finally:
        # Cleaned up by conftest
        pass
        if hasattr(app.state, "dishka_container"):
            await app.state.dishka_container.close()
        app.state.dishka_container = original_container


@pytest.mark.asyncio
async def test_unified_search_only_events(
    async_client: AsyncClient, mock_user, mock_search_service
):
    mock_search_service.search.return_value = {
        "total": 1,
        "hits": [
            {
                "id": "event-2",
                "score": 1.8,
                "source": {
                    "title": "Only Event Title",
                    "description": "Only event description",
                },
                "highlights": {},
            }
        ],
    }

    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user

    class TestProvider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return mock_search_service

    original_container = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = make_async_container(
        TestProvider(), _NoChatsProvider()
    )

    try:
        resp = await async_client.get(
            "/search",
            params={"q": "event-only", "type": "events", "limit": 10},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert "events" in data["results"]
        assert "news" not in data["results"]
        assert len(data["results"]["events"]) == 1
        assert data["results"]["events"][0]["id"] == "event-2"

    finally:
        if hasattr(app.state, "dishka_container"):
            await app.state.dishka_container.close()
        app.state.dishka_container = original_container


@pytest.mark.asyncio
async def test_unified_search_invalid_type(
    async_client: AsyncClient, mock_user, mock_search_service
):
    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user

    class TestProvider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return mock_search_service

    original_container = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = make_async_container(
        TestProvider(), _NoChatsProvider()
    )

    try:
        resp = await async_client.get(
            "/search",
            params={"q": "invalid", "type": "invalid_type"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["results"] == {}

    finally:
        if hasattr(app.state, "dishka_container"):
            await app.state.dishka_container.close()
        app.state.dishka_container = original_container


@pytest.mark.asyncio
async def test_unified_search_non_string_fallback(
    async_client: AsyncClient, mock_user, mock_search_service
):
    mock_search_service.search.return_value = {
        "total": 1,
        "hits": [
            {
                "id": "news-non-str",
                "score": 1.0,
                # value of content is None, which triggers line 112 of search.py
                "source": {"title": "Title", "content": None},
                "highlights": {},
            }
        ],
    }

    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user

    class TestProvider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return mock_search_service

    original_container = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = make_async_container(
        TestProvider(), _NoChatsProvider()
    )

    try:
        resp = await async_client.get(
            "/search",
            params={"q": "test", "type": "news"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["results"]["news"][0]["summary"] == ""

    finally:
        if hasattr(app.state, "dishka_container"):
            await app.state.dishka_container.close()
        app.state.dishka_container = original_container


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "sdk_error",
    [
        pytest.param(
            elastic_transport.ConnectionError("elastic unreachable"),
            id="transport-connection",
        ),
        pytest.param(
            elastic_transport.ConnectionTimeout("elastic slow"),
            id="transport-timeout",
        ),
        pytest.param(
            ApiError("index unavailable", MagicMock(), {}),
            id="api-error",
        ),
    ],
)
async def test_unified_search_sdk_failures_fall_back_to_empty_results(
    async_client: AsyncClient, mock_user, mock_search_service, sdk_error
):
    """Elasticsearch SDK errors are not builtin ConnectionError subclasses."""
    mock_search_service.search.side_effect = sdk_error

    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user

    class TestProvider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return mock_search_service

    original_container = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = make_async_container(
        TestProvider(), _NoChatsProvider()
    )

    try:
        with captured_log_events(search_api) as events:
            resp = await async_client.get(
                "/search",
                params={"q": "error", "type": "all"},
            )
        assert resp.status_code == 200
        data = resp.json()
        assert data["results"]["news"] == []
        assert data["results"]["events"] == []
        assert events == [
            {
                "event": "unified_search_es_unavailable",
                "log_level": "warning",
                "search_type": kind,
                "error_type": type(sdk_error).__name__,
            }
            for kind in ("news", "events")
        ]
    finally:
        if hasattr(app.state, "dishka_container"):
            await app.state.dishka_container.close()
        app.state.dishka_container = original_container


@pytest.fixture
async def search_documents(async_client: AsyncClient, mock_user, mock_search_service):
    """GET /search over the given Elasticsearch answer."""
    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user

    class TestProvider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return mock_search_service

    original_container = getattr(app.state, "dishka_container", None)
    container = make_async_container(TestProvider(), _NoChatsProvider())
    app.state.dishka_container = container

    async def _get(answer, *, kind="news", language="ru", **params):
        mock_search_service.search.return_value = answer
        response = await async_client.get(
            "/search",
            params={"q": "word", "type": kind, **params},
            headers={"Accept-Language": language},
        )
        assert response.status_code == 200
        return response.json()["results"][kind]

    try:
        yield _get
    finally:
        await container.close()
        app.state.dishka_container = original_container


_BOTH_LANGUAGES = {
    "title": "Заголовок",
    "title_en": "Title",
    "content": "Текст",
    "content_en": "Text",
    "description": "Описание",
    "description_en": "Description",
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "language", "source", "highlights", "title", "summary"),
    [
        ("news", "ru", _BOTH_LANGUAGES, {}, "Заголовок", "Текст"),
        ("news", "en", _BOTH_LANGUAGES, {}, "Title", "Text"),
        ("events", "ru", _BOTH_LANGUAGES, {}, "Заголовок", "Описание"),
        ("events", "en", _BOTH_LANGUAGES, {}, "Title", "Description"),
        # A missing English text falls back to the original one.
        ("news", "en", {"title": "Только", "content": "Текст"}, {}, "Только", "Текст"),
        ("news", "en", {}, {}, "", ""),
        # An English fragment counts even when the stored field is absent.
        ("news", "en", {"content": "Текст"}, {"content_en": ["Hit"]}, "", "Hit"),
        ("news", "ru", {"content": "а" * 201}, {}, "", "а" * 200),
        ("news", "ru", {}, {"content": ["б" * 201]}, "", "б" * 200),
        ("news", "ru", {"content": "Текст"}, {"content": []}, "", "Текст"),
    ],
)
async def test_a_hit_shows_title_and_summary_in_the_readers_language(
    search_documents, kind, language, source, highlights, title, summary
):
    hit = {"id": "7", "score": 2.5, "source": source, "highlights": highlights}

    found = await search_documents(
        {"total": 1, "hits": [hit]}, kind=kind, language=language
    )

    assert found == [
        {
            "id": "7",
            "type": kind,
            "title": title,
            "summary": summary,
            "score": 2.5,
            "url": f"/{kind}/7",
        }
    ]


@pytest.mark.asyncio
async def test_a_bare_hit_gets_empty_texts_and_no_score(search_documents):
    found = await search_documents({"hits": [{}]})

    assert found == [
        {
            "id": "",
            "type": "news",
            "title": "",
            "summary": "",
            "score": 0,
            "url": "/news/",
        }
    ]


@pytest.mark.asyncio
async def test_an_answer_without_hits_is_an_empty_group(search_documents):
    assert await search_documents({}) == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "fields"),
    [
        (
            "news",
            [
                "title",
                "title_en",
                "content",
                "content_en",
                "summary",
                "author_name",
                "tags",
            ],
        ),
        (
            "events",
            [
                "title",
                "title_en",
                "description",
                "description_en",
                "location",
                "organizer_name",
                "category",
            ],
        ),
    ],
)
async def test_the_index_is_asked_for_highlighted_hits_up_to_the_limit(
    search_documents, mock_search_service, kind, fields
):
    await search_documents({"hits": []}, kind=kind, limit=7)

    mock_search_service.search.assert_awaited_once_with(
        index=kind, query="word", fields=fields, size=7, highlight=True
    )
