"""Which limit each rate limit check applies, with Redis healthy, away or unused."""

from __future__ import annotations

import uuid
from unittest.mock import patch

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

from app.core.config import settings
from app.core.ratelimit import logic as rate_limit_logic
from app.core.ratelimit.circuit_breaker import RedisCircuitBreaker
from app.core.ratelimit.exceptions import RateLimitExceeded
from app.core.ratelimit.logic import get_default_strategy
from app.core.ratelimit.models import RateLimitInfo
from app.core.ratelimit.strategies.redis import RedisSlidingWindowStrategy


class _SharedRedis:
    """Stands in for the Redis strategy: records requests, fails on demand."""

    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.requests: list[tuple[str, str, int, int]] = []

    def install(self, monkeypatch) -> None:
        async def check(strategy, key, limit, window_seconds):
            self.requests.append((strategy.redis_url, key, limit, window_seconds))
            if self.error is not None:
                raise self.error
            return RateLimitInfo(allowed=True, remaining=41, retry_after=0)

        monkeypatch.setattr(RedisSlidingWindowStrategy, "check", check)


def _outage(monkeypatch, *, circuit_open: bool) -> RedisCircuitBreaker:
    """Enable the limiter with a fresh breaker, optionally already open."""
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    breaker = RedisCircuitBreaker(
        failure_threshold=1 if circuit_open else 1000, recovery_timeout=3600
    )
    if circuit_open:
        breaker.record_failure(breaker.admit_request())
    monkeypatch.setattr(rate_limit_logic, "get_circuit_breaker", lambda: breaker)
    return breaker


async def _refused(identifier: str, limit: int) -> RateLimitInfo | None:
    """One enforced request against Redis; the refusal, if there is one."""
    try:
        await rate_limit_logic.enforce_rate_limit(
            identifier=identifier,
            limit=limit,
            window_seconds=60,
            strategy=RedisSlidingWindowStrategy("redis://limits.test/0"),
        )
    except RateLimitExceeded as exc:
        return exc.info
    return None


@pytest.mark.asyncio
@pytest.mark.parametrize("circuit_open", [False, True], ids=["failing", "open"])
@pytest.mark.parametrize(("limit", "local"), [(1, 1), (5, 2), (10, 5)])
async def test_enforced_limit_is_halved_locally_while_redis_is_away(
    circuit_open, limit, local, monkeypatch
):
    _outage(monkeypatch, circuit_open=circuit_open)
    redis = _SharedRedis(RedisConnectionError("down"))
    redis.install(monkeypatch)
    identifier, neighbour = f"a-{uuid.uuid4()}", f"b-{uuid.uuid4()}"

    with patch.object(rate_limit_logic, "_log"):
        answers = [await _refused(identifier, limit) for _ in range(local + 1)]
        other = await _refused(neighbour, limit)

    assert answers[:-1] == [None] * local
    assert answers[-1] is not None
    assert 0 < answers[-1].retry_after <= 60
    assert other is None
    assert bool(redis.requests) is not circuit_open


@pytest.mark.asyncio
@pytest.mark.parametrize("circuit_open", [False, True], ids=["failing", "open"])
async def test_both_limit_checks_share_one_local_window_during_an_outage(
    circuit_open, monkeypatch
):
    _outage(monkeypatch, circuit_open=circuit_open)
    _SharedRedis(RedisConnectionError("down")).install(monkeypatch)
    identifier = f"shared-{uuid.uuid4()}"

    with patch.object(rate_limit_logic, "_log"):
        first = await rate_limit_logic.check_rate_limit(
            identifier=identifier,
            limit=2,
            window_seconds=60,
            redis_url="redis://limits.test/0",
        )
        second = await _refused(identifier, 2)

    assert first.allowed
    assert second is not None


@pytest.mark.asyncio
async def test_enforced_limit_asks_redis_with_the_callers_values(monkeypatch):
    _outage(monkeypatch, circuit_open=False)
    redis = _SharedRedis()
    redis.install(monkeypatch)

    info = await rate_limit_logic.enforce_rate_limit(
        identifier="caller",
        limit=7,
        window_seconds=30,
        strategy=RedisSlidingWindowStrategy("redis://limits.test/0"),
    )

    assert info == RateLimitInfo(allowed=True, remaining=41, retry_after=0)
    assert redis.requests == [("redis://limits.test/0", "caller", 7, 30)]


@pytest.mark.asyncio
async def test_enforced_limit_reports_the_storage_failure(monkeypatch):
    _outage(monkeypatch, circuit_open=False)
    _SharedRedis(RedisConnectionError("down")).install(monkeypatch)

    with patch.object(rate_limit_logic, "_log") as log:
        assert await _refused(f"log-{uuid.uuid4()}", 4) is None

    log.warning.assert_called_once_with(
        "rate_limit_storage_unavailable_fallback",
        extra={"error_type": "ConnectionError"},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("namespace", "key"), [({}, "caller"), ({"namespace": "login"}, "login:caller")]
)
async def test_checked_limit_asks_the_configured_redis(namespace, key, monkeypatch):
    _outage(monkeypatch, circuit_open=False)
    redis = _SharedRedis()
    redis.install(monkeypatch)

    info = await rate_limit_logic.check_rate_limit(
        identifier="caller",
        limit=7,
        window_seconds=30,
        redis_url="redis://checks.test/3",
        **namespace,
    )

    assert info.remaining == 41
    assert redis.requests == [("redis://checks.test/3", key, 7, 30)]


@pytest.mark.asyncio
async def test_memory_mode_counts_an_unnamed_and_an_empty_namespace_together(
    monkeypatch,
):
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    identifier = f"memory-{uuid.uuid4()}"

    with patch.object(rate_limit_logic, "_log") as log:
        first = await rate_limit_logic.check_rate_limit(
            identifier=identifier, limit=1, window_seconds=1
        )
    second = await get_default_strategy().check(identifier, 1, 60)

    assert first.allowed
    assert not second.allowed
    log.warning.assert_called_once_with(
        "rate_limit_memory_mode", extra={"reason": "no redis_url configured"}
    )


@pytest.mark.asyncio
async def test_switched_off_limiter_leaves_the_whole_limit(monkeypatch):
    monkeypatch.setattr(settings, "rate_limit_enabled", False)

    info = await rate_limit_logic.enforce_rate_limit(
        identifier="caller",
        limit=7,
        window_seconds=30,
        strategy=RedisSlidingWindowStrategy("redis://limits.test/0"),
    )

    assert info == RateLimitInfo(allowed=True, remaining=7, retry_after=0)
