"""The shared Redis client bounds a stalled instance instead of hanging requests."""

from __future__ import annotations

import asyncio
import math
import time
from collections.abc import AsyncIterator, Iterator
from typing import Any
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError
from redis.asyncio import ConnectionPool, Redis
from redis.exceptions import TimeoutError as RedisTimeoutError

from app.api.deps import auth as auth_deps
from app.core.config import settings
from app.core.config.cache import CacheSettings
from app.core.ratelimit.strategies import base as rate_limit_base
from app.core.ratelimit.strategies.base import _create_redis_pool
from app.core.ratelimit.strategies.redis import RedisSlidingWindowStrategy
from app.services.auth.redis_session import RedisSessionService
from tests.fixtures.auth.auth_fixtures import create_access_token


@pytest.fixture
def captured_from_url(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """Record the keyword arguments handed to ``Redis.from_url``."""
    captured: dict[str, Any] = {}

    def record(url: str, **kwargs: Any) -> object:
        captured["url"] = url
        captured.update(kwargs)
        return object()

    monkeypatch.setattr(rate_limit_base.Redis, "from_url", record)
    return captured


def test_defaults_bound_both_socket_phases() -> None:
    parsed = CacheSettings()

    assert parsed.shared_redis_socket_timeout_seconds == 2.0
    assert parsed.shared_redis_connect_timeout_seconds == 2.0


def test_environment_overrides_the_timeouts(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SHARED_REDIS_SOCKET_TIMEOUT_SECONDS", "1.5")
    monkeypatch.setenv("SHARED_REDIS_CONNECT_TIMEOUT_SECONDS", "0.75")

    parsed = CacheSettings()

    assert parsed.shared_redis_socket_timeout_seconds == 1.5
    assert parsed.shared_redis_connect_timeout_seconds == 0.75


@pytest.mark.parametrize(
    "field",
    ["shared_redis_socket_timeout_seconds", "shared_redis_connect_timeout_seconds"],
)
@pytest.mark.parametrize("value", [0, -1.0, math.inf, math.nan, 30.5])
def test_timeouts_reject_values_that_would_not_bound_a_stall(
    field: str, value: float
) -> None:
    with pytest.raises(ValidationError, match=field.upper()):
        CacheSettings(**{field: value})


@pytest.mark.parametrize(
    "field",
    ["shared_redis_socket_timeout_seconds", "shared_redis_connect_timeout_seconds"],
)
def test_timeouts_accept_the_upper_bound(field: str) -> None:
    assert getattr(CacheSettings(**{field: 30}), field) == 30.0


def test_shared_client_is_built_with_the_configured_timeouts(
    captured_from_url: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "shared_redis_socket_timeout_seconds", 1.25)
    monkeypatch.setattr(settings, "shared_redis_connect_timeout_seconds", 0.5)

    _create_redis_pool("redis://revocation.invalid:6379/0")

    assert captured_from_url["url"] == "redis://revocation.invalid:6379/0"
    assert captured_from_url["socket_timeout"] == 1.25
    assert captured_from_url["socket_connect_timeout"] == 0.5
    assert captured_from_url["health_check_interval"] == 30
    assert captured_from_url["decode_responses"] is False
    # A retry policy would multiply the bound instead of enforcing it.
    assert "retry" not in captured_from_url
    assert "retry_on_timeout" not in captured_from_url


@pytest.fixture
async def stalled_redis_url() -> AsyncIterator[str]:
    """A TCP endpoint that accepts connections and never answers."""
    held: list[asyncio.StreamWriter] = []

    async def accept(
        _reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        held.append(writer)

    server = await asyncio.start_server(accept, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    try:
        yield f"redis://127.0.0.1:{port}/0"
    finally:
        for writer in held:
            writer.close()
        server.close()
        await server.wait_closed()


@pytest.fixture
def stalled_client(
    stalled_redis_url: str,
    captured_from_url: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[Redis[Any]]:
    """The client ``_create_redis_pool`` configures, bound to a stalled endpoint."""
    monkeypatch.setattr(settings, "shared_redis_socket_timeout_seconds", 0.3)
    monkeypatch.setattr(settings, "shared_redis_connect_timeout_seconds", 0.3)
    _create_redis_pool(stalled_redis_url)
    kwargs = {
        name: value
        for name, value in captured_from_url.items()
        if name not in {"url", "encoding"}
    }
    pool = ConnectionPool.from_url(stalled_redis_url, **kwargs)
    yield Redis(connection_pool=pool)


async def test_a_stalled_instance_fails_within_one_timeout(
    stalled_client: Redis[Any],
) -> None:
    started = time.perf_counter()
    with pytest.raises(RedisTimeoutError):
        await stalled_client.exists("revoked:jti:stalled")
    elapsed = time.perf_counter() - started
    await stalled_client.aclose()

    assert 0.25 <= elapsed < 1.5


async def test_the_rate_limit_strategy_surfaces_the_stall_for_the_fallback(
    stalled_client: Redis[Any], stalled_redis_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "app.core.ratelimit.strategies.redis.get_shared_client",
        AsyncMock(return_value=stalled_client),
    )
    monkeypatch.setattr("app.core.ratelimit.strategies.redis._RATE_LIMIT_SHA", None)
    strategy = RedisSlidingWindowStrategy(stalled_redis_url)

    started = time.perf_counter()
    with pytest.raises(RedisTimeoutError):
        await strategy.check("client", limit=5, window_seconds=60)
    elapsed = time.perf_counter() - started
    await stalled_client.aclose()

    assert elapsed < 1.5


async def test_the_session_cache_degrades_to_a_miss_on_a_stall(
    stalled_client: Redis[Any], stalled_redis_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "app.services.auth.redis_session._get_shared_client",
        AsyncMock(return_value=stalled_client),
    )
    service = RedisSessionService(redis_url=stalled_redis_url)

    started = time.perf_counter()
    assert await service.get_session("stalled-jti") is None
    elapsed = time.perf_counter() - started
    await stalled_client.aclose()

    assert elapsed < 1.5


async def test_a_stalled_revocation_store_fails_authentication_closed_within_the_bound(
    async_client: Any,
    db_session: Any,
    test_user: Any,
    stalled_client: Redis[Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    access_token, _session = await create_access_token(str(test_user.id), db_session)
    monkeypatch.setattr(
        auth_deps,
        "get_revocation_redis_client",
        AsyncMock(return_value=stalled_client),
    )

    started = time.perf_counter()
    response = await async_client.get(
        "/users/me", headers={"Authorization": f"Bearer {access_token}"}
    )
    elapsed = time.perf_counter() - started
    await stalled_client.aclose()

    assert response.status_code == 503
    assert response.json()["code"] == "session_verification_unavailable"
    assert elapsed < 1.5
