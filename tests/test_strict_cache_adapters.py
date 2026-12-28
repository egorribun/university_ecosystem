"""Strict invalidation must report cache transport failures to the outbox."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import fakeredis.aioredis
import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

from app.deps import cache as cache_module


@pytest.mark.asyncio
async def test_redis_strict_invalidation_reports_failure_and_retries_exact_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    cache = cache_module.RedisCache("redis://localhost:6379/0", default_ttl=60)
    cache._client = client
    await client.set("v1:chat:a:participants", "old")
    await client.set("v1:user:a:presence_audience", "old")
    real_delete = client.delete
    attempts = 0

    async def fail_second(*keys: str) -> int:
        nonlocal attempts
        assert len(keys) == 1
        attempts += 1
        if attempts == 2:
            raise RedisConnectionError("owned transport fault")
        return await real_delete(*keys)

    monkeypatch.setattr(client, "delete", fail_second)
    try:
        assert hasattr(cache, "invalidate_strict")
        with pytest.raises(cache_module.StrictCacheInvalidationError):
            await cache.invalidate_strict(
                "v1:chat:a:participants", "v1:user:a:presence_audience"
            )
        assert await client.get("v1:chat:a:participants") is None
        assert await client.get("v1:user:a:presence_audience") == "old"

        monkeypatch.setattr(client, "delete", real_delete)
        assert (
            await cache.invalidate_strict(
                "v1:chat:a:participants", "v1:user:a:presence_audience"
            )
            == "shared"
        )
        assert await client.get("v1:user:a:presence_audience") is None
    finally:
        await client.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_key", ["v1:user:*", "v1:user:?", "v1:user:[ab]"])
async def test_strict_invalidation_rejects_patterns_before_any_deletion(
    bad_key: str,
) -> None:
    cache = cache_module.RedisCache("redis://localhost:6379/0", default_ttl=60)
    client = SimpleNamespace(delete=AsyncMock(return_value=1))
    cache._client = client
    assert hasattr(cache, "invalidate_strict")

    with pytest.raises(ValueError):
        await cache.invalidate_strict("v1:user:valid", bad_key)
    client.delete.assert_not_awaited()


@pytest.mark.asyncio
async def test_tiered_strict_invalidation_clears_local_layer_even_if_shared_fails() -> (
    None
):
    local = cache_module.MemoryCache(default_ttl=60)
    await local.set("v1:user:a", "stale")
    shared = cache_module.RedisCache("redis://localhost:6379/0", default_ttl=60)
    shared._client = SimpleNamespace(
        delete=AsyncMock(side_effect=RedisConnectionError("outage"))
    )
    cache = cache_module.TieredCache(local, shared)
    assert hasattr(cache, "invalidate_strict")

    with pytest.raises(cache_module.StrictCacheInvalidationError):
        await cache.invalidate_strict("v1:user:a")
    assert await local.get("v1:user:a") is None


@pytest.mark.asyncio
async def test_strict_null_and_memory_scope_are_not_reported_as_shared(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    memory = cache_module.MemoryCache(default_ttl=60)
    await memory.set("v1:user:a", "old")
    assert hasattr(memory, "invalidate_strict")
    assert await memory.invalidate_strict("v1:user:a") == "process_only"
    assert await memory.get("v1:user:a") is None

    null = cache_module.NullCache()
    monkeypatch.setattr(cache_module, "settings", SimpleNamespace(cache_enabled=False))
    assert await null.invalidate_strict("v1:user:a") == "disabled"
    monkeypatch.setattr(cache_module, "settings", SimpleNamespace(cache_enabled=True))
    with pytest.raises(cache_module.StrictCacheInvalidationError):
        await null.invalidate_strict("v1:user:a")


@pytest.mark.asyncio
async def test_tiered_backend_without_shared_url_cannot_acknowledge_strict_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        cache_module,
        "settings",
        SimpleNamespace(
            cache_enabled=True,
            cache_backend_normalized="tiered",
            cache_default_ttl_seconds=60,
            cache_l1_ttl_seconds=60,
            cache_redis_url=None,
        ),
    )
    cache = cache_module.create_cache_backend()
    await cache.set("v1:user:a", "stale")

    with pytest.raises(cache_module.StrictCacheInvalidationError):
        await cache.invalidate_strict("v1:user:a")
    assert await cache.get("v1:user:a") is None


@pytest.mark.asyncio
async def test_unimplemented_adapter_cannot_report_cleanup_success() -> None:
    cache = cache_module.BaseCache()
    with pytest.raises(cache_module.StrictCacheInvalidationError):
        await cache.invalidate_strict("v1:user:a")


@pytest.mark.asyncio
async def test_empty_shared_invalidation_does_not_connect() -> None:
    backend = cache_module.RedisCache("redis://localhost:6379/0", default_ttl=60)
    assert await backend.invalidate_strict() == "shared"
    assert backend._client is None


@pytest.mark.asyncio
async def test_tiered_success_scope_reflects_shared_or_local_layers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    shared = cache_module.RedisCache("redis://localhost:6379/0", default_ttl=60)
    shared._client = SimpleNamespace(delete=AsyncMock(return_value=1))
    local = cache_module.MemoryCache(default_ttl=60)
    assert (
        await cache_module.TieredCache(local, shared).invalidate_strict("v1:user:a")
        == "shared"
    )
    assert (
        await cache_module.TieredCache(local, local).invalidate_strict("v1:user:a")
        == "process_only"
    )
    monkeypatch.setattr(cache_module, "settings", SimpleNamespace(cache_enabled=False))
    null = cache_module.NullCache()
    assert (
        await cache_module.TieredCache(null, null).invalidate_strict("v1:user:a")
        == "disabled"
    )


@pytest.mark.asyncio
async def test_tiered_unknown_layer_outcome_is_not_accepted_as_success() -> None:
    local = cache_module.MemoryCache(default_ttl=60)
    await local.set("v1:user:a", "old")
    unknown = SimpleNamespace(invalidate_strict=AsyncMock(return_value=None))
    cache = cache_module.TieredCache(local, unknown)

    with pytest.raises(cache_module.StrictCacheInvalidationError):
        await cache.invalidate_strict("v1:user:a")
    assert await local.get("v1:user:a") is None
