"""Unit tests for FraudDetectionService.

Uses AsyncMock to simulate Redis client responses without a real Redis instance.
"""

from __future__ import annotations

import time
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.services.fraud_detection_service import _STREAM_KEY, FraudDetectionService


@pytest.fixture
def mock_redis() -> Any:
    client = MagicMock()
    client.xadd = AsyncMock()
    client.xrevrange = AsyncMock(return_value=[])
    client.zcount = AsyncMock(return_value=0)
    # pipeline() returns a mock whose execute() is awaitable
    mock_pipe = MagicMock()
    mock_pipe.execute = AsyncMock(return_value=[])
    client.pipeline = MagicMock(return_value=mock_pipe)
    return client


@pytest.fixture
def service(mock_redis: Any) -> FraudDetectionService:
    return FraudDetectionService(redis_client=cast(Any, mock_redis))


class TestRecordEvent:
    async def test_calls_xadd_with_correct_stream_key(
        self, service: FraudDetectionService, mock_redis: AsyncMock
    ) -> None:
        await service.record_event({"user_id": "42", "severity": "high"})
        mock_redis.xadd.assert_awaited_once()
        call_args = mock_redis.xadd.call_args
        assert call_args[0][0] == _STREAM_KEY

    async def test_does_not_raise_on_redis_error(
        self, service: FraudDetectionService, mock_redis: AsyncMock
    ) -> None:
        mock_redis.xadd.side_effect = ConnectionError("Redis unavailable")
        event_data = {"user_id": "1", "severity": "high"}
        with patch("app.services.fraud_detection_service.logger.exception") as error:
            assert (await service.record_event(event_data)) is None

        mock_redis.xadd.assert_awaited_once()
        assert mock_redis.xadd.call_args.args[0] == _STREAM_KEY
        assert mock_redis.xadd.call_args.args[1] == event_data
        mock_redis.pipeline.assert_not_called()
        error.assert_called_once_with(
            "FraudDetectionService: failed to record event to Redis"
        )


class TestGetRecentEvents:
    async def test_returns_decoded_events(
        self, service: FraudDetectionService, mock_redis: AsyncMock
    ) -> None:
        mock_redis.xrevrange.return_value = [
            (b"1-0", {b"user_id": b"10", b"severity": b"high"}),
            (b"2-0", {b"user_id": b"11", b"severity": b"medium"}),
        ]
        events = await service.get_recent_events()
        assert len(events) == 2
        assert events[0]["user_id"] == "10"
        assert events[1]["severity"] == "medium"

    async def test_filters_by_user_id(
        self, service: FraudDetectionService, mock_redis: AsyncMock
    ) -> None:
        mock_redis.xrevrange.return_value = [
            (b"1-0", {b"user_id": b"42", b"severity": b"high"}),
            (b"2-0", {b"user_id": b"99", b"severity": b"low"}),
        ]
        events = await service.get_recent_events(user_id="42")
        assert len(events) == 1
        assert events[0]["user_id"] == "42"

    async def test_returns_empty_list_on_redis_error(
        self, service: FraudDetectionService, mock_redis: AsyncMock
    ) -> None:
        mock_redis.xrevrange.side_effect = ConnectionError("Redis unavailable")
        events = await service.get_recent_events()
        assert events == []


class TestCountRecentHighSeverity:
    async def test_counts_high_severity_events(
        self, service: FraudDetectionService, mock_redis: AsyncMock
    ) -> None:
        # count_recent_high_severity now uses ZCOUNT on a sorted set
        # instead of scanning the stream via XREVRANGE.
        mock_redis.zcount = AsyncMock(return_value=2)
        count = await service.count_recent_high_severity(user_id="5")
        assert count == 2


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
async def test_record_event_high_severity_writes_exact_zset_entry_and_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(time, "time", lambda: 1700.25)
    redis, pipe = _make_redis()
    service = FraudDetectionService(redis)

    payload = {"user_id": "user-42", "severity": "high"}
    await service.record_event(payload)

    redis.xadd.assert_awaited_once_with(
        "security:suspicious_events",
        payload,
        maxlen=50_000,
        approximate=True,
    )
    redis.pipeline.assert_called_once_with(transaction=False)
    pipe.zadd.assert_called_once()
    zadd_args = pipe.zadd.call_args.args
    assert pipe.zadd.call_args.kwargs == {}
    assert len(zadd_args) == 2
    assert zadd_args[0] == "security:high_events:user-42"
    mapping = zadd_args[1]
    assert len(mapping) == 1
    member, score = next(iter(mapping.items()))
    assert score == 1_700_250
    prefix, suffix = member.split(":", 1)
    assert prefix == "1700250"
    assert len(suffix) == 8
    assert all(ch in "0123456789abcdef" for ch in suffix)
    pipe.expire.assert_called_once_with("security:high_events:user-42", 3600)
    pipe.execute.assert_awaited_once_with()
