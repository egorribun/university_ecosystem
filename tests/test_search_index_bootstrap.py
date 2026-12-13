"""Live indexing creates the search indices with the Russian analyzer mappings.

Without this, the first write made Elasticsearch create ``news`` / ``events`` with
dynamic mappings, so Russian stemming and the suggest field only existed after an
operator ran ``search reindex``.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import elasticsearch
import pytest
from elastic_transport import ApiResponseMeta, HttpHeaders, NodeConfig

import app.models as models
from app.services import search_indexer
from app.services.search import EVENTS_MAPPINGS, NEWS_MAPPINGS, SearchService
from tests.helpers.search_rebuild import provision_search_tenant


def _api_error(status: int, error: str) -> elasticsearch.ApiError:
    return elasticsearch.ApiError(
        error,
        ApiResponseMeta(
            status=status,
            http_version="1.1",
            headers=HttpHeaders(),
            duration=0.0,
            node=NodeConfig("http", "es", 9200),
        ),
        body={"error": {"type": error}},
    )


@pytest.fixture(autouse=True)
def _fresh_ensured_indices(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(search_indexer, "_ENSURED_INDICES", set())


@pytest.fixture
def calls() -> list[str]:
    return []


@pytest.fixture
def service(calls: list[str]):
    fake = MagicMock()

    async def ensure_index(index, mappings=None):
        calls.append(f"ensure:{index}")

    async def index_document(index, document_id, body):
        calls.append(f"index:{index}")

    fake.ensure_index = AsyncMock(side_effect=ensure_index)
    fake.index_document = AsyncMock(side_effect=index_document)
    fake.delete_document = AsyncMock()
    fake.close = AsyncMock()
    with patch.object(search_indexer, "build_search_service", return_value=fake):
        yield fake


@pytest.fixture
async def session(db_session, monkeypatch):
    await provision_search_tenant(db_session, monkeypatch)

    @asynccontextmanager
    async def factory():
        yield db_session

    with patch.object(search_indexer, "async_session", factory):
        yield db_session


async def _news(db, user) -> models.News:
    news = models.News(title="Библиотека", content="Открыта", author_id=user.id)
    db.add(news)
    await db.flush()
    return news


async def _event(db, user, *, active: bool = True) -> models.Event:
    starts = datetime.now(UTC) + timedelta(days=1)
    event = models.Event(
        title="Хакатон",
        starts_at=starts,
        ends_at=starts + timedelta(hours=2),
        created_by=user.id,
        is_active=active,
    )
    db.add(event)
    await db.flush()
    return event


@pytest.mark.asyncio
async def test_first_news_write_applies_the_news_mappings_before_indexing(
    session, service, calls, user_factory
):
    news = await _news(session, await user_factory())

    await search_indexer.index_news(news.id)

    service.ensure_index.assert_awaited_once_with("news", NEWS_MAPPINGS)
    assert calls == ["ensure:news", "index:news"]


@pytest.mark.asyncio
async def test_first_event_write_applies_the_event_mappings_before_indexing(
    session, service, calls, user_factory
):
    event = await _event(session, await user_factory())

    await search_indexer.index_event(event.id)

    service.ensure_index.assert_awaited_once_with("events", EVENTS_MAPPINGS)
    assert calls == ["ensure:events", "index:events"]


@pytest.mark.asyncio
async def test_each_index_is_ensured_once_per_process(
    session, service, calls, user_factory
):
    user = await user_factory()
    first, second = await _news(session, user), await _news(session, user)
    event = await _event(session, user)

    await search_indexer.index_news(first.id)
    await search_indexer.index_news(second.id)
    await search_indexer.index_event(event.id)

    assert calls == [
        "ensure:news",
        "index:news",
        "index:news",
        "ensure:events",
        "index:events",
    ]


@pytest.mark.asyncio
async def test_failed_ensure_skips_the_write_and_is_retried_on_the_next_one(
    session, service, calls, user_factory
):
    user = await user_factory()
    first, second = await _news(session, user), await _news(session, user)
    service.ensure_index.side_effect = [OSError("es down"), None]

    await search_indexer.index_news(first.id)
    await search_indexer.index_news(second.id)

    service.index_document.assert_awaited_once()
    assert service.ensure_index.await_count == 2


@pytest.mark.asyncio
async def test_hidden_event_leaves_the_index_without_creating_it(
    session, service, calls, user_factory
):
    event = await _event(session, await user_factory(), active=False)

    await search_indexer.index_event(event.id)

    service.ensure_index.assert_not_awaited()
    service.index_document.assert_not_awaited()
    service.delete_document.assert_awaited_once_with("events", str(event.id))


@pytest.mark.asyncio
async def test_ensure_index_tolerates_a_concurrent_creator():
    service = SearchService()
    client = AsyncMock()
    client.indices.exists.return_value = False
    client.indices.create.side_effect = _api_error(
        400, "resource_already_exists_exception"
    )
    service._client = client

    await service.ensure_index("news", NEWS_MAPPINGS)

    client.indices.create.assert_awaited_once()


@pytest.mark.asyncio
async def test_ensure_index_still_raises_other_creation_errors():
    service = SearchService()
    client = AsyncMock()
    client.indices.exists.return_value = False
    client.indices.create.side_effect = _api_error(400, "mapper_parsing_exception")
    service._client = client

    with pytest.raises(elasticsearch.ApiError):
        await service.ensure_index("news", NEWS_MAPPINGS)
