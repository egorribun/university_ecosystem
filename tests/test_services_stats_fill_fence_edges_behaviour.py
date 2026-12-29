"""Behavioural checks for stats fill fence cache entry metadata."""

from __future__ import annotations

import json
import time
from types import SimpleNamespace

import pytest
from fakeredis.aioredis import FakeRedis

from app.deps import cache as cache_module
from app.deps.cache import (
    MemoryCache,
    RedisCache,
    TieredCache,
    cache_payload_etag,
)
from app.services import stats_fill_fence
from app.services.stats_fill_fence import StatsFillFence

KEY = "stats:grades:7:90d"
TOKEN = "a" * 32
MARKER_PAYLOAD = "~stats-fill-v1:" + TOKEN
RESERVATION_TTL = 15
COMPLETE_TTL = 120
FIXED_TIME = 1_700_000_000.0


def _freeze_fence_clock(monkeypatch: pytest.MonkeyPatch, now: float) -> None:
    fake_clock = SimpleNamespace(
        time=lambda: now,
        perf_counter=time.perf_counter,
    )
    monkeypatch.setattr(stats_fill_fence, "time", fake_clock)
    monkeypatch.setattr(cache_module, "time_module", fake_clock)


def _attach_fake_redis(
    monkeypatch: pytest.MonkeyPatch,
    default_ttl: int = 120,
) -> tuple[RedisCache, FakeRedis, list[tuple[str, str, bool, int | None]]]:
    client = FakeRedis(decode_responses=True)
    real_set = client.set
    set_calls: list[tuple[str, str, bool, int | None]] = []

    async def spy_set(
        name: str,
        value: str,
        *,
        ex: int | None = None,
        nx: bool = False,
    ) -> object:
        set_calls.append((name, value, nx, ex))
        return await real_set(name, value, ex=ex, nx=nx)

    async def get_client() -> FakeRedis:
        return client

    redis_cache = RedisCache(url="unused", default_ttl=default_ttl)
    monkeypatch.setattr(client, "set", spy_set)
    monkeypatch.setattr(redis_cache, "_get_client", get_client)
    return redis_cache, client, set_calls


@pytest.mark.asyncio
async def test_redis_reservation_stores_non_promotable_metadata_and_physical_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze_fence_clock(monkeypatch, FIXED_TIME)
    redis_cache, client, set_calls = _attach_fake_redis(monkeypatch)
    try:
        reserved = await StatsFillFence(redis_cache).reserve(
            KEY, TOKEN, RESERVATION_TTL
        )
        assert reserved is True
        assert len(set_calls) == 1
        name, raw, nx, ex = set_calls[0]
        assert name == KEY
        assert nx is True
        assert ex == RESERVATION_TTL

        envelope: object = json.loads(raw)
        expected_etag = cache_payload_etag(MARKER_PAYLOAD)
        assert isinstance(envelope, dict)
        assert envelope == {
            "etag": expected_etag,
            "payload": MARKER_PAYLOAD,
            "stored_at": 1.0,
            "ttl_seconds": 1.0,
        }
        assert type(envelope["stored_at"]) is float
        assert type(envelope["ttl_seconds"]) is float

        assert await client.get(KEY) == raw
        assert 0 < await client.pttl(KEY) <= 15_000

        entry = await redis_cache.get(KEY)
        assert entry is not None
        assert entry.payload == MARKER_PAYLOAD
        assert entry.etag == expected_etag
        assert entry.stored_at == 1.0
        assert entry.ttl_seconds == 1.0
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_tiered_reservation_is_never_promoted_and_writes_marker_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze_fence_clock(monkeypatch, FIXED_TIME)
    l1 = MemoryCache(default_ttl=60)
    l2, client, set_calls = _attach_fake_redis(monkeypatch)
    tiered = TieredCache(l1, l2)
    try:
        reserved = await StatsFillFence(tiered).reserve(KEY, TOKEN, RESERVATION_TTL)
        assert reserved is True
        assert len(set_calls) == 1
        name, raw, nx, ex = set_calls[0]
        assert name == KEY
        assert nx is True
        assert ex == RESERVATION_TTL

        envelope: object = json.loads(raw)
        assert isinstance(envelope, dict)
        assert envelope == {
            "etag": cache_payload_etag(MARKER_PAYLOAD),
            "payload": MARKER_PAYLOAD,
            "stored_at": 1.0,
            "ttl_seconds": 1.0,
        }
        assert type(envelope["stored_at"]) is float
        assert type(envelope["ttl_seconds"]) is float

        assert await l1.get(KEY) is None
        assert await tiered.get(KEY) is None
        assert await l1.get(KEY) is None
        assert 0 < await client.pttl(KEY) <= 15_000
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_redis_completion_stores_current_timestamp_and_requested_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze_fence_clock(monkeypatch, FIXED_TIME)
    redis_cache, client, _ = _attach_fake_redis(monkeypatch, default_ttl=60)
    fence = StatsFillFence(redis_cache)
    payload = {"count": 42}
    try:
        assert await fence.reserve(KEY, TOKEN, RESERVATION_TTL) is True
        assert await fence.complete(KEY, TOKEN, payload, COMPLETE_TTL) is True

        raw = await client.get(KEY)
        assert raw is not None
        envelope: object = json.loads(raw)
        expected_etag = cache_payload_etag(payload)
        assert isinstance(envelope, dict)
        assert envelope == {
            "etag": expected_etag,
            "payload": payload,
            "stored_at": FIXED_TIME,
            "ttl_seconds": 120.0,
        }
        assert type(envelope["stored_at"]) is float
        assert type(envelope["ttl_seconds"]) is float
        assert 0 < await client.pttl(KEY) <= 120_000

        entry = await redis_cache.get(KEY)
        assert entry is not None
        assert entry.payload == payload
        assert entry.etag == expected_etag
        assert entry.stored_at == FIXED_TIME
        assert entry.ttl_seconds == 120.0
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_memory_reservation_stores_current_timestamp_and_requested_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze_fence_clock(monkeypatch, FIXED_TIME)
    cache = MemoryCache(default_ttl=120)
    reserved = await StatsFillFence(cache).reserve(KEY, TOKEN, RESERVATION_TTL)
    assert reserved is True

    entry = await cache.get(KEY)
    assert entry is not None
    assert entry.payload == MARKER_PAYLOAD
    assert entry.etag == cache_payload_etag(MARKER_PAYLOAD)
    assert entry.stored_at == FIXED_TIME
    assert entry.ttl_seconds == 15.0
