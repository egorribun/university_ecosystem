"""Unit tests for the auth-layer Redis session backend (app/auth/redis_session.py).

NOTE: this is ``app.auth.redis_session.RedisSessionBackend`` — distinct from the
already-tested ``app.services.auth.redis_session.RedisSessionService`` (test_redis_sessions.py).

Hermetic via fakeredis. ``revoke_session`` first tries a Lua ``eval`` (which fakeredis
does not support), so the ordered tombstone-first fallback branch is driven by a thin
wrapper whose ``.eval`` raises ResponseError while delegating Redis operations to a
real FakeRedis.
The Lua happy-path is intentionally not unit-tested (no Lua under fakeredis).
"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from fakeredis.aioredis import FakeRedis
from redis.exceptions import ResponseError

from app.auth import redis_session as rs
from app.core.ratelimit.strategies.base import set_rate_limit_client_factory
from app.services.auth import redis_session as service_rs


class _EvalFailRedis:
    """Delegates to a real FakeRedis but forces the Lua ``eval`` to fail, so
    ``revoke_session`` takes the pipeline fallback."""

    def __init__(self, inner: FakeRedis, *, publish_error: bool = False) -> None:
        self._inner = inner
        self._publish_error = publish_error

    async def eval(self, *_a, **_k):
        raise ResponseError("Lua scripting unavailable")

    async def ttl(self, key):
        return await self._inner.ttl(key)

    def pipeline(self, transaction: bool = True):
        return self._inner.pipeline(transaction=transaction)

    async def delete(self, *keys):
        return await self._inner.delete(*keys)

    async def set(self, *a, **k):
        return await self._inner.set(*a, **k)

    async def get(self, key):
        return await self._inner.get(key)

    async def publish(self, channel, message):
        if self._publish_error:
            raise ConnectionError("pub/sub unavailable")
        return await self._inner.publish(channel, message)


# --------------------------------------------------------------------------- #
# register_session / is_session_valid
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_register_session_sets_key_with_positive_ttl():
    fake = FakeRedis(decode_responses=True)
    backend = rs.RedisSessionBackend(fake)
    jti = "jti-register"
    expires = datetime.now(UTC) + timedelta(seconds=120)

    await backend.register_session("user-1", jti, expires, metadata={"ip": "10.0.0.1"})

    raw = await fake.get(f"session:{jti}")
    assert raw is not None
    payload = json.loads(raw)
    assert payload["user_id"] == "user-1"
    assert payload["ip"] == "10.0.0.1"
    assert await fake.ttl(f"session:{jti}") > 0


@pytest.mark.asyncio
async def test_register_session_skips_when_already_expired():
    fake = FakeRedis(decode_responses=True)
    backend = rs.RedisSessionBackend(fake)
    jti = "jti-expired"
    expires = datetime.now(UTC) - timedelta(seconds=5)  # ttl <= 0 → early return

    await backend.register_session("user-1", jti, expires)
    assert await fake.get(f"session:{jti}") is None


@pytest.mark.asyncio
async def test_is_session_valid_reflects_key_presence():
    fake = FakeRedis(decode_responses=True)
    backend = rs.RedisSessionBackend(fake)

    assert await backend.is_session_valid("absent") is False
    await fake.set("session:present", "1")
    assert await backend.is_session_valid("present") is True


# --------------------------------------------------------------------------- #
# revoke_session — ordered fallback branches
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_revoke_session_pipeline_writes_tombstone_when_ttl_positive():
    inner = FakeRedis(decode_responses=True)
    jti = "jti-revoke"
    await inner.set(f"session:{jti}", "v", ex=100)  # ttl > 0
    backend = rs.RedisSessionBackend(_EvalFailRedis(inner))

    await backend.revoke_session(jti)

    assert await inner.get(f"session:{jti}") is None  # session deleted
    assert await inner.get(f"revoked:jti:{jti}") == "1"  # tombstone set


@pytest.mark.asyncio
async def test_revoke_session_writes_tombstone_when_session_key_is_missing():
    inner = FakeRedis(decode_responses=True)
    jti = "jti-revoke-no-ttl"  # key absent → ttl == -2
    backend = rs.RedisSessionBackend(_EvalFailRedis(inner))

    expires_at = datetime.now(UTC) + timedelta(minutes=5)
    await backend.revoke_session(jti, expires_at=expires_at)

    assert await inner.get(f"revoked:jti:{jti}") == "1"
    assert 295 <= await inner.ttl(f"revoked:jti:{jti}") <= 300


@pytest.mark.asyncio
async def test_revoke_session_writes_security_state_to_dedicated_client():
    cache = FakeRedis(decode_responses=True)
    revocation = FakeRedis(decode_responses=True)
    jti = "jti-dedicated"
    await cache.set(f"session:{jti}", "v", ex=100)
    backend = rs.RedisSessionBackend(
        _EvalFailRedis(cache),
        revocation_redis_client=revocation,
    )

    await backend.revoke_session(
        jti, expires_at=datetime.now(UTC) + timedelta(minutes=5)
    )

    assert await cache.get(f"session:{jti}") is None
    assert await cache.get(f"revoked:jti:{jti}") is None
    assert await revocation.get(f"revoked:jti:{jti}") == "1"


@pytest.mark.asyncio
async def test_revoke_session_swallows_publish_failure():
    inner = FakeRedis(decode_responses=True)
    jti = "jti-publish-fail"
    await inner.set(f"session:{jti}", "v", ex=50)
    backend = rs.RedisSessionBackend(_EvalFailRedis(inner, publish_error=True))

    # publish raises ConnectionError → logged + swallowed, no propagation.
    await backend.revoke_session(jti)
    assert await inner.get(f"session:{jti}") is None


# --------------------------------------------------------------------------- #
# get_session_backend factory
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_get_session_backend_returns_redis_backend_when_available(monkeypatch):
    fake_client = FakeRedis(decode_responses=True)
    cache = MagicMock(spec=rs.RedisCache)
    cache._get_client = AsyncMock(return_value=fake_client)
    monkeypatch.setattr(rs, "get_cache", lambda: cache)
    monkeypatch.setattr(rs.settings, "session_storage_backend", "redis")

    backend = await rs.get_session_backend()
    assert isinstance(backend, rs.RedisSessionBackend)


@pytest.mark.asyncio
async def test_get_session_backend_unwraps_tiered_cache_l2_in_production(monkeypatch):
    """TieredCache(l1=MemoryCache, l2=RedisCache) must unwrap l2."""
    from app.deps.cache import MemoryCache, TieredCache

    fake_client = FakeRedis(decode_responses=True)
    fake_revocation = FakeRedis(decode_responses=True)
    l2 = rs.RedisCache(url="redis://localhost:6379/0", default_ttl=60)
    l2._get_client = AsyncMock(return_value=fake_client)
    tiered = TieredCache(l1=MemoryCache(default_ttl=60), l2=l2)

    monkeypatch.setattr(rs, "get_cache", lambda: tiered)
    monkeypatch.setattr(
        rs, "get_revocation_redis_client", AsyncMock(return_value=fake_revocation)
    )
    monkeypatch.setattr(rs.settings, "session_storage_backend", "redis")
    monkeypatch.setattr(rs.settings, "environment", "production")

    backend = await rs.get_session_backend()
    assert isinstance(backend, rs.RedisSessionBackend)
    assert backend._redis is fake_client
    assert backend._revocation_redis is fake_revocation


@pytest.mark.asyncio
async def test_get_session_backend_non_redis_backend_returns_null(monkeypatch):
    monkeypatch.setattr(rs.settings, "session_storage_backend", "memory")

    backend = await rs.get_session_backend()
    # Cache-free backend still checks the durable revocation store.
    assert await backend.is_session_valid("a") is True  # first call warns
    assert await backend.is_session_valid("b") is True  # second skips the warn branch
    await backend.register_session("u", "j", datetime.now(UTC))  # no-op
    await backend.revoke_session("j")
    assert await backend.is_session_valid("j") is False


@pytest.mark.asyncio
async def test_get_session_backend_redis_unavailable_in_prod_raises(monkeypatch):
    monkeypatch.setattr(rs.settings, "session_storage_backend", "redis")
    monkeypatch.setattr(rs, "get_cache", lambda: MagicMock())  # NOT a RedisCache
    monkeypatch.setattr(rs.settings, "environment", "production")

    with pytest.raises(RuntimeError) as refused:
        await rs.get_session_backend()
    assert str(refused.value) == (
        "Session storage backend is 'redis' but Redis cache is unavailable. "
        "NullSessionBackend would bypass session revocation — refusing to start. "
        "Check REDIS_URL configuration."
    )


@pytest.mark.asyncio
async def test_get_session_backend_redis_unavailable_in_testing_falls_through(
    monkeypatch,
):
    monkeypatch.setattr(rs.settings, "session_storage_backend", "redis")
    monkeypatch.setattr(rs, "get_cache", lambda: MagicMock())  # NOT a RedisCache
    monkeypatch.setattr(rs.settings, "environment", "testing")

    backend = await rs.get_session_backend()  # dev/test env → no raise
    assert await backend.is_session_valid("any") is True


@pytest.mark.asyncio
async def test_session_backend_abstract_methods() -> None:
    # Coverage for pass statements in SessionBackend abstract base class
    class DummyBackend(rs.SessionBackend):
        async def register_session(self, user_id, jti, expires_at, metadata=None):
            await super().register_session(user_id, jti, expires_at, metadata)

        async def is_session_valid(self, jti):
            return await super().is_session_valid(jti)

        async def revoke_session(self, jti, expires_at=None):
            await super().revoke_session(jti, expires_at=expires_at)

    dummy = DummyBackend()
    await dummy.register_session("user-1", "jti", datetime.now(UTC))
    assert await dummy.is_session_valid("jti") is None
    await dummy.revoke_session("jti")


@pytest.mark.asyncio
async def test_revoke_session_unexpected_error() -> None:
    # Test line 99: unexpected error in eval (e.g. ValueError) is re-raised
    mock_client = AsyncMock()
    mock_client.eval = AsyncMock(side_effect=ValueError("unexpected"))
    backend = rs.RedisSessionBackend(mock_client)

    with pytest.raises(ValueError, match="unexpected"):
        await backend.revoke_session("jti")


@pytest.mark.asyncio
async def test_service_cache_invalidation_discards_only_the_requested_session() -> None:
    cache_url = "redis://session-cache.test/0"
    configured_client = FakeRedis(decode_responses=True)
    other_client = FakeRedis(decode_responses=True)

    def fake_client_factory(redis_url: str) -> FakeRedis:
        return configured_client if redis_url == cache_url else other_client

    set_rate_limit_client_factory(fake_client_factory)
    service = service_rs.RedisSessionService(redis_url=cache_url)
    user_id = uuid4()
    target_jti = "session-to-invalidate"
    retained_jti = "session-to-retain"

    try:
        await service.create_session(target_jti, user_id, None, None)
        await service.create_session(retained_jti, user_id, None, None)

        assert await service.get_session(target_jti) is not None
        assert await service.get_session(retained_jti) is not None

        await service.invalidate_session_cache(target_jti)

        assert await service.get_session(target_jti) is None
        retained = await service.get_session(retained_jti)
        assert retained is not None
        assert retained["user_id"] == str(user_id)
    finally:
        set_rate_limit_client_factory(None)


@pytest.mark.asyncio
async def test_disabled_session_cache_is_reported_once_per_process(monkeypatch):
    log = MagicMock()
    monkeypatch.setattr(rs, "logger", log)
    monkeypatch.setattr(rs.NullSessionBackend, "_warned", False)
    monkeypatch.setattr(rs.settings, "session_storage_backend", "memory")

    for jti in ("first", "second"):
        backend = await rs.get_session_backend()
        assert await backend.is_session_valid(jti) is True

    log.warning.assert_called_once_with(
        "Session caching disabled; validating durable Redis revocations. "
        "Database session validation remains required."
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(("lifetime", "cached"), [(0.5, False), (1.5, True)])
async def test_register_session_caches_only_a_session_with_a_whole_second_left(
    lifetime, cached
):
    client = FakeRedis(decode_responses=True)
    expires_at = datetime.now(UTC) + timedelta(seconds=lifetime)

    await rs.RedisSessionBackend(client).register_session(
        "user-1", "jti-ttl", expires_at, {"ip": "192.0.2.1"}
    )

    stored = await client.get("session:jti-ttl")
    if not cached:
        assert stored is None
        return
    assert json.loads(stored) == {
        "user_id": "user-1",
        "expires_at": expires_at.isoformat(),
        "ip": "192.0.2.1",
    }
    assert await client.ttl("session:jti-ttl") == 1


@pytest.mark.asyncio
async def test_service_revocation_removes_the_cached_session(monkeypatch) -> None:
    cache_url = "redis://session-cache.test/0"
    cache = FakeRedis(decode_responses=True)
    revocation = FakeRedis(decode_responses=True)
    set_rate_limit_client_factory(lambda redis_url: cache)

    async def revocation_client() -> FakeRedis:
        return revocation

    monkeypatch.setattr(service_rs, "get_revocation_redis_client", revocation_client)
    service = service_rs.RedisSessionService(redis_url=cache_url)
    jti = "session-to-revoke"

    try:
        await service.create_session(jti, uuid4(), None, None)
        assert await service.get_session(jti) is not None

        await service.revoke_session(jti)

        assert await service.get_session(jti) is None
    finally:
        set_rate_limit_client_factory(None)
        await cache.aclose()
        await revocation.aclose()


@pytest.mark.asyncio
async def test_the_null_backend_revokes_with_the_expiry_of_the_session(monkeypatch):
    revoke = AsyncMock()
    monkeypatch.setattr(service_rs.RedisSessionService, "revoke_session", revoke)
    expires_at = datetime(2030, 1, 2, 3, 4, tzinfo=UTC)

    await rs.NullSessionBackend().revoke_session("session-jti", expires_at=expires_at)

    revoke.assert_awaited_once_with("session-jti", expires_at=expires_at)
