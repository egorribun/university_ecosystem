"""Edge behaviour tests for CacheVersionManager and StoriesVersionResolver."""

from __future__ import annotations

import re
from collections.abc import Iterator
from contextlib import nullcontext
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from redis.exceptions import RedisError

import app.core.cache_versioning as cache_versioning
from app.core.cache_versioning import CacheVersionManager, StoriesVersionResolver
from app.deps.cache import (
    BaseCache,
    CacheEntry,
    MemoryCache,
    NullCache,
    RedisCache,
    TieredCache,
    set_cache_backend,
)
from tests.helpers.log_events import captured_log_events


@pytest.fixture(autouse=True)
def _reset_cache_backend() -> Iterator[None]:
    yield
    set_cache_backend(None)


def _redis_cache(client_factory: AsyncMock | None = None) -> MagicMock:
    cache = MagicMock(spec=RedisCache)
    cache.enabled = True
    if client_factory is not None:
        cache.get_client = client_factory
    return cache


def _is_hex_generation(value: str) -> bool:
    return re.fullmatch(r"[0-9a-f]{32}", value) is not None


@pytest.mark.parametrize(
    "error_type",
    [RedisError, OSError],
    ids=["redis-error", "os-error"],
)
async def test_get_version_logs_debug_and_returns_hex_when_redis_read_fails(
    error_type: type[Exception],
) -> None:
    manager = CacheVersionManager(prefix="events:list")
    client = AsyncMock()
    client.get = AsyncMock(side_effect=error_type("read failed"))
    cache = _redis_cache(client_factory=AsyncMock(return_value=client))

    with captured_log_events(cache_versioning) as events:
        result = await manager.get_version(cache)

    assert _is_hex_generation(result)
    assert result != "0"
    cache.get_client.assert_awaited_once_with()
    client.get.assert_awaited_once_with("events:list:version")
    assert events == [
        {
            "event": "Cache version read failed, returning uncached generation",
            "log_level": "debug",
        }
    ]


@pytest.mark.parametrize(
    ("via_patched_getter", "error_type"),
    [
        (True, RedisError),
        (True, OSError),
        (False, RedisError),
        (False, OSError),
    ],
    ids=[
        "patched-redis-error",
        "patched-os-error",
        "default-redis-error",
        "default-os-error",
    ],
)
async def test_get_version_logs_debug_and_returns_hex_when_client_resolution_fails(
    via_patched_getter: bool,
    error_type: type[Exception],
) -> None:
    manager = CacheVersionManager(prefix="events:list")
    failing_getter = AsyncMock(side_effect=error_type("connect failed"))
    unused_factory = AsyncMock(side_effect=AssertionError("unexpected call"))
    cache = _redis_cache(client_factory=unused_factory)

    if via_patched_getter:
        patch_ctx = patch.object(
            cache_versioning, "get_cache_client", new=failing_getter
        )
    else:
        cache.get_client = failing_getter
        patch_ctx = nullcontext()

    with captured_log_events(cache_versioning) as events, patch_ctx:
        result = await manager.get_version(cache)

    assert _is_hex_generation(result)
    assert result != "0"
    failing_getter.assert_awaited_once_with()
    if via_patched_getter:
        unused_factory.assert_not_awaited()
    assert events == [
        {
            "event": "Cache version read failed, returning uncached generation",
            "log_level": "debug",
        }
    ]


class _StatefulRedisClient:
    """In-memory Redis double supporting GET, SET NX, and INCR."""

    def __init__(self) -> None:
        self.store: dict[str, bytes] = {}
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


@pytest.mark.parametrize(
    "raw_value",
    [b"abc", "not-an-int", b"", object()],
    ids=["invalid-bytes", "invalid-str", "empty-bytes", "non-numeric"],
)
async def test_get_version_returns_hex_silently_for_missing_or_invalid_redis_values(
    raw_value: object,
) -> None:
    manager = CacheVersionManager(prefix="news:list")
    client = AsyncMock()
    client.get = AsyncMock(return_value=raw_value)
    cache = _redis_cache(client_factory=AsyncMock(return_value=client))

    with captured_log_events(cache_versioning) as events:
        result = await manager.get_version(cache)

    assert _is_hex_generation(result)
    assert result != "0"
    client.get.assert_awaited_once_with("news:list:version")
    assert events == []


async def test_get_version_seeds_missing_redis_key_with_set_nx_and_reuses_it() -> None:
    manager = CacheVersionManager(prefix="news:list")
    client = _StatefulRedisClient()
    cache = _redis_cache(client_factory=AsyncMock(return_value=client))

    with captured_log_events(cache_versioning) as events:
        first = await manager.get_version(cache)
        second = await manager.get_version(cache)
        await manager.increment(cache)
        incremented = await manager.get_version(cache)

    assert first != "0"
    assert first.isdigit()
    assert int(first) > 0
    assert second == first
    assert incremented == str(int(first) + 1)
    assert client.calls == [
        ("get", "news:list:version"),
        ("set", "news:list:version", first, True),
        ("get", "news:list:version"),
        ("get", "news:list:version"),
        ("incr", "news:list:version"),
        ("get", "news:list:version"),
    ]
    assert events == []


async def test_get_version_falls_back_to_hex_when_missing_key_stays_absent_after_set_nx() -> (
    None
):
    manager = CacheVersionManager(prefix="news:list")
    client = AsyncMock()
    client.get = AsyncMock(return_value=None)
    cache = _redis_cache(client_factory=AsyncMock(return_value=client))

    with captured_log_events(cache_versioning) as events:
        result = await manager.get_version(cache)

    client.set.assert_awaited_once()
    set_args, set_kwargs = client.set.await_args
    assert set_args[0] == "news:list:version"
    assert set_args[1].isdigit() and int(set_args[1]) > 0
    assert set_kwargs == {"nx": True}
    assert client.get.await_count == 2
    assert _is_hex_generation(result)
    assert result != "0"
    assert events == []


@pytest.mark.parametrize(
    ("raw_value", "expected"),
    [
        (b"0", "0"),
        (b"42", "42"),
        ("007", "7"),
        (12, "12"),
    ],
    ids=["zero-bytes", "positive-bytes", "padded-str", "int-value"],
)
async def test_get_version_returns_normalized_int_silently_for_valid_redis_values(
    raw_value: object,
    expected: str,
) -> None:
    manager = CacheVersionManager(prefix="news:list")
    client = AsyncMock()
    client.get = AsyncMock(return_value=raw_value)
    cache = _redis_cache(client_factory=AsyncMock(return_value=client))

    with captured_log_events(cache_versioning) as events:
        result = await manager.get_version(cache)

    assert result == expected
    client.get.assert_awaited_once_with("news:list:version")
    assert events == []


async def test_get_version_returns_zero_silently_when_cache_disabled() -> None:
    manager = CacheVersionManager(prefix="events:list")
    set_cache_backend(NullCache())

    with (
        captured_log_events(cache_versioning) as events,
        patch.object(
            cache_versioning, "get_cache_client", new=AsyncMock()
        ) as get_client,
    ):
        assert await manager.get_version(NullCache()) == "0"
        assert await manager.get_version() == "0"
        assert await manager.get_version(TieredCache(NullCache(), NullCache())) == "0"

    get_client.assert_not_awaited()
    assert events == []


async def test_get_version_routes_global_and_tiered_caches() -> None:
    manager = CacheVersionManager(prefix="events:list")
    local = MemoryCache()
    await local.set(manager.generation_key, "local-generation", ttl=0)

    failing_client = AsyncMock()
    failing_client.get = AsyncMock(side_effect=RedisError("l2 read failed"))
    tiered_redis = TieredCache(
        l1=local,
        l2=_redis_cache(client_factory=AsyncMock(return_value=failing_client)),
    )

    with captured_log_events(cache_versioning) as events:
        tiered_result = await manager.get_version(tiered_redis)

    assert _is_hex_generation(tiered_result)
    assert tiered_result != "0"
    failing_client.get.assert_awaited_once_with("events:list:version")
    assert events == [
        {
            "event": "Cache version read failed, returning uncached generation",
            "log_level": "debug",
        }
    ]

    tiered_local_only = TieredCache(l1=local, l2=NullCache())
    with captured_log_events(cache_versioning) as fallback_events:
        assert await manager.get_version(tiered_local_only) == "local-generation"

    assert fallback_events == []

    nested_local = MemoryCache()
    await nested_local.set(manager.generation_key, "nested-generation", ttl=0)
    tiered_nested = TieredCache(
        l1=local,
        l2=TieredCache(l1=nested_local, l2=NullCache()),
    )
    with captured_log_events(cache_versioning) as nested_events:
        assert await manager.get_version(tiered_nested) == "nested-generation"

    assert nested_events == []

    global_client = AsyncMock()
    global_client.get = AsyncMock(side_effect=OSError("global read failed"))
    set_cache_backend(
        _redis_cache(client_factory=AsyncMock(return_value=global_client))
    )

    with captured_log_events(cache_versioning) as global_events:
        global_result = await manager.get_version()

    assert _is_hex_generation(global_result)
    assert global_result != "0"
    global_client.get.assert_awaited_once_with("events:list:version")
    assert global_events == [
        {
            "event": "Cache version read failed, returning uncached generation",
            "log_level": "debug",
        }
    ]


async def test_get_version_propagates_unexpected_redis_client_error() -> None:
    manager = CacheVersionManager(prefix="events:list")
    client = AsyncMock()
    client.get = AsyncMock(side_effect=RuntimeError("unexpected failure"))
    cache = _redis_cache(client_factory=AsyncMock(return_value=client))

    with (
        captured_log_events(cache_versioning) as events,
        pytest.raises(RuntimeError, match="unexpected failure"),
    ):
        await manager.get_version(cache)

    client.get.assert_awaited_once_with("events:list:version")
    assert events == []


async def test_get_version_non_redis_uses_stored_generation_or_fresh_value() -> None:
    manager = CacheVersionManager(prefix="events:list")
    cache = MemoryCache()

    with captured_log_events(cache_versioning) as events:
        first_miss = await manager.get_version(cache)
        second_miss = await manager.get_version(cache)
        stored_after_miss = await cache.get(manager.generation_key)

        await cache.set(manager.generation_key, "gen-alpha", ttl=0)
        stored_hit = await manager.get_version(cache)

        await cache.set(manager.generation_key, "", ttl=0)
        empty_value = await manager.get_version(cache)

        await cache.set(manager.generation_key, 123, ttl=0)
        non_string_value = await manager.get_version(cache)

    assert _is_hex_generation(first_miss)
    assert _is_hex_generation(second_miss)
    assert first_miss != second_miss
    assert stored_after_miss is None
    assert stored_hit == "gen-alpha"
    assert _is_hex_generation(empty_value)
    assert empty_value != ""
    assert _is_hex_generation(non_string_value)
    assert events == []


class _RecordingCache(BaseCache):
    """Minimal cache backend without bounded-retention guarantees."""

    def __init__(
        self,
        *,
        enabled: bool = True,
        initial_key: str | None = None,
        initial_entry: CacheEntry | None = None,
    ) -> None:
        self.enabled = enabled
        self._entries: dict[str, CacheEntry] = {}
        if initial_key is not None and initial_entry is not None:
            self._entries[initial_key] = initial_entry
        self.writes: list[tuple[str, object, int | None]] = []

    async def get(self, key: str) -> CacheEntry | None:
        return self._entries.get(key)

    async def set(
        self,
        key: str,
        payload: object,
        ttl: int | None = None,
    ) -> CacheEntry:
        self.writes.append((key, payload, ttl))
        entry = CacheEntry(etag="recorded", payload=payload, stored_at=0.0)
        self._entries[key] = entry
        return entry


async def test_stories_increment_ignores_disabled_caches() -> None:
    resolver = StoriesVersionResolver()
    null_cache = NullCache()
    null_set = AsyncMock()
    disabled_custom = _RecordingCache(
        enabled=False,
        initial_key="ue:stories:generation",
        initial_entry=CacheEntry(etag="seed", payload="0" * 32, stored_at=0.0),
    )

    disabled_l1 = MemoryCache()
    disabled_l2 = MemoryCache()
    await disabled_l1.set("ue:stories:generation", "1" * 32, ttl=300)
    await disabled_l2.set("ue:stories:generation", "2" * 32, ttl=300)
    disabled_tiered = TieredCache(l1=disabled_l1, l2=disabled_l2)
    disabled_tiered.enabled = False

    null_l1 = NullCache()
    null_l2 = NullCache()
    null_l1_set = AsyncMock()
    null_l2_set = AsyncMock()
    tiered_all_null = TieredCache(l1=null_l1, l2=null_l2)

    with (
        captured_log_events(cache_versioning) as events,
        patch.object(null_cache, "set", new=null_set),
        patch.object(null_l1, "set", new=null_l1_set),
        patch.object(null_l2, "set", new=null_l2_set),
    ):
        await resolver.increment(null_cache)
        await resolver.increment(disabled_custom)
        await resolver.increment(disabled_tiered)
        await resolver.increment(tiered_all_null)

    null_set.assert_not_awaited()
    null_l1_set.assert_not_awaited()
    null_l2_set.assert_not_awaited()
    assert disabled_custom.writes == []
    custom_entry = await disabled_custom.get("ue:stories:generation")
    assert custom_entry is not None
    assert custom_entry.payload == "0" * 32
    l1_entry = await disabled_l1.get("ue:stories:generation")
    l2_entry = await disabled_l2.get("ue:stories:generation")
    assert l1_entry is not None
    assert l1_entry.payload == "1" * 32
    assert l2_entry is not None
    assert l2_entry.payload == "2" * 32
    assert events == []


async def test_stories_increment_ignores_unbounded_caches() -> None:
    resolver = StoriesVersionResolver()
    unbounded = _RecordingCache(
        enabled=True,
        initial_key="ue:stories:generation",
        initial_entry=CacheEntry(etag="seed", payload="a" * 32, stored_at=0.0),
    )

    l1_unbounded = _RecordingCache(enabled=True)
    l2_memory = MemoryCache()
    await l2_memory.set("ue:stories:generation", "b" * 32, ttl=300)
    tiered_l1_unbounded = TieredCache(l1=l1_unbounded, l2=l2_memory)

    l1_memory = MemoryCache()
    await l1_memory.set("ue:stories:generation", "c" * 32, ttl=300)
    l2_unbounded = _RecordingCache(enabled=True)
    tiered_l2_unbounded = TieredCache(l1=l1_memory, l2=l2_unbounded)

    with captured_log_events(cache_versioning) as events:
        await resolver.increment(unbounded)
        await resolver.increment(tiered_l1_unbounded)
        await resolver.increment(tiered_l2_unbounded)

    assert unbounded.writes == []
    unbounded_entry = await unbounded.get("ue:stories:generation")
    assert unbounded_entry is not None
    assert unbounded_entry.payload == "a" * 32
    assert l1_unbounded.writes == []
    l2_memory_entry = await l2_memory.get("ue:stories:generation")
    assert l2_memory_entry is not None
    assert l2_memory_entry.payload == "b" * 32
    assert l2_unbounded.writes == []
    l1_memory_entry = await l1_memory.get("ue:stories:generation")
    assert l1_memory_entry is not None
    assert l1_memory_entry.payload == "c" * 32
    assert events == []


async def test_stories_increment_rotates_generation_for_bounded_caches() -> None:
    resolver = StoriesVersionResolver()
    memory = MemoryCache()
    await memory.set("ue:stories:generation", "1" * 32, ttl=300)

    l1_shared = MemoryCache()
    l2_shared = MemoryCache()
    await l1_shared.set("ue:stories:generation", "2" * 32, ttl=300)
    await l2_shared.set("ue:stories:generation", "3" * 32, ttl=300)
    tiered_shared = TieredCache(l1=l1_shared, l2=l2_shared)

    l1_local = MemoryCache()
    await l1_local.set("ue:stories:generation", "4" * 32, ttl=300)
    tiered_local = TieredCache(l1=l1_local, l2=NullCache())

    redis_cache = _redis_cache()
    redis_cache.set = AsyncMock()

    with captured_log_events(cache_versioning) as events:
        await resolver.increment(memory)
        await resolver.increment(tiered_shared)
        await resolver.increment(tiered_local)
        await resolver.increment(redis_cache)

    memory_entry = await memory.get("ue:stories:generation")
    assert memory_entry is not None
    assert isinstance(memory_entry.payload, str)
    assert _is_hex_generation(memory_entry.payload)
    assert memory_entry.payload != "1" * 32
    assert memory_entry.ttl_seconds == 300.0
    assert await resolver.get_version(memory) == memory_entry.payload

    l2_shared_entry = await l2_shared.get("ue:stories:generation")
    assert l2_shared_entry is not None
    assert isinstance(l2_shared_entry.payload, str)
    assert _is_hex_generation(l2_shared_entry.payload)
    assert l2_shared_entry.payload != "3" * 32
    assert l2_shared_entry.ttl_seconds == 300.0
    l1_shared_entry = await l1_shared.get("ue:stories:generation")
    assert l1_shared_entry is not None
    assert l1_shared_entry.payload == "2" * 32

    l1_local_entry = await l1_local.get("ue:stories:generation")
    assert l1_local_entry is not None
    assert isinstance(l1_local_entry.payload, str)
    assert _is_hex_generation(l1_local_entry.payload)
    assert l1_local_entry.payload != "4" * 32
    assert l1_local_entry.ttl_seconds == 300.0

    redis_cache.set.assert_awaited_once()
    call_args = redis_cache.set.await_args
    assert call_args is not None
    assert call_args.args[0] == "ue:stories:generation"
    assert isinstance(call_args.args[1], str)
    assert _is_hex_generation(call_args.args[1])
    assert call_args.args[2:] == ()
    assert call_args.kwargs == {"ttl": 300}
    assert events == []
