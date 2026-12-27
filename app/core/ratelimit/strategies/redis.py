from __future__ import annotations

import asyncio
import math
import secrets
import threading
import time
from typing import Any, cast
from weakref import ReferenceType, WeakKeyDictionary, ref

from redis.exceptions import NoScriptError, RedisError, ResponseError

from app.core.ratelimit.exceptions import RateLimitStorageUnavailable
from app.core.ratelimit.models import RateLimitInfo
from app.core.ratelimit.strategies.base import get_shared_client

# Cache the Lua script SHA1 so subsequent calls use EVALSHA
# instead of sending the full ~500-byte script on every request.
# Invalidated (set to None) on NoScriptError so it's reloaded after Redis restart.
#
# Protect the loop-keyed lock registry
# with a threading lock so concurrent callers on different loops cannot create
# competing locks for the same loop. Values are weak references because a
# contended asyncio.Lock holds its event loop; strong values would keep weak
# keys (and closed loops) alive through that back-reference.
_RATE_LIMIT_SHA: str | None = None
_SHA_LOCKS: WeakKeyDictionary[
    asyncio.AbstractEventLoop, ReferenceType[asyncio.Lock]
] = WeakKeyDictionary()
_SHA_LOCKS_GUARD = threading.Lock()


def _get_sha_lock() -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    with _SHA_LOCKS_GUARD:
        lock_ref = _SHA_LOCKS.get(loop)
        lock = lock_ref() if lock_ref is not None else None
        if lock is None:
            lock = asyncio.Lock()
            _SHA_LOCKS[loop] = ref(lock)
        return lock


async def _load_script_sha(client: Any) -> str:
    """Load the Lua script once and cache its SHA1."""
    global _RATE_LIMIT_SHA
    sha = _RATE_LIMIT_SHA
    if sha is not None:
        return sha
    async with _get_sha_lock():
        sha = _RATE_LIMIT_SHA
        if sha is None:
            sha = str(await cast(Any, client).script_load(_RATE_LIMIT_SCRIPT))
            _RATE_LIMIT_SHA = sha
        return sha


_RATE_LIMIT_SCRIPT = """
local key       = KEYS[1]
local limit     = tonumber(ARGV[1])
local now_ms    = tonumber(ARGV[2])
local window_ms = tonumber(ARGV[3])
local cutoff    = now_ms - window_ms

-- 1. Evict requests that have fallen outside the sliding window.
redis.call("ZREMRANGEBYSCORE", key, "-inf", cutoff)

-- 2. Count requests still inside the window.
local current = redis.call("ZCARD", key)

if current >= limit then
    local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
    local retry_after_ms = 0
    if #oldest >= 2 then
        local oldest_ts = tonumber(oldest[2])
        retry_after_ms = math.max(0, (oldest_ts + window_ms) - now_ms)
    end
    return {0, 0, retry_after_ms}
end

-- A caller that only looks spends no slot.
if ARGV[5] == "peek" then
    return {1, limit - current, 0}
end

-- 3. Record the current request with a unique member (caller-provided CSPRNG nonce)
local member = tostring(now_ms) .. ":" .. ARGV[4]
redis.call("ZADD", key, now_ms, member)

-- 4. TTL cleanup
redis.call("PEXPIRE", key, window_ms)

local remaining = limit - current - 1
return {1, remaining, 0}
"""


class RedisSlidingWindowStrategy:
    """Redis-backed sliding window rate limit strategy."""

    def __init__(self, redis_url: str) -> None:
        self.redis_url = redis_url

    async def check(
        self, key: str, limit: int, window_seconds: int, *, record: bool = True
    ) -> RateLimitInfo:
        if limit <= 0 or window_seconds <= 0:
            return RateLimitInfo(True, max(limit, 0), 0)

        client = await get_shared_client(self.redis_url)
        window_ms = max(int(window_seconds * 1000), 1)
        now_ms = int(time.time() * 1000)
        redis_key = f"rate-limit:{key}"
        member_nonce = secrets.token_hex(8)
        look_only = () if record else ("peek",)

        try:
            try:
                # Prefer EVALSHA (SHA1 lookup, no script transfer) over
                # EVAL (sends full ~500-byte Lua script on every call). Falls back to
                # EVAL on NoScriptError (server restarted / script cache flushed).
                sha = await _load_script_sha(client)
                eval_result = await cast(Any, client).evalsha(
                    sha,
                    1,
                    redis_key,
                    str(limit),
                    str(now_ms),
                    str(window_ms),
                    member_nonce,
                    *look_only,
                )
            except NoScriptError:
                # Invalidate under lock to prevent TOCTOU race with _load_script_sha.
                # `global` required to clear the module-level SHA cache.
                async with _get_sha_lock():
                    global _RATE_LIMIT_SHA
                    _RATE_LIMIT_SHA = None
                eval_result = await cast(Any, client).eval(
                    _RATE_LIMIT_SCRIPT,
                    1,
                    redis_key,
                    str(limit),
                    str(now_ms),
                    str(window_ms),
                    member_nonce,
                    *look_only,
                )
            result = cast(list[Any], eval_result)
        except RedisError as exc:
            # ResponseError: covers Redis Cluster "unknown command" for EVAL/scripting.
            # All other RedisError subtypes (ConnectionError, TimeoutError, etc.) are re-raised.
            if isinstance(exc, ResponseError):
                err_str = str(exc).lower()
                if (
                    "unknown command" not in err_str
                    and "noscript" not in err_str
                    and not err_str.startswith("err")
                ):
                    raise
            else:
                raise
            # The previous fallback used a
            # fixed-window counter (SET NX + INCR), which allows 2× the configured
            # limit at window boundaries — a well-known burst attack vector.
            #
            # Raising RateLimitStorageUnavailable instead lets RateLimitMiddleware
            # (app/core/ratelimit/middleware.py) fail-closed to a MemorySlidingWindow
            # strategy at 50% capacity, which preserves sliding-window semantics and
            # prevents the burst-at-boundary attack.  This is already the correct
            # behaviour for any other Redis outage; Redis Cluster script rejection
            # should be treated the same way.
            raise RateLimitStorageUnavailable(
                "Redis Cluster does not support Lua scripting (EVAL/EVALSHA); "
                "falling back to in-process sliding-window strategy."
            ) from exc

        allowed = bool(result[0])
        remaining = max(0, int(result[1]))
        retry_after_ms = int(result[2])
        retry_after = math.ceil(retry_after_ms / 1000)

        return RateLimitInfo(allowed, remaining, retry_after)
