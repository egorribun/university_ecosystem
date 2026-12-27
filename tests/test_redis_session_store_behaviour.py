"""Behavioural tests for Redis and null session backends and backend selection."""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import fakeredis.aioredis
import pytest

from app.auth import redis_session
from app.auth.redis_session import (
    NullSessionBackend,
    RedisSessionBackend,
    get_session_backend,
)
from app.core.config import settings
from app.deps.cache import NullCache, RedisCache, TieredCache


@pytest.fixture(autouse=True)
def _restore_null_warned() -> Iterator[None]:
    previous = NullSessionBackend._warned
    yield
    NullSessionBackend._warned = previous


@pytest.mark.asyncio
async def test_redis_session_backend_registers_validates_and_revokes_sessions() -> None:
    cache_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    revocation_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    backend = RedisSessionBackend(cache_redis, revocation_redis_client=revocation_redis)
    future = datetime.now(UTC) + timedelta(seconds=300)

    await backend.register_session(
        "user-1", "jti-abc", future, metadata={"device": "laptop"}
    )

    raw = await cache_redis.get("session:jti-abc")
    assert raw is not None
    assert json.loads(raw) == {
        "user_id": "user-1",
        "expires_at": future.isoformat(),
        "device": "laptop",
    }
    ttl = await cache_redis.ttl("session:jti-abc")
    assert 0 < ttl <= 300
    assert await revocation_redis.get("session:jti-abc") is None
    assert await backend.is_session_valid("jti-abc") is True

    await backend.register_session(
        "user-1", "jti-expired", datetime.now(UTC) - timedelta(seconds=10)
    )
    assert await cache_redis.get("session:jti-expired") is None

    await backend.revoke_session("jti-abc", expires_at=future)
    assert await revocation_redis.get("revoked:jti:jti-abc") == "1"
    assert await cache_redis.get("session:jti-abc") is None
    assert await backend.is_session_valid("jti-abc") is False


@pytest.mark.asyncio
async def test_null_session_backend_revoke_forwards_expiration_to_revocation_store(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    revocation_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)

    async def _shared_client(_url: str) -> fakeredis.aioredis.FakeRedis:
        return cache_redis

    async def _revocation_client() -> fakeredis.aioredis.FakeRedis:
        return revocation_redis

    monkeypatch.setattr(
        "app.services.auth.redis_session._get_shared_client", _shared_client
    )
    monkeypatch.setattr(
        "app.services.auth.redis_session.get_revocation_redis_client",
        _revocation_client,
    )
    expires_at = datetime.now(UTC) + timedelta(seconds=300)

    await NullSessionBackend().revoke_session("jti-null", expires_at=expires_at)

    assert await revocation_redis.get("revoked:jti:jti-null") == "1"
    tombstone_ttl = await revocation_redis.ttl("revoked:jti:jti-null")
    assert 0 < tombstone_ttl <= 300


@pytest.mark.asyncio
async def test_get_session_backend_unwraps_tiered_redis_cache_and_separates_stores(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    revocation_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    l2 = RedisCache(url="redis://cache.invalid", default_ttl=60)
    l2._client = cache_redis
    tiered = TieredCache(l1=NullCache(), l2=l2)

    async def _revocation_client() -> fakeredis.aioredis.FakeRedis:
        return revocation_redis

    monkeypatch.setattr(settings, "session_storage_backend", "redis")
    monkeypatch.setattr(redis_session, "get_cache", lambda: tiered)
    monkeypatch.setattr(
        redis_session, "get_revocation_redis_client", _revocation_client
    )

    backend = await get_session_backend()
    assert isinstance(backend, RedisSessionBackend)

    future = datetime.now(UTC) + timedelta(seconds=120)
    await backend.register_session("user-2", "jti-tiered", future)
    assert await cache_redis.get("session:jti-tiered") is not None
    assert await revocation_redis.get("session:jti-tiered") is None

    await backend.revoke_session("jti-tiered", expires_at=future)
    assert await revocation_redis.get("revoked:jti:jti-tiered") == "1"
    assert await cache_redis.get("session:jti-tiered") is None


@pytest.mark.asyncio
async def test_get_session_backend_fails_closed_outside_dev_and_falls_back_in_dev(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "session_storage_backend", "redis")
    monkeypatch.setattr(redis_session, "get_cache", lambda: NullCache())

    monkeypatch.setattr(settings, "environment", "development")
    dev_backend = await get_session_backend()
    assert isinstance(dev_backend, NullSessionBackend)

    monkeypatch.setattr(settings, "environment", "production")
    with pytest.raises(
        RuntimeError,
        match=(
            r"^Session storage backend is 'redis' but Redis cache is unavailable\. "
            r"NullSessionBackend would bypass session revocation — refusing to start\. "
            r"Check REDIS_URL configuration\.$"
        ),
    ):
        await get_session_backend()

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    memory_backend = await get_session_backend()
    assert isinstance(memory_backend, NullSessionBackend)
