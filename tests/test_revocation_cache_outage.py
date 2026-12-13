"""A session-cache outage must not fail revocation once the tombstone is durable."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any, cast
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import ResponseError
from redis.exceptions import TimeoutError as RedisTimeoutError
from sqlalchemy import select

from app.auth import revocation
from app.auth.redis_session import RedisSessionBackend
from app.models import ActiveSession
from app.services.auth import redis_session as session_cache
from tests.fixtures.auth.auth_fixtures import create_access_token


class _UnreachableCache:
    """Cache Redis whose transport fails; tombstones live elsewhere."""

    def __init__(self, error: Exception) -> None:
        self.error = error
        self.deleted: list[str] = []

    async def delete(self, *keys: str) -> int:
        self.deleted.extend(keys)
        raise self.error


def _jti() -> str:
    return f"cache-outage-{uuid4().hex}"


@pytest.mark.parametrize(
    "error",
    [
        RedisConnectionError("cache unreachable"),
        RedisTimeoutError("cache timed out"),
        ConnectionRefusedError("cache refused"),
        OSError("cache network down"),
    ],
    ids=["redis-connection", "redis-timeout", "connection-refused", "os-error"],
)
async def test_cache_delete_failure_after_tombstone_is_best_effort(
    mock_global_redis, error: Exception
) -> None:
    jti = _jti()
    cache = _UnreachableCache(error)

    with patch.object(revocation.logger, "warning") as warning:
        ttl = await revocation.revoke_with_tombstone(
            cast(Any, cache),
            session_key=f"session:v2:{jti}",
            jti=jti,
            expires_at=datetime.now(UTC) + timedelta(minutes=5),
            revocation_redis_client=mock_global_redis,
        )

    assert 295 <= ttl <= 300
    assert await mock_global_redis.get(f"revoked:jti:{jti}") == "1"
    assert cache.deleted == [f"session:v2:{jti}"]
    warning.assert_called_once_with(
        "Failed to delete cached session after revocation",
        error_type=type(error).__name__,
    )
    assert jti not in repr(warning.call_args)


async def test_non_transport_cache_error_still_propagates(mock_global_redis) -> None:
    jti = _jti()

    with pytest.raises(ResponseError, match="WRONGTYPE"):
        await revocation.revoke_with_tombstone(
            cast(Any, _UnreachableCache(ResponseError("WRONGTYPE"))),
            session_key=f"session:v2:{jti}",
            jti=jti,
            expires_at=None,
            revocation_redis_client=mock_global_redis,
        )

    assert await mock_global_redis.get(f"revoked:jti:{jti}") == "1"


async def test_tombstone_failure_still_fails_closed_before_cache_delete() -> None:
    jti = _jti()
    cache = _UnreachableCache(RedisConnectionError("cache unreachable"))
    security = AsyncMock()
    security.set.side_effect = RedisConnectionError("revocation store down")

    with pytest.raises(RedisConnectionError, match="revocation store down"):
        await revocation.revoke_with_tombstone(
            cast(Any, cache),
            session_key=f"session:v2:{jti}",
            jti=jti,
            expires_at=None,
            revocation_redis_client=security,
        )

    assert cache.deleted == []


async def test_session_service_revocation_survives_cache_outage(
    mock_global_redis, monkeypatch
) -> None:
    jti = _jti()
    cache = _UnreachableCache(RedisConnectionError("cache unreachable"))
    monkeypatch.setattr(
        session_cache, "_get_shared_client", AsyncMock(return_value=cache)
    )

    await session_cache.RedisSessionService(
        redis_url="redis://cache.invalid:6379/0"
    ).revoke_session(jti, expires_at=datetime.now(UTC) + timedelta(minutes=5))

    assert await mock_global_redis.get(f"revoked:jti:{jti}") == "1"
    assert cache.deleted == [f"session:v2:{jti}"]


async def test_session_backend_revocation_survives_cache_outage(
    mock_global_redis,
) -> None:
    jti = _jti()
    cache = _UnreachableCache(RedisConnectionError("cache unreachable"))

    await RedisSessionBackend(
        cast(Any, cache), revocation_redis_client=mock_global_redis
    ).revoke_session(jti)

    assert await mock_global_redis.get(f"revoked:jti:{jti}") == "1"
    assert cache.deleted == [f"session:{jti}"]


async def test_logout_succeeds_while_only_the_cache_redis_is_down(
    async_client, db_session, test_user, mock_global_redis, monkeypatch
) -> None:
    access_token, session = await create_access_token(str(test_user.id), db_session)
    jti = str(session.jti)
    cache = _UnreachableCache(RedisConnectionError("cache unreachable"))
    monkeypatch.setattr(
        session_cache.settings, "cache_redis_url", "redis://cache.invalid:6379/0"
    )
    monkeypatch.setattr(
        session_cache, "_get_shared_client", AsyncMock(return_value=cache)
    )

    response = await async_client.post(
        "/auth/logout", headers={"Authorization": f"Bearer {access_token}"}
    )

    assert response.status_code == 200
    assert response.json() == {"message": "Logged out successfully"}
    assert await mock_global_redis.get(f"revoked:jti:{jti}") == "1"
    assert cache.deleted == [f"session:v2:{jti}"]
    revoked_at = await db_session.scalar(
        select(ActiveSession.revoked_at).where(ActiveSession.jti == jti)
    )
    assert revoked_at is not None


async def test_logout_reports_503_and_clears_cookies_when_revocation_store_is_down(
    async_client, db_session, test_user, mock_global_redis, monkeypatch
) -> None:
    access_token, session = await create_access_token(str(test_user.id), db_session)
    jti = str(session.jti)
    monkeypatch.setattr(
        session_cache,
        "get_revocation_redis_client",
        AsyncMock(side_effect=RedisConnectionError("revocation store down")),
    )

    response = await async_client.post(
        "/auth/logout", headers={"Authorization": f"Bearer {access_token}"}
    )

    assert response.status_code == 503
    body = response.json()
    assert body["code"] == "session_revocation_unavailable"
    assert body["detail"] == "Session revocation temporarily unavailable"
    assert "revocation store down" not in response.text
    assert response.headers["Clear-Site-Data"] == '"cache", "cookies", "storage"'
    assert any(
        cookie.startswith('access_token_v2="";') and "Max-Age=0" in cookie
        for cookie in response.headers.get_list("set-cookie")
    )
    # Fail closed: no tombstone was written, so the session is not reported
    # or recorded as revoked.
    assert await mock_global_redis.get(f"revoked:jti:{jti}") is None
    db_session.expire_all()
    revoked_at = await db_session.scalar(
        select(ActiveSession.revoked_at).where(ActiveSession.jti == jti)
    )
    assert revoked_at is None
