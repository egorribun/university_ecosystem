from __future__ import annotations

import re
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.core.cache_versioning import CacheVersionManager
from app.deps.cache import MemoryCache, RedisCache


@pytest.mark.asyncio
async def test_cache_version_manager_handles_disabled_fallback_and_empty_value():
    manager = CacheVersionManager(prefix="events:list")
    disabled = MagicMock()
    disabled.enabled = False
    assert await manager.get_version(disabled) == "0"
    await manager.increment(disabled)
    await manager.reset(disabled)

    non_redis = MemoryCache()
    cold_version = await manager.get_version(non_redis)
    assert cold_version != await manager.get_version(non_redis)
    assert await non_redis.get(manager.generation_key) is None
    await manager.increment(non_redis)
    shared_version = await manager.get_version(non_redis)
    assert shared_version != cold_version
    assert shared_version == await manager.get_version(non_redis)

    redis_cache = MagicMock(spec=RedisCache)
    redis_cache.enabled = True
    client = AsyncMock()
    client.get.return_value = None
    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        missing_version = await manager.get_version(redis_cache)
        client.set.assert_awaited_once()
        set_args, set_kwargs = client.set.await_args
        assert set_args[0] == "events:list:version"
        assert set_args[1].isdigit() and int(set_args[1]) > 0
        assert set_kwargs == {"nx": True}
        assert client.get.await_count == 2
        assert missing_version != "0"
        assert re.fullmatch(r"[0-9a-f]{32}", missing_version) is not None

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        side_effect=OSError("read failed"),
    ):
        error_version = await manager.get_version(redis_cache)
        assert error_version != "0"
        assert re.fullmatch(r"[0-9a-f]{32}", error_version) is not None


@pytest.mark.asyncio
async def test_cache_version_manager_increment_uses_get_set_fallback():
    manager = CacheVersionManager(prefix="news:list")
    redis_cache = MagicMock(spec=RedisCache)
    redis_cache.enabled = True
    client = SimpleNamespace(get=AsyncMock(return_value=b"4"), set=AsyncMock())

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        await manager.increment(redis_cache)

    client.get.assert_awaited_once_with("news:list:version")
    client.set.assert_awaited_once_with("news:list:version", "5")

    client_with_incr = SimpleNamespace(incr=AsyncMock())
    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client_with_incr,
    ):
        await manager.increment(redis_cache)
    client_with_incr.incr.assert_awaited_once_with("news:list:version")
