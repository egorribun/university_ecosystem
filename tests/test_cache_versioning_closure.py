"""Failure-path closure tests for cache version mutations."""

import hashlib
import re
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from redis.exceptions import RedisError

from app.core.cache_versioning import (
    CacheVersionManager,
    StoriesVersionResolver,
)
from app.deps.cache import CacheEntry, MemoryCache, RedisCache, TieredCache


def _redis_cache() -> MagicMock:
    cache = MagicMock(spec=RedisCache)
    cache.enabled = True
    return cache


@pytest.mark.asyncio
async def test_increment_swallows_redis_errors():
    manager = CacheVersionManager(prefix="events:list")

    with (
        patch(
            "app.core.cache_versioning.get_cache_client",
            new_callable=AsyncMock,
            side_effect=OSError("connection failed"),
        ) as get_client,
        patch("app.core.cache_versioning.logger.warning") as warning,
    ):
        assert (await manager.increment(_redis_cache())) is None

    get_client.assert_awaited_once_with()
    warning.assert_called_once_with("Failed to increment cache version")


@pytest.mark.asyncio
async def test_get_version_returns_zero_for_non_numeric_value():
    manager = CacheVersionManager(prefix="events:list")
    client = AsyncMock()
    client.get.return_value = b"not-a-number"

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        version = await manager.get_version(_redis_cache())
        assert version != "0"
        assert _is_generation(version)


@pytest.mark.asyncio
async def test_get_version_returns_numeric_value_and_zero_for_missing_key():
    manager = CacheVersionManager(prefix="events:list")
    client = AsyncMock()

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        client.get.return_value = b"7"
        assert await manager.get_version(_redis_cache()) == "7"

        client.get.return_value = None
        missing = await manager.get_version(_redis_cache())
        assert missing != "0"
        assert _is_generation(missing)


@pytest.mark.asyncio
async def test_get_version_swallows_redis_errors():
    manager = CacheVersionManager(prefix="events:list")

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        side_effect=OSError("connection failed"),
    ):
        version = await manager.get_version(_redis_cache())
        assert version != "0"
        assert _is_generation(version)


@pytest.mark.asyncio
async def test_increment_uses_incr_and_falls_back_to_get_set():
    manager = CacheVersionManager(prefix="events:list")
    client = AsyncMock()

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        await manager.increment(_redis_cache())

    client.incr.assert_awaited_once_with("events:list:version")

    class _GetSetClient:
        def __init__(self) -> None:
            self.get = AsyncMock(return_value=b"4")
            self.set = AsyncMock()

    fallback = _GetSetClient()
    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=fallback,
    ):
        await manager.increment(_redis_cache())

    fallback.get.assert_awaited_once_with("events:list:version")
    fallback.set.assert_awaited_once_with("events:list:version", "5")

    missing_fallback = _GetSetClient()
    missing_fallback.get = AsyncMock(return_value=None)
    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=missing_fallback,
    ):
        await manager.increment(_redis_cache())

    missing_fallback.get.assert_awaited_once_with("events:list:version")
    missing_fallback.set.assert_awaited_once_with("events:list:version", "1")


@pytest.mark.asyncio
async def test_reset_swallows_redis_errors():
    manager = CacheVersionManager(prefix="events:list")

    with (
        patch(
            "app.core.cache_versioning.get_cache_client",
            new_callable=AsyncMock,
            side_effect=OSError("connection failed"),
        ) as get_client,
        patch("app.core.cache_versioning.logger.warning") as warning,
    ):
        assert (await manager.reset(_redis_cache())) is None

    get_client.assert_awaited_once_with()
    warning.assert_called_once_with("Failed to reset cache version")


@pytest.mark.asyncio
async def test_reset_writes_zero_to_redis():
    manager = CacheVersionManager(prefix="events:list")
    client = AsyncMock()

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        await manager.reset(_redis_cache())

    client.incr.assert_awaited_once_with("events:list:version")
    client.set.assert_not_awaited()


@pytest.mark.asyncio
async def test_non_redis_and_disabled_fallbacks_and_deterministic_key():
    manager = CacheVersionManager(prefix="events:list")
    disabled = MagicMock()
    disabled.enabled = False

    with patch("app.core.cache_versioning.get_cache", return_value=disabled):
        assert await manager.get_version() == "0"
        await manager.increment()
        await manager.reset()

    enabled_non_redis = MemoryCache()
    original = await manager.get_version(enabled_non_redis)
    await manager.increment(enabled_non_redis)
    assert await manager.get_version(enabled_non_redis) != original
    await manager.reset(enabled_non_redis)

    key = manager.build_cache_key(
        locale="en",
        version="7",
        page=2,
        filters={"role": "student"},
    )
    assert key.startswith("events:list:7:en:")
    assert len(key.rsplit(":", 1)[-1]) == 64


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["disabled", "redis"])
async def test_prepare_warmup_does_not_touch_disabled_or_redis_caches(kind):
    manager = CacheVersionManager(prefix="news:list")
    cache = MagicMock(spec=MemoryCache) if kind == "disabled" else _redis_cache()
    cache.enabled = kind == "redis"

    with patch(
        "app.core.cache_versioning.get_cache_client", new_callable=AsyncMock
    ) as get_client:
        await manager.prepare_warmup(cache)

    cache.get.assert_not_called()
    cache.set.assert_not_called()
    get_client.assert_not_called()


class _SharedCache:
    """A shared backend that keeps what it is given and how long it may live."""

    enabled = True

    def __init__(self, entry: CacheEntry | None = None) -> None:
        self.entry = entry
        self.writes: list[tuple[str, object, int | None]] = []

    async def get(self, key: str) -> CacheEntry | None:
        return self.entry

    async def set(self, key: str, payload: object, ttl: int | None = None) -> None:
        self.writes.append((key, payload, ttl))


def _is_generation(value: object) -> bool:
    return isinstance(value, str) and len(value) == 32 and int(value, 16) >= 0


def test_cache_key_hashes_the_compact_sorted_parameters():
    manager = CacheVersionManager(prefix="events:list")

    key = manager.build_cache_key(locale="ru", version="3", b=1, a="x")

    digest = hashlib.sha256(b'{"a":"x","b":1}').hexdigest()
    assert key == f"events:list:3:ru:{digest}"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["increment", "reset"])
async def test_a_new_generation_never_expires(operation):
    cache = _SharedCache()

    await getattr(CacheVersionManager(prefix="p"), operation)(cache)

    ((_, generation, ttl),) = cache.writes
    assert _is_generation(generation)
    assert ttl == 0


@pytest.mark.asyncio
async def test_warmup_keeps_a_generation_that_exists():
    cache = _SharedCache(CacheEntry(etag="e", payload="kept", stored_at=0.0))

    await CacheVersionManager(prefix="p").prepare_warmup(cache)

    assert cache.writes == []


@pytest.mark.asyncio
async def test_counter_without_incr_starts_from_zero():
    client = MagicMock(spec=["get", "set"])
    client.get = AsyncMock(return_value=None)
    client.set = AsyncMock()

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        await CacheVersionManager(prefix="p").increment(_redis_cache())

    client.set.assert_awaited_once_with("p:version", "1")


@pytest.mark.asyncio
async def test_stories_generation_is_replaced_once_it_is_five_minutes_old(
    monkeypatch,
):
    monkeypatch.setattr(time, "time", lambda: 1000.0)
    resolver = StoriesVersionResolver()
    generation = "a" * 32

    young = _SharedCache(CacheEntry(etag="e", payload=generation, stored_at=700.5))
    assert await resolver.get_version(young) == generation
    assert young.writes == []

    old = _SharedCache(CacheEntry(etag="e", payload=generation, stored_at=700.0))
    fresh = await resolver.get_version(old)
    assert fresh != generation
    assert old.writes == [("ue:stories:generation", fresh, 300)]


@pytest.mark.asyncio
async def test_stories_invalidation_stores_a_bounded_new_generation():
    cache = _SharedCache()
    resolver = StoriesVersionResolver()

    with patch.object(
        StoriesVersionResolver, "cache_allowed", AsyncMock(return_value=True)
    ):
        await resolver.increment(cache)

    ((key, generation, ttl),) = cache.writes
    assert (key, ttl) == ("ue:stories:generation", 300)
    assert _is_generation(generation)


class _StatefulRedisClient:
    """In-memory Redis double supporting GET, SET NX, and INCR."""

    def __init__(self, initial: dict[str, bytes] | None = None) -> None:
        self.store: dict[str, bytes] = dict(initial or {})
        self.calls: list[tuple[object, ...]] = []

    async def get(self, key: str) -> bytes | None:
        self.calls.append(("get", key))
        return self.store.get(key)

    async def set(self, key: str, value: str, nx: bool = False) -> bool:
        self.calls.append(("set", key, value, nx))
        if nx and key in self.store:
            return False
        self.store[key] = value.encode()
        return True

    async def incr(self, key: str) -> int:
        self.calls.append(("incr", key))
        updated = int(self.store.get(key, b"0")) + 1
        self.store[key] = str(updated).encode()
        return updated


@pytest.mark.asyncio
async def test_missing_redis_key_is_seeded_once_with_set_nx_and_reused() -> None:
    manager = CacheVersionManager(prefix="events:list")
    client = _StatefulRedisClient()

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        first = await manager.get_version(_redis_cache())
        second = await manager.get_version(_redis_cache())
        await manager.increment(_redis_cache())
        after_increment = await manager.get_version(_redis_cache())

    assert first != "0"
    assert first.isdigit()
    assert int(first) > 0
    assert second == first
    assert after_increment == str(int(first) + 1)
    assert client.calls == [
        ("get", "events:list:version"),
        ("set", "events:list:version", first, True),
        ("get", "events:list:version"),
        ("get", "events:list:version"),
        ("incr", "events:list:version"),
        ("get", "events:list:version"),
    ]


@pytest.mark.asyncio
async def test_missing_redis_key_evicted_after_set_nx_falls_back_to_hex() -> None:
    manager = CacheVersionManager(prefix="events:list")
    client = AsyncMock()
    client.get.return_value = None

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        version = await manager.get_version(_redis_cache())

    client.set.assert_awaited_once()
    set_args, set_kwargs = client.set.await_args
    assert set_args[0] == "events:list:version"
    assert set_args[1].isdigit() and int(set_args[1]) > 0
    assert set_kwargs == {"nx": True}
    assert client.get.await_count == 2
    assert version != "0"
    assert _is_generation(version)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["missing", "corrupt", "redis_error"])
async def test_missing_corrupt_or_failed_redis_read_never_returns_zero_generation(
    case: str,
) -> None:
    manager = CacheVersionManager(prefix="events:list")
    local = MemoryCache()
    zero_key = manager.build_cache_key(locale="en", version="0")
    await local.set(zero_key, {"stale": True})
    tiered = TieredCache(l1=local, l2=_redis_cache())

    if case == "missing":
        stateful = _StatefulRedisClient()
        with patch(
            "app.core.cache_versioning.get_cache_client",
            new_callable=AsyncMock,
            return_value=stateful,
        ):
            first = await manager.get_version(tiered)
            second = await manager.get_version(tiered)
            await manager.increment(tiered)
            incremented = await manager.get_version(tiered)

        assert first != "0"
        assert first == second
        assert first.isdigit()
        assert int(first) > 0
        assert incremented == str(int(first) + 1)
        first_key = manager.build_cache_key(locale="en", version=first)
        assert first_key != zero_key
        assert await local.get(first_key) is None
        return

    client = AsyncMock()
    if case == "corrupt":
        client.get.return_value = b"not-a-number"
    else:
        client.get.side_effect = RedisError("read failed")

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        first = await manager.get_version(tiered)
        second = await manager.get_version(tiered)

    assert first != "0"
    assert second != "0"
    assert first != second
    assert re.fullmatch(r"[0-9a-f]{32}", first) is not None
    assert re.fullmatch(r"[0-9a-f]{32}", second) is not None
    first_key = manager.build_cache_key(locale="en", version=first)
    assert first_key != zero_key
    assert await local.get(first_key) is None


@pytest.mark.asyncio
async def test_reset_advances_redis_version_instead_of_writing_zero() -> None:
    manager = CacheVersionManager(prefix="events:list")
    client = SimpleNamespace(incr=AsyncMock(), set=AsyncMock())

    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=client,
    ):
        await manager.reset(_redis_cache())

    client.incr.assert_awaited_once_with("events:list:version")
    client.set.assert_not_awaited()

    fallback = SimpleNamespace(
        get=AsyncMock(return_value=b"4"),
        set=AsyncMock(),
    )
    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=fallback,
    ):
        await manager.reset(_redis_cache())

    fallback.get.assert_awaited_once_with("events:list:version")
    fallback.set.assert_awaited_once_with("events:list:version", "5")

    missing_fallback = SimpleNamespace(
        get=AsyncMock(return_value=None),
        set=AsyncMock(),
    )
    with patch(
        "app.core.cache_versioning.get_cache_client",
        new_callable=AsyncMock,
        return_value=missing_fallback,
    ):
        await manager.reset(_redis_cache())

    missing_fallback.get.assert_awaited_once_with("events:list:version")
    missing_fallback.set.assert_awaited_once_with("events:list:version", "1")
