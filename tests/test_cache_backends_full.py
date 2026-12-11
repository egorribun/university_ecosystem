"""Comprehensive tests for app/deps/cache.py backends and utilities.

Covers: RedisClusterCache, create_cache_backend() branches, TieredCache
edge cases, decorator key_builder paths, cache utilities, and pattern
invalidation via SCAN.
"""

from __future__ import annotations

import time as time_module
from unittest.mock import AsyncMock, MagicMock, patch

import fakeredis.aioredis
import pytest

from app.deps.cache import (
    MemoryCache,
    NullCache,
    RedisCache,
    RedisClusterCache,
    TieredCache,
    _normalize_payload,
    cached,
    create_cache_backend,
    etag_matches,
    format_etag,
    get_cache,
    get_cache_client,
    set_cache_backend,
    shutdown_cache,
)

# ---------------------------------------------------------------------------
# RedisClusterCache
# ---------------------------------------------------------------------------


class TestRedisClusterCache:
    """Tests for the entirely uncovered RedisClusterCache backend."""

    @pytest.fixture
    def cluster_cache(self) -> RedisClusterCache:
        return RedisClusterCache(url="redis://localhost:6379/0", default_ttl=60)

    @pytest.mark.asyncio
    async def test_init(self, cluster_cache: RedisClusterCache):
        assert cluster_cache.enabled is True
        assert cluster_cache._client is None
        assert cluster_cache._default_ttl == 60

    @pytest.mark.asyncio
    async def test_get_client_fallback_to_single_redis(self, cluster_cache):
        """When redis.asyncio.cluster is not importable, falls back to single Redis."""
        fake_client = fakeredis.aioredis.FakeRedis(decode_responses=True)

        with patch("app.deps.cache.Redis.from_url", return_value=fake_client):
            with patch.dict("sys.modules", {"redis.asyncio.cluster": None}):
                # Force ImportError path
                original_import = (
                    __builtins__.__import__
                    if hasattr(__builtins__, "__import__")
                    else __import__
                )

                def mock_import(name, *args, **kwargs):
                    if name == "redis.asyncio.cluster":
                        raise ImportError("No cluster module")
                    return original_import(name, *args, **kwargs)

                with patch("builtins.__import__", side_effect=mock_import):
                    client = await cluster_cache._get_client()
                    assert client is not None

        await cluster_cache.close()

    @pytest.mark.asyncio
    async def test_get_set_roundtrip(self, cluster_cache):
        """Basic get/set roundtrip with mocked client."""
        fake_client = AsyncMock()
        fake_client.get = AsyncMock(return_value=None)
        fake_client.set = AsyncMock()
        cluster_cache._client = fake_client

        # Set
        entry = await cluster_cache.set("test:key", {"hello": "world"}, ttl=30)
        assert entry.etag
        assert entry.payload == {"hello": "world"}
        fake_client.set.assert_called_once()

        # Get miss
        result = await cluster_cache.get("test:key")
        assert result is None

    @pytest.mark.asyncio
    async def test_get_returns_cached_entry(self, cluster_cache):
        """Get returns valid CacheEntry when data exists."""
        from app.core import json_codec

        stored = json_codec.dumps(
            {
                "etag": "abc123",
                "payload": {"data": "value"},
                "stored_at": time_module.time(),
                "ttl_seconds": 60.0,
            }
        ).decode("utf-8")

        fake_client = AsyncMock()
        fake_client.get = AsyncMock(return_value=stored)
        cluster_cache._client = fake_client

        result = await cluster_cache.get("test:key")
        assert result is not None
        assert result.etag == "abc123"
        assert result.payload == {"data": "value"}

    @pytest.mark.asyncio
    async def test_get_json_decode_error(self, cluster_cache):
        """Invalid JSON returns None."""
        fake_client = AsyncMock()
        fake_client.get = AsyncMock(return_value="not-valid-json{{{")
        cluster_cache._client = fake_client

        result = await cluster_cache.get("bad:key")
        assert result is None

    @pytest.mark.asyncio
    async def test_get_redis_error(self, cluster_cache):
        """RedisError returns None gracefully."""
        from redis.exceptions import RedisError

        fake_client = AsyncMock()
        fake_client.get = AsyncMock(side_effect=RedisError("Connection lost"))
        cluster_cache._client = fake_client

        result = await cluster_cache.get("error:key")
        assert result is None

    @pytest.mark.asyncio
    async def test_set_redis_error(self, cluster_cache):
        """Set handles RedisError gracefully, still returns CacheEntry."""
        from redis.exceptions import RedisError

        fake_client = AsyncMock()
        fake_client.set = AsyncMock(side_effect=RedisError("Write failed"))
        cluster_cache._client = fake_client

        entry = await cluster_cache.set("fail:key", {"data": 1})
        assert entry is not None
        assert entry.payload == {"data": 1}

    @pytest.mark.asyncio
    async def test_set_without_ttl(self, cluster_cache):
        fake_client = AsyncMock()
        fake_client.set = AsyncMock()
        cluster_cache._client = fake_client
        cluster_cache._default_ttl = 0

        await cluster_cache.set("no-ttl", {"x": 1}, ttl=0)
        # Should call set without ex parameter
        call_kwargs = fake_client.set.call_args
        assert "ex" not in (call_kwargs.kwargs if call_kwargs.kwargs else {})

    @pytest.mark.asyncio
    async def test_invalidate_exact_keys(self, cluster_cache):
        """BE-CORE-010: Invalidate deletes exact keys per-key to avoid CROSSSLOT."""
        fake_client = AsyncMock()
        fake_client.delete = AsyncMock()
        cluster_cache._client = fake_client

        await cluster_cache.invalidate("key1", "key2")
        assert [c.args for c in fake_client.delete.await_args_list] == [
            ("key1",),
            ("key2",),
        ]

    @pytest.mark.asyncio
    async def test_invalidate_patterns_via_scan_iter_per_key(self, cluster_cache):
        """BE-CORE-010: Cluster pattern invalidation uses scan_iter and deletes per-key."""

        async def _fake_scan_iter(*, match: str, count: int):
            assert match == "key:*"
            assert count == 100
            for matched in ("key:a", "key:b"):
                yield matched

        fake_client = AsyncMock()
        fake_client.delete = AsyncMock()
        fake_client.scan_iter = MagicMock(side_effect=_fake_scan_iter)
        cluster_cache._client = fake_client

        await cluster_cache.invalidate("key:*", "exact:key")
        assert [c.args for c in fake_client.delete.await_args_list] == [
            ("exact:key",),
            ("key:a",),
            ("key:b",),
        ]

    @pytest.mark.asyncio
    async def test_get_miss_records_redis_command_success(self, cluster_cache):
        """PERF-011: Cluster cache miss must not count as a Redis command error."""
        fake_client = AsyncMock()
        fake_client.get = AsyncMock(return_value=None)
        cluster_cache._client = fake_client

        with patch("app.deps.cache.record_redis_command") as record_command:
            result = await cluster_cache.get("absent:key")

        assert result is None
        record_command.assert_called_once()
        assert record_command.call_args.args[0] == "get"
        assert record_command.call_args.kwargs["success"] is True

    @pytest.mark.asyncio
    async def test_invalidate_empty(self, cluster_cache):
        """Empty invalidation is a noop."""
        with patch.object(cluster_cache, "_get_client") as get_client:
            await cluster_cache.invalidate()

        get_client.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_invalidate_redis_error(self, cluster_cache):
        """RedisError in invalidation is handled gracefully."""
        from redis.exceptions import RedisError

        fake_client = AsyncMock()
        fake_client.delete = AsyncMock(side_effect=RedisError("fail"))
        cluster_cache._client = fake_client

        with (
            patch("app.deps.cache.logger.warning") as warning,
            patch("app.deps.cache.record_redis_command") as record_command,
        ):
            await cluster_cache.invalidate("key1")

        fake_client.delete.assert_awaited_once_with("key1")
        warning.assert_called_once()
        assert warning.call_args.args == ("Redis cluster invalidate failed",)
        assert warning.call_args.kwargs["error_type"] == "RedisError"
        record_command.assert_called_once()
        assert record_command.call_args.args[0] == "invalidate"
        assert record_command.call_args.kwargs["success"] is False

    @pytest.mark.asyncio
    async def test_close(self, cluster_cache):
        """Close disposes client."""
        fake_client = AsyncMock()
        fake_client.aclose = AsyncMock()
        cluster_cache._client = fake_client

        await cluster_cache.close()
        assert cluster_cache._client is None
        fake_client.aclose.assert_called_once()

    @pytest.mark.asyncio
    async def test_close_no_client(self, cluster_cache):
        """Close with no client is a noop."""
        with patch.object(cluster_cache, "_get_client") as get_client:
            await cluster_cache.close()

        assert cluster_cache._client is None
        get_client.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_close_error(self, cluster_cache):
        """Close handles errors gracefully."""
        fake_client = AsyncMock()
        fake_client.aclose = AsyncMock(side_effect=OSError("socket closed"))
        cluster_cache._client = fake_client

        await cluster_cache.close()  # Should not raise
        assert cluster_cache._client is None

    def test_resolve_ttl(self, cluster_cache):
        assert cluster_cache._resolve_ttl(None) == 60  # default
        assert cluster_cache._resolve_ttl(120) == 120
        assert cluster_cache._resolve_ttl(0) == 0
        assert cluster_cache._resolve_ttl(-5) == 0


# ---------------------------------------------------------------------------
# create_cache_backend() configuration branches
# ---------------------------------------------------------------------------


class TestCreateCacheBackend:
    def test_disabled_returns_null(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "cache_enabled", False)
        backend = create_cache_backend()
        assert isinstance(backend, NullCache)

    def test_memory_backend(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "cache_enabled", True)
        monkeypatch.setattr(settings, "cache_backend", "memory")
        if hasattr(settings, "cache_backend_normalized"):
            monkeypatch.setattr(settings, "cache_backend_normalized", None)
        monkeypatch.setattr(settings, "cache_default_ttl_seconds", 300)
        backend = create_cache_backend()
        assert isinstance(backend, MemoryCache)

    def test_redis_backend(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "cache_enabled", True)
        monkeypatch.setattr(settings, "cache_backend", "redis")
        if hasattr(settings, "cache_backend_normalized"):
            monkeypatch.setattr(settings, "cache_backend_normalized", None)
        monkeypatch.setattr(settings, "cache_redis_url", "redis://localhost:6379/0")
        monkeypatch.setattr(settings, "cache_default_ttl_seconds", 60)
        backend = create_cache_backend()
        assert isinstance(backend, RedisCache)

    def test_redis_backend_no_url(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "cache_enabled", True)
        monkeypatch.setattr(settings, "cache_backend", "redis")
        if hasattr(settings, "cache_backend_normalized"):
            monkeypatch.setattr(settings, "cache_backend_normalized", None)
        monkeypatch.setattr(settings, "cache_redis_url", "")
        backend = create_cache_backend()
        assert isinstance(backend, NullCache)

    def test_tiered_backend(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "cache_enabled", True)
        monkeypatch.setattr(settings, "cache_backend", "tiered")
        if hasattr(settings, "cache_backend_normalized"):
            monkeypatch.setattr(settings, "cache_backend_normalized", None)
        monkeypatch.setattr(settings, "cache_redis_url", "redis://localhost:6379/0")
        monkeypatch.setattr(settings, "cache_default_ttl_seconds", 60)
        monkeypatch.setattr(settings, "cache_l1_ttl_seconds", 30)
        backend = create_cache_backend()
        assert isinstance(backend, TieredCache)

    def test_tiered_backend_no_l2_url(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "cache_enabled", True)
        monkeypatch.setattr(settings, "cache_backend", "tiered")
        if hasattr(settings, "cache_backend_normalized"):
            monkeypatch.setattr(settings, "cache_backend_normalized", None)
        monkeypatch.setattr(settings, "cache_redis_url", "")
        backend = create_cache_backend()
        # Falls back to L1 only (MemoryCache)
        assert isinstance(backend, MemoryCache)

    def test_unknown_backend(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "cache_enabled", True)
        monkeypatch.setattr(settings, "cache_backend", "unknown_backend")
        if hasattr(settings, "cache_backend_normalized"):
            monkeypatch.setattr(settings, "cache_backend_normalized", None)
        backend = create_cache_backend()
        assert isinstance(backend, NullCache)


# ---------------------------------------------------------------------------
# TieredCache edge cases
# ---------------------------------------------------------------------------


class TestTieredCacheEdgeCases:
    @pytest.mark.asyncio
    async def test_both_miss(self):
        """Both L1 and L2 miss returns None."""
        l1 = NullCache()
        l2 = NullCache()
        tiered = TieredCache(l1, l2)

        result = await tiered.get("nonexistent")
        assert result is None

    @pytest.mark.asyncio
    async def test_l2_hit_backfills_l1(self):
        """L2 hit backfills L1."""
        l1 = MemoryCache(default_ttl=60)
        l2 = MemoryCache(default_ttl=60)
        tiered = TieredCache(l1, l2)

        # Set only in L2
        await l2.set("key", {"value": 42})

        # Get via tiered — should backfill L1
        result = await tiered.get("key")
        assert result is not None
        assert result.payload == {"value": 42}

        # Verify L1 now has the entry
        l1_entry = await l1.get("key")
        assert l1_entry is not None

    @pytest.mark.asyncio
    async def test_invalidate_both_layers(self):
        l1 = MemoryCache(default_ttl=60)
        l2 = MemoryCache(default_ttl=60)
        tiered = TieredCache(l1, l2)

        await tiered.set("key", "val")
        await tiered.invalidate("key")

        assert await l1.get("key") is None
        assert await l2.get("key") is None

    @pytest.mark.asyncio
    async def test_close_both_layers(self):
        l1 = MemoryCache()
        l2 = MemoryCache()
        tiered = TieredCache(l1, l2)

        with (
            patch.object(l1, "close") as close_l1,
            patch.object(l2, "close") as close_l2,
        ):
            await tiered.close()

        close_l1.assert_awaited_once_with()
        close_l2.assert_awaited_once_with()

    @pytest.mark.asyncio
    async def test_tiered_set_clamps_l1_ttl_and_normalizes_once(self):
        """PERF-011: TieredCache.set clamps L1 TTL and avoids double normalization."""
        from app.deps import cache as cache_mod

        l1 = MemoryCache(default_ttl=60)
        l2 = MemoryCache(default_ttl=300)
        tiered = TieredCache(l1, l2)

        with patch.object(
            cache_mod,
            "_normalize_payload",
            wraps=cache_mod._normalize_payload,
        ) as norm_spy:
            entry = await tiered.set("item:1", {"v": 1}, ttl=300)

        assert entry.ttl_seconds == 300.0
        assert norm_spy.call_count == 1
        l1_entry = await l1.get("item:1")
        assert l1_entry is not None
        assert l1_entry.ttl_seconds == 60.0

        # Also cover custom non-MemoryCache L1 branch and short TTL <= l1._default_ttl
        await tiered.set("item:short", {"v": 2}, ttl=15)
        short_l1 = await l1.get("item:short")
        assert short_l1 is not None
        assert short_l1.ttl_seconds == 15.0

        custom_l1 = AsyncMock()
        custom_tiered = TieredCache(custom_l1, l2)
        await custom_tiered.set("item:custom", {"v": 3}, ttl=45)
        custom_l1.set.assert_awaited_once_with("item:custom", {"v": 3}, 45)

    @pytest.mark.asyncio
    async def test_cached_decorator_l1_ttl_zero_skips_l1(self):
        """PERF-011: @cached(..., _l1_ttl=0) writes to L2 only and skips L1."""
        l1 = MemoryCache(default_ttl=60)
        l2 = MemoryCache(default_ttl=300)
        tiered = TieredCache(l1, l2)
        set_cache_backend(tiered)
        try:

            @cached(prefix="skip-l1", ttl=300, _l1_ttl=0)
            async def compute(x: int) -> dict[str, int]:
                return {"x": x}

            assert await compute(9) == {"x": 9}
            assert await l1.get("skip-l1:9") is None
            l2_entry = await l2.get("skip-l1:9")
            assert l2_entry is not None
            assert l2_entry.payload == {"x": 9}
        finally:
            set_cache_backend(None)


# ---------------------------------------------------------------------------
# RedisCache — pattern invalidation via SCAN
# ---------------------------------------------------------------------------


class TestRedisCachePatternInvalidation:
    @pytest.mark.asyncio
    async def test_pattern_invalidation_via_scan(self):
        """Pattern keys use SCAN to find and delete matching keys."""
        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        cache._client = fake_redis

        # Set up test data
        await fake_redis.set("prefix:key1", "v1")
        await fake_redis.set("prefix:key2", "v2")
        await fake_redis.set("other:key3", "v3")

        await cache.invalidate("prefix:*")

        assert await fake_redis.get("prefix:key1") is None
        assert await fake_redis.get("prefix:key2") is None
        assert await fake_redis.get("other:key3") == "v3"

        await cache.close()

    @pytest.mark.asyncio
    async def test_empty_invalidation(self):
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        cache._client = fake_redis
        await fake_redis.set("retained:key", "value")

        with patch.object(cache, "_get_client") as get_client:
            await cache.invalidate()

        get_client.assert_not_awaited()
        assert await fake_redis.get("retained:key") == "value"
        await cache.close()

    @pytest.mark.asyncio
    async def test_mixed_exact_and_pattern(self):
        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        cache._client = fake_redis

        await fake_redis.set("exact:key", "v1")
        await fake_redis.set("pattern:a", "v2")
        await fake_redis.set("pattern:b", "v3")

        await cache.invalidate("exact:key", "pattern:*")

        assert await fake_redis.get("exact:key") is None
        assert await fake_redis.get("pattern:a") is None
        assert await fake_redis.get("pattern:b") is None

        await cache.close()


# ---------------------------------------------------------------------------
# RedisCache — close edge cases
# ---------------------------------------------------------------------------


class TestRedisCacheClose:
    @pytest.mark.asyncio
    async def test_close_with_aclose(self):
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        fake = AsyncMock()
        fake.aclose = AsyncMock()
        cache._client = fake

        await cache.close()
        assert cache._client is None
        fake.aclose.assert_called_once()

    @pytest.mark.asyncio
    async def test_close_with_sync_close(self):
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        fake = MagicMock()
        del fake.aclose  # Remove aclose to trigger close() path
        fake.close = MagicMock(return_value=None)
        cache._client = fake

        await cache.close()
        assert cache._client is None

    @pytest.mark.asyncio
    async def test_close_no_client(self):
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        with patch.object(cache, "_get_client") as get_client:
            await cache.close()

        assert cache._client is None
        get_client.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_close_with_error(self):
        from redis.exceptions import RedisError

        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        fake = AsyncMock()
        fake.aclose = AsyncMock(side_effect=RedisError("fail"))
        cache._client = fake

        await cache.close()  # Should not raise
        assert cache._client is None


# ---------------------------------------------------------------------------
# RedisCache — get/set error paths
# ---------------------------------------------------------------------------


class TestRedisCacheErrors:
    @pytest.mark.asyncio
    async def test_get_json_decode_error(self):
        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        cache._client = fake_redis

        await fake_redis.set("bad:json", "not{valid{json")
        result = await cache.get("bad:json")
        assert result is None

        # Key should be invalidated
        assert await fake_redis.get("bad:json") is None
        await cache.close()

    @pytest.mark.asyncio
    async def test_get_miss_records_redis_command_success(self):
        """PERF-011: RedisCache miss must not increment redis_command_errors_total."""
        fake = AsyncMock()
        fake.get = AsyncMock(return_value=None)
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        cache._client = fake

        with patch("app.deps.cache.record_redis_command") as record_command:
            result = await cache.get("missing:key")

        assert result is None
        record_command.assert_called_once()
        assert record_command.call_args.args[0] == "get"
        assert record_command.call_args.kwargs["success"] is True

    @pytest.mark.asyncio
    async def test_get_redis_error(self):
        from redis.exceptions import RedisError

        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        fake = AsyncMock()
        fake.get = AsyncMock(side_effect=RedisError("connection lost"))
        cache._client = fake

        result = await cache.get("err:key")
        assert result is None

    @pytest.mark.asyncio
    async def test_set_redis_error(self):
        from redis.exceptions import RedisError

        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        fake = AsyncMock()
        fake.set = AsyncMock(side_effect=RedisError("write failed"))
        cache._client = fake

        entry = await cache.set("err:key", {"data": 1})
        # Still returns a CacheEntry even on error
        assert entry is not None
        assert entry.payload == {"data": 1}

    @pytest.mark.asyncio
    async def test_set_without_ttl(self):
        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=0)
        cache._client = fake_redis

        entry = await cache.set("no-ttl", {"x": 1}, ttl=0)
        assert entry.payload == {"x": 1}
        await cache.close()

    @pytest.mark.asyncio
    async def test_get_missing_stored_at(self):
        """When stored_at is missing or 0, falls back to current time."""
        from app.core import json_codec

        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        cache._client = fake_redis

        envelope = json_codec.dumps(
            {
                "etag": "test-etag",
                "payload": {"data": 1},
                "stored_at": 0,
                "ttl_seconds": 60.0,
            }
        ).decode("utf-8")
        await fake_redis.set("missing-ts", envelope)

        result = await cache.get("missing-ts")
        assert result is not None
        assert result.stored_at > 0  # Should be current time
        await cache.close()


# ---------------------------------------------------------------------------
# Decorators — key_builder and edge cases
# ---------------------------------------------------------------------------


class TestCachedDecorator:
    @pytest.mark.asyncio
    async def test_with_custom_key_builder(self):
        """Custom key_builder is used instead of default."""
        mem = MemoryCache(default_ttl=60)
        set_cache_backend(mem)

        call_count = 0

        @cached(prefix="test", key_builder=lambda x: f"custom:{x}")
        async def my_func(x: int) -> int:
            nonlocal call_count
            call_count += 1
            return x * 2

        result1 = await my_func(5)
        assert result1 == 10
        assert call_count == 1

        result2 = await my_func(5)
        assert result2 == 10
        assert call_count == 1  # Cached

        set_cache_backend(None)

    @pytest.mark.asyncio
    async def test_cache_disabled(self):
        """When cache is disabled, always calls the function."""
        set_cache_backend(NullCache())

        call_count = 0

        @cached(prefix="test")
        async def my_func(x: int) -> int:
            nonlocal call_count
            call_count += 1
            return x * 2

        await my_func(5)
        await my_func(5)
        assert call_count == 2  # No caching

        set_cache_backend(None)

    @pytest.mark.asyncio
    async def test_cache_hit_returns_payload(self):
        mem = MemoryCache(default_ttl=60)
        set_cache_backend(mem)

        @cached(prefix="hit")
        async def my_func(a: str) -> str:
            return f"computed:{a}"

        r1 = await my_func("x")
        assert r1 == "computed:x"

        r2 = await my_func("x")
        assert r2 == "computed:x"

        set_cache_backend(None)


# ---------------------------------------------------------------------------
# Utility functions
# ---------------------------------------------------------------------------


class TestCacheUtilities:
    def test_format_etag_empty(self):
        assert format_etag("") == ""

    def test_format_etag_already_quoted(self):
        assert format_etag('"abc"') == '"abc"'

    def test_format_etag_unquoted(self):
        assert format_etag("abc") == '"abc"'

    def test_etag_matches_wildcard(self):
        assert etag_matches("abc", "*") is True

    def test_etag_matches_weak(self):
        assert etag_matches("abc", 'W/"abc"') is True

    def test_etag_matches_strong(self):
        assert etag_matches("abc", '"abc"') is True

    def test_etag_matches_no_match(self):
        assert etag_matches("abc", '"def"') is False

    def test_etag_matches_empty(self):
        assert etag_matches("", '"abc"') is False
        assert etag_matches("abc", None) is False
        assert etag_matches("abc", "") is False

    def test_etag_matches_multiple(self):
        assert etag_matches("abc", '"def", "abc", "ghi"') is True

    def test_etag_matches_empty_parts(self):
        assert etag_matches("abc", '"abc", , ') is True

    def test_normalize_payload(self):
        normalized, serialized = _normalize_payload({"key": "value"})
        assert normalized == {"key": "value"}
        assert isinstance(serialized, bytes)

    @pytest.mark.asyncio
    async def test_get_cache_client_redis(self):
        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        cache._client = fake_redis
        set_cache_backend(cache)

        client = await get_cache_client()
        assert client is fake_redis

        set_cache_backend(None)
        await cache.close()

    @pytest.mark.asyncio
    async def test_get_cache_client_tiered(self):
        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        l2 = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        l2._client = fake_redis
        tiered = TieredCache(MemoryCache(), l2)
        set_cache_backend(tiered)

        client = await get_cache_client()
        assert client is fake_redis

        set_cache_backend(None)
        await l2.close()

    @pytest.mark.asyncio
    async def test_get_cache_client_unsupported(self):
        set_cache_backend(NullCache())

        with pytest.raises(RuntimeError, match="does not support"):
            await get_cache_client()

        set_cache_backend(None)

    @pytest.mark.asyncio
    async def test_shutdown_cache(self):
        fake_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        cache._client = fake_redis
        set_cache_backend(cache)

        await shutdown_cache()
        # Backend should be cleared
        from app.deps.cache import _cache_backend

        assert _cache_backend is None

    def test_get_cache_lazy_init(self, monkeypatch):
        """get_cache() creates backend lazily."""
        from app.core.config import settings
        from app.deps import cache as cache_mod

        cache_mod._cache_backend = None
        monkeypatch.setattr(settings, "cache_enabled", False)
        backend = get_cache()
        assert isinstance(backend, NullCache)
        cache_mod._cache_backend = None
