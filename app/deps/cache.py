from __future__ import annotations

import asyncio
import fnmatch
import hashlib
import inspect
import math
import re
import string
import threading
import time as time_module
from dataclasses import dataclass
from datetime import timedelta
from functools import wraps
from typing import TYPE_CHECKING, Any, Literal, ParamSpec, TypeVar, cast

from app.core.logging import get_logger

try:
    import orjson
except ImportError:
    import json
    from typing import Any

    class OrJsonCompat:
        OPT_SORT_KEYS = 0
        OPT_UTC_Z = 0
        JSONDecodeError = json.JSONDecodeError

        @staticmethod
        def loads(s: str | bytes) -> Any:
            return json.loads(s)

        @staticmethod
        def dumps(v: Any, default: Any = None, option: int | None = None) -> bytes:
            return json.dumps(v, default=default, sort_keys=True).encode("utf-8")

    orjson = OrJsonCompat()  # type: ignore[assignment]
from fastapi.encoders import jsonable_encoder
from nats.errors import (
    ConnectionClosedError,
    ConnectionDrainingError,
    ConnectionReconnectingError,
    NoRespondersError,
    NoServersError,
    OutboundBufferLimitError,
    StaleConnectionError,
)
from nats.errors import Error as NatsError
from nats.js.errors import (
    BucketNotFoundError,
    KeyNotFoundError,
    NoKeysError,
    NoStreamResponseError,
    NotFoundError,
    ServerError,
    ServiceUnavailableError,
)
from redis.asyncio import Redis
from redis.exceptions import RedisError

from app.core.config import settings
from app.core.metrics import record_cache_hit, record_cache_miss, record_redis_command

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable


logger = get_logger(__name__)

StrictInvalidationScope = Literal["shared", "process_only", "disabled"]


class CacheBackendUnavailable(RuntimeError):
    """The configured cache backend cannot currently perform its operation."""


class StrictCacheInvalidationError(CacheBackendUnavailable):
    """A strict cache invalidation did not complete and must be retried."""


_NATS_CACHE_UNAVAILABLE_ERRORS = (
    OSError,
    CacheBackendUnavailable,
    ConnectionClosedError,
    ConnectionDrainingError,
    ConnectionReconnectingError,
    NoRespondersError,
    NoServersError,
    OutboundBufferLimitError,
    StaleConnectionError,
    NoStreamResponseError,
    NotFoundError,
    ServerError,
    ServiceUnavailableError,
)


def _missing_nats_bucket(exc: NotFoundError) -> bool:
    # A cached KV handle reports the deleted stream as JetStream 404/10059.
    return isinstance(exc, BucketNotFoundError) or (
        type(exc) is NotFoundError and exc.code == 404 and exc.err_code == 10059
    )


def _strict_exact_keys(keys: tuple[str, ...]) -> tuple[str, ...]:
    """Reject patterns before deleting any keys, and avoid duplicate operations."""
    if any(not key or any(char in key for char in "*?[]") for key in keys):
        raise ValueError("Strict cache invalidation accepts only exact keys")
    return tuple(dict.fromkeys(keys))


def _cache_key_fingerprint(key: str) -> str:
    """Return a short digest for correlating cache errors without logging keys."""
    return hashlib.sha256(key.encode("utf-8", errors="surrogatepass")).hexdigest()[:16]


def _cache_key_fingerprints(keys: list[str]) -> tuple[str, ...]:
    """Summarize only a bounded prefix of keys for invalidation error logs."""
    return tuple(_cache_key_fingerprint(key) for key in keys[:5])


@dataclass(slots=True)
class CacheEntry:
    etag: str
    payload: Any
    stored_at: float
    ttl_seconds: float = 0.0  # TTL for probabilistic refresh calculation


class BaseCache:
    enabled: bool = False

    async def get(self, key: str) -> CacheEntry | None:
        raise NotImplementedError

    async def set(self, key: str, payload: Any, ttl: int | None = None) -> CacheEntry:
        raise NotImplementedError

    async def invalidate(self, *keys: str) -> None:
        raise NotImplementedError

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        _strict_exact_keys(keys)
        raise StrictCacheInvalidationError("Strict invalidation is unsupported")

    async def close(self) -> None:
        return None


class NullCache(BaseCache):
    enabled = False

    async def get(self, key: str) -> CacheEntry | None:
        return None

    async def set(
        self,
        _key: str,
        payload: Any,
        _ttl: int | None = None,
    ) -> CacheEntry:
        return CacheEntry(
            etag="",
            payload=payload,
            stored_at=time_module.time(),
        )

    async def invalidate(self, *_keys: str) -> None:
        return None

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        _strict_exact_keys(keys)
        if settings.cache_enabled:
            raise StrictCacheInvalidationError(
                "Enabled cache has no configured backend"
            )
        return "disabled"


class MemoryCache(BaseCache):
    enabled = True

    def __init__(
        self,
        default_ttl: int = 0,
        max_size: int = 1000,
        *,
        strict_shared_required: bool = False,
    ) -> None:
        self._default_ttl = max(int(default_ttl or 0), 0)
        self._max_size = max(int(max_size or 1000), 10)
        self._strict_shared_required = strict_shared_required
        from collections import OrderedDict

        self._entries: OrderedDict[str, tuple[CacheEntry, float]] = OrderedDict()

    async def get(self, key: str) -> CacheEntry | None:
        now = time_module.time()
        entry_meta = self._entries.get(key)
        if entry_meta is None:
            return None

        entry, expires_at = entry_meta
        if expires_at and expires_at <= now:
            self._entries.pop(key, None)
            return None

        # Move to end (most recently used)
        self._entries.move_to_end(key)
        return entry

    async def set(self, key: str, payload: Any, ttl: int | None = None) -> CacheEntry:
        normalized_payload, serialized = _normalize_payload(payload)
        etag = hashlib.sha256(serialized).hexdigest()
        stored_at = time_module.time()
        effective_ttl = self._resolve_ttl(ttl)
        expires_at = stored_at + effective_ttl if effective_ttl else 0.0
        entry = CacheEntry(
            etag=etag,
            payload=normalized_payload,
            stored_at=stored_at,
            ttl_seconds=float(effective_ttl),
        )

        self._store_entry(key, entry, expires_at)
        return entry

    def _store_entry(self, key: str, entry: CacheEntry, expires_at: float) -> None:
        if key not in self._entries and len(self._entries) >= self._max_size:
            self._entries.popitem(last=False)
        self._entries[key] = (entry, expires_at)
        self._entries.move_to_end(key)

    def _store_clamped_entry(
        self, key: str, entry: CacheEntry, ttl: int | None
    ) -> None:
        """Store an already-normalized L2 entry in L1 without re-normalizing."""
        l1_ttl = self._resolve_ttl(ttl)
        if self._default_ttl and (not l1_ttl or l1_ttl > self._default_ttl):
            l1_ttl = self._default_ttl
        expires_at = entry.stored_at + l1_ttl if l1_ttl else 0.0
        l1_entry = CacheEntry(
            etag=entry.etag,
            payload=entry.payload,
            stored_at=entry.stored_at,
            ttl_seconds=float(l1_ttl),
        )
        self._store_entry(key, l1_entry, expires_at)

    def _promote(
        self, key: str, entry: CacheEntry, source_expires_at: float | None
    ) -> None:
        """Copy an L2 entry while retaining its absolute expiration bound."""
        normalized_payload, _serialized = _normalize_payload(entry.payload)
        now = time_module.time()
        if source_expires_at is not None and source_expires_at - now < 1:
            return

        expires_at = now + self._default_ttl if self._default_ttl else 0.0
        if source_expires_at is not None:
            expires_at = (
                min(expires_at, source_expires_at) if expires_at else source_expires_at
            )
        promoted = CacheEntry(
            etag=entry.etag,
            payload=normalized_payload,
            stored_at=entry.stored_at,
            ttl_seconds=entry.ttl_seconds,
        )
        self._store_entry(key, promoted, expires_at)

    async def invalidate(self, *keys: str) -> None:
        if not keys:
            return
        for key in keys:
            if "*" in key:
                for stored_key in list(self._entries.keys()):
                    if fnmatch.fnmatch(stored_key, key):
                        self._entries.pop(stored_key, None)
            else:
                self._entries.pop(key, None)

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        exact = _strict_exact_keys(keys)
        await self.invalidate(*exact)
        if self._strict_shared_required:
            raise StrictCacheInvalidationError("Configured shared cache is unavailable")
        return "process_only"

    def _resolve_ttl(self, ttl: int | None) -> int:
        if ttl is None:
            ttl = self._default_ttl
        ttl = int(ttl or 0)
        return ttl if ttl > 0 else 0


class RedisCache(BaseCache):
    enabled = True

    def __init__(self, url: str, default_ttl: int) -> None:
        self._url = url
        self._default_ttl = max(int(default_ttl or 0), 0)
        self._client: Redis[Any] | None = None
        self._client_lock = asyncio.Lock()

    async def _get_client(self) -> Redis[Any]:
        if self._client is not None:
            return self._client
        async with self._client_lock:
            if self._client is None:
                # Use robust connection pooling for Redis
                self._client = Redis.from_url(
                    self._url,
                    encoding="utf-8",
                    decode_responses=True,
                    health_check_interval=30,
                    socket_timeout=5.0,
                    socket_connect_timeout=5.0,
                    retry_on_timeout=True,
                    max_connections=getattr(settings, "redis_pool_size", 20),
                )
        return cast("Redis[Any]", self._client)

    async def get_client(self) -> Redis[Any]:
        """Return the underlying async Redis client for this cache instance."""
        return await self._get_client()

    async def close(self) -> None:
        if self._client is None:
            return
        client, self._client = self._client, None
        start = time_module.perf_counter()
        success = False
        try:
            if hasattr(client, "aclose") and inspect.iscoroutinefunction(client.aclose):
                await client.aclose()
            elif hasattr(client, "close"):
                res = client.close()
                if inspect.isawaitable(res):
                    await res
            success = True
        except (RedisError, OSError, AttributeError):  # RZ-28-01
            logger.debug("Failed to close Redis client", exc_info=True)
        finally:
            record_redis_command(
                "close", time_module.perf_counter() - start, success=success
            )

    async def get(self, key: str) -> CacheEntry | None:
        start = time_module.perf_counter()
        success = False
        try:
            client = await self._get_client()
            raw = await client.get(key)
            if raw is None:
                success = True
                record_cache_miss("redis")
                return None
            parsed = orjson.loads(raw)
            etag = str(parsed.get("etag", ""))
            payload = parsed.get("payload")
            stored_at = float(parsed.get("stored_at") or 0.0)
            ttl_seconds = float(parsed.get("ttl_seconds") or 0.0)
            if not stored_at:
                stored_at = time_module.time()
            if not etag:
                success = True
                record_cache_miss("redis")
                return None
            success = True
            record_cache_hit("redis")
            return CacheEntry(
                etag=etag,
                payload=payload,
                stored_at=stored_at,
                ttl_seconds=ttl_seconds,
            )
        except orjson.JSONDecodeError:
            logger.debug(
                "Invalid cache payload, dropping",
                cache_key_fingerprint=_cache_key_fingerprint(key),
            )
            await self.invalidate(key)
            return None
        except (RedisError, OSError) as exc:  # RZ-28-01
            logger.warning(
                "Redis cache get failed",
                cache_key_fingerprint=_cache_key_fingerprint(key),
                error_type=type(exc).__name__,
            )
            return None
        finally:
            record_redis_command(
                "get", time_module.perf_counter() - start, success=success
            )

    async def set(self, key: str, payload: Any, ttl: int | None = None) -> CacheEntry:
        normalized_payload, serialized = _normalize_payload(payload)
        etag = hashlib.sha256(serialized).hexdigest()
        effective_ttl = self._resolve_ttl(ttl)
        stored_at = time_module.time()
        envelope = orjson.dumps(
            {
                "etag": etag,
                "payload": normalized_payload,
                "stored_at": stored_at,
                "ttl_seconds": float(effective_ttl),
            }
        ).decode("utf-8")
        start = time_module.perf_counter()
        success = False
        try:
            client = await self._get_client()
            if effective_ttl:
                await client.set(key, envelope, ex=effective_ttl)
            else:
                await client.set(key, envelope)
            success = True
        except (RedisError, OSError) as exc:  # RZ-28-01
            logger.warning(
                "Redis cache set failed",
                cache_key_fingerprint=_cache_key_fingerprint(key),
                error_type=type(exc).__name__,
            )
        finally:
            record_redis_command(
                "set", time_module.perf_counter() - start, success=success
            )
        return CacheEntry(
            etag=etag,
            payload=normalized_payload,
            stored_at=stored_at,
            ttl_seconds=float(effective_ttl),
        )

    async def invalidate(self, *keys: str) -> None:
        filtered = [str(key) for key in keys if key]
        if not filtered:
            return
        start = time_module.perf_counter()
        success = False
        try:
            client = await self._get_client()

            # Separate exact keys and patterns
            exact_keys = []
            patterns = []
            for key in filtered:
                if "*" in key:
                    patterns.append(key)
                else:
                    exact_keys.append(key)

            # Delete exact keys
            if exact_keys:
                await client.delete(*exact_keys)

            # Process patterns
            for pattern in patterns:
                cursor = 0
                while True:
                    cursor, matches = await client.scan(
                        cursor, match=pattern, count=100
                    )
                    if matches:
                        await client.delete(*matches)
                    if cursor == 0:
                        break
            success = True
        except (RedisError, OSError) as exc:  # RZ-28-01
            logger.warning(
                "Redis cache invalidate failed",
                cache_key_count=len(filtered),
                cache_key_fingerprints=_cache_key_fingerprints(filtered),
                error_type=type(exc).__name__,
            )
        finally:
            record_redis_command(
                "invalidate",
                time_module.perf_counter() - start,
                success=success,
            )

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        exact = _strict_exact_keys(keys)
        if not exact:
            return "shared"
        try:
            client = await self._get_client()
            for key in exact:
                await client.delete(key)
        except (RedisError, OSError) as exc:
            raise StrictCacheInvalidationError("Redis invalidation failed") from exc
        return "shared"

    def _resolve_ttl(self, ttl: int | None) -> int:
        if ttl is None:
            ttl = self._default_ttl
        ttl = int(ttl or 0)
        return ttl if ttl > 0 else 0


class RedisClusterCache(BaseCache):
    """Redis Cluster cache backend for horizontal scaling."""

    enabled = True

    def __init__(self, url: str, default_ttl: int) -> None:
        self._url = url
        self._default_ttl = max(int(default_ttl or 0), 0)
        self._client: Any = None
        self._client_lock = asyncio.Lock()

    async def _get_client(self) -> Any:
        if self._client is not None:
            return self._client
        async with self._client_lock:
            if self._client is None:
                try:
                    from redis.asyncio.cluster import RedisCluster

                    self._client = RedisCluster.from_url(
                        self._url,
                        decode_responses=True,
                        health_check_interval=30,
                        socket_timeout=5.0,
                        socket_connect_timeout=5.0,
                    )
                except ImportError:
                    logger.warning("redis cluster not available, fallback to single")
                    self._client = Redis.from_url(
                        self._url,
                        decode_responses=True,
                        health_check_interval=30,
                        socket_timeout=5.0,
                        socket_connect_timeout=5.0,
                    )
        return self._client

    async def get_client(self) -> Any:
        """Return the underlying async Redis Cluster client for this cache instance."""
        return await self._get_client()

    async def close(self) -> None:
        if self._client is None:
            return
        client, self._client = self._client, None
        start = time_module.perf_counter()
        success = False
        try:
            if hasattr(client, "aclose"):
                await client.aclose()
            elif hasattr(client, "close"):
                await client.close()
            success = True
        except (RedisError, OSError, AttributeError):  # RZ-28-01
            logger.debug("Failed to close Redis cluster client", exc_info=True)
        finally:
            record_redis_command(
                "close", time_module.perf_counter() - start, success=success
            )

    async def get(self, key: str) -> CacheEntry | None:
        start = time_module.perf_counter()
        success = False
        try:
            client = await self._get_client()
            raw = await client.get(key)
            if raw is None:
                success = True
                record_cache_miss("redis")
                return None
            parsed = orjson.loads(raw)
            success = True
            record_cache_hit("redis")
            return CacheEntry(
                etag=str(parsed.get("etag", "")),
                payload=parsed.get("payload"),
                stored_at=float(parsed.get("stored_at") or time_module.time()),
                ttl_seconds=float(parsed.get("ttl_seconds") or 0.0),
            )
        except orjson.JSONDecodeError:
            logger.debug(
                "Invalid cache payload in cluster",
                cache_key_fingerprint=_cache_key_fingerprint(key),
            )
            return None
        except (RedisError, OSError) as exc:  # RZ-28-01
            logger.warning(
                "Redis cluster get failed",
                cache_key_fingerprint=_cache_key_fingerprint(key),
                error_type=type(exc).__name__,
            )
            return None
        finally:
            record_redis_command(
                "get", time_module.perf_counter() - start, success=success
            )

    async def set(self, key: str, payload: Any, ttl: int | None = None) -> CacheEntry:
        normalized, serialized = _normalize_payload(payload)
        etag = hashlib.sha256(serialized).hexdigest()
        effective_ttl = self._resolve_ttl(ttl)
        stored_at = time_module.time()
        envelope = orjson.dumps(
            {
                "etag": etag,
                "payload": normalized,
                "stored_at": stored_at,
                "ttl_seconds": float(effective_ttl),
            }
        ).decode("utf-8")
        start = time_module.perf_counter()
        success = False
        try:
            client = await self._get_client()
            if effective_ttl:
                await client.set(key, envelope, ex=effective_ttl)
            else:
                await client.set(key, envelope)
            success = True
        except (RedisError, OSError) as exc:  # RZ-28-01
            logger.warning(
                "Redis cluster set failed",
                cache_key_fingerprint=_cache_key_fingerprint(key),
                error_type=type(exc).__name__,
            )
        finally:
            record_redis_command(
                "set", time_module.perf_counter() - start, success=success
            )
        return CacheEntry(
            etag=etag,
            payload=normalized,
            stored_at=stored_at,
            ttl_seconds=float(effective_ttl),
        )

    async def invalidate(self, *keys: str) -> None:
        filtered = [str(k) for k in keys if k]
        if not filtered:
            return
        start = time_module.perf_counter()
        success = False
        try:
            client = await self._get_client()

            # TD-33-10: Separate exact keys and patterns (same as RedisCache).
            exact_keys = []
            patterns = []
            for key in filtered:
                if "*" in key:
                    patterns.append(key)
                else:
                    exact_keys.append(key)

            # BE-CORE-010: Delete exact keys individually to avoid CROSSSLOT on
            # Redis Cluster when keys hash to different slots.
            for key in exact_keys:
                await client.delete(key)

            # BE-CORE-010: Use scan_iter (handles per-node dict cursors on
            # RedisCluster as well as single-node fallback) and delete per-key.
            for pattern in patterns:
                async for matched_key in client.scan_iter(match=pattern, count=100):
                    await client.delete(matched_key)
            success = True
        except (RedisError, OSError) as exc:  # RZ-28-01
            logger.warning(
                "Redis cluster invalidate failed",
                cache_key_count=len(filtered),
                cache_key_fingerprints=_cache_key_fingerprints(filtered),
                error_type=type(exc).__name__,
            )
        finally:
            record_redis_command(
                "invalidate",
                time_module.perf_counter() - start,
                success=success,
            )

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        exact = _strict_exact_keys(keys)
        if not exact:
            return "shared"
        try:
            client = await self._get_client()
            # Exact keys may belong to different Redis Cluster hash slots.
            for key in exact:
                await client.delete(key)
        except (RedisError, OSError) as exc:
            raise StrictCacheInvalidationError(
                "Redis cluster invalidation failed"
            ) from exc
        return "shared"

    def _resolve_ttl(self, ttl: int | None) -> int:
        if ttl is None:
            ttl = self._default_ttl
        ttl = int(ttl or 0)
        return ttl if ttl > 0 else 0


# NATS KV keys must match ``^[-/_=.a-zA-Z0-9]+$``; cache keys such as
# ``v1:chat:<id>`` do not. Every other byte is escaped as ``=XX`` (lowercase
# hex), which keeps the mapping reversible, so glob invalidation can decode
# listed keys back to their cache names before matching.
_KV_SAFE_CHARS = frozenset(string.ascii_letters + string.digits + "-_/.")
_KV_ESCAPED_RE = re.compile(r"^(?:[-_/.a-zA-Z0-9]|=[0-9a-f]{2})*$")


def _encode_kv_key(key: str) -> str:
    return "".join(
        char
        if char in _KV_SAFE_CHARS
        else "".join(f"={byte:02x}" for byte in char.encode())
        for char in key
    )


def _decode_kv_key(stored: str) -> str:
    if not _KV_ESCAPED_RE.fullmatch(stored):
        return stored  # raw name, not one of our encodings
    raw = bytearray()
    index = 0
    while index < len(stored):
        if stored[index] == "=":
            raw.append(int(stored[index + 1 : index + 3], 16))
            index += 3
        else:
            raw.append(ord(stored[index]))
            index += 1
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return stored  # escapes that are not UTF-8: keep the raw name


class NatsKVCache(BaseCache):
    """NATS Key-Value store cache backend."""

    enabled = True

    def __init__(self, bucket: str, default_ttl: int) -> None:
        self._bucket_name = bucket
        self._default_ttl = default_ttl
        self._kv: Any = None
        self._lock = asyncio.Lock()

    async def _get_kv(self) -> Any:
        if self._kv is not None:
            return self._kv
        async with self._lock:
            if self._kv is None:
                from app.core.nats_broker import broker as global_broker

                if not global_broker.is_connected:
                    await global_broker.connect()

                js = global_broker.js
                if js is None:
                    raise CacheBackendUnavailable("NATS JetStream not initialized")
                self._kv = await js.key_value(bucket=self._bucket_name)
        return self._kv

    async def get(self, key: str) -> CacheEntry | None:
        try:
            kv = await self._get_kv()
            entry = await kv.get(_encode_kv_key(key))
            if entry is None:
                return None
            parsed = orjson.loads(entry.value)
            stored_at = float(parsed.get("stored_at") or time_module.time())
            ttl_seconds = float(parsed.get("ttl_seconds") or 0.0)
            if ttl_seconds > 0 and stored_at + ttl_seconds <= time_module.time():
                return None
            return CacheEntry(
                etag=str(parsed.get("etag", "")),
                payload=parsed.get("payload"),
                stored_at=stored_at,
                ttl_seconds=ttl_seconds,
            )
        except Exception as exc:  # RZ-22-01-JUSTIFIED: handler-nak — NATS KV get failures return None (cache miss) (reviewed TD-27-04)
            # nats.js.errors.KeyNotFoundError is common on cache miss if bucket exists
            # but key doesn't.
            logger.debug(
                "NATS KV get failed",
                cache_key_fingerprint=_cache_key_fingerprint(key),
                error_type=type(exc).__name__,
            )
            return None

    async def set(self, key: str, payload: Any, ttl: int | None = None) -> CacheEntry:
        normalized, serialized = _normalize_payload(payload)
        etag = hashlib.sha256(serialized).hexdigest()
        effective_ttl = self._resolve_ttl(ttl)
        stored_at = time_module.time()
        envelope = orjson.dumps(
            {
                "etag": etag,
                "payload": normalized,
                "stored_at": stored_at,
                "ttl_seconds": float(effective_ttl),
            }
        )
        try:
            kv = await self._get_kv()
            await kv.put(_encode_kv_key(key), envelope)
        except (
            _NATS_CACHE_UNAVAILABLE_ERRORS
        ) as exc:  # RZ-22-01: NATS availability failures
            if isinstance(exc, NotFoundError) and not _missing_nats_bucket(exc):
                raise
            logger.warning(
                "NATS KV set failed",
                cache_key_fingerprint=_cache_key_fingerprint(key),
                error_type=type(exc).__name__,
            )
        return CacheEntry(
            etag=etag,
            payload=normalized,
            stored_at=stored_at,
            ttl_seconds=float(effective_ttl),
        )

    async def invalidate(self, *keys: str) -> None:
        filtered = [str(k) for k in keys if k]
        if not filtered:
            return
        try:
            kv = await self._get_kv()
            for key in filtered:
                if "*" in key:
                    # NATS KV lists keys before applying the glob locally.
                    try:
                        keys_to_del = await kv.keys()
                    except NoKeysError:
                        # An empty listing has no matches; process later keys too.
                        continue
                    for k in keys_to_del:
                        if fnmatch.fnmatch(_decode_kv_key(k), key):
                            await kv.delete(k)
                else:
                    await kv.delete(_encode_kv_key(key))
        except (
            _NATS_CACHE_UNAVAILABLE_ERRORS
        ) as exc:  # RZ-22-01: NATS availability failures
            if isinstance(exc, NotFoundError) and not _missing_nats_bucket(exc):
                raise
            logger.warning("NATS KV invalidate failed", error_type=type(exc).__name__)

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        exact = _strict_exact_keys(keys)
        if not exact:
            return "shared"
        try:
            kv = await self._get_kv()
            for key in exact:
                try:
                    await kv.delete(_encode_kv_key(key))
                except KeyNotFoundError:
                    continue
        except (NatsError, OSError, CacheBackendUnavailable) as exc:
            raise StrictCacheInvalidationError("NATS KV invalidation failed") from exc
        return "shared"

    async def close(self) -> None:
        self._kv = None

    def _resolve_ttl(self, ttl: int | None) -> int:
        if ttl is None:
            ttl = self._default_ttl
        return max(int(ttl or 0), 0)


# Cache key versioning for safe invalidation
_cache_key_version: int = 1


def current_cache_key_version() -> int:
    """Capture the exact cache namespace for a durable invalidation event."""
    return _cache_key_version


def versioned_key_at(key: str, version: int) -> str:
    """Reconstruct the namespace recorded by a prior transaction."""
    if (
        isinstance(version, bool)
        or not isinstance(version, int)
        or not 0 < version <= 2**31 - 1
    ):
        raise ValueError("Invalid cache key version")
    return f"v{version}:{key}"


def versioned_key(key: str) -> str:
    """Create a versioned cache key for safe invalidation."""
    return versioned_key_at(key, _cache_key_version)


class TieredCache(BaseCache):
    enabled = True

    def __init__(self, l1: BaseCache, l2: BaseCache) -> None:
        self.l1 = l1
        self.l2 = l2

    async def get(self, key: str) -> CacheEntry | None:
        entry = await self.l1.get(key)
        if entry is not None:
            return entry

        entry = await self.l2.get(key)
        if entry is None:
            return None

        if (
            isinstance(entry.stored_at, bool)
            or not isinstance(entry.stored_at, int | float)
            or isinstance(entry.ttl_seconds, bool)
            or not isinstance(entry.ttl_seconds, int | float)
            or entry.ttl_seconds < 0
        ):
            return None
        try:
            if not math.isfinite(entry.stored_at) or not math.isfinite(
                entry.ttl_seconds
            ):
                return None
            source_expires_at = (
                entry.stored_at + entry.ttl_seconds if entry.ttl_seconds else None
            )
            if source_expires_at is not None and not math.isfinite(source_expires_at):
                return None
        except OverflowError:
            return None

        if source_expires_at is not None:
            remaining = source_expires_at - time_module.time()
            if remaining <= 0:
                return None
            if remaining < 1:
                return entry

        if type(self.l1) is MemoryCache:
            self.l1._promote(key, entry, source_expires_at)
        elif source_expires_at is None:
            # Other backends cannot express an absolute promotion deadline.
            await self.l1.set(key, entry.payload)
        return entry

    async def set(self, key: str, payload: Any, ttl: int | None = None) -> CacheEntry:
        # PERF-011: Normalize once via L2 and clamp L1 expiry to its configured
        # default TTL when L1 is an exact MemoryCache.
        entry = await self.l2.set(key, payload, ttl)
        if type(self.l1) is MemoryCache:
            self.l1._store_clamped_entry(key, entry, ttl)
        else:
            await self.l1.set(key, payload, ttl)
        return entry

    async def invalidate(self, *keys: str) -> None:
        # Invalidate both
        await asyncio.gather(
            self.l1.invalidate(*keys),
            self.l2.invalidate(*keys),
        )

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        exact = _strict_exact_keys(keys)
        results = await asyncio.gather(
            self.l1.invalidate_strict(*exact),
            self.l2.invalidate_strict(*exact),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, BaseException):
                raise result
            if result not in ("shared", "process_only", "disabled"):
                raise StrictCacheInvalidationError(
                    "Unknown tier cache invalidation scope"
                )
        if "shared" in results:
            return "shared"
        return "process_only" if "process_only" in results else "disabled"

    async def close(self) -> None:
        await asyncio.gather(
            self.l1.close(),
            self.l2.close(),
        )


async def supports_bounded_retention(cache: BaseCache, max_age_seconds: int) -> bool:
    """Check that cache storage expires entries within the requested bound."""
    if isinstance(cache, TieredCache):
        return await supports_bounded_retention(
            cache.l1, max_age_seconds
        ) and await supports_bounded_retention(cache.l2, max_age_seconds)
    if isinstance(cache, NatsKVCache):
        # KV put() does not apply its per-entry TTL; the bucket must enforce it.
        try:
            bucket = await cache._get_kv()
            bucket_ttl = (await bucket.status()).ttl
        except (NatsError, OSError, CacheBackendUnavailable):
            return False
        return (
            isinstance(bucket_ttl, int | float)
            and not isinstance(bucket_ttl, bool)
            and 0 < bucket_ttl <= max_age_seconds
        )
    return isinstance(cache, MemoryCache | RedisCache | RedisClusterCache | NullCache)


def bounded_cache_ttl(cache: BaseCache, max_age_seconds: int) -> int:
    """Use the shortest positive configured TTL without exceeding the bound."""
    candidates = [max_age_seconds, settings.cache_default_ttl_seconds]
    if isinstance(cache, TieredCache):
        candidates.append(settings.cache_l1_ttl_seconds)
    return min(value for value in candidates if value > 0)


P = ParamSpec("P")
R = TypeVar("R")


def cached(
    prefix: str | None = None,
    ttl: int | timedelta | None = None,
    _l1_ttl: int | timedelta | None = None,
    key_builder: Callable[..., str] | None = None,
) -> Callable[[Callable[P, Awaitable[R]]], Callable[P, Awaitable[R]]]:
    """
    Decorator to cache function results in the global cache backend.

    Args:
        prefix: Optional prefix for the cache key.
        ttl: Time to live for the cache entry (seconds or timedelta).
        l1_ttl: Optional separate TTL for the L1 (memory) cache.
        key_builder: Optional custom function to build the cache key.

    The default key includes every positional and keyword argument. Positional
    values are stringified, and keyword values are stringified with their names;
    use ``key_builder`` when that representation is unsuitable for the caller's
    data or when calls should intentionally share a key across receiver objects.
    """

    def decorator(func: Callable[P, Awaitable[R]]) -> Callable[P, Awaitable[R]]:
        _prefix = prefix or func.__name__

        @wraps(func)
        async def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
            cache = get_cache()
            if not cache.enabled:
                return await func(*args, **kwargs)

            # Build key
            if key_builder:
                key = key_builder(*args, **kwargs)
            else:
                # Preserve every input in the default key. Dropping a first
                # object argument can alias calls whose results depend on it.
                key_parts = [str(arg) for arg in args]
                key_parts.extend(f"{k}:{v}" for k, v in sorted(kwargs.items()))
                key = ":".join(key_parts)

            full_key = f"{_prefix}:{key}"

            # Try get from cache
            entry = await cache.get(full_key)
            if entry is not None:
                return cast(R, entry.payload)

            # Compute and store
            result = await func(*args, **kwargs)

            # Resolve TTL
            seconds = int(ttl.total_seconds()) if isinstance(ttl, timedelta) else ttl

            # TD-33-09 / PERF-011: If TieredCache and _l1_ttl specified, set L1
            # with separate TTL (skipping L1 altogether when _l1_ttl == 0).
            l1_secs = (
                int(_l1_ttl.total_seconds())
                if isinstance(_l1_ttl, timedelta)
                else _l1_ttl
            )
            if l1_secs is not None and isinstance(cache, TieredCache):
                await cache.l2.set(full_key, result, ttl=seconds)
                if l1_secs > 0:
                    await cache.l1.set(full_key, result, ttl=l1_secs)
            else:
                await cache.set(full_key, result, ttl=seconds)
            return result

        return wrapper

    return decorator


_cache_backend: BaseCache | None = None
_cache_backend_lock = threading.Lock()  # RZ-33-29: DCL per RZ-30-01


def _normalize_payload(payload: Any) -> tuple[Any, bytes]:
    """Normalize payload for caching using orjson for speed."""
    # Use jsonable_encoder to handle Pydantic models, SQLAlchemy models
    jsonable = jsonable_encoder(payload)
    # orjson is 10-15x faster than stdlib json
    serialized = orjson.dumps(
        jsonable,
        option=orjson.OPT_SORT_KEYS | orjson.OPT_UTC_Z,
    )
    normalized = orjson.loads(serialized) if serialized else jsonable
    return normalized, serialized


def cache_payload_etag(payload: Any) -> str:
    """Hash a payload using the same canonical representation as cache entries."""
    _, serialized = _normalize_payload(payload)
    return hashlib.sha256(serialized).hexdigest()


def create_cache_backend() -> BaseCache:
    if not settings.cache_enabled:
        return NullCache()

    backend = getattr(settings, "cache_backend_normalized", None) or getattr(
        settings, "cache_backend", "redis"
    )
    backend = str(backend).strip().lower()
    ttl = int(getattr(settings, "cache_default_ttl_seconds", 0) or 0)

    if backend == "memory":
        return MemoryCache(default_ttl=ttl)

    if backend == "tiered":
        l2_url = (settings.cache_redis_url or "").strip()
        l1 = MemoryCache(
            default_ttl=int(getattr(settings, "cache_l1_ttl_seconds", 60)),
            strict_shared_required=not bool(l2_url),
        )
        if not l2_url:
            return l1
        l2 = RedisCache(url=l2_url, default_ttl=ttl)
        return TieredCache(l1, l2)

    if backend == "redis":
        url = (settings.cache_redis_url or "").strip()
        if not url:
            return NullCache()
        return RedisCache(url=url, default_ttl=ttl)

    if backend == "nats":
        bucket = getattr(settings, "cache_nats_bucket", "ue_cache")
        return NatsKVCache(bucket=bucket, default_ttl=ttl)

    return NullCache()


def get_cache() -> BaseCache:
    global _cache_backend
    if _cache_backend is not None:  # RZ-33-29: fast path — no lock after init
        return _cache_backend
    with _cache_backend_lock:  # RZ-33-29: slow path — double-checked locking
        if _cache_backend is None:
            _cache_backend = create_cache_backend()
        return _cache_backend


def set_cache_backend(cache: BaseCache | None) -> None:
    global _cache_backend
    _cache_backend = cache


async def get_cache_client() -> Redis[Any]:
    """Get the underlying Redis client from the global cache backend.

    Used for features not exposed by BaseCache, like distributed locks. (RZ-1)
    """
    cache = get_cache()
    if hasattr(cache, "_get_client"):
        return cast("Redis[Any]", await cast(Any, cache)._get_client())
    if hasattr(cache, "l2") and hasattr(cast(Any, cache).l2, "_get_client"):
        return cast("Redis[Any]", await cast(Any, cache.l2)._get_client())
    raise RuntimeError(
        f"Cache backend {type(cache)} does not support direct Redis client access."
    )


async def shutdown_cache() -> None:
    global _cache_backend
    with _cache_backend_lock:
        backend = _cache_backend
        _cache_backend = None
    if backend is None:
        return
    # RedisCache, RedisClusterCache, NatsKVCache, TieredCache — TieredCache.close()
    # already closes both l1 and l2.
    if hasattr(backend, "close"):
        await backend.close()
    if (
        not isinstance(backend, TieredCache)
        and hasattr(backend, "l2")
        and hasattr(backend.l2, "close")
    ):
        await backend.l2.close()


def format_etag(etag: str) -> str:
    if not etag:
        return etag
    etag = etag.strip()
    if etag.startswith('"') and etag.endswith('"'):
        return etag
    return f'"{etag}"'


def etag_matches(etag: str, header_value: str | None) -> bool:
    if not etag or not header_value:
        return False
    candidate = etag.strip()
    parts = header_value.split(",")
    for part in parts:
        item = part.strip()
        if not item:
            continue
        if item == "*":
            return True
        if item.startswith("W/"):
            item = item[2:].strip()
        if item.startswith('"') and item.endswith('"'):
            item = item[1:-1]
        if item == candidate:
            return True
    return False


__all__ = [
    "BaseCache",
    "CacheEntry",
    "MemoryCache",
    "NatsKVCache",
    "NullCache",
    "RedisCache",
    "TieredCache",
    "bounded_cache_ttl",
    "cache_payload_etag",
    "cached",
    "create_cache_backend",
    "etag_matches",
    "format_etag",
    "get_cache",
    "set_cache_backend",
    "shutdown_cache",
    "supports_bounded_retention",
]
