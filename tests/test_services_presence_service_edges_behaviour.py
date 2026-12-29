"""Behavioral tests for presence record reading edge cases and state transitions."""

from __future__ import annotations

import uuid
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, tzinfo
from types import SimpleNamespace

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

from app.services import presence_service
from tests.helpers.log_events import captured_log_events

_FIXED_NOW_SECONDS = 1_000_000_000.5 + 3 / 4096
_FIXED_CUTOFF_MS = 1_000_000_000_500
_REDIS_TIME = (3661, 456789)
_REDIS_STAMP = datetime(1970, 1, 1, 1, 1, 1, 456789, tzinfo=UTC)
_LOCAL_NOW = datetime(2026, 5, 10, 12, 30, 0, 111222, tzinfo=UTC)

type _PipelineItem = int | tuple[int, int]


class _FakePipeline:
    """Minimal async Redis pipeline recording commands and lifecycle."""

    def __init__(
        self,
        results: Sequence[_PipelineItem],
        *,
        execute_error: BaseException | None = None,
        on_execute: Callable[[], None] | None = None,
    ) -> None:
        self._results = list(results)
        self._execute_error = execute_error
        self._on_execute = on_execute
        self.zcount_calls: list[tuple[str, str, str]] = []
        self.time_called = 0
        self.entered = False
        self.exited = False

    async def __aenter__(self) -> _FakePipeline:
        self.entered = True
        return self

    async def __aexit__(self, *_exc: object) -> bool:
        self.exited = True
        return False

    def zcount(self, key: str, min_score: str, max_score: str) -> _FakePipeline:
        self.zcount_calls.append((key, min_score, max_score))
        return self

    def time(self) -> _FakePipeline:
        self.time_called += 1
        return self

    async def execute(self) -> list[_PipelineItem]:
        if self._on_execute is not None:
            self._on_execute()
        if self._execute_error is not None:
            raise self._execute_error
        return list(self._results)


class _FakeClient:
    """Minimal async Redis client returning a single recorded pipeline."""

    def __init__(self, pipe: _FakePipeline) -> None:
        self._pipe = pipe
        self.pipeline_transactions: list[bool | None] = []

    def pipeline(self, *, transaction: bool | None = None) -> _FakePipeline:
        self.pipeline_transactions.append(transaction)
        return self._pipe


def _install_client(monkeypatch: pytest.MonkeyPatch, client: _FakeClient) -> None:
    async def get_client() -> _FakeClient:
        return client

    monkeypatch.setattr(presence_service.cache_deps, "get_cache_client", get_client)


def _install_failing_client(
    monkeypatch: pytest.MonkeyPatch, error: BaseException
) -> None:
    async def failing_client() -> _FakeClient:
        raise error

    monkeypatch.setattr(presence_service.cache_deps, "get_cache_client", failing_client)


def _install_clocks(monkeypatch: pytest.MonkeyPatch) -> list[tzinfo | None]:
    now_tz_args: list[tzinfo | None] = []

    class _FrozenDateTime:
        @staticmethod
        def now(tz: tzinfo | None = None) -> datetime:
            now_tz_args.append(tz)
            return _LOCAL_NOW

        @staticmethod
        def fromtimestamp(timestamp: float, tz: tzinfo | None = None) -> datetime:
            return datetime.fromtimestamp(timestamp, tz)

    monkeypatch.setattr(
        presence_service, "time", SimpleNamespace(time=lambda: _FIXED_NOW_SECONDS)
    )
    monkeypatch.setattr(presence_service, "datetime", _FrozenDateTime)
    return now_tz_args


@pytest.mark.asyncio
async def test_read_record_default_unstamped_returns_local_utc_timestamp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_a = uuid.UUID(int=1)
    user_b = uuid.UUID(int=2)
    user_c = uuid.UUID(int=3)
    pipe = _FakePipeline([0, 1, 2])
    client = _FakeClient(pipe)
    _install_client(monkeypatch, client)
    now_tz_args = _install_clocks(monkeypatch)
    monkeypatch.setattr(presence_service, "_record_available", True)

    result = await presence_service._read_record([user_a, user_b, user_c])

    assert result is not None
    online, read_at = result
    assert online == {user_b, user_c}
    assert read_at == _LOCAL_NOW
    assert read_at.tzinfo is UTC
    assert now_tz_args == [UTC]
    assert client.pipeline_transactions == [False]
    assert pipe.entered is True
    assert pipe.exited is True
    assert pipe.time_called == 0
    assert pipe.zcount_calls == [
        (f"presence:user:{uid}", f"({_FIXED_CUTOFF_MS}", "+inf")
        for uid in (user_a, user_b, user_c)
    ]


@pytest.mark.asyncio
async def test_read_record_stamped_uses_transaction_and_redis_clock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_a = uuid.UUID(int=10)
    user_b = uuid.UUID(int=11)
    pipe = _FakePipeline([1, 0, _REDIS_TIME])
    client = _FakeClient(pipe)
    _install_client(monkeypatch, client)
    _install_clocks(monkeypatch)
    monkeypatch.setattr(presence_service, "_record_available", True)

    result = await presence_service._read_record([user_a, user_b], stamped=True)

    assert result is not None
    online, read_at = result
    assert online == {user_a}
    assert read_at == _REDIS_STAMP
    assert read_at.tzinfo is UTC
    assert client.pipeline_transactions == [True]
    assert pipe.entered is True
    assert pipe.exited is True
    assert pipe.time_called == 1
    assert pipe.zcount_calls == [
        (f"presence:user:{uid}", f"({_FIXED_CUTOFF_MS}", "+inf")
        for uid in (user_a, user_b)
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stamped", "results", "expected_stamp", "expected_time_calls"),
    [
        (False, [], _LOCAL_NOW, 0),
        (True, [_REDIS_TIME], _REDIS_STAMP, 1),
    ],
)
async def test_read_record_empty_user_ids_preserves_stamp_mode(
    monkeypatch: pytest.MonkeyPatch,
    stamped: bool,
    results: list[_PipelineItem],
    expected_stamp: datetime,
    expected_time_calls: int,
) -> None:
    pipe = _FakePipeline(results)
    client = _FakeClient(pipe)
    _install_client(monkeypatch, client)
    _install_clocks(monkeypatch)
    monkeypatch.setattr(presence_service, "_record_available", True)

    result = await presence_service._read_record([], stamped=stamped)

    assert result == (set(), expected_stamp)
    assert client.pipeline_transactions == [stamped]
    assert pipe.zcount_calls == []
    assert pipe.time_called == expected_time_calls


@pytest.mark.asyncio
async def test_read_record_logs_only_outage_and_recovery_transitions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = uuid.UUID(int=20)
    _install_clocks(monkeypatch)
    monkeypatch.setattr(presence_service, "_record_available", True)

    with captured_log_events(presence_service) as events:
        _install_failing_client(monkeypatch, RedisConnectionError("down"))
        assert await presence_service._read_record([user_id]) is None
        assert events == [
            {
                "event": "presence_record_unavailable",
                "log_level": "warning",
                "error_type": "ConnectionError",
            }
        ]

        _install_failing_client(monkeypatch, OSError("still down"))
        assert await presence_service._read_record([user_id], stamped=True) is None
        assert len(events) == 1

        _install_client(monkeypatch, _FakeClient(_FakePipeline([1])))
        assert await presence_service._read_record([user_id]) == ({user_id}, _LOCAL_NOW)
        assert events == [
            {
                "event": "presence_record_unavailable",
                "log_level": "warning",
                "error_type": "ConnectionError",
            },
            {
                "event": "presence_record_available",
                "log_level": "info",
            },
        ]

        _install_client(monkeypatch, _FakeClient(_FakePipeline([0, _REDIS_TIME])))
        recovered = await presence_service._read_record([user_id], stamped=True)
        assert recovered == (set(), _REDIS_STAMP)
        assert len(events) == 2

        _install_failing_client(monkeypatch, RuntimeError("no redis"))
        assert await presence_service._read_record([user_id]) is None
        assert events[-1] == {
            "event": "presence_record_unavailable",
            "log_level": "warning",
            "error_type": "RuntimeError",
        }
        assert len(events) == 3

        _install_client(monkeypatch, _FakeClient(_FakePipeline([1, _REDIS_TIME])))
        assert await presence_service._read_record([user_id], stamped=True) == (
            {user_id},
            _REDIS_STAMP,
        )
        assert events[-1] == {
            "event": "presence_record_available",
            "log_level": "info",
        }
        assert len(events) == 4


@pytest.mark.asyncio
async def test_read_record_pipeline_timeout_closes_pipeline_and_logs_outage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pipe = _FakePipeline([], execute_error=TimeoutError("pipe timed out"))
    _install_client(monkeypatch, _FakeClient(pipe))
    _install_clocks(monkeypatch)
    monkeypatch.setattr(presence_service, "_record_available", True)

    with captured_log_events(presence_service) as events:
        result = await presence_service._read_record([uuid.UUID(int=30)], stamped=True)

    assert result is None
    assert pipe.entered is True
    assert pipe.exited is True
    assert events == [
        {
            "event": "presence_record_unavailable",
            "log_level": "warning",
            "error_type": "TimeoutError",
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stamped", "results", "error_type"),
    [
        (False, [1], ValueError),
        (False, [1, 0, 1], ValueError),
        (True, [1, _REDIS_TIME], ValueError),
        (True, [1, 0, 1, _REDIS_TIME], ValueError),
        (True, [], IndexError),
    ],
)
async def test_read_record_malformed_pipeline_reply_propagates_without_outage(
    monkeypatch: pytest.MonkeyPatch,
    stamped: bool,
    results: list[_PipelineItem],
    error_type: type[Exception],
) -> None:
    users = [uuid.UUID(int=40), uuid.UUID(int=41)]
    pipe = _FakePipeline(results)
    _install_client(monkeypatch, _FakeClient(pipe))
    _install_clocks(monkeypatch)
    monkeypatch.setattr(presence_service, "_record_available", True)

    with captured_log_events(presence_service) as events:
        with pytest.raises(error_type):
            await presence_service._read_record(users, stamped=stamped)

        assert pipe.exited is True
        assert events == []

        _install_failing_client(monkeypatch, RuntimeError("no redis"))
        assert await presence_service._read_record(users) is None

    assert events == [
        {
            "event": "presence_record_unavailable",
            "log_level": "warning",
            "error_type": "RuntimeError",
        }
    ]
