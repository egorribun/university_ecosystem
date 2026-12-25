import asyncio
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fakeredis.aioredis import FakeRedis

from app.auth.fingerprint import SessionFingerprint
from app.core.config import settings
from app.core.ratelimit.strategies.base import set_rate_limit_client_factory
from app.services.auth.redis_session import RedisSessionService


def test_redis_session_service_defaults_to_shared_cache_redis(monkeypatch) -> None:
    """Revocation writers must use the Redis namespace read by ws-hub."""
    monkeypatch.setattr(settings, "cache_redis_url", "redis://cache.internal:6379/0")
    monkeypatch.setattr(
        settings,
        "rate_limit_storage_uri",
        "redis://rate-limit.internal:6379/1",
    )

    service = RedisSessionService()

    assert service.redis_url == "redis://cache.internal:6379/0"


@pytest.mark.asyncio
async def test_redis_session_lifecycle_v2(monkeypatch, request):
    # 1. Mock parameters
    monkeypatch.setattr(settings, "access_token_expire_minutes", 30)
    monkeypatch.setattr(settings, "rate_limit_storage_uri", "redis://localhost")

    # 2. Mock Redis client
    fake_client = FakeRedis(decode_responses=True)

    async def mock_get_client(url):
        return fake_client

    from unittest.mock import patch

    patcher = patch(
        "app.services.auth.redis_session._get_shared_client",
        side_effect=mock_get_client,
    )
    patcher.start()
    request.addfinalizer(patcher.stop)

    # 3. Initialize Service
    service = RedisSessionService(redis_url="redis://localhost")

    user_id = uuid4()
    jti = "test-jti-v2"
    fingerprint = SessionFingerprint(
        user_agent="test-agent",
        ip_address="127.0.0.1",
        accept_language="en",
        fingerprint_hash="hash123",
    )
    now = datetime.now(UTC)

    # 4. Create
    await service.create_session(jti, user_id, fingerprint, now)

    # Check raw redis
    raw_exists = await fake_client.exists(f"session:v2:{jti}")
    assert raw_exists

    # 5. Get
    session = await service.get_session(jti)
    assert session is not None
    assert session["user_id"] == str(user_id)

    # 6. Update Activity
    await service.update_last_seen(jti)
    raw_exists_2 = await fake_client.exists(f"session:v2:{jti}")
    assert raw_exists_2

    # 7. Revoke
    await service.revoke_session(jti)
    session_gone = await service.get_session(jti)
    assert session_gone is None
    raw_exists_3 = await fake_client.exists(f"session:v2:{jti}")
    assert not raw_exists_3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("field", "value"),
    [
        (b"mfa_epoch", b"not-an-integer"),
        (b"mfa_epoch", b""),
        (b"mfa_epoch", b"1.5"),
        (b"mfa_epoch", b"\xff"),
        (b"fingerprint_hash", b"\xff"),
        (b"\xff", b"unknown-field"),
    ],
)
async def test_redis_session_malformed_hash_is_a_read_only_miss(
    monkeypatch, field, value, caplog
):
    async with FakeRedis(decode_responses=False) as client:
        service = RedisSessionService(redis_url="redis://localhost")
        monkeypatch.setattr(
            "app.services.auth.redis_session._get_shared_client",
            AsyncMock(return_value=client),
        )
        key = "session:v2:malformed-test"
        data = {
            b"user_id": str(uuid4()).encode(),
            b"is_active": b"1",
            b"mfa_epoch": b"3",
        }
        data[field] = value
        await client.hset(key, mapping=data)
        assert await service.get_session("malformed-test") is None
        assert await client.hgetall(key) == data
        assert not caplog.records


@pytest.mark.asyncio
@pytest.mark.parametrize("epoch", [None, b"0", b"17"])
async def test_redis_session_valid_epoch_and_legacy_default(monkeypatch, epoch):
    async with FakeRedis(decode_responses=False) as client:
        service = RedisSessionService(redis_url="redis://localhost")
        monkeypatch.setattr(
            "app.services.auth.redis_session._get_shared_client",
            AsyncMock(return_value=client),
        )
        data = {b"user_id": str(uuid4()).encode(), b"is_active": b"1"}
        if epoch is not None:
            data[b"mfa_epoch"] = epoch
        await client.hset("session:v2:valid-test", mapping=data)
        result = await service.get_session("valid-test")
        assert result is not None
        assert result["user_id"] == data[b"user_id"].decode()
        assert result["mfa_epoch"] == (int(epoch) if epoch is not None else 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [asyncio.CancelledError(), ValueError("transport")])
async def test_redis_session_transport_errors_are_not_parse_misses(monkeypatch, error):
    client = AsyncMock()
    client.hgetall.side_effect = error
    monkeypatch.setattr(
        "app.services.auth.redis_session._get_shared_client",
        AsyncMock(return_value=client),
    )
    service = RedisSessionService(redis_url="redis://localhost")
    with pytest.raises(type(error)) as caught:
        await service.get_session("transport-test")
    assert caught.value is error


@pytest.fixture
def cache(monkeypatch):
    client = FakeRedis(decode_responses=False)
    monkeypatch.setattr(
        "app.services.auth.redis_session._get_shared_client",
        AsyncMock(return_value=client),
    )
    return client


@pytest.mark.asyncio
async def test_a_new_session_is_cached_with_its_metadata_for_the_token_lifetime(
    monkeypatch, cache
):
    monkeypatch.setattr(settings, "access_token_expire_minutes", 15)
    service = RedisSessionService(redis_url="redis://cache.test")
    user_id, session_id = uuid4(), uuid4()
    mfa_at = datetime(2026, 1, 2, 3, 4, tzinfo=UTC)
    fingerprint = SessionFingerprint(
        user_agent="agent",
        ip_address="192.0.2.1",
        accept_language="en",
        fingerprint_hash="hash123",
    )
    before = datetime.now(UTC)

    await service.create_session(
        "full", user_id, fingerprint, mfa_at, session_id=session_id, mfa_epoch=3
    )

    session = await service.get_session("full")
    assert session is not None
    created = datetime.fromisoformat(session["created_at"])
    assert created.utcoffset() == timedelta(0)
    assert before <= created <= datetime.now(UTC)
    assert session == {
        "user_id": str(user_id),
        "session_id": str(session_id),
        "fingerprint_hash": "hash123",
        "mfa_verified_at": mfa_at.isoformat(),
        "last_seen_at": session["created_at"],
        "created_at": session["created_at"],
        "is_active": True,
        "mfa_epoch": 3,
    }
    assert await cache.ttl("session:v2:full") == 15 * 60


@pytest.mark.asyncio
async def test_missing_session_metadata_is_stored_empty_and_read_back_absent(cache):
    service = RedisSessionService(redis_url="redis://cache.test")

    await service.create_session("bare", uuid4(), None, None)

    assert await cache.hmget(
        "session:v2:bare",
        "session_id",
        "fingerprint_hash",
        "mfa_verified_at",
        "mfa_epoch",
    ) == [b"", b"", b"", b"0"]
    session = await service.get_session("bare")
    assert session is not None
    assert session["session_id"] is None
    assert session["fingerprint_hash"] is None
    assert session["mfa_verified_at"] is None


@pytest.mark.asyncio
async def test_only_an_active_cached_session_is_a_hit(cache):
    service = RedisSessionService(redis_url="redis://cache.test")
    await cache.hset("session:v2:sparse", mapping={"is_active": "1"})
    await cache.hset("session:v2:off", mapping={"is_active": "0", "user_id": "u"})

    assert await service.get_session("sparse") == {
        "user_id": "",
        "session_id": None,
        "fingerprint_hash": None,
        "mfa_verified_at": None,
        "last_seen_at": None,
        "created_at": "",
        "is_active": True,
        "mfa_epoch": 0,
    }
    assert await service.get_session("off") is None
    assert await service.get_session("never-cached") is None


@pytest.mark.asyncio
async def test_activity_updates_only_a_live_session_without_extending_it(monkeypatch):
    cache = FakeRedis(decode_responses=False)

    class WithoutScripting:
        exists = cache.exists
        hset = cache.hset

    monkeypatch.setattr(
        "app.services.auth.redis_session._get_shared_client",
        AsyncMock(return_value=WithoutScripting()),
    )
    service = RedisSessionService(redis_url="redis://cache.test")
    await cache.hset("session:v2:live", mapping={"last_seen_at": "old"})
    await cache.expire("session:v2:live", 100)
    before = datetime.now(UTC)

    await service.update_last_seen("live")
    await service.update_last_seen("gone")

    stored = await cache.hget("session:v2:live", "last_seen_at")
    assert before <= datetime.fromisoformat(stored.decode()) <= datetime.now(UTC)
    assert datetime.fromisoformat(stored.decode()).utcoffset() == timedelta(0)
    assert await cache.ttl("session:v2:live") == 100
    assert await cache.exists("session:v2:gone") == 0


@pytest.mark.asyncio
async def test_activity_is_updated_atomically_where_scripts_run(monkeypatch):
    client = AsyncMock()
    monkeypatch.setattr(
        "app.services.auth.redis_session._get_shared_client",
        AsyncMock(return_value=client),
    )

    await RedisSessionService(redis_url="redis://cache.test").update_last_seen("live")

    script, key_count, key, seen_at = client.eval.await_args.args
    assert (script, key_count, key) == (
        RedisSessionService._UPDATE_LAST_SEEN_LUA,
        1,
        "session:v2:live",
    )
    assert datetime.fromisoformat(seen_at).utcoffset() == timedelta(0)
    client.hset.assert_not_awaited()


@pytest.mark.asyncio
async def test_revocation_tombstones_the_token_drops_the_cache_and_announces_it(
    monkeypatch,
):
    async with FakeRedis() as cache, FakeRedis() as revocation:
        connect = AsyncMock(return_value=cache)
        monkeypatch.setattr(
            "app.services.auth.redis_session._get_shared_client", connect
        )
        monkeypatch.setattr(
            "app.services.auth.redis_session.get_revocation_redis_client",
            AsyncMock(return_value=revocation),
        )
        await cache.hset("session:v2:gone", mapping={"is_active": "1"})
        announce = AsyncMock()
        monkeypatch.setattr(revocation, "publish", announce)

        await RedisSessionService(redis_url="redis://cache.test").revoke_session("gone")

        connect.assert_awaited_once_with("redis://cache.test")
        announce.assert_awaited_once_with("session:revocations", "gone")
        assert await cache.exists("session:v2:gone") == 0
        assert await revocation.ttl("revoked:jti:gone") > 0


@pytest.fixture
def servers():
    """One Redis server per address, as behind the shared client pool."""
    opened: dict[str, FakeRedis] = {}
    set_rate_limit_client_factory(
        lambda url: opened.setdefault(url, FakeRedis(decode_responses=False))
    )
    yield opened
    set_rate_limit_client_factory(None)


@pytest.mark.asyncio
async def test_sessions_are_kept_on_the_configured_cache_server(servers):
    service = RedisSessionService(redis_url="redis://sessions.test")

    await service.create_session("kept", uuid4(), None, None)

    assert list(servers) == ["redis://sessions.test"]
    assert await servers["redis://sessions.test"].exists("session:v2:kept") == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["get_session", "update_last_seen"])
async def test_a_cached_session_is_found_on_the_configured_cache_server(
    servers, operation
):
    service = RedisSessionService(redis_url="redis://sessions.test")
    store = servers.setdefault(
        "redis://sessions.test", FakeRedis(decode_responses=False)
    )
    # The fake server cannot run scripts: the service then uses plain commands.
    store.eval = None
    await store.hset("session:v2:kept", mapping={"user_id": "owner", "is_active": "1"})

    found = await getattr(service, operation)("kept")

    assert list(servers) == ["redis://sessions.test"]
    if operation == "get_session":
        assert found is not None
        assert found["user_id"] == "owner"
    else:
        assert await store.hexists("session:v2:kept", "last_seen_at")
