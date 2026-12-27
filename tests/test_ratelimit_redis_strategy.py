"""Unit tests for the Redis sliding-window rate-limit strategy
(app/core/ratelimit/strategies/redis.py).

Hermetic — a fake client is injected via ``set_rate_limit_client_factory`` (no real
Redis). fakeredis cannot execute Lua/EVALSHA, so the EVALSHA *happy path* is driven
with an ``AsyncMock`` returning canned result vectors; the NoScriptError / Redis-Cluster
"unknown command" / re-raise branches are exercised by configuring the mock's
``side_effect``. Module-global SHA cache + the shared-client pool are reset per test.
"""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
import redis.exceptions as rexc
from redis.exceptions import NoScriptError, ResponseError

from app.core.ratelimit.exceptions import RateLimitStorageUnavailable
from app.core.ratelimit.models import RateLimitInfo
from app.core.ratelimit.strategies import base
from app.core.ratelimit.strategies import redis as redis_strat
from app.core.ratelimit.strategies.base import set_rate_limit_client_factory

URL = "redis://localhost"


@pytest.fixture(autouse=True)
def _reset_redis_strategy_state():
    base._shared_clients.clear()
    base._shared_clients_write_lock = None
    redis_strat._RATE_LIMIT_SHA = None
    yield
    set_rate_limit_client_factory(None)
    base._shared_clients.clear()
    base._shared_clients_write_lock = None
    redis_strat._RATE_LIMIT_SHA = None


def _install(fake) -> None:
    set_rate_limit_client_factory(lambda _url: fake)


def _strategy() -> redis_strat.RedisSlidingWindowStrategy:
    return redis_strat.RedisSlidingWindowStrategy(URL)


@pytest.mark.asyncio
async def test_check_zero_limit_or_window_short_circuits():
    # No client touched — returns before get_shared_client.
    info = await _strategy().check("k", 0, 60)
    assert info.allowed is True and info.retry_after == 0
    info2 = await _strategy().check("k", 5, 0)
    assert info2.allowed is True


@pytest.mark.asyncio
async def test_check_allowed_happy_path_via_evalsha():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.return_value = [1, 5, 0]
    _install(fake)

    info = await _strategy().check("user:1", 10, 60)

    assert info.allowed is True
    assert info.remaining == 5
    assert info.retry_after == 0
    fake.evalsha.assert_awaited_once()
    fake.eval.assert_not_called()


@pytest.mark.asyncio
async def test_check_denied_ceils_retry_after_from_ms():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.return_value = [0, 0, 2500]  # 2500 ms → ceil(2.5) == 3 s
    _install(fake)

    info = await _strategy().check("user:1", 10, 60)

    assert info.allowed is False
    assert info.remaining == 0
    assert info.retry_after == 3


@pytest.mark.asyncio
async def test_check_noscript_invalidates_sha_and_falls_back_to_eval():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = NoScriptError("NOSCRIPT No matching script")
    fake.eval.return_value = [1, 4, 0]
    _install(fake)

    info = await _strategy().check("user:1", 10, 60)

    assert info.allowed is True
    assert info.remaining == 4
    fake.eval.assert_awaited_once()
    assert redis_strat._RATE_LIMIT_SHA is None  # invalidated under lock


@pytest.mark.asyncio
async def test_check_cluster_unknown_command_raises_storage_unavailable():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = ResponseError("unknown command 'EVALSHA'")
    _install(fake)

    with pytest.raises(RateLimitStorageUnavailable):
        await _strategy().check("user:1", 10, 60)


@pytest.mark.asyncio
async def test_check_err_prefixed_response_error_raises_storage_unavailable():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = ResponseError("ERR This Redis command is not allowed")
    _install(fake)

    with pytest.raises(RateLimitStorageUnavailable):
        await _strategy().check("user:1", 10, 60)


@pytest.mark.asyncio
async def test_check_unrelated_response_error_is_reraised():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = ResponseError("WRONGTYPE Operation against a key")
    _install(fake)

    with pytest.raises(ResponseError):
        await _strategy().check("user:1", 10, 60)


@pytest.mark.asyncio
async def test_check_connection_error_is_reraised():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = rexc.ConnectionError("connection refused")
    _install(fake)

    with pytest.raises(rexc.ConnectionError):
        await _strategy().check("user:1", 10, 60)


def test_lua_script_uses_argv4_nonce_instead_of_deterministic_math_random():
    assert "math.random" not in redis_strat._RATE_LIMIT_SCRIPT
    assert "ARGV[4]" in redis_strat._RATE_LIMIT_SCRIPT


@pytest.mark.asyncio
async def test_concurrent_same_ms_calls_pass_distinct_argv4_nonces(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(redis_strat.time, "time", lambda: 1700000000.123)
    seen_nonces: list[str] = []

    async def fake_evalsha(sha, numkeys, key, limit, now_ms, window_ms, nonce):
        seen_nonces.append(nonce)
        return [1, 10 - len(seen_nonces), 0]

    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = fake_evalsha
    _install(fake)

    strat = _strategy()
    results = await asyncio.gather(
        *[strat.check("burst-user", 10, 60) for _ in range(5)]
    )

    assert all(r.allowed for r in results)
    assert len(seen_nonces) == 5
    assert len(set(seen_nonces)) == 5
    assert all(
        len(n) == 16 and all(c in "0123456789abcdef" for c in n) for n in seen_nonces
    )


@pytest.mark.asyncio
async def test_noscript_eval_fallback_also_passes_argv4_nonce():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = NoScriptError("NOSCRIPT No matching script")
    fake.eval.return_value = [1, 4, 0]
    _install(fake)

    info = await _strategy().check("user:1", 10, 60)

    assert info.allowed is True
    eval_args = fake.eval.await_args.args
    # (script, numkeys, redis_key, limit, now_ms, window_ms, nonce)
    assert len(eval_args) == 7
    nonce = eval_args[6]
    assert isinstance(nonce, str) and len(nonce) == 16
    assert eval_args[6] == fake.evalsha.await_args.args[6]


@pytest.mark.parametrize(
    ("limit", "window", "allowance"), [(0, 60, 0), (-3, 60, 0), (7, 0, 7), (7, -1, 7)]
)
@pytest.mark.asyncio
async def test_a_switched_off_limit_allows_without_asking_redis(
    limit, window, allowance
):
    fake = AsyncMock()
    _install(fake)

    info = await _strategy().check("k", limit, window)

    assert info == RateLimitInfo(True, allowance, 0)
    assert fake.mock_calls == []


@pytest.mark.asyncio
async def test_one_request_per_second_is_still_counted():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.return_value = [1, 0, 0]
    _install(fake)

    await _strategy().check("k", 1, 1)

    fake.evalsha.assert_awaited_once()


@pytest.mark.parametrize("flushed", [False, True], ids=["evalsha", "eval"])
@pytest.mark.asyncio
async def test_redis_receives_the_window_of_this_request(flushed, monkeypatch):
    monkeypatch.setattr(redis_strat.time, "time", lambda: 1_800_000_000.25)
    monkeypatch.setattr(redis_strat.secrets, "token_hex", lambda size: "n" * size)
    urls = []
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    if flushed:
        fake.evalsha.side_effect = NoScriptError("gone")
    fake.evalsha.return_value = [1, 4, 0]
    fake.eval.return_value = [1, 4, 0]
    set_rate_limit_client_factory(lambda url: urls.append(url) or fake)

    await _strategy().check("user:1", 10, 60)

    window = (1, "rate-limit:user:1", "10", "1800000000250", "60000", "n" * 8)
    assert urls == [URL]
    fake.script_load.assert_awaited_once_with(redis_strat._RATE_LIMIT_SCRIPT)
    fake.evalsha.assert_awaited_once_with("sha-abc", *window)
    if flushed:
        fake.eval.assert_awaited_once_with(redis_strat._RATE_LIMIT_SCRIPT, *window)


@pytest.mark.asyncio
async def test_concurrent_first_requests_load_the_script_once():
    fake = AsyncMock()

    async def load(script):
        # One turn of the loop: the other requests arrive while this one loads.
        await asyncio.sleep(0)
        return "sha-abc"

    fake.script_load.side_effect = load
    fake.evalsha.return_value = [1, 4, 0]
    _install(fake)

    await asyncio.gather(*[_strategy().check("k", 10, 60) for _ in range(3)])
    await _strategy().check("k", 10, 60)

    assert fake.script_load.await_count == 1
    assert [call.args[0] for call in fake.evalsha.await_args_list] == ["sha-abc"] * 4


@pytest.mark.parametrize(
    ("answer", "expected"),
    [
        ([1, 0, 0], RateLimitInfo(True, 0, 0)),
        ([0, 1, 0], RateLimitInfo(False, 1, 0)),
        ([0, -1, 1001], RateLimitInfo(False, 0, 2)),
    ],
)
@pytest.mark.asyncio
async def test_the_answer_of_redis_is_reported_in_whole_seconds(answer, expected):
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.return_value = answer
    _install(fake)

    assert await _strategy().check("k", 10, 60) == expected


@pytest.mark.parametrize(
    "answer",
    [
        "unknown command 'EVALSHA'",
        "NOSCRIPT No matching script",
        "ERR scripting is disabled",
    ],
)
@pytest.mark.asyncio
async def test_a_server_without_scripting_says_why_the_limit_moved(answer):
    refusal = ResponseError(answer)
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = refusal
    _install(fake)

    with pytest.raises(RateLimitStorageUnavailable) as raised:
        await _strategy().check("k", 10, 60)

    assert str(raised.value) == (
        "Redis Cluster does not support Lua scripting (EVAL/EVALSHA); "
        "falling back to in-process sliding-window strategy."
    )
    assert raised.value.__cause__ is refusal


@pytest.mark.asyncio
async def test_looking_tells_the_script_to_record_nothing():
    fake = AsyncMock()
    fake.script_load.return_value = "sha-abc"
    fake.evalsha.side_effect = NoScriptError("NOSCRIPT No matching script")
    fake.eval.return_value = [1, 10, 0]
    _install(fake)

    info = await _strategy().check("user:1", 10, 60, record=False)

    assert (info.allowed, info.remaining) == (True, 10)
    assert fake.evalsha.await_args.args[7:] == ("peek",)
    assert fake.eval.await_args.args[7:] == ("peek",)
