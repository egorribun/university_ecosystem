from __future__ import annotations

import secrets
from unittest.mock import AsyncMock, patch

import pytest
from redis.exceptions import RedisError

from app.deps.cache import RedisCache


@pytest.mark.asyncio
async def test_backend_error_logs_do_not_emit_cache_key_or_exception_text() -> None:
    secret_key = secrets.token_urlsafe(32)

    with patch("app.deps.cache.logger") as cache_logger:
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        fake = AsyncMock()
        for operation in ("get", "set", "delete"):
            getattr(fake, operation).side_effect = RedisError(secret_key)
        cache._client = fake
        await cache.get(secret_key)
        await cache.set(secret_key, "payload")
        await cache.invalidate(secret_key)

    calls = [*cache_logger.debug.call_args_list, *cache_logger.warning.call_args_list]
    assert calls
    assert all(secret_key not in repr(call) for call in calls)
    assert all(not call.kwargs.get("exc_info") for call in calls)


@pytest.mark.asyncio
async def test_invalid_payload_logs_redact_cache_key() -> None:
    secret_key = secrets.token_urlsafe(32)

    with patch("app.deps.cache.logger") as cache_logger:
        cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
        fake = AsyncMock()
        fake.get.return_value = "not-json"
        fake.delete.return_value = 1
        cache._client = fake
        await cache.get(secret_key)

    calls = cache_logger.debug.call_args_list
    assert calls
    assert all(secret_key not in repr(call) for call in calls)


@pytest.mark.asyncio
async def test_backend_error_with_lone_surrogate_key_is_handled() -> None:
    cache_key = "tenant-\ud800"
    cache = RedisCache(url="redis://localhost:6379/0", default_ttl=60)
    fake = AsyncMock()
    fake.get.side_effect = RedisError(cache_key)
    cache._client = fake

    with patch("app.deps.cache.logger") as cache_logger:
        assert await cache.get(cache_key) is None

    calls = cache_logger.warning.call_args_list
    assert calls
    assert all(cache_key not in repr(call) for call in calls)
