from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.core.cache_versioning import events_cache_version
from app.deps.cache import RedisCache


@pytest.mark.asyncio
async def test_get_events_list_version_no_cache():
    mock_cache = MagicMock()
    mock_cache.enabled = False

    version = await events_cache_version.get_version(mock_cache)
    assert version == "0"


@pytest.mark.asyncio
async def test_get_events_list_version_redis():
    mock_cache = MagicMock(spec=RedisCache)
    mock_cache.enabled = True
    mock_client = AsyncMock()

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=mock_client,
    ):
        # Case 1: Value exists
        mock_client.get.return_value = b"5"
        version = await events_cache_version.get_version(mock_cache)
        assert version == "5"

        # Case 2: a missing key is seeded, and the next reader gets the same version
        stored: dict[str, bytes] = {}
        mock_client.get.side_effect = stored.get
        mock_client.set.side_effect = lambda key, value, nx: stored.setdefault(
            key, value.encode()
        )
        seeded = await events_cache_version.get_version(mock_cache)
        assert seeded == stored["events:list:version"].decode()
        assert await events_cache_version.get_version(mock_cache) == seeded

    # Case 3: a Redis error gives every reader its own version, never "0"
    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        side_effect=OSError("Connection failed"),
    ):
        version = await events_cache_version.get_version(mock_cache)
        assert version not in {"0", await events_cache_version.get_version(mock_cache)}


@pytest.mark.asyncio
async def test_increment_events_list_version_no_cache():
    mock_cache = MagicMock()
    mock_cache.enabled = False

    with patch(
        "app.core.cache_versioning.get_cache_client", new_callable=AsyncMock
    ) as get_client:
        assert (await events_cache_version.increment(mock_cache)) is None

    mock_cache.set.assert_not_called()
    get_client.assert_not_awaited()


@pytest.mark.asyncio
async def test_increment_events_list_version_redis():
    mock_cache = MagicMock(spec=RedisCache)
    mock_cache.enabled = True
    mock_client = AsyncMock()

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=mock_client,
    ):
        # Case 1: Client has incr
        mock_client.incr = AsyncMock()
        await events_cache_version.increment(mock_cache)
        mock_client.incr.assert_called_once_with("events:list:version")

        # Case 2: Client has no incr (manual update)
        del mock_client.incr
        mock_client.get.return_value = b"10"
        await events_cache_version.increment(mock_cache)
        mock_client.set.assert_called_with("events:list:version", "11")
