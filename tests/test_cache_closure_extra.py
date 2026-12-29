"""Additional deterministic cache-backend and decorator coverage."""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.deps import cache as cache_module
from app.deps.cache import (
    CacheEntry,
    MemoryCache,
    RedisCache,
    TieredCache,
    cached,
    etag_matches,
    get_cache,
    set_cache_backend,
    shutdown_cache,
)


@pytest.mark.asyncio
async def test_memory_cache_expiry_eviction_and_pattern_invalidation():
    cache = MemoryCache(default_ttl=60)
    cache._max_size = 1
    await cache.set("first", {"value": 1})
    await cache.set("second", {"value": 2})
    assert await cache.get("first") is None
    assert (await cache.get("second")).payload == {"value": 2}

    cache._entries["expired"] = (
        CacheEntry(etag="expired", payload=None, stored_at=0),
        1,
    )
    assert await cache.get("expired") is None

    await cache.set("user:1", {"id": 1})
    await cache.set("user:2", {"id": 2})
    await cache.invalidate()
    await cache.invalidate("missing:*")
    await cache.invalidate("user:*")
    await cache.invalidate("missing:*")
    assert await cache.get("user:1") is None
    assert await cache.get("user:2") is None


@pytest.mark.asyncio
async def test_redis_cache_client_creation_close_and_missing_etag():
    client = SimpleNamespace(
        get=AsyncMock(return_value=cache_module.json_codec.dumps({"payload": {}})),
        close=MagicMock(return_value=asyncio.sleep(0)),
    )
    cache = RedisCache("redis://test", default_ttl=10)

    with patch.object(cache_module.Redis, "from_url", return_value=client) as factory:
        created = await cache._get_client()

    assert created is client
    factory.assert_called_once()
    assert await cache.get("missing-etag") is None
    await cache.close()
    assert cache._client is None

    sync_close_client = SimpleNamespace(close=MagicMock(return_value=None))
    sync_close_cache = RedisCache("redis://test", default_ttl=10)
    sync_close_cache._client = sync_close_client
    await sync_close_cache.close()
    sync_close_client.close.assert_called_once()

    no_close_cache = RedisCache("redis://test", default_ttl=10)
    no_close_cache._client = SimpleNamespace()
    await no_close_cache.close()


@pytest.mark.asyncio
async def test_redis_client_double_checked_lock_and_scan_error_paths():
    client = SimpleNamespace(
        scan=AsyncMock(side_effect=[(1, []), (0, [])]),
        delete=AsyncMock(),
    )
    cache = RedisCache("redis://test", default_ttl=10)
    with patch.object(cache_module.Redis, "from_url", return_value=client):
        await cache._client_lock.acquire()
        first_task = asyncio.create_task(cache._get_client())
        await asyncio.sleep(0)
        second_task = asyncio.create_task(cache._get_client())
        await asyncio.sleep(0)
        cache._client_lock.release()
        first, second = await asyncio.gather(first_task, second_task)
    assert first is client
    assert second is client

    await cache.invalidate("pattern:*")
    assert client.scan.await_count == 2

    client.scan.side_effect = cache_module.RedisError("offline")
    await cache.invalidate("pattern:*")


@pytest.mark.asyncio
async def test_redis_cache_pattern_scan_without_matches():
    client = SimpleNamespace(
        scan=AsyncMock(return_value=(0, [])),
        delete=AsyncMock(),
    )
    cache = RedisCache("redis://test", default_ttl=10)
    cache._client = client

    await cache.invalidate("pattern:*")

    client.scan.assert_awaited_once_with(0, match="pattern:*", count=100)
    client.delete.assert_not_awaited()


@pytest.mark.asyncio
async def test_cached_decorator_bound_method_and_tiered_l1_ttl():
    cache = MemoryCache(default_ttl=60)
    set_cache_backend(cache)
    calls = 0

    class Service:
        @cached(prefix="bound")
        async def load(self, value: str) -> str:
            nonlocal calls
            calls += 1
            return value

    service = Service()
    assert await service.load("value") == "value"
    assert await service.load("value") == "value"
    assert calls == 1

    l1 = MemoryCache(default_ttl=60)
    l2 = MemoryCache(default_ttl=60)
    tiered = TieredCache(l1, l2)
    set_cache_backend(tiered)

    @cached(prefix="l1", ttl=10, _l1_ttl=2)
    async def compute() -> dict[str, bool]:
        return {"ok": True}

    assert await compute() == {"ok": True}
    assert (await l1.get("l1:")).ttl_seconds == 2
    assert (await l2.get("l1:")).ttl_seconds == 10
    assert (await tiered.get("l1:")).payload == {"ok": True}

    set_cache_backend(None)


def test_shared_backend_is_built_once_and_etag_edges():
    backend = MemoryCache()
    set_cache_backend(None)
    with patch.object(
        cache_module, "create_cache_backend", return_value=backend
    ) as factory:
        assert get_cache() is backend
        assert get_cache() is backend
    factory.assert_called_once()
    set_cache_backend(None)

    factory_started = Event()
    release_factory = Event()

    def slow_factory():
        factory_started.set()
        assert release_factory.wait(timeout=1)
        return backend

    with patch.object(
        cache_module, "create_cache_backend", side_effect=slow_factory
    ) as factory:
        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(get_cache) for _item in range(2)]
            assert factory_started.wait(timeout=1)
            release_factory.set()
            results = [future.result(timeout=1) for future in futures]
    assert results == [backend, backend]
    factory.assert_called_once()
    set_cache_backend(None)

    assert etag_matches("etag", ", ,") is False
    assert etag_matches("etag", "etag") is True


@pytest.mark.asyncio
async def test_shutdown_cache_handles_empty_backend():
    set_cache_backend(None)
    await shutdown_cache()

    backend = SimpleNamespace(
        close=AsyncMock(),
        l2=SimpleNamespace(close=AsyncMock()),
    )
    set_cache_backend(backend)
    await shutdown_cache()
    backend.close.assert_awaited_once()
    backend.l2.close.assert_awaited_once()

    backend_without_close = SimpleNamespace(l2=SimpleNamespace(close=AsyncMock()))
    set_cache_backend(backend_without_close)
    await shutdown_cache()
    backend_without_close.l2.close.assert_awaited_once()
