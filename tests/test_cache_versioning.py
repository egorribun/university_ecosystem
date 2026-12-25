"""Hermetic tests for CacheVersionManager (app/core/cache_versioning.py).

Covers the cache-disabled / non-Redis / cache-resolved-from-global branches of
get_version / increment / reset plus the pure-logic key builders. The Redis
fast-paths (RedisCache + a live client) are exercised by the events/news API
coverage tests; the RedisError except arms (78-79, 93-94) need a real failing
Redis client and stay out of this hermetic slice (fakeredis has no Lua, §3.16).
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

import app.core.cache_versioning as cache_versioning
from app.core.cache_versioning import (
    CacheVersionManager,
    events_cache_version,
    news_cache_version,
)
from app.deps.cache import MemoryCache, NullCache, TieredCache, set_cache_backend


@pytest.fixture(autouse=True)
def _reset_cache_backend():
    yield
    set_cache_backend(None)


@pytest.mark.asyncio
async def test_get_version_zero_when_cache_disabled() -> None:
    mgr = CacheVersionManager(prefix="x:list")
    assert await mgr.get_version(NullCache()) == "0"


@pytest.mark.asyncio
async def test_get_version_for_enabled_non_redis_cache_uses_unique_generations() -> (
    None
):
    mgr = CacheVersionManager(prefix="x:list")
    cache = MemoryCache()
    initial = await mgr.get_version(cache)
    await mgr.increment(cache)
    assert await mgr.get_version(cache) != initial


@pytest.mark.asyncio
async def test_get_version_resolves_cache_from_global_when_none() -> None:
    set_cache_backend(NullCache())
    mgr = CacheVersionManager(prefix="x:list")
    assert await mgr.get_version() == "0"


@pytest.mark.asyncio
async def test_increment_disabled_and_global_are_noops_non_redis_rotates() -> None:
    mgr = CacheVersionManager(prefix="x:list")
    disabled = NullCache()
    assert await mgr.get_version(disabled) == "0"
    assert (await mgr.increment(disabled)) is None
    assert await mgr.get_version(disabled) == "0"

    memory = MemoryCache()
    before = await mgr.get_version(memory)
    assert (await mgr.increment(memory)) is None
    assert await mgr.get_version(memory) != before

    set_cache_backend(NullCache())
    assert (await mgr.increment()) is None
    assert await mgr.get_version() == "0"


@pytest.mark.asyncio
async def test_reset_disabled_and_global_are_noops_non_redis_rotates() -> None:
    mgr = CacheVersionManager(prefix="x:list")
    disabled = NullCache()
    assert (await mgr.reset(disabled)) is None
    assert await mgr.get_version(disabled) == "0"

    memory = MemoryCache()
    before = await mgr.get_version(memory)
    assert (await mgr.reset(memory)) is None
    assert await mgr.get_version(memory) != before

    set_cache_backend(NullCache())
    assert (await mgr.reset()) is None
    assert await mgr.get_version() == "0"


def test_version_key_property() -> None:
    assert CacheVersionManager(prefix="news:list").version_key == "news:list:version"


def test_build_cache_key_is_order_independent_and_prefixed() -> None:
    mgr = CacheVersionManager(prefix="news:list")
    a = mgr.build_cache_key(locale="en", version="3", limit=10, cursor="abc")
    b = mgr.build_cache_key(locale="en", version="3", cursor="abc", limit=10)
    assert a == b  # sort_keys → param order irrelevant
    assert (
        a
        == "news:list:3:en:23399d2e2a00bd4c810fb4395824aacd2cb406d0916e62cd55e11a88ca3df4c3"
    )
    # Distinct params → distinct key.
    assert mgr.build_cache_key(locale="en", version="3", limit=20) != a


def test_module_global_managers_have_expected_prefixes() -> None:
    assert events_cache_version.prefix == "events:list"
    assert news_cache_version.prefix == "news:list"


@pytest.mark.asyncio
async def test_non_redis_generation_persists_without_default_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app.deps.cache as cache_module

    now = [1_700_000_000.0]
    monkeypatch.setattr(cache_module.time_module, "time", lambda: now[0])
    cache = MemoryCache(default_ttl=60)
    mgr = CacheVersionManager(prefix="events:list")

    await mgr.increment(cache)
    generation = await mgr.get_version(cache)
    entry = await cache.get(mgr.generation_key)
    assert entry is not None
    assert entry.ttl_seconds == 0.0

    now[0] += 120.0
    assert await mgr.get_version(cache) == generation

    await mgr.reset(cache)
    reset_generation = await mgr.get_version(cache)
    assert reset_generation != generation
    reset_entry = await cache.get(mgr.generation_key)
    assert reset_entry is not None
    assert reset_entry.ttl_seconds == 0.0

    now[0] += 120.0
    assert await mgr.get_version(cache) == reset_generation


@pytest.mark.asyncio
async def test_stories_version_resolver_age_boundaries_and_format(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app.core.cache_versioning as cv_module
    import app.deps.cache as cache_module
    from app.core.cache_versioning import (
        STORIES_GENERATION_KEY,
        StoriesVersionResolver,
    )

    now = [1_700_000_000.0]
    monkeypatch.setattr(cv_module.time, "time", lambda: now[0])
    monkeypatch.setattr(cache_module.time_module, "time", lambda: now[0])
    cache = MemoryCache(default_ttl=600)
    resolver = StoriesVersionResolver()

    first = await resolver.get_version(cache)
    # Age == 0.0 must reuse the stored generation.
    assert await resolver.get_version(cache) == first

    now[0] += 299.9
    assert await resolver.get_version(cache) == first

    now[0] += 0.1
    rotated_at_ttl = await resolver.get_version(cache)
    assert rotated_at_ttl != first

    # Negative age (clock skew backwards) must rotate.
    now[0] -= 0.001
    rotated_on_skew = await resolver.get_version(cache)
    assert rotated_on_skew != rotated_at_ttl

    # Malformed payload must rotate.
    await cache.set(STORIES_GENERATION_KEY, "not-hex", ttl=300)
    rotated_malformed = await resolver.get_version(cache)
    assert rotated_malformed != "not-hex"


@pytest.mark.parametrize("replaced", [True, False], ids=["replaced", "default"])
async def test_version_cache_client_source(
    monkeypatch: pytest.MonkeyPatch, replaced
) -> None:
    cache = SimpleNamespace(get_client=AsyncMock(return_value="own"))
    if replaced:
        monkeypatch.setattr(
            cache_versioning, "get_cache_client", AsyncMock(return_value="shared")
        )

    result = await cache_versioning._resolve_redis_client(cache)

    assert result == ("shared" if replaced else "own")


@pytest.mark.parametrize("enabled", [True, False], ids=["shared-on", "shared-off"])
def test_versions_live_in_the_shared_cache_level_when_it_is_on(enabled) -> None:
    local = SimpleNamespace(enabled=True)
    shared = SimpleNamespace(enabled=enabled)
    tiered = MagicMock(spec=TieredCache)
    tiered.l1, tiered.l2 = local, shared

    assert cache_versioning._shared_version_cache(tiered) is (
        shared if enabled else local
    )
