"""Generalized cache version management for list endpoints."""

from __future__ import annotations

import hashlib
import json
import re
import time
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from redis.exceptions import RedisError

from app.core.logging import get_logger
from app.deps.cache import (
    BaseCache,
    RedisCache,
    TieredCache,
    get_cache,
    get_cache_client,
    supports_bounded_retention,
)

logger = get_logger(__name__)
_DEFAULT_GET_CACHE_CLIENT = get_cache_client


async def _resolve_redis_client(cache: RedisCache) -> Any:
    """Use the passed RedisCache client unless get_cache_client is patched."""
    if get_cache_client is not _DEFAULT_GET_CACHE_CLIENT:
        return await get_cache_client()
    return await cache.get_client()


def _shared_version_cache(cache: BaseCache) -> BaseCache:
    # A worker-local L1 cannot hold a shared invalidation generation.
    while isinstance(cache, TieredCache):
        cache = cache.l2 if cache.l2.enabled else cache.l1
    return cache


@dataclass(frozen=True, slots=True)
class CacheVersionManager:
    """Invalidate list payloads with Redis counters or unique shared generations."""

    prefix: str

    @property
    def version_key(self) -> str:
        return f"{self.prefix}:version"

    @property
    def generation_key(self) -> str:
        return "cache-generation." + hashlib.sha256(self.prefix.encode()).hexdigest()

    async def get_version(self, cache: BaseCache | None = None) -> str:
        """Retrieve current version from cache or local fallback."""
        if cache is None:
            cache = get_cache()
        cache = _shared_version_cache(cache)
        if not cache.enabled:
            return "0"

        if isinstance(cache, RedisCache):
            try:
                client = await _resolve_redis_client(cache)
                raw = await client.get(self.version_key)
                if raw is None:
                    await client.set(self.version_key, str(time.time_ns()), nx=True)
                    raw = await client.get(self.version_key)
                if raw is not None:
                    try:
                        return str(int(raw))
                    except (TypeError, ValueError):
                        pass
                return uuid4().hex
            except (RedisError, OSError):
                logger.debug("Cache version read failed, returning uncached generation")
            return uuid4().hex
        entry = await cache.get(self.generation_key)
        if entry is not None and isinstance(entry.payload, str) and entry.payload:
            return entry.payload
        # Do not store on a miss: a delayed initial reader could overwrite a
        # newer invalidation. A unique uncached token also prevents resurrection
        # of stale payloads when an LRU/TTL evicts the generation entry.
        return uuid4().hex

    async def prepare_warmup(self, cache: BaseCache) -> None:
        """Initialize a reusable generation before a fresh warmup DB snapshot.

        A delayed miss may rotate a newer generation. The warmup owner must
        discard its earlier read transaction after this call, before querying
        payloads. Ordinary readers must keep using the non-writing get_version.
        """
        cache = _shared_version_cache(cache)
        if not cache.enabled or isinstance(cache, RedisCache):
            return
        entry = await cache.get(self.generation_key)
        if entry is not None and isinstance(entry.payload, str) and entry.payload:
            return
        await self.increment(cache)

    async def increment(self, cache: BaseCache | None = None) -> None:
        """Atomically increment version."""
        if cache is None:
            cache = get_cache()
        cache = _shared_version_cache(cache)
        if not cache.enabled:
            return

        if isinstance(cache, RedisCache):
            try:
                client = await _resolve_redis_client(cache)
                if hasattr(client, "incr"):
                    await client.incr(self.version_key)
                else:
                    # Fallback for mocks
                    raw = await client.get(self.version_key)
                    val = int(raw) if raw is not None else 0
                    await client.set(self.version_key, str(val + 1))
            except (RedisError, OSError):
                logger.warning("Failed to increment cache version")
        else:
            # Unique generations avoid a racy read-modify-write increment on
            # backends without INCR. The last completed write invalidates every
            # earlier payload generation, even for concurrent mutations.
            await cache.set(self.generation_key, uuid4().hex, ttl=0)

    async def reset(self, cache: BaseCache | None = None) -> None:
        """Advance a Redis counter, or rotate an opaque backend generation."""
        if cache is None:
            cache = get_cache()
        cache = _shared_version_cache(cache)
        if not cache.enabled:
            return

        if isinstance(cache, RedisCache):
            try:
                client = await _resolve_redis_client(cache)
                if hasattr(client, "incr"):
                    await client.incr(self.version_key)
                else:
                    raw = await client.get(self.version_key)
                    val = int(raw) if raw is not None else 0
                    await client.set(self.version_key, str(val + 1))
            except (RedisError, OSError):
                logger.warning("Failed to reset cache version")
        else:
            await cache.set(self.generation_key, uuid4().hex, ttl=0)

    def build_cache_key(self, *, locale: str, version: str, **params: Any) -> str:
        """Build a deterministic cache key including version and params."""
        signature = json.dumps(params, sort_keys=True, separators=(",", ":"))
        digest = hashlib.sha256(signature.encode()).hexdigest()
        return f"{self.prefix}:{version}:{locale}:{digest}"


STORIES_GENERATION_KEY = "ue:stories:generation"
STORIES_GENERATION_TTL_SECONDS = 300


class StoriesVersionResolver:
    """Use a shared, finite-lived generation for the stories list."""

    async def cache_allowed(self, cache: BaseCache) -> bool:
        return await supports_bounded_retention(cache, STORIES_GENERATION_TTL_SECONDS)

    async def get_version(self, cache: BaseCache) -> str:
        cache = _shared_version_cache(cache)
        if not cache.enabled:
            return "0"
        entry = await cache.get(STORIES_GENERATION_KEY)
        if (
            entry is not None
            and isinstance(entry.payload, str)
            and re.fullmatch(r"[0-9a-f]{32}", entry.payload)
            and 0 <= time.time() - entry.stored_at < STORIES_GENERATION_TTL_SECONDS
        ):
            return entry.payload

        # The decorator resolves this version before querying the list or
        # taking its snapshot. A delayed initializer may
        # rotate a newer version, but cannot attach an older snapshot to it.
        version = uuid4().hex
        await cache.set(
            STORIES_GENERATION_KEY, version, ttl=STORIES_GENERATION_TTL_SECONDS
        )
        return version

    async def increment(self, cache: BaseCache) -> None:
        if not cache.enabled or not await self.cache_allowed(cache):
            return
        cache = _shared_version_cache(cache)
        if cache.enabled:
            await cache.set(
                STORIES_GENERATION_KEY,
                uuid4().hex,
                ttl=STORIES_GENERATION_TTL_SECONDS,
            )


# Global instances as recommended in audit
events_cache_version = CacheVersionManager(prefix="events:list")
news_cache_version = CacheVersionManager(prefix="news:list")
