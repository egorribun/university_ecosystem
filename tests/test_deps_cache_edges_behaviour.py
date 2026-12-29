"""Edge cases for strict cache keys, ETag quoting, and tiered cache behaviour."""

from __future__ import annotations

from collections.abc import Generator
from types import SimpleNamespace

import pytest

from app.deps import cache as module
from app.deps.cache import (
    BaseCache,
    CacheEntry,
    MemoryCache,
    NullCache,
    StrictCacheInvalidationError,
    StrictInvalidationScope,
    TieredCache,
)


class _SteppingClock:
    def __init__(self, values: list[float]) -> None:
        self._values = values
        self._index = 0

    def __call__(self) -> float:
        value = self._values[min(self._index, len(self._values) - 1)]
        self._index += 1
        return value


class _NextTick:
    def __await__(self) -> Generator[None]:
        yield


class _StaticL2Cache(BaseCache):
    def __init__(self, entry: CacheEntry) -> None:
        self._entry = entry

    async def get(self, key: str) -> CacheEntry | None:
        return self._entry


class _FailingStrictCache(BaseCache):
    def __init__(self, error: Exception) -> None:
        self._error = error
        self.calls: list[tuple[str, ...]] = []

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        self.calls.append(keys)
        raise self._error


class _DeferredStrictCache(BaseCache):
    def __init__(self) -> None:
        self.finished = False
        self.calls: list[tuple[str, ...]] = []

    async def invalidate_strict(self, *keys: str) -> StrictInvalidationScope:
        self.calls.append(keys)
        for _ in range(3):
            await _NextTick()
        self.finished = True
        return "shared"


@pytest.mark.asyncio
async def test_strict_invalidation_accepts_uppercase_x_exact_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    memory = MemoryCache()
    await memory.set("user:X1", "one")
    await memory.set("KEY_X", "two")
    await memory.set("X", "three")
    await memory.set("keep:1", "four")

    assert await memory.invalidate_strict("user:X1", "KEY_X", "X") == "process_only"
    assert await memory.get("user:X1") is None
    assert await memory.get("KEY_X") is None
    assert await memory.get("X") is None
    kept = await memory.get("keep:1")
    assert kept is not None
    assert kept.payload == "four"

    monkeypatch.setattr(module, "settings", SimpleNamespace(cache_enabled=False))
    assert await NullCache().invalidate_strict("user:X1", "KEY_X", "X") == "disabled"


@pytest.mark.parametrize(
    "bad_key",
    ["", "*", "?", "[", "]", "user:*", "user:?", "user:[1", "user:1]"],
)
@pytest.mark.asyncio
async def test_strict_invalidation_rejects_empty_and_wildcard_keys_before_delete(
    bad_key: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    memory = MemoryCache()
    await memory.set("user:X1", "keep")

    with pytest.raises(
        ValueError, match=r"^Strict cache invalidation accepts only exact keys$"
    ):
        await memory.invalidate_strict("user:X1", bad_key)

    entry = await memory.get("user:X1")
    assert entry is not None
    assert entry.payload == "keep"

    monkeypatch.setattr(module, "settings", SimpleNamespace(cache_enabled=False))
    with pytest.raises(
        ValueError, match=r"^Strict cache invalidation accepts only exact keys$"
    ):
        await NullCache().invalidate_strict("user:X1", bad_key)


@pytest.mark.parametrize(
    ("etag", "expected"),
    [
        ("", ""),
        ("   ", '""'),
        ("abc", '"abc"'),
        (" abc ", '"abc"'),
        ('"abc"', '"abc"'),
        (' "abc" ', '"abc"'),
        ('"abc', '""abc"'),
        (' "abc ', '""abc"'),
        ('abc"', '"abc""'),
        (' abc" ', '"abc""'),
    ],
)
def test_format_etag_quotes_unpaired_and_unquoted_values(
    etag: str, expected: str
) -> None:
    assert module.format_etag(etag) == expected


@pytest.mark.parametrize(
    ("stored_at", "ttl_seconds"),
    [
        (float("inf"), 0.0),
        (float("-inf"), 0.0),
        (float("nan"), 0.0),
        (100.0, float("inf")),
        (100.0, float("-inf")),
        (100.0, float("nan")),
    ],
)
@pytest.mark.asyncio
async def test_tiered_get_rejects_non_finite_l2_timestamps_without_promoting(
    stored_at: float,
    ttl_seconds: float,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(module.time_module, "time", lambda: 100.0)
    l1 = MemoryCache(default_ttl=60)
    l2_entry = CacheEntry(
        etag="tag",
        payload={"k": 1},
        stored_at=stored_at,
        ttl_seconds=ttl_seconds,
    )
    tiered = TieredCache(l1, _StaticL2Cache(l2_entry))

    assert await tiered.get("item:1") is None
    assert await l1.get("item:1") is None


@pytest.mark.asyncio
async def test_tiered_get_does_not_promote_below_one_second_margin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _SteppingClock([108.5, 108.5, 109.5])
    monkeypatch.setattr(module.time_module, "time", clock)
    l1 = MemoryCache(default_ttl=60)
    entry = CacheEntry(
        etag="tag",
        payload={"k": 1},
        stored_at=100.0,
        ttl_seconds=10.0,
    )
    tiered = TieredCache(l1, _StaticL2Cache(entry))

    result = await tiered.get("item:1")

    assert result == entry
    assert await l1.get("item:1") is None


@pytest.mark.asyncio
async def test_tiered_get_promotes_when_one_second_remains_at_promotion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _SteppingClock([108.5, 108.5, 109.0, 109.5, 110.0])
    monkeypatch.setattr(module.time_module, "time", clock)
    l1 = MemoryCache(default_ttl=60)
    entry = CacheEntry(
        etag="tag",
        payload={"k": 1},
        stored_at=100.0,
        ttl_seconds=10.0,
    )
    tiered = TieredCache(l1, _StaticL2Cache(entry))

    result = await tiered.get("item:1")

    assert result == entry
    assert await l1.get("item:1") == entry
    assert await l1.get("item:1") is None


@pytest.mark.asyncio
async def test_tiered_strict_invalidation_waits_for_l2_when_l1_fails() -> None:
    l1 = _FailingStrictCache(StrictCacheInvalidationError("l1 boom"))
    l2 = _DeferredStrictCache()
    tiered = TieredCache(l1, l2)

    with pytest.raises(StrictCacheInvalidationError, match=r"^l1 boom$"):
        await tiered.invalidate_strict("user:1", "user:1")

    assert l1.calls == [("user:1",)]
    assert l2.calls == [("user:1",)]
    assert l2.finished is True


@pytest.mark.asyncio
async def test_tiered_strict_invalidation_rejects_wildcards_first() -> None:
    l1 = _FailingStrictCache(StrictCacheInvalidationError("l1 boom"))
    l2 = _DeferredStrictCache()
    tiered = TieredCache(l1, l2)

    with pytest.raises(
        ValueError, match=r"^Strict cache invalidation accepts only exact keys$"
    ):
        await tiered.invalidate_strict("user:1", "user:*")

    assert l1.calls == []
    assert l2.calls == []
    assert l2.finished is False
