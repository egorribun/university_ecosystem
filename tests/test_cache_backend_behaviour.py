"""What a reader of the cache sees from every backend: values, expiry and outages."""

from __future__ import annotations

import asyncio
import hashlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import fakeredis.aioredis
import pytest
from nats.js.errors import KeyNotFoundError
from redis.exceptions import RedisError

from app.deps import cache as module
from app.deps.cache import (
    BaseCache,
    CacheEntry,
    MemoryCache,
    NatsKVCache,
    NullCache,
    RedisCache,
    RedisClusterCache,
    StrictCacheInvalidationError,
    TieredCache,
)
from tests.helpers.log_events import captured_log_events

NOW = 1_800_000_000.0


def _short_digest(encoded_key: bytes) -> str:
    """How a key is named in logs: the first 16 hex digits of its SHA-256."""
    return hashlib.sha256(encoded_key).hexdigest()[:16]


# The bytes of "user:\udcff" when a lone surrogate is let through.
PLAIN_DIGEST = _short_digest(b"user:\xed\xb3\xbf")


class Clock:
    def __init__(self, now: float = NOW) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def clock(monkeypatch):
    fake = Clock()
    monkeypatch.setattr(module.time_module, "time", fake)
    return fake


@pytest.fixture
def commands(monkeypatch):
    """Redis command metrics and cache hit/miss counters, in order."""
    seen: list[tuple] = []
    monkeypatch.setattr(
        module,
        "record_redis_command",
        lambda command, seconds, *, success: seen.append(
            (command, success, 0 <= seconds < 60)
        ),
    )
    monkeypatch.setattr(
        module, "record_cache_hit", lambda backend: seen.append(("hit", backend))
    )
    monkeypatch.setattr(
        module, "record_cache_miss", lambda backend: seen.append(("miss", backend))
    )
    return seen


def _fake_redis():
    return fakeredis.aioredis.FakeRedis(decode_responses=True)


def _broken_client(error: Exception):
    client = AsyncMock()
    for name in ("get", "set", "delete", "scan"):
        getattr(client, name).side_effect = error
    client.scan_iter = MagicMock(side_effect=error)
    return client


_CLIENTS: dict[str, object] = {}


@pytest.fixture(autouse=True)
def redis_servers(monkeypatch):
    """Opening a client by URL answers with the fake registered for that URL."""
    from redis.asyncio.cluster import RedisCluster

    for factory in (module.Redis, RedisCluster):
        monkeypatch.setattr(factory, "from_url", lambda url, **kwargs: _CLIENTS[url])
    _CLIENTS.clear()
    yield
    _CLIENTS.clear()


def _server(client) -> str:
    url = f"redis://server-{len(_CLIENTS)}.test:6379/0"
    _CLIENTS[url] = client
    return url


def _redis(client, ttl: int = 60) -> RedisCache:
    return RedisCache(url=_server(client), default_ttl=ttl)


def _cluster(client, ttl: int = 60) -> RedisClusterCache:
    return RedisClusterCache(url=_server(client), default_ttl=ttl)


BACKENDS = pytest.mark.parametrize(
    ("build", "label"),
    [(_redis, "Redis cache"), (_cluster, "Redis cluster")],
    ids=["single", "cluster"],
)


def _envelope(**fields) -> str:
    values = {
        "etag": "tag-1",
        "payload": {"name": "value"},
        "stored_at": NOW - 5,
        "ttl_seconds": 30.0,
    }
    values.update(fields)
    return json.dumps({k: v for k, v in values.items() if v is not None})


@BACKENDS
@pytest.mark.asyncio
async def test_a_stored_entry_is_read_back_with_its_metadata(
    build, label, clock, commands
):
    client = _fake_redis()
    await client.set("news:1", _envelope())

    entry = await build(client).get("news:1")

    assert entry == CacheEntry(
        etag="tag-1",
        payload={"name": "value"},
        stored_at=NOW - 5,
        ttl_seconds=30.0,
    )
    assert commands == [("hit", "redis"), ("get", True, True)]


@BACKENDS
@pytest.mark.asyncio
async def test_an_absent_key_is_a_miss_and_not_a_failed_command(build, label, commands):
    assert await build(_fake_redis()).get("news:absent") is None

    assert commands == [("miss", "redis"), ("get", True, True)]


@BACKENDS
@pytest.mark.asyncio
async def test_an_entry_without_times_counts_as_written_now(build, label, clock):
    client = _fake_redis()
    await client.set("news:1", _envelope(stored_at=None, ttl_seconds=None))

    entry = await build(client).get("news:1")

    assert (entry.stored_at, entry.ttl_seconds) == (NOW, 0.0)


@pytest.mark.parametrize("etag", [None, ""])
@pytest.mark.asyncio
async def test_an_entry_without_etag_is_not_served(etag, commands):
    client = _fake_redis()
    await client.set("news:1", _envelope(etag=etag))

    assert await _redis(client).get("news:1") is None

    assert commands == [("miss", "redis"), ("get", True, True)]


@pytest.mark.asyncio
async def test_a_damaged_entry_is_deleted_and_reported_by_digest(commands):
    key = "user:\udcff"
    broken = AsyncMock()
    broken.get.return_value = "{not json"

    with captured_log_events(module) as events:
        assert await _redis(broken).get(key) is None

    broken.delete.assert_awaited_once_with(key)
    assert events == [
        {
            "event": "Invalid cache payload, dropping",
            "log_level": "debug",
            "cache_key_fingerprint": PLAIN_DIGEST,
        }
    ]


@pytest.mark.asyncio
async def test_a_damaged_cluster_entry_is_a_miss_reported_by_digest(commands):
    client = AsyncMock()
    client.get.return_value = "{not json"

    with captured_log_events(module) as events:
        assert await _cluster(client).get("user:\udcff") is None

    assert events == [
        {
            "event": "Invalid cache payload in cluster",
            "log_level": "debug",
            "cache_key_fingerprint": PLAIN_DIGEST,
        }
    ]
    assert commands == [("get", False, True)]


@pytest.mark.parametrize("error", [RedisError("down"), OSError("down")])
@BACKENDS
@pytest.mark.asyncio
async def test_an_unreachable_server_reads_as_a_miss_with_a_warning(
    build, label, error, commands
):
    with captured_log_events(module) as events:
        assert await build(_broken_client(error)).get("user:\udcff") is None

    assert events == [
        {
            "event": f"{label} get failed",
            "log_level": "warning",
            "cache_key_fingerprint": PLAIN_DIGEST,
            "error_type": type(error).__name__,
        }
    ]
    assert commands == [("get", False, True)]


@pytest.mark.parametrize(
    ("default_ttl", "ttl", "kept_for"),
    [
        (60, None, 60),
        (60, 15, 15),
        (60, 1, 1),
        (60, 0, None),
        (60, -5, None),
        (0, None, None),
        (-5, None, None),
    ],
)
@BACKENDS
@pytest.mark.asyncio
async def test_a_written_entry_expires_after_the_requested_time(
    build, label, default_ttl, ttl, kept_for, clock, commands
):
    client = _fake_redis()
    cache = build(client, default_ttl)

    entry = await cache.set("news:1", {"b": 2, "a": 1}, ttl=ttl)

    assert await client.ttl("news:1") == (kept_for or -1)
    assert entry.stored_at == NOW
    assert entry.ttl_seconds == float(kept_for or 0)
    assert entry.payload == {"a": 1, "b": 2}
    assert json.loads(await client.get("news:1")) == {
        "etag": entry.etag,
        "payload": {"a": 1, "b": 2},
        "stored_at": NOW,
        "ttl_seconds": float(kept_for or 0),
    }
    assert commands == [("set", True, True)]


@BACKENDS
@pytest.mark.asyncio
async def test_the_etag_depends_only_on_the_content(build, label):
    cache = build(_fake_redis())

    first = await cache.set("news:1", {"a": 1, "b": 2})
    reordered = await cache.set("news:2", {"b": 2, "a": 1})
    other = await cache.set("news:3", {"a": 1, "b": 3})

    assert first.etag == reordered.etag == module.cache_payload_etag({"a": 1, "b": 2})
    assert other.etag != first.etag
    assert len(first.etag) == 64


@BACKENDS
@pytest.mark.asyncio
async def test_a_failed_write_still_returns_the_value_and_warns(build, label, commands):
    with captured_log_events(module) as events:
        entry = await build(_broken_client(OSError("down"))).set(
            "user:\udcff", {"a": 1}
        )

    assert entry.payload == {"a": 1}
    assert entry.etag
    assert entry.ttl_seconds == 60.0
    assert events == [
        {
            "event": f"{label} set failed",
            "log_level": "warning",
            "cache_key_fingerprint": PLAIN_DIGEST,
            "error_type": "OSError",
        }
    ]
    assert commands == [("set", False, True)]


@BACKENDS
@pytest.mark.asyncio
async def test_invalidation_removes_named_keys_and_pattern_matches_only(
    build, label, commands
):
    client = _fake_redis()
    wanted = [f"news:list:{number}" for number in range(250)]
    for key in [*wanted, "news:1", "news:2", "events:1"]:
        await client.set(key, "x")

    await build(client).invalidate("", "news:1", "news:list:*")

    assert sorted(await client.keys("*")) == ["events:1", "news:2"]
    assert commands == [("invalidate", True, True)]


@BACKENDS
@pytest.mark.asyncio
async def test_invalidating_nothing_does_not_reach_the_server(build, label, commands):
    client = _broken_client(OSError("down"))

    with captured_log_events(module) as events:
        await build(client).invalidate()
        await build(client).invalidate("")

    assert events == []
    assert commands == []
    assert client.mock_calls == []


@pytest.mark.asyncio
async def test_cluster_invalidation_deletes_one_key_per_command():
    """Keys of one call may live in different hash slots."""
    client = AsyncMock()

    async def matches(match, count):
        for key in ("news:list:1", "news:list:2"):
            yield key

    client.scan_iter = matches

    await _cluster(client).invalidate("news:1", "news:2", "news:list:*")

    assert [call.args for call in client.delete.await_args_list] == [
        ("news:1",),
        ("news:2",),
        ("news:list:1",),
        ("news:list:2",),
    ]


@BACKENDS
@pytest.mark.asyncio
async def test_a_failed_invalidation_is_reported_with_at_most_five_digests(
    build, label, commands
):
    keys = ["user:\udcff"] + [f"news:{number}" for number in range(7)]

    with captured_log_events(module) as events:
        await build(_broken_client(RedisError("down"))).invalidate(*keys)

    (event,) = events
    digests = event.pop("cache_key_fingerprints")
    assert event == {
        "event": f"{label} invalidate failed",
        "log_level": "warning",
        "cache_key_count": 8,
        "error_type": "RedisError",
    }
    assert len(digests) == 5
    assert digests[0] == PLAIN_DIGEST
    assert len(set(digests)) == 5
    assert commands == [("invalidate", False, True)]


@BACKENDS
@pytest.mark.asyncio
async def test_strict_invalidation_confirms_a_shared_delete(build, label):
    client = _fake_redis()
    await client.set("news:1", "x")
    await client.set("news:2", "x")
    cache = build(client)

    assert await cache.invalidate_strict("news:1", "news:1") == "shared"
    assert await client.keys("*") == ["news:2"]
    assert await cache.invalidate_strict() == "shared"


@pytest.mark.parametrize(
    ("build", "message"),
    [
        (_redis, "Redis invalidation failed"),
        (_cluster, "Redis cluster invalidation failed"),
    ],
    ids=["single", "cluster"],
)
@pytest.mark.asyncio
async def test_strict_invalidation_fails_loudly_when_the_server_does(build, message):
    failure = RedisError("down")

    with pytest.raises(StrictCacheInvalidationError, match=f"^{message}$") as raised:
        await build(_broken_client(failure)).invalidate_strict("news:1")

    assert raised.value.__cause__ is failure


@pytest.mark.parametrize("key", ["", "news:*", "news:?", "news:[1", "news:1]"])
@pytest.mark.asyncio
async def test_strict_invalidation_refuses_patterns_before_deleting(key):
    client = _fake_redis()
    await client.set("news:1", "x")

    with pytest.raises(
        ValueError, match=r"^Strict cache invalidation accepts only exact keys$"
    ):
        await _redis(client).invalidate_strict("news:1", key)

    assert await client.keys("*") == ["news:1"]


@pytest.mark.asyncio
async def test_a_backend_without_strict_support_says_so():
    with pytest.raises(
        StrictCacheInvalidationError, match=r"^Strict invalidation is unsupported$"
    ):
        await BaseCache().invalidate_strict("news:1")
    with pytest.raises(ValueError, match="exact keys"):
        await BaseCache().invalidate_strict("news:*")


@pytest.mark.parametrize(("enabled", "outcome"), [(False, "disabled"), (True, None)])
@pytest.mark.asyncio
async def test_a_missing_backend_is_only_accepted_when_caching_is_off(
    enabled, outcome, monkeypatch
):
    monkeypatch.setattr(module, "settings", SimpleNamespace(cache_enabled=enabled))

    if outcome:
        assert await NullCache().invalidate_strict("news:1") == outcome
    else:
        with pytest.raises(
            StrictCacheInvalidationError,
            match=r"^Enabled cache has no configured backend$",
        ):
            await NullCache().invalidate_strict("news:1")
    with pytest.raises(ValueError, match="exact keys"):
        await NullCache().invalidate_strict("news:*")


@pytest.mark.asyncio
async def test_the_disabled_cache_hands_the_value_back_without_keeping_it(clock):
    cache = NullCache()

    entry = await cache.set("news:1", {"a": 1}, 30)

    assert entry == CacheEntry(etag="", payload={"a": 1}, stored_at=NOW)
    assert await cache.get("news:1") is None


@pytest.mark.parametrize(
    ("factory", "options"),
    [
        (RedisCache, {"encoding": "utf-8", "retry_on_timeout": True}),
        (RedisClusterCache, {}),
    ],
    ids=["single", "cluster"],
)
@pytest.mark.asyncio
async def test_one_client_with_bounded_timeouts_is_opened_on_first_use(
    factory, options, monkeypatch
):
    opened = []

    def from_url(url, **kwargs):
        opened.append((url, kwargs))
        return MagicMock()

    if factory is RedisCache:
        monkeypatch.setattr(module.Redis, "from_url", from_url)
        monkeypatch.setattr(module, "settings", SimpleNamespace(redis_pool_size=7))
        options = {**options, "max_connections": 7}
    else:
        from redis.asyncio.cluster import RedisCluster

        monkeypatch.setattr(RedisCluster, "from_url", from_url)
    cache = factory(url="redis://cache.test:6379/0", default_ttl=60)

    first = await cache.get_client()

    assert await cache.get_client() is first
    assert opened == [
        (
            "redis://cache.test:6379/0",
            {
                "decode_responses": True,
                "health_check_interval": 30,
                "socket_timeout": 5.0,
                "socket_connect_timeout": 5.0,
                **options,
            },
        )
    ]


@pytest.mark.asyncio
async def test_the_pool_size_defaults_to_twenty_connections(monkeypatch):
    opened = []
    monkeypatch.setattr(
        module.Redis, "from_url", lambda url, **kwargs: opened.append(kwargs)
    )
    monkeypatch.setattr(module, "settings", SimpleNamespace())

    await RedisCache(url="redis://cache.test", default_ttl=60)._get_client()

    assert opened[0]["max_connections"] == 20


@pytest.mark.asyncio
async def test_without_cluster_support_a_single_server_client_is_opened(monkeypatch):
    opened = []
    monkeypatch.setitem(__import__("sys").modules, "redis.asyncio.cluster", None)
    monkeypatch.setattr(
        module.Redis,
        "from_url",
        lambda url, **kwargs: opened.append((url, kwargs)) or "single",
    )
    cache = RedisClusterCache(url="redis://cache.test", default_ttl=60)

    with captured_log_events(module) as events:
        assert await cache.get_client() == "single"

    assert opened == [
        (
            "redis://cache.test",
            {
                "decode_responses": True,
                "health_check_interval": 30,
                "socket_timeout": 5.0,
                "socket_connect_timeout": 5.0,
            },
        )
    ]
    assert events == [
        {
            "event": "redis cluster not available, fallback to single",
            "log_level": "warning",
        }
    ]


class _ClosedByAclose:
    def __init__(self, error=None):
        self.closed = []
        self.error = error

    async def aclose(self):
        self.closed.append("aclose")
        if self.error:
            raise self.error

    async def close(self):
        self.closed.append("close")


class _ClosedByAwaitedClose:
    def __init__(self):
        self.closed = []

    async def close(self):
        self.closed.append("close")


@pytest.mark.parametrize(
    ("client_type", "how"),
    [(_ClosedByAclose, "aclose"), (_ClosedByAwaitedClose, "close")],
)
@BACKENDS
@pytest.mark.asyncio
async def test_closing_releases_the_client_once(
    build, label, client_type, how, commands
):
    client = client_type()
    cache = build(client)
    await cache.get_client()

    await cache.close()
    await cache.close()

    assert client.closed == [how]
    # The released client is forgotten: the next use opens a new one.
    successor = object()
    _CLIENTS[next(iter(_CLIENTS))] = successor
    assert await cache.get_client() is successor
    assert commands == [("close", True, True)]


@pytest.mark.asyncio
async def test_closing_accepts_a_client_with_a_plain_close():
    client = SimpleNamespace(close=MagicMock(return_value=None))
    cache = _redis(client)
    await cache.get_client()

    await cache.close()

    client.close.assert_called_once_with()


@pytest.mark.parametrize(
    ("build", "message"),
    [
        (_redis, "Failed to close Redis client"),
        (_cluster, "Failed to close Redis cluster client"),
    ],
    ids=["single", "cluster"],
)
@pytest.mark.parametrize(
    "error", [RedisError("x"), OSError("x"), AttributeError("x")], ids=type
)
@pytest.mark.asyncio
async def test_a_failing_close_is_reported_and_swallowed(
    build, message, error, commands
):
    cache = build(_ClosedByAclose(error))
    await cache.get_client()

    with captured_log_events(module) as events:
        await cache.close()

    assert events == [{"event": message, "log_level": "debug", "exc_info": True}]
    assert commands == [("close", False, True)]


# -- in-process cache ---------------------------------------------------------


@pytest.mark.parametrize(
    ("configured", "capacity"), [(None, 1000), (0, 1000), (3, 10), (11, 11)]
)
@pytest.mark.asyncio
async def test_the_memory_cache_holds_a_bounded_number_of_entries(configured, capacity):
    cache = MemoryCache() if configured is None else MemoryCache(max_size=configured)

    for number in range(capacity + 1):
        await cache.set(f"k{number}", number)

    assert await cache.get("k0") is None
    assert (await cache.get("k1")).payload == 1
    assert (await cache.get(f"k{capacity}")).payload == capacity


@pytest.mark.asyncio
async def test_the_least_recently_used_entry_is_dropped_first():
    cache = MemoryCache(max_size=10)
    for number in range(10):
        await cache.set(f"k{number}", number)
    await cache.get("k0")
    await cache.set("k1", "again")

    await cache.set("new-1", 1)
    await cache.set("new-2", 2)

    assert [await cache.get(f"k{n}") is None for n in range(4)] == [
        False,
        False,
        True,
        True,
    ]


@pytest.mark.parametrize(
    ("default_ttl", "ttl", "lifetime"),
    [(60, None, 60), (60, 5, 5), (60, 1, 1), (60, 0, 0), (0, None, 0), (-3, None, 0)],
)
@pytest.mark.asyncio
async def test_a_memory_entry_lives_until_its_deadline(
    default_ttl, ttl, lifetime, clock
):
    cache = MemoryCache(default_ttl=default_ttl)
    written = await cache.set("news:1", {"a": 1}, ttl=ttl)

    assert written.ttl_seconds == float(lifetime)
    assert written.stored_at == NOW
    assert written.etag == module.cache_payload_etag({"a": 1})
    if lifetime:
        clock.now = NOW + lifetime - 0.5
        assert await cache.get("news:1") == written
        clock.now = NOW + lifetime
        assert await cache.get("news:1") is None
        clock.now = NOW
        assert await cache.get("news:1") is None
    else:
        clock.now = NOW + 10**6
        assert await cache.get("news:1") == written


@pytest.mark.parametrize(
    ("l1_ttl", "requested", "lifetime"),
    [
        (60, None, 60),
        (60, 30, 30),
        (60, 61, 60),
        (60, 0, 60),
        (0, 90, 90),
        (0, None, 0),
    ],
)
@pytest.mark.asyncio
async def test_the_first_level_copy_never_outlives_its_own_limit(
    l1_ttl, requested, lifetime, clock
):
    l1 = MemoryCache(default_ttl=l1_ttl)
    tiered = TieredCache(l1, _redis(_fake_redis()))

    await tiered.set("news:1", {"a": 1}, ttl=requested)

    local = await l1.get("news:1")
    assert local.payload == {"a": 1}
    assert local.ttl_seconds == float(lifetime)
    assert local.stored_at == NOW
    if lifetime:
        clock.now = NOW + lifetime
        assert await l1.get("news:1") is None


@pytest.mark.parametrize(
    ("l1_ttl", "shared_ttl", "age", "local_for"),
    [
        (60, 30.0, 0, 30),
        (10, 30.0, 0, 10),
        (0, 30.0, 0, 30),
        (60, 0.0, 0, 60),
        (0, 0.0, 0, 0),
        (60, 30.0, 29, 1),
        (60, 30.0, 29.5, None),
    ],
)
@pytest.mark.asyncio
async def test_a_shared_hit_is_copied_locally_no_longer_than_it_stays_valid(
    l1_ttl, shared_ttl, age, local_for, clock
):
    client = _fake_redis()
    await client.set("news:1", _envelope(stored_at=NOW - age, ttl_seconds=shared_ttl))
    l1 = MemoryCache(default_ttl=l1_ttl)

    entry = await TieredCache(l1, _redis(client)).get("news:1")

    assert entry.payload == {"name": "value"}
    local = await l1.get("news:1")
    if local_for is None:
        assert local is None
        return
    assert local == entry
    if local_for:
        clock.now = NOW + local_for - 0.5
        assert await l1.get("news:1") is not None
        clock.now = NOW + local_for
        assert await l1.get("news:1") is None
    else:
        clock.now = NOW + 10**6
        assert await l1.get("news:1") is not None


class _Shared(BaseCache):
    def __init__(self, entry):
        self.entry = entry

    async def get(self, key):
        return self.entry


def _shared_entry(stored_at=NOW, ttl_seconds=30.0):
    return CacheEntry(
        etag="tag", payload=1, stored_at=stored_at, ttl_seconds=ttl_seconds
    )


@pytest.mark.parametrize(
    "fields",
    [
        {"stored_at": True},
        {"stored_at": "1"},
        {"stored_at": float("inf")},
        {"stored_at": float("nan")},
        {"stored_at": NOW - 30},
        {"stored_at": NOW - 31},
        {"stored_at": 10**400},
        {"ttl_seconds": True},
        {"ttl_seconds": "30"},
        {"ttl_seconds": -1},
        {"ttl_seconds": float("inf")},
        {"ttl_seconds": float("nan")},
        {"stored_at": 1.7e308, "ttl_seconds": 1.7e308},
    ],
)
@pytest.mark.asyncio
async def test_a_shared_entry_with_unusable_times_is_not_served(fields, clock):
    l1 = MemoryCache(default_ttl=60)

    result = await TieredCache(l1, _Shared(_shared_entry(**fields))).get("news:1")

    assert result is None
    assert await l1.get("news:1") is None


@pytest.mark.parametrize("ttl_seconds", [0, 1, 0.0])
@pytest.mark.asyncio
async def test_a_shared_entry_at_the_edge_of_validity_is_served(ttl_seconds, clock):
    entry = _shared_entry(ttl_seconds=ttl_seconds)

    result = await TieredCache(MemoryCache(), _Shared(entry)).get("news:1")

    assert result == entry


@pytest.mark.parametrize(("ttl_seconds", "copied"), [(0.0, True), (30.0, False)])
@pytest.mark.asyncio
async def test_another_kind_of_first_level_only_takes_entries_without_deadline(
    ttl_seconds, copied, clock
):
    l1 = AsyncMock(spec=BaseCache)
    l1.get.return_value = None
    entry = _shared_entry(ttl_seconds=ttl_seconds)

    assert await TieredCache(l1, _Shared(entry)).get("news:1") == entry

    if copied:
        l1.set.assert_awaited_once_with("news:1", 1)
    else:
        l1.set.assert_not_awaited()


@pytest.mark.asyncio
async def test_the_first_level_answers_without_asking_the_shared_one():
    l1 = MemoryCache()
    await l1.set("news:1", "local")
    l2 = AsyncMock(spec=BaseCache)

    assert (await TieredCache(l1, l2).get("news:1")).payload == "local"

    l2.get.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_write_reaches_both_levels_with_the_requested_time():
    l1 = AsyncMock(spec=BaseCache)
    l2 = AsyncMock(spec=BaseCache)

    result = await TieredCache(l1, l2).set("news:1", "value", 15)

    assert result is l2.set.return_value
    l2.set.assert_awaited_once_with("news:1", "value", 15)
    l1.set.assert_awaited_once_with("news:1", "value", 15)


@pytest.mark.parametrize(
    ("first", "second", "scope"),
    [
        ("shared", "shared", "shared"),
        ("disabled", "shared", "shared"),
        ("process_only", "shared", "shared"),
        ("process_only", "disabled", "process_only"),
        ("disabled", "process_only", "process_only"),
        ("disabled", "disabled", "disabled"),
    ],
)
@pytest.mark.asyncio
async def test_two_level_strict_invalidation_reports_the_widest_scope(
    first, second, scope
):
    l1, l2 = AsyncMock(spec=BaseCache), AsyncMock(spec=BaseCache)
    l1.invalidate_strict.return_value = first
    l2.invalidate_strict.return_value = second

    assert await TieredCache(l1, l2).invalidate_strict("a", "a", "b") == scope

    l1.invalidate_strict.assert_awaited_once_with("a", "b")
    l2.invalidate_strict.assert_awaited_once_with("a", "b")


@pytest.mark.parametrize(
    ("result", "error", "message"),
    [
        ("everywhere", None, "^Unknown tier cache invalidation scope$"),
        (None, StrictCacheInvalidationError("second level"), "^second level$"),
    ],
)
@pytest.mark.asyncio
async def test_two_level_strict_invalidation_never_hides_a_failure(
    result, error, message
):
    l1, l2 = AsyncMock(spec=BaseCache), AsyncMock(spec=BaseCache)
    l1.invalidate_strict.return_value = "shared"
    l2.invalidate_strict.return_value = result
    l2.invalidate_strict.side_effect = error

    with pytest.raises(StrictCacheInvalidationError, match=message):
        await TieredCache(l1, l2).invalidate_strict("a")


@pytest.mark.asyncio
async def test_memory_invalidation_removes_named_keys_and_matches():
    cache = MemoryCache()
    for key in ("news:1", "news:list:1", "news:list:2", "events:1"):
        await cache.set(key, 1)

    await cache.invalidate()
    await cache.invalidate("news:1", "news:absent", "news:list:*")

    assert await cache.get("news:1") is None
    assert await cache.get("news:list:1") is None
    assert await cache.get("news:list:2") is None
    assert await cache.get("events:1") is not None


@pytest.mark.parametrize("shared_required", [False, True])
@pytest.mark.asyncio
async def test_memory_strict_invalidation_covers_only_this_process(shared_required):
    cache = MemoryCache(strict_shared_required=shared_required)
    await cache.set("news:1", 1)

    if shared_required:
        with pytest.raises(
            StrictCacheInvalidationError,
            match=r"^Configured shared cache is unavailable$",
        ):
            await cache.invalidate_strict("news:1")
    else:
        assert await cache.invalidate_strict("news:1") == "process_only"

    assert await cache.get("news:1") is None


@pytest.mark.asyncio
async def test_a_memory_cache_needs_no_shared_level_unless_told_to():
    assert await MemoryCache().invalidate_strict("news:1") == "process_only"


# -- NATS key-value store -------------------------------------------------------


def _broker(bucket, *, connected: bool = True) -> SimpleNamespace:
    return SimpleNamespace(
        is_connected=connected,
        connect=AsyncMock(),
        js=SimpleNamespace(key_value=AsyncMock(return_value=bucket)),
    )


@pytest.fixture
def nats_cache(monkeypatch):
    def build(kv) -> NatsKVCache:
        monkeypatch.setattr("app.core.nats_broker.broker", _broker(kv))
        return NatsKVCache(bucket="ue_cache", default_ttl=60)

    return build


@pytest.mark.parametrize(
    ("age", "ttl_seconds", "served"),
    [(29, 30.0, True), (30, 30.0, False), (10**6, 0.0, True), (0.5, 1.0, True)],
)
@pytest.mark.asyncio
async def test_a_nats_entry_is_served_until_its_deadline(
    age, ttl_seconds, served, clock, nats_cache
):
    kv = AsyncMock()
    kv.get.return_value = SimpleNamespace(
        value=_envelope(stored_at=NOW - age, ttl_seconds=ttl_seconds).encode()
    )

    entry = await nats_cache(kv).get("news:1")

    kv.get.assert_awaited_once_with("news=3a1")
    assert (entry is not None) is served
    if served:
        assert entry == CacheEntry(
            etag="tag-1",
            payload={"name": "value"},
            stored_at=NOW - age,
            ttl_seconds=ttl_seconds,
        )


@pytest.mark.asyncio
async def test_a_nats_entry_without_metadata_counts_as_new_and_unbounded(
    clock, nats_cache
):
    kv = AsyncMock()
    kv.get.return_value = SimpleNamespace(value=b'{"payload": 1}')

    entry = await nats_cache(kv).get("news:1")

    assert entry == CacheEntry(etag="", payload=1, stored_at=NOW, ttl_seconds=0.0)


@pytest.mark.asyncio
async def test_a_failed_nats_read_is_a_miss_reported_by_digest(nats_cache):
    kv = AsyncMock()
    kv.get.side_effect = OSError("down")

    with captured_log_events(module) as events:
        assert await nats_cache(kv).get("news:1") is None

    assert events == [
        {
            "event": "NATS KV get failed",
            "log_level": "debug",
            "cache_key_fingerprint": _short_digest(b"news:1"),
            "error_type": "OSError",
        }
    ]


@pytest.mark.asyncio
async def test_a_nats_write_stores_what_the_reader_gets_back(clock, nats_cache):
    kv = AsyncMock()
    cache = nats_cache(kv)

    written = await cache.set("news:1", {"name": "value"}, ttl=30)
    kv.get.return_value = SimpleNamespace(value=kv.put.await_args.args[1])

    assert await cache.get("news:1") == written
    assert (written.stored_at, written.ttl_seconds) == (NOW, 30.0)
    assert kv.put.await_args.args[0] == "news=3a1"


@pytest.mark.asyncio
async def test_a_failed_nats_write_still_answers_and_is_reported_by_digest(
    clock, nats_cache
):
    kv = AsyncMock()
    kv.put.side_effect = OSError("down")

    with captured_log_events(module) as events:
        written = await nats_cache(kv).set("news:1", [1])

    assert written.payload == [1]
    assert events == [
        {
            "event": "NATS KV set failed",
            "log_level": "warning",
            "cache_key_fingerprint": _short_digest(b"news:1"),
            "error_type": "OSError",
        }
    ]


@pytest.mark.asyncio
async def test_a_strict_nats_invalidation_deletes_every_key_or_says_why(nats_cache):
    kv = AsyncMock()
    kv.delete.side_effect = [KeyNotFoundError(), None]

    assert await nats_cache(kv).invalidate_strict("news:1", "news:2") == "shared"
    assert [call.args for call in kv.delete.await_args_list] == [
        ("news=3a1",),
        ("news=3a2",),
    ]

    failure = OSError("down")
    kv.delete.side_effect = failure
    with pytest.raises(
        StrictCacheInvalidationError, match=r"^NATS KV invalidation failed$"
    ) as refused:
        await nats_cache(kv).invalidate_strict("news:1")
    assert refused.value.__cause__ is failure


@pytest.mark.asyncio
async def test_the_nats_bucket_is_opened_once_after_connecting():
    bucket = AsyncMock()
    broker = _broker(bucket, connected=False)

    async def take_a_turn() -> None:
        # One turn of the loop: the second caller arrives while this one connects.
        await asyncio.sleep(0)

    broker.connect.side_effect = take_a_turn
    cache = NatsKVCache(bucket="ue_cache", default_ttl=60)

    with patch("app.core.nats_broker.broker", broker):
        scopes = await asyncio.gather(
            cache.invalidate_strict("news:1"), cache.invalidate_strict("news:2")
        )

    assert scopes == ["shared", "shared"]
    assert bucket.delete.await_count == 2
    broker.connect.assert_awaited_once_with()
    broker.js.key_value.assert_awaited_once_with(bucket="ue_cache")


@pytest.mark.asyncio
async def test_a_broker_without_jetstream_is_an_unavailable_cache():
    broker = SimpleNamespace(is_connected=True, connect=AsyncMock(), js=None)

    with (
        patch("app.core.nats_broker.broker", broker),
        pytest.raises(
            StrictCacheInvalidationError,
            match=r"^NATS KV invalidation failed$",
        ) as refused,
    ):
        await NatsKVCache(bucket="ue_cache", default_ttl=60).invalidate_strict("a:1")

    assert isinstance(refused.value.__cause__, module.CacheBackendUnavailable)
    assert str(refused.value.__cause__) == "NATS JetStream not initialized"
    broker.connect.assert_not_awaited()


# -- retention bounds ----------------------------------------------------------


@pytest.mark.parametrize(
    ("bucket_ttl", "bounded"),
    [(1, True), (60, True), (61, False), (0, False), (None, False), (True, False)],
)
@pytest.mark.asyncio
async def test_a_nats_bucket_must_expire_entries_within_the_bound(
    bucket_ttl, bounded, nats_cache
):
    kv = AsyncMock()
    kv.status.return_value = SimpleNamespace(ttl=bucket_ttl)

    assert await module.supports_bounded_retention(nats_cache(kv), 60) is bounded


@pytest.mark.asyncio
async def test_retention_of_tiers_needs_both_of_them(nats_cache):
    kv = AsyncMock()
    kv.status.side_effect = OSError("down")
    memory = MemoryCache(default_ttl=60, max_size=8)

    assert await module.supports_bounded_retention(memory, 60) is True
    assert await module.supports_bounded_retention(TieredCache(memory, memory), 60)
    assert not await module.supports_bounded_retention(nats_cache(kv), 60)
    assert not await module.supports_bounded_retention(
        TieredCache(memory, nats_cache(kv)), 60
    )
    assert not await module.supports_bounded_retention(
        TieredCache(nats_cache(kv), memory), 60
    )
    assert not await module.supports_bounded_retention(BaseCache(), 60)


@pytest.mark.parametrize(
    ("bound", "default", "near", "tiered", "expected"),
    [
        (100, 50, 10, False, 50),
        (40, 50, 10, False, 40),
        (100, 50, 10, True, 10),
        (100, 0, 0, True, 100),
        (100, 1, 0, False, 1),
    ],
)
def test_the_shortest_configured_lifetime_wins_within_the_bound(
    bound, default, near, tiered, expected
):
    memory = MemoryCache(default_ttl=60, max_size=8)
    cache = TieredCache(memory, memory) if tiered else memory
    config = SimpleNamespace(
        cache_default_ttl_seconds=default, cache_l1_ttl_seconds=near
    )

    with patch.object(module, "settings", config):
        assert module.bounded_cache_ttl(cache, bound) == expected


# -- choosing and sharing the backend ------------------------------------------


def _settings(**values) -> SimpleNamespace:
    base = {
        "cache_enabled": True,
        "cache_backend": "redis",
        "cache_redis_url": "redis://cache.test",
        "cache_default_ttl_seconds": 45,
        "cache_l1_ttl_seconds": 7,
        "cache_nats_bucket": "bucket-a",
    }
    base.update(values)
    return SimpleNamespace(**{k: v for k, v in base.items() if v is not Ellipsis})


async def _describe(cache) -> tuple:
    """Say where the backend keeps its entries and for how long."""
    if isinstance(cache, TieredCache):
        return ("tiered", await _describe(cache.l1), await _describe(cache.l2))
    if isinstance(cache, NullCache):
        return ("NullCache",)
    if isinstance(cache, MemoryCache):
        ttl = (await cache.set("probe", 1)).ttl_seconds
        try:
            await cache.invalidate_strict("probe")
        except StrictCacheInvalidationError:
            return ("memory", ttl, True)
        return ("memory", ttl, False)
    if isinstance(cache, NatsKVCache):
        bucket = AsyncMock()
        broker = _broker(bucket)
        with patch("app.core.nats_broker.broker", broker):
            ttl = (await cache.set("probe", 1)).ttl_seconds
        return ("nats", broker.js.key_value.await_args.kwargs["bucket"], ttl)
    client = _CLIENTS["redis://cache.test"] = AsyncMock()
    assert await cache.get_client() is client
    return ("redis", "redis://cache.test", (await cache.set("probe", 1)).ttl_seconds)


_REDIS = ("redis", "redis://cache.test", 45)


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        ({"cache_enabled": False}, ("NullCache",)),
        ({}, _REDIS),
        ({"cache_backend": ...}, _REDIS),
        ({"cache_backend": "  Redis "}, _REDIS),
        ({"cache_backend": "memory", "cache_backend_normalized": "redis"}, _REDIS),
        ({"cache_backend": "memory"}, ("memory", 45, False)),
        ({"cache_redis_url": "  "}, ("NullCache",)),
        ({"cache_redis_url": None}, ("NullCache",)),
        ({"cache_redis_url": " redis://cache.test "}, _REDIS),
        (
            {"cache_backend": "tiered"},
            ("tiered", ("memory", 7, False), _REDIS),
        ),
        (
            {"cache_backend": "tiered", "cache_l1_ttl_seconds": ...},
            ("tiered", ("memory", 60, False), _REDIS),
        ),
        ({"cache_backend": "tiered", "cache_redis_url": ""}, ("memory", 7, True)),
        ({"cache_backend": "tiered", "cache_redis_url": None}, ("memory", 7, True)),
        ({"cache_backend": "nats"}, ("nats", "bucket-a", 45)),
        (
            {"cache_backend": "nats", "cache_nats_bucket": ...},
            ("nats", "ue_cache", 45),
        ),
        (
            {"cache_default_ttl_seconds": ...},
            ("redis", "redis://cache.test", 0),
        ),
        (
            {"cache_default_ttl_seconds": None},
            ("redis", "redis://cache.test", 0),
        ),
        ({"cache_backend": "memcached"}, ("NullCache",)),
    ],
)
@pytest.mark.asyncio
async def test_the_configured_backend_is_built(values, expected, monkeypatch):
    monkeypatch.setattr(module, "settings", _settings(**values))

    assert await _describe(module.create_cache_backend()) == expected


def test_the_backend_is_built_once_and_shared(monkeypatch):
    built = []
    monkeypatch.setattr(module, "_cache_backend", None)
    monkeypatch.setattr(
        module, "create_cache_backend", lambda: built.append(1) or MemoryCache()
    )

    first = module.get_cache()

    assert module.get_cache() is first
    assert built == [1]


@pytest.mark.parametrize("wrap", [False, True], ids=["direct", "second-level"])
@pytest.mark.asyncio
async def test_the_raw_client_comes_from_the_redis_level(wrap, monkeypatch):
    client = _fake_redis()
    backend = _redis(client)
    monkeypatch.setattr(
        module,
        "_cache_backend",
        TieredCache(MemoryCache(), backend) if wrap else backend,
    )

    assert await module.get_cache_client() is client


@pytest.mark.parametrize(
    "backend",
    [MemoryCache(), TieredCache(MemoryCache(), MemoryCache())],
    ids=["memory", "tiered-memory"],
)
@pytest.mark.asyncio
async def test_a_backend_without_redis_offers_no_raw_client(backend, monkeypatch):
    monkeypatch.setattr(module, "_cache_backend", backend)

    with pytest.raises(RuntimeError) as raised:
        await module.get_cache_client()

    assert str(raised.value) == (
        f"Cache backend {type(backend)} does not support direct Redis client access."
    )


@pytest.mark.asyncio
async def test_shutdown_closes_the_backend_once_and_forgets_it(monkeypatch):
    backend = AsyncMock(spec=BaseCache)
    monkeypatch.setattr(module, "_cache_backend", backend)

    await module.shutdown_cache()
    await module.shutdown_cache()

    backend.close.assert_awaited_once_with()
    assert module._cache_backend is None


@pytest.mark.asyncio
async def test_shutdown_closes_each_level_of_a_two_level_cache_once(monkeypatch):
    l1, l2 = AsyncMock(spec=BaseCache), AsyncMock(spec=BaseCache)
    monkeypatch.setattr(module, "_cache_backend", TieredCache(l1, l2))

    await module.shutdown_cache()

    l1.close.assert_awaited_once_with()
    l2.close.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_shutdown_also_closes_a_wrapped_second_level(monkeypatch):
    second = SimpleNamespace(close=AsyncMock())
    backend = SimpleNamespace(close=AsyncMock(), l2=second)
    monkeypatch.setattr(module, "_cache_backend", backend)

    await module.shutdown_cache()

    backend.close.assert_awaited_once_with()
    second.close.assert_awaited_once_with()


@pytest.mark.parametrize("version", [1, 2, 2**31 - 1])
def test_a_key_is_placed_in_the_recorded_namespace(version):
    assert module.versioned_key_at("news:1", version) == f"v{version}:news:1"


@pytest.mark.parametrize("version", [0, -1, 2**31, True, 1.0, "1", None])
def test_an_impossible_namespace_version_is_refused(version):
    with pytest.raises(ValueError, match=r"^Invalid cache key version$"):
        module.versioned_key_at("news:1", version)


@pytest.mark.parametrize(
    ("etag", "header", "matched"),
    [
        ("abc", 'W/"abc"', True),
        ("abc", '"x", "abc"', True),
        ("abc", ', ,"abc"', True),
        ("abc", "*", True),
        (" abc ", "abc", True),
        ("abc", '"abcd"', False),
        ("abc", "", False),
        ("abc", None, False),
        ("", "*", False),
        ("abc", '"abc', False),
    ],
)
def test_a_conditional_request_matches_its_etag(etag, header, matched):
    assert module.etag_matches(etag, header) is matched


@pytest.mark.parametrize(
    ("etag", "formatted"),
    [("", ""), ("abc", '"abc"'), (" abc ", '"abc"'), ('"abc"', '"abc"')],
)
def test_an_etag_is_quoted_exactly_once(etag, formatted):
    assert module.format_etag(etag) == formatted
