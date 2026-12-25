"""Redis session failures retain diagnostics without logging session data."""

from datetime import UTC, datetime
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

import app.auth.redis_session as redis_session
from app.auth import redis_session as session_backend
from app.services import session_service
from app.services.auth import redis_session as session_cache
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_registration_warning_omits_session_data(monkeypatch):
    user_id, jti = uuid4(), str(uuid4())
    fault = RedisConnectionError(f"cache failed for {user_id} / {jti}")
    factory = AsyncMock(side_effect=fault)
    logger = Mock()
    monkeypatch.setattr(session_service, "get_session_backend", factory)
    monkeypatch.setattr(session_service, "logger", logger)

    await session_service.register_session_bg(
        user_id, jti, datetime.now(UTC), None, None
    )

    logger.warning.assert_called_once_with(
        "Failed to cache session in Redis",
        extra={
            "component": "session_backend",
            "operation": "register",
            "error_type": "ConnectionError",
        },
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "level", "message"),
    [
        ("create", "warning", "Failed to cache session metadata in Redis"),
        ("invalidate", "warning", "Failed to invalidate cached session metadata"),
        ("publish", "warning", "Failed to publish session revocation"),
        ("revoke", "error", "Failed to revoke session in Redis"),
    ],
)
async def test_metadata_failure_logs_only_error_type(
    monkeypatch, operation, level, message
):
    jti = str(uuid4())
    fault = RedisConnectionError(f"cache failed for {jti}")
    cache, revocation = AsyncMock(), AsyncMock()
    tombstone = AsyncMock()
    logger = Mock()
    monkeypatch.setattr(
        session_cache, "_get_shared_client", AsyncMock(return_value=cache)
    )
    monkeypatch.setattr(
        session_cache, "get_revocation_redis_client", AsyncMock(return_value=revocation)
    )
    monkeypatch.setattr(session_cache, "revoke_with_tombstone", tombstone)
    monkeypatch.setattr(session_cache, "logger", logger)
    service = session_cache.RedisSessionService(redis_url="redis://cache.invalid")

    if operation == "create":
        cache.hset.side_effect = fault
        await service.create_session(jti, uuid4(), None, None)
    elif operation == "invalidate":
        cache.delete.side_effect = fault
        await service.invalidate_session_cache(jti)
    elif operation == "publish":
        revocation.publish.side_effect = fault
        await service.revoke_session(jti)
        tombstone.assert_awaited_once()
    else:
        tombstone.side_effect = fault
        with pytest.raises(RedisConnectionError) as raised:
            await service.revoke_session(jti)
        assert raised.value is fault
        revocation.publish.assert_not_awaited()

    getattr(logger, level).assert_called_once_with(
        message, error_type="ConnectionError"
    )


@pytest.mark.asyncio
async def test_backend_revocation_warning_omits_session_data(monkeypatch):
    jti = str(uuid4())
    client = AsyncMock()
    client.publish.side_effect = RedisConnectionError(f"pubsub failed for {jti}")
    tombstone = AsyncMock()
    logger = Mock()
    monkeypatch.setattr(session_backend, "revoke_with_tombstone", tombstone)
    monkeypatch.setattr(session_backend, "logger", logger)

    await session_backend.RedisSessionBackend(client).revoke_session(jti)

    tombstone.assert_awaited_once()
    logger.warning.assert_called_once_with(
        "Failed to publish session revocation", error_type="ConnectionError"
    )


@pytest.mark.parametrize(
    ("revoked", "stored", "valid"),
    [(False, "{}", True), (False, None, False), (True, "{}", False)],
    ids=["cached", "missing", "revoked"],
)
async def test_cached_session_is_valid_only_without_a_tombstone(
    revoked, stored, valid
) -> None:
    client = AsyncMock()
    client.exists.return_value = int(revoked)
    client.get.side_effect = lambda key: stored if key == "session:abc" else None
    backend = redis_session.RedisSessionBackend(client)

    assert await backend.is_session_valid("abc") is valid
    client.exists.assert_awaited_once_with("revoked:jti:abc")


async def test_revocation_is_announced_on_the_session_channel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(redis_session, "revoke_with_tombstone", AsyncMock())
    client = AsyncMock()

    await redis_session.RedisSessionBackend(client).revoke_session("abc")

    client.publish.assert_awaited_once_with("session:revocations", "abc")


async def test_disabled_session_cache_warns_once_and_still_checks_revocation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = AsyncMock()
    client.exists.side_effect = lambda key: int(key == "revoked:jti:gone")
    monkeypatch.setattr(
        redis_session,
        "get_revocation_redis_client",
        AsyncMock(return_value=client),
    )
    monkeypatch.setattr(redis_session.NullSessionBackend, "_warned", False)
    backend = redis_session.NullSessionBackend()

    with captured_log_events(redis_session) as events:
        assert await backend.is_session_valid("live") is True
        assert await backend.is_session_valid("gone") is False

    assert events == [
        {
            "event": "Session caching disabled; validating durable Redis "
            "revocations. Database session validation remains required.",
            "log_level": "warning",
        }
    ]
