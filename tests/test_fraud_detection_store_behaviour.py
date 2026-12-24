"""Exact time windows, keys and failure records of the fraud event store."""

from __future__ import annotations

import time
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services import fraud_detection_service as fds_module
from app.services.fraud_detection_service import FraudDetectionService


def _make_redis(
    *,
    xrevrange_result: list[tuple[bytes, dict[bytes, bytes]]] | None = None,
    zcount_result: int = 0,
) -> tuple[MagicMock, MagicMock]:
    pipe = MagicMock()
    pipe.zadd = MagicMock()
    pipe.expire = MagicMock()
    pipe.execute = AsyncMock(return_value=[1, True])

    redis = MagicMock()
    redis.xadd = AsyncMock()
    redis.pipeline = MagicMock(return_value=pipe)
    redis.xrevrange = AsyncMock(return_value=xrevrange_result or [])
    redis.zcount = AsyncMock(return_value=zcount_result)
    return redis, pipe


@pytest.mark.asyncio
async def test_high_severity_event_is_scored_by_millisecond_and_expires_in_an_hour(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(time, "time", lambda: 1700.25)
    redis, pipe = _make_redis()
    service = FraudDetectionService(redis)

    payload = {"user_id": "user-42", "severity": "high"}
    await service.record_event(payload)

    redis.pipeline.assert_called_once_with(transaction=False)
    key, members = pipe.zadd.call_args.args
    assert key == "security:high_events:user-42"
    assert list(members.values()) == [1_700_250]
    pipe.expire.assert_called_once_with("security:high_events:user-42", 3600)
    pipe.execute.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_get_recent_events_uses_exact_defaults_and_time_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(time, "time", lambda: 1700.25)
    redis, _pipe = _make_redis()
    service = FraudDetectionService(redis)

    assert await service.get_recent_events() == []
    redis.xrevrange.assert_awaited_once_with(
        "security:suspicious_events",
        max="+",
        min="-",
        count=100,
    )

    redis.xrevrange.reset_mock()
    await service.get_recent_events(user_id="user-42", count=5, within_seconds=30)
    redis.xrevrange.assert_awaited_once_with(
        "security:suspicious_events",
        max="+",
        min="1670250-0",
        count=50,
    )


@pytest.mark.asyncio
async def test_get_recent_events_logs_exact_message_on_redis_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis, _pipe = _make_redis()
    redis.xrevrange = AsyncMock(side_effect=ConnectionError("redis down"))
    log_exception = MagicMock()
    monkeypatch.setattr(fds_module.logger, "exception", log_exception)

    events = await FraudDetectionService(redis).get_recent_events()

    assert events == []
    log_exception.assert_called_once_with(
        "FraudDetectionService: failed to read events from Redis"
    )


@pytest.mark.asyncio
async def test_count_recent_high_severity_uses_default_300s_millisecond_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(time, "time", lambda: 2000.25)
    redis, _pipe = _make_redis(zcount_result=3)

    count = await FraudDetectionService(redis).count_recent_high_severity("user-42")

    assert count == 3
    redis.zcount.assert_awaited_once_with(
        "security:high_events:user-42",
        1_700_250,
        2_000_250,
    )


@pytest.mark.asyncio
async def test_count_recent_high_severity_logs_exact_message_and_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(time, "time", lambda: 2000.25)
    redis, _pipe = _make_redis(
        xrevrange_result=[
            (b"2-0", {b"user_id": b"user-42", b"severity": b"high"}),
            (b"1-0", {b"user_id": b"user-42", b"severity": b"low"}),
        ]
    )
    redis.zcount = AsyncMock(side_effect=ConnectionError("redis down"))
    log_exception = MagicMock()
    monkeypatch.setattr(fds_module.logger, "exception", log_exception)

    count = await FraudDetectionService(redis).count_recent_high_severity(
        "user-42", within_seconds=60
    )

    assert count == 1
    log_exception.assert_called_once_with(
        "FraudDetectionService: failed to read high_count (zset)"
    )
