"""Unified search answers from the database what the index can only suggest."""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import elastic_transport
import pytest
from dishka import Provider, Scope, make_async_container, provide
from httpx import AsyncClient

from app.api.deps import get_current_user_from_dishka
from app.core.di_provider import create_dishka_container
from app.main import app
from app.models import Event, News
from app.services import search_indexer
from app.services.chat.query_service import ChatQueryService
from app.services.search import SearchService
from app.services.search_listing import SearchListingService

_START = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


def _hit(row: News | Event) -> dict[str, Any]:
    return {
        "id": str(row.id),
        "score": 1.0,
        "source": {"title": row.title, "description": "About", "content": "About"},
        "highlights": {},
    }


@pytest.fixture
def index() -> dict[str, list[dict[str, Any]]]:
    """What Elasticsearch still holds, whatever became of the rows."""
    return {"news": [], "events": []}


@pytest.fixture
async def search(
    async_client: AsyncClient, user_factory, db_session, index
) -> AsyncIterator[Any]:
    user = await user_factory()
    search_svc = AsyncMock(spec=SearchService)
    search_svc.search.side_effect = lambda **asked: {"hits": index[asked["index"]]}

    class _Provider(Provider):
        @provide(scope=Scope.APP)
        def search_svc(self) -> SearchService:
            return search_svc

        @provide(scope=Scope.APP)
        def chat_svc(self) -> ChatQueryService:
            return AsyncMock(spec=ChatQueryService)

        @provide(scope=Scope.APP)
        def listing(self) -> SearchListingService:
            return SearchListingService(db_session)

    original = getattr(app.state, "dishka_container", None)
    container = make_async_container(_Provider())
    app.state.dishka_container = container
    app.dependency_overrides[get_current_user_from_dishka] = lambda: user

    async def _get(search_type: str) -> list[str]:
        response = await async_client.get(
            "/search", params={"q": "open", "type": search_type}
        )
        assert response.status_code == 200
        return [hit["title"] for hit in response.json()["results"][search_type]]

    try:
        yield _get
    finally:
        await container.close()
        app.state.dishka_container = original


async def _fail_to_remove(
    monkeypatch: pytest.MonkeyPatch, index_name: str, row_id: Any
) -> None:
    broken = AsyncMock(spec=SearchService)
    broken.delete_document.side_effect = elastic_transport.ConnectionError("down")
    monkeypatch.setattr(search_indexer, "build_search_service", lambda: broken)

    # The removal is swallowed: nothing tells the caller the document stayed.
    await search_indexer.remove_document(index_name, row_id)

    broken.delete_document.assert_awaited_once()


async def test_a_hidden_event_is_not_answered_after_a_failed_removal(
    db_session, search, index, monkeypatch
) -> None:
    events = [
        Event(title=title, starts_at=_START, ends_at=_START + timedelta(hours=1))
        for title in ("Open lecture", "Open rehearsal", "Open day")
    ]
    db_session.add_all(events)
    await db_session.commit()
    index["events"] = [_hit(event) for event in events]
    assert await search("events") == ["Open lecture", "Open rehearsal", "Open day"]

    events[1].is_active = False
    await db_session.commit()
    await _fail_to_remove(monkeypatch, search_indexer.EVENTS_INDEX, events[1].id)

    assert await search("events") == ["Open lecture", "Open day"]


async def test_a_deleted_news_item_is_not_answered_after_a_failed_removal(
    db_session, search, index, monkeypatch
) -> None:
    items = [News(title=title, content="About") for title in ("Kept", "Withdrawn")]
    db_session.add_all(items)
    await db_session.commit()
    index["news"] = [_hit(item) for item in items]
    removed_id = items[1].id

    await db_session.delete(items[1])
    await db_session.commit()
    await _fail_to_remove(monkeypatch, search_indexer.NEWS_INDEX, removed_id)

    assert await search("news") == ["Kept"]


async def test_no_hits_ask_the_database_nothing() -> None:
    session = AsyncMock()

    assert await SearchListingService(session).keep_listed("events", []) == []

    session.execute.assert_not_awaited()


async def test_the_application_container_provides_the_check() -> None:
    container = create_dishka_container()
    try:
        async with container() as request_container:
            listing = await request_container.get(SearchListingService)
            assert isinstance(listing, SearchListingService)
    finally:
        await container.close()
