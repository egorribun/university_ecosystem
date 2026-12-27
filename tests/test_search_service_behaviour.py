"""Behaviour of app.services.search."""

from __future__ import annotations

import logging
from collections.abc import Iterable
from unittest.mock import AsyncMock, patch

import pytest

from app.services.search import SearchService


def _logged_messages(caplog: pytest.LogCaptureFixture, level: int) -> list[str]:
    messages: list[str] = []
    for record in caplog.records:
        if record.levelno != level:
            continue
        if isinstance(record.msg, dict) and isinstance(record.msg.get("message"), str):
            messages.append(record.msg["message"])
        else:
            messages.append(record.getMessage())
    return messages


@pytest.mark.asyncio
async def test_default_init_and_list_hosts_forwarded_to_client() -> None:
    default_service = SearchService()
    with patch("app.services.search.AsyncElasticsearch") as client_cls:
        _ = default_service.client
        client_cls.assert_called_once_with(
            hosts=["http://localhost:9200"],
            request_timeout=3.0,
            max_retries=1,
        )

    hosts = ["http://es-one:9200", "http://es-two:9200"]
    list_service = SearchService(hosts=hosts)
    with patch("app.services.search.AsyncElasticsearch") as client_cls:
        _ = list_service.client
        client_cls.assert_called_once_with(
            hosts=hosts,
            request_timeout=3.0,
            max_retries=1,
        )


@pytest.mark.asyncio
async def test_ensure_index_logs_exact_creation_message(
    caplog: pytest.LogCaptureFixture,
) -> None:
    service = SearchService()
    client = AsyncMock()
    client.indices.exists.return_value = False
    service._client = client

    with caplog.at_level(logging.INFO, logger="app.services.search"):
        await service.ensure_index("articles")

    assert "Created index: articles" in _logged_messages(caplog, logging.INFO)


@pytest.mark.asyncio
async def test_publish_rebuilt_indices_unconfirmed_raises_exact_error() -> None:
    service = SearchService()
    client = AsyncMock()
    client.indices.exists_alias.return_value = False
    client.indices.exists.return_value = False
    client.indices.update_aliases.return_value = {
        "acknowledged": False,
        "errors": False,
    }
    service._client = client

    with pytest.raises(RuntimeError) as exc_info:
        await service.publish_rebuilt_indices({"news": "news-rebuild-1"})

    assert str(exc_info.value) == "Search alias publication was not confirmed"


@pytest.mark.asyncio
async def test_publish_rebuilt_indices_logs_warning_when_obsolete_cleanup_fails(
    caplog: pytest.LogCaptureFixture,
) -> None:
    service = SearchService()
    client = AsyncMock()
    client.indices.exists_alias.return_value = True
    client.indices.get_alias.return_value = {"news-rebuild-old": {}}
    client.indices.update_aliases.return_value = {"acknowledged": True, "errors": False}
    client.indices.delete.side_effect = OSError("down")
    service._client = client

    with caplog.at_level(logging.WARNING, logger="app.services.search"):
        await service.publish_rebuilt_indices({"news": "news-rebuild-new"})

    assert "Unable to clean obsolete search index news-rebuild-old" in _logged_messages(
        caplog, logging.WARNING
    )


@pytest.mark.asyncio
async def test_index_and_delete_document_log_exact_debug_messages(
    caplog: pytest.LogCaptureFixture,
) -> None:
    service = SearchService()
    client = AsyncMock()
    service._client = client

    with caplog.at_level(logging.DEBUG, logger="app.services.search"):
        await service.index_document("news", "doc-42", {"title": "Note"})
        await service.delete_document("news", "doc-42")

    messages = _logged_messages(caplog, logging.DEBUG)
    assert "Indexed document doc-42 in news" in messages
    assert "Deleted document doc-42 from news" in messages


@pytest.mark.asyncio
async def test_bulk_index_builds_actions_handles_failed_shapes_and_logs(
    caplog: pytest.LogCaptureFixture,
) -> None:
    service = SearchService()
    client = AsyncMock()
    service._client = client
    documents = [
        {"id": "1", "title": "First"},
        {"id": "2", "title": "Second"},
    ]
    captured: list[dict[str, object]] = []

    async def fake_bulk(
        es_client: object,
        actions: Iterable[dict[str, object]],
        *,
        raise_on_error: bool = True,
    ) -> tuple[int, list[dict[str, str]]]:
        assert es_client is client
        assert raise_on_error is False
        captured.extend(actions)
        return 2, [{"error": "boom"}, {"error": "again"}]

    with (
        patch("app.services.search.async_bulk", side_effect=fake_bulk),
        caplog.at_level(logging.INFO, logger="app.services.search"),
    ):
        result_list = await service.bulk_index("news", documents)

    assert result_list == (2, 2)
    assert captured == [
        {"_index": "news", "_id": "1", "_source": documents[0]},
        {"_index": "news", "_id": "2", "_source": documents[1]},
    ]
    assert "Bulk indexed 2 documents, 2 failed" in _logged_messages(
        caplog, logging.INFO
    )

    async def fake_bulk_int_failed(
        es_client: object,
        actions: Iterable[dict[str, object]],
        *,
        raise_on_error: bool = True,
    ) -> tuple[int, int]:
        assert es_client is client
        assert raise_on_error is False
        list(actions)
        return 1, 3

    with patch("app.services.search.async_bulk", side_effect=fake_bulk_int_failed):
        result_int = await service.bulk_index("news", documents)

    assert result_int == (1, 3)


@pytest.mark.asyncio
async def test_search_sends_exact_default_body_and_maps_missing_highlights() -> None:
    service = SearchService()
    client = AsyncMock()
    client.search.return_value = {
        "hits": {
            "total": {"value": 1},
            "hits": [
                {
                    "_id": "d1",
                    "_score": 2.5,
                    "_source": {"title": "Doc"},
                }
            ],
        }
    }
    service._client = client

    result = await service.search("news", "hello", fields=["title"])

    client.search.assert_awaited_once_with(
        index="news",
        body={
            "query": {
                "multi_match": {
                    "query": "hello",
                    "fields": ["title"],
                    "type": "best_fields",
                    "fuzziness": "AUTO",
                }
            },
            "size": 20,
            "from": 0,
            "highlight": {
                "fields": {"title": {}},
                "pre_tags": ["\x00MARK_OPEN\x00"],
                "post_tags": ["\x00MARK_CLOSE\x00"],
                "number_of_fragments": 3,
                "fragment_size": 150,
            },
        },
    )
    assert result == {
        "total": 1,
        "hits": [
            {
                "id": "d1",
                "score": 2.5,
                "source": {"title": "Doc"},
                "highlights": {},
            }
        ],
    }


@pytest.mark.asyncio
async def test_search_clamps_minimum_bounds_and_truncates_query() -> None:
    service = SearchService()
    client = AsyncMock()
    client.search.return_value = {"hits": {"total": {"value": 0}, "hits": []}}
    service._client = client

    await service.search("news", "a" * 260, fields=["title"], size=1, offset=0)

    body = client.search.await_args.kwargs["body"]
    assert body["size"] == 1
    assert body["from"] == 0
    assert body["query"]["multi_match"]["query"] == "a" * 256


@pytest.mark.asyncio
async def test_search_empty_fields_raises_exact_message() -> None:
    service = SearchService()

    with pytest.raises(ValueError) as exc_info:
        await service.search("news", "hello", fields=[])

    assert str(exc_info.value) == (
        "search() requires an explicit 'fields' list. "
        "An empty list is not allowed; pass the fields relevant to the index "
        "(e.g. ['title', 'content'] for news, ['title', 'description'] for events)."
    )


@pytest.mark.asyncio
async def test_suggest_sends_exact_default_body() -> None:
    service = SearchService()
    client = AsyncMock()
    client.search.return_value = {
        "suggest": {"suggestions": [{"options": [{"text": "hello"}]}]}
    }
    service._client = client

    result = await service.suggest("news", "he")

    assert result == ["hello"]
    client.search.assert_awaited_once_with(
        index="news",
        body={
            "suggest": {
                "suggestions": {
                    "prefix": "he",
                    "completion": {
                        "field": "title.suggest",
                        "size": 5,
                        "skip_duplicates": True,
                    },
                }
            }
        },
    )


@pytest.mark.asyncio
async def test_removing_a_rebuild_index_tolerates_its_absence() -> None:
    service = SearchService()
    service._client = client = AsyncMock()

    await service.delete_index("news-rebuild-1")

    client.indices.delete.assert_awaited_once_with(
        index="news-rebuild-1", ignore_unavailable=True
    )
