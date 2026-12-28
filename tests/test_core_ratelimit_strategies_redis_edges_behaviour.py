"""Boundary and concurrency behaviour for the Redis sliding-window strategy."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any
from weakref import WeakKeyDictionary

import pytest

from app.core.ratelimit.models import RateLimitInfo
from app.core.ratelimit.strategies import base as rate_limit_base
from app.core.ratelimit.strategies import redis as redis_strategy
from app.core.ratelimit.strategies.base import (
    _shared_clients,
    set_rate_limit_client_factory,
)
from app.core.ratelimit.strategies.redis import RedisSlidingWindowStrategy

_LIMITER_URL = "redis://example-limiter:6379/0"
_FIXED_NOW_SECONDS = 1700000000.25
_FIXED_NOW_MS = "1700000000250"
_SCRIPT_DIGEST = "synthetic-sha-value"
# Upper bound for a hand-over between tasks; each wait ends on its event.
_WAIT_LIMIT_SECONDS = 10.0


class _FakeRedisClient:
    def __init__(
        self,
        *,
        sha: str = _SCRIPT_DIGEST,
        responses: dict[str, list[int]] | None = None,
        default_response: list[int] | None = None,
        load_started: asyncio.Event | None = None,
        load_release: asyncio.Event | None = None,
    ) -> None:
        self.sha = sha
        self.responses = {} if responses is None else responses
        self.default_response = (
            [1, 4, 0] if default_response is None else default_response
        )
        self.load_started = load_started
        self.load_release = load_release
        self.loaded_scripts: list[str] = []
        self.evalsha_calls: list[tuple[object, ...]] = []
        self.eval_calls: list[tuple[object, ...]] = []

    async def script_load(self, script: str) -> str:
        self.loaded_scripts.append(script)
        if self.load_started is not None:
            self.load_started.set()
        if self.load_release is not None:
            await asyncio.wait_for(self.load_release.wait(), _WAIT_LIMIT_SECONDS)
        return self.sha

    async def evalsha(self, sha: str, numkeys: int, key: str, *args: str) -> list[int]:
        self.evalsha_calls.append((sha, numkeys, key, *args))
        return list(self.responses.get(key, self.default_response))

    async def eval(self, script: str, numkeys: int, key: str, *args: str) -> list[int]:
        self.eval_calls.append((script, numkeys, key, *args))
        return list(self.responses.get(key, self.default_response))


def _install_client(client: Any) -> list[str]:
    requested_urls: list[str] = []

    def _factory(url: str) -> Any:
        requested_urls.append(url)
        return client

    set_rate_limit_client_factory(_factory)
    return requested_urls


def _is_hex_nonce(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) == 16
        and all(ch in "0123456789abcdef" for ch in value)
    )


async def _yield_once() -> None:
    loop = asyncio.get_running_loop()
    ready: asyncio.Future[None] = loop.create_future()
    loop.call_soon(ready.set_result, None)
    await ready


@pytest.fixture(autouse=True)
def _isolated_redis_strategy_state(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    original_clients = dict(_shared_clients)
    _shared_clients.clear()
    monkeypatch.setattr(redis_strategy, "_RATE_LIMIT_SHA", None)
    monkeypatch.setattr(redis_strategy, "_SHA_LOCKS", WeakKeyDictionary())
    # Put back the factory the session installed, not the real Redis pool.
    monkeypatch.setattr(
        rate_limit_base, "_redis_factory", rate_limit_base._redis_factory
    )
    yield
    _shared_clients.clear()
    _shared_clients.update(original_clients)


@pytest.mark.parametrize(
    ("limit", "window_seconds", "record", "expected_info"),
    [
        (0, 60, True, RateLimitInfo(True, 0, 0)),
        (-3, 60, False, RateLimitInfo(True, 0, 0)),
        (5, 0, True, RateLimitInfo(True, 5, 0)),
        (5, -5, False, RateLimitInfo(True, 5, 0)),
        (0, 0, True, RateLimitInfo(True, 0, 0)),
        (-2, -4, False, RateLimitInfo(True, 0, 0)),
    ],
)
@pytest.mark.asyncio
async def test_non_positive_limit_or_window_short_circuits_without_redis(
    limit: int,
    window_seconds: int,
    record: bool,
    expected_info: RateLimitInfo,
) -> None:
    fake = _FakeRedisClient()
    requested_urls = _install_client(fake)
    strategy = RedisSlidingWindowStrategy(_LIMITER_URL)

    result = await strategy.check("edge-key", limit, window_seconds, record=record)

    assert result == expected_info
    assert requested_urls == []
    assert fake.loaded_scripts == []
    assert fake.evalsha_calls == []
    assert fake.eval_calls == []


@pytest.mark.parametrize(
    (
        "window_seconds",
        "record",
        "expected_window_ms",
        "expected_tail",
        "eval_response",
        "expected_info",
    ),
    [
        (0.0005, True, "1", (), [1, 4, 0], RateLimitInfo(True, 4, 0)),
        (0.001, False, "1", ("peek",), [1, 5, 0], RateLimitInfo(True, 5, 0)),
        (0.0019, True, "1", (), [0, 0, 1], RateLimitInfo(False, 0, 1)),
        (0.002, False, "2", ("peek",), [1, 3, 0], RateLimitInfo(True, 3, 0)),
        (1, True, "1000", (), [1, -2, 0], RateLimitInfo(True, 0, 0)),
        (60, False, "60000", ("peek",), [1, 5, 0], RateLimitInfo(True, 5, 0)),
    ],
)
@pytest.mark.asyncio
async def test_positive_windows_pass_clamped_milliseconds_to_evalsha(
    window_seconds: Any,
    record: bool,
    expected_window_ms: str,
    expected_tail: tuple[str, ...],
    eval_response: list[int],
    expected_info: RateLimitInfo,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        redis_strategy,
        "time",
        SimpleNamespace(time=lambda: _FIXED_NOW_SECONDS),
    )
    fake = _FakeRedisClient(default_response=eval_response)
    requested_urls = _install_client(fake)
    strategy = RedisSlidingWindowStrategy(_LIMITER_URL)

    result = await strategy.check("edge-key", 5, window_seconds, record=record)

    assert result == expected_info
    assert requested_urls == [_LIMITER_URL]
    assert len(fake.loaded_scripts) == 1
    assert "ZREMRANGEBYSCORE" in fake.loaded_scripts[0]
    assert "PEXPIRE" in fake.loaded_scripts[0]
    assert fake.eval_calls == []
    assert len(fake.evalsha_calls) == 1
    call = fake.evalsha_calls[0]
    assert call[:6] == (
        _SCRIPT_DIGEST,
        1,
        "rate-limit:edge-key",
        "5",
        _FIXED_NOW_MS,
        expected_window_ms,
    )
    assert _is_hex_nonce(call[6])
    assert call[7:] == expected_tail


@pytest.mark.asyncio
async def test_warm_script_sha_fast_path_bypasses_contended_lock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        redis_strategy,
        "time",
        SimpleNamespace(time=lambda: _FIXED_NOW_SECONDS),
    )
    load_started = asyncio.Event()
    load_release = asyncio.Event()
    fake = _FakeRedisClient(
        responses={
            "rate-limit:a": [1, 4, 0],
            "rate-limit:b": [1, 3, 0],
            "rate-limit:c": [1, 2, 0],
        },
        load_started=load_started,
        load_release=load_release,
    )
    requested_urls = _install_client(fake)
    strategy = RedisSlidingWindowStrategy(_LIMITER_URL)
    pending: list[asyncio.Task[RateLimitInfo]] = []

    try:
        task_a = asyncio.create_task(strategy.check("a", 5, 60))
        pending.append(task_a)
        await asyncio.wait_for(load_started.wait(), _WAIT_LIMIT_SECONDS)

        task_b = asyncio.create_task(strategy.check("b", 5, 60))
        pending.append(task_b)
        await _yield_once()
        await _yield_once()

        # Schedule resumption before releasing task_a so this coroutine runs
        # ahead of woken task_b and exercises the warm-cache fast path.
        loop = asyncio.get_running_loop()
        after_task_a: asyncio.Future[None] = loop.create_future()
        loop.call_soon(after_task_a.set_result, None)
        load_release.set()
        await after_task_a

        result_c = await strategy.check("c", 5, 60)
        result_a, result_b = await asyncio.gather(task_a, task_b)
    finally:
        load_release.set()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    assert requested_urls == [_LIMITER_URL]
    assert len(fake.loaded_scripts) == 1
    assert "ZREMRANGEBYSCORE" in fake.loaded_scripts[0]
    assert "PEXPIRE" in fake.loaded_scripts[0]
    assert fake.eval_calls == []
    assert [call[2] for call in fake.evalsha_calls] == [
        "rate-limit:a",
        "rate-limit:c",
        "rate-limit:b",
    ]
    for call, expected_key in zip(
        fake.evalsha_calls,
        ("rate-limit:a", "rate-limit:c", "rate-limit:b"),
        strict=True,
    ):
        assert call[:6] == (
            _SCRIPT_DIGEST,
            1,
            expected_key,
            "5",
            _FIXED_NOW_MS,
            "60000",
        )
        assert _is_hex_nonce(call[6])
        assert call[7:] == ()
    assert len({call[6] for call in fake.evalsha_calls}) == 3
    assert result_a == RateLimitInfo(True, 4, 0)
    assert result_b == RateLimitInfo(True, 3, 0)
    assert result_c == RateLimitInfo(True, 2, 0)
