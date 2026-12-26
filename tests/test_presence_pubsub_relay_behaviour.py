"""Behavioral contracts for strict presence cache invalidation and bridge shutdown."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable
from types import SimpleNamespace

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import RedisError

from tests.helpers.log_events import captured_log_events

_CHAT_ID = "6f1c2f55-9a43-4f57-9a0e-0d8c4c1b7a10"
_FIRST_USER = "b0b4a1d2-3c55-4d1c-8f53-2f7a9a0d6e21"
_SECOND_USER = "d4e5f6a7-1b2c-4d3e-9f01-23456789abcd"
_MAX_BATCH_SIZE = 128


class _RecordingCache:
    def __init__(
        self,
        *,
        enabled: bool = True,
        scope: str = "shared",
        error: Exception | None = None,
    ) -> None:
        self.enabled = enabled
        self.scope = scope
        self.error = error
        self.lookups = 0
        self.invalidated: list[tuple[str, ...]] = []

    def __call__(self) -> _RecordingCache:
        self.lookups += 1
        return self

    async def invalidate_strict(self, *keys: str) -> str:
        self.invalidated.append(keys)
        if self.error is not None:
            raise self.error
        return self.scope


class _IdlePubSub:
    def __init__(self) -> None:
        self.subscribed: list[str] = []
        self.events: list[str] = []
        self.listening = asyncio.Event()

    async def subscribe(self, channel: str) -> None:
        self.subscribed.append(channel)

    async def listen(self) -> AsyncIterator[dict[str, object]]:
        self.listening.set()
        await asyncio.Event().wait()
        yield {}

    async def unsubscribe(self, channel: str) -> None:
        self.events.append(f"unsubscribe:{channel}")

    async def close(self) -> None:
        self.events.append("close")


class _BusClient:
    def __init__(self) -> None:
        self.stream = _IdlePubSub()
        self.closed = 0

    def pubsub(self) -> _IdlePubSub:
        return self.stream

    async def aclose(self) -> None:
        self.closed += 1


class _LegacyCloseClient:
    def __init__(self, *, async_close: bool) -> None:
        self.stream = _IdlePubSub()
        self.closed = 0
        if async_close:

            async def close() -> None:
                self.closed += 1

        else:

            def close() -> None:
                self.closed += 1

        self.close = close

    def pubsub(self) -> _IdlePubSub:
        return self.stream


class _NoCloseClient:
    def __init__(self) -> None:
        self.stream = _IdlePubSub()

    def pubsub(self) -> _IdlePubSub:
        return self.stream


class _FailingCloseClient(_BusClient):
    def __init__(self, error: Exception) -> None:
        super().__init__()
        self.error = error

    async def aclose(self) -> None:
        self.closed += 1
        raise self.error


def _configure_presence(monkeypatch: pytest.MonkeyPatch, *, url: str | None) -> None:
    from app.api.ws import presence

    configured = SimpleNamespace(
        presence_pubsub_enabled=True,
        presence_pubsub_channel="presence:test",
        cache_redis_url=url,
        redis_pool_size=5,
    )
    monkeypatch.setattr(presence, "settings", configured)


def _install_fallback_clients(
    monkeypatch: pytest.MonkeyPatch, clients: list[object]
) -> list[tuple[str, dict[str, object]]]:
    from app.api.ws import presence

    opened: list[tuple[str, dict[str, object]]] = []

    async def failing_shared_client() -> None:
        raise RedisConnectionError("shared client unavailable")

    def fake_from_url(url: str, **options: object) -> object:
        opened.append((url, options))
        return clients[len(opened) - 1]

    monkeypatch.setattr("app.deps.cache.get_cache_client", failing_shared_client)
    monkeypatch.setattr(presence.Redis, "from_url", fake_from_url)
    return opened


@pytest.fixture
async def started_tasks() -> AsyncIterator[Callable[[], set[asyncio.Task[object]]]]:
    earlier = asyncio.all_tasks()

    def collect() -> set[asyncio.Task[object]]:
        current = asyncio.current_task()
        return asyncio.all_tasks() - earlier - ({current} if current else set())

    try:
        yield collect
    finally:
        leftover = collect()
        for task in leftover:
            task.cancel()
        if leftover:
            await asyncio.gather(*leftover, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_version", [None, True, False, "3", 3.0])
@pytest.mark.parametrize(
    ("chat_id", "people"),
    [
        (_CHAT_ID, [_FIRST_USER]),
        (_CHAT_ID, []),
        ("not-a-uuid", [_FIRST_USER]),
        ("not-a-uuid", []),
    ],
)
async def test_strict_invalidation_checks_version_type_before_other_inputs(
    monkeypatch: pytest.MonkeyPatch,
    bad_version: object,
    chat_id: str,
    people: list[str],
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache()
    monkeypatch.setattr(presence, "get_cache", cache)

    with pytest.raises(ValueError) as exc_info:
        await presence.invalidate_participant_caches_strict(
            chat_id,
            people,
            bad_version,
        )

    assert str(exc_info.value) == "Invalid cache key version"
    assert cache.lookups == 0
    assert cache.invalidated == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_batch",
    [
        [],
        (_FIRST_USER,),
        _FIRST_USER,
        [str(uuid.UUID(int=n)) for n in range(1, _MAX_BATCH_SIZE + 2)],
    ],
)
async def test_strict_invalidation_checks_batch_shape_before_identifiers(
    monkeypatch: pytest.MonkeyPatch,
    bad_batch: object,
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache()
    monkeypatch.setattr(presence, "get_cache", cache)

    with pytest.raises(ValueError) as exc_info:
        await presence.invalidate_participant_caches_strict(
            "not-a-uuid",
            bad_batch,
            1,
        )

    assert str(exc_info.value) == "Invalid participant cache batch"
    assert cache.lookups == 0
    assert cache.invalidated == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("chat_id", "people", "expected_message"),
    [
        (None, [_FIRST_USER], "Invalid participant cache identifier"),
        ("", [_FIRST_USER], "Invalid participant cache identifier"),
        ("invalid", [_FIRST_USER], "Invalid participant cache identifier"),
        (_CHAT_ID, [None], "Invalid participant cache identifier"),
        (_CHAT_ID, ["invalid"], "Invalid participant cache identifier"),
        (_CHAT_ID.upper(), [_FIRST_USER], "Non-canonical participant cache identifier"),
        (
            _CHAT_ID.replace("-", ""),
            [_FIRST_USER],
            "Non-canonical participant cache identifier",
        ),
        (
            _CHAT_ID,
            [f"{{{_FIRST_USER}}}"],
            "Non-canonical participant cache identifier",
        ),
        (
            _CHAT_ID,
            [f"urn:uuid:{_FIRST_USER}"],
            "Non-canonical participant cache identifier",
        ),
        (
            _CHAT_ID,
            [_FIRST_USER, _FIRST_USER],
            "Duplicate participant cache identifier",
        ),
        (
            _CHAT_ID,
            [uuid.UUID(_FIRST_USER), _FIRST_USER],
            "Duplicate participant cache identifier",
        ),
    ],
)
async def test_strict_invalidation_rejects_bad_or_duplicate_identifiers(
    monkeypatch: pytest.MonkeyPatch,
    chat_id: str | None,
    people: list[object],
    expected_message: str,
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache()
    monkeypatch.setattr(presence, "get_cache", cache)

    with pytest.raises(ValueError) as exc_info:
        await presence.invalidate_participant_caches_strict(chat_id, people, 3)

    assert str(exc_info.value) == expected_message
    assert cache.lookups == 0
    assert cache.invalidated == []


@pytest.mark.asyncio
@pytest.mark.parametrize("out_of_range_version", [0, -1, 2**31])
async def test_strict_invalidation_rejects_out_of_range_version(
    monkeypatch: pytest.MonkeyPatch,
    out_of_range_version: int,
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache()
    monkeypatch.setattr(presence, "get_cache", cache)

    with pytest.raises(ValueError) as exc_info:
        await presence.invalidate_participant_caches_strict(
            _CHAT_ID, [_FIRST_USER], out_of_range_version
        )

    assert str(exc_info.value) == "Invalid cache key version"
    assert cache.lookups == 0
    assert cache.invalidated == []


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["shared", "process_only", "disabled"])
async def test_strict_invalidation_invalidates_ordered_keys_and_returns_scope(
    monkeypatch: pytest.MonkeyPatch,
    scope: str,
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache(enabled=scope != "disabled", scope=scope)
    monkeypatch.setattr(presence, "get_cache", cache)

    reached = await presence.invalidate_participant_caches_strict(
        uuid.UUID(_CHAT_ID),
        [uuid.UUID(_FIRST_USER), _SECOND_USER],
        3,
    )

    assert reached == scope
    assert cache.lookups == 1
    assert cache.invalidated == [
        (
            "v3:chat:6f1c2f55-9a43-4f57-9a0e-0d8c4c1b7a10:participants",
            "v3:user:b0b4a1d2-3c55-4d1c-8f53-2f7a9a0d6e21:presence_audience",
            "v3:user:d4e5f6a7-1b2c-4d3e-9f01-23456789abcd:presence_audience",
        )
    ]


@pytest.mark.asyncio
async def test_strict_invalidation_accepts_min_max_version_and_chat_as_participant(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache(scope="shared")
    monkeypatch.setattr(presence, "get_cache", cache)

    first_scope = await presence.invalidate_participant_caches_strict(
        _CHAT_ID, [_CHAT_ID], 1
    )
    max_scope = await presence.invalidate_participant_caches_strict(
        _CHAT_ID, [_FIRST_USER], 2**31 - 1
    )

    assert first_scope == "shared"
    assert max_scope == "shared"
    assert cache.invalidated == [
        (
            "v1:chat:6f1c2f55-9a43-4f57-9a0e-0d8c4c1b7a10:participants",
            "v1:user:6f1c2f55-9a43-4f57-9a0e-0d8c4c1b7a10:presence_audience",
        ),
        (
            "v2147483647:chat:6f1c2f55-9a43-4f57-9a0e-0d8c4c1b7a10:participants",
            "v2147483647:user:b0b4a1d2-3c55-4d1c-8f53-2f7a9a0d6e21:presence_audience",
        ),
    ]


@pytest.mark.asyncio
async def test_strict_invalidation_accepts_full_batch_of_128_participants(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache(scope="shared")
    monkeypatch.setattr(presence, "get_cache", cache)
    participants = [str(uuid.UUID(int=n)) for n in range(1, _MAX_BATCH_SIZE + 1)]

    reached = await presence.invalidate_participant_caches_strict(
        _CHAT_ID, participants, 3
    )

    assert reached == "shared"
    assert len(cache.invalidated) == 1
    keys = cache.invalidated[0]
    assert len(keys) == 129
    assert keys[0] == "v3:chat:6f1c2f55-9a43-4f57-9a0e-0d8c4c1b7a10:participants"
    assert keys[1] == "v3:user:00000000-0000-0000-0000-000000000001:presence_audience"
    assert keys[-1] == "v3:user:00000000-0000-0000-0000-000000000080:presence_audience"


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_scope", ["unknown", ""])
async def test_strict_invalidation_rejects_unknown_scope_and_propagates_backend_error(
    monkeypatch: pytest.MonkeyPatch,
    bad_scope: str,
) -> None:
    from app.api.ws import presence
    from app.deps.cache import StrictCacheInvalidationError

    bad_cache = _RecordingCache(scope=bad_scope)
    monkeypatch.setattr(presence, "get_cache", bad_cache)

    with pytest.raises(StrictCacheInvalidationError) as unknown_err:
        await presence.invalidate_participant_caches_strict(_CHAT_ID, [_FIRST_USER], 3)

    assert str(unknown_err.value) == "Unknown strict cache invalidation scope"

    failing_cache = _RecordingCache(
        error=StrictCacheInvalidationError("backend offline")
    )
    monkeypatch.setattr(presence, "get_cache", failing_cache)

    with pytest.raises(StrictCacheInvalidationError) as backend_err:
        await presence.invalidate_participant_caches_strict(_CHAT_ID, [_FIRST_USER], 3)

    assert str(backend_err.value) == "backend offline"


@pytest.mark.asyncio
async def test_shutdown_before_initialize_is_safe_and_leaves_no_tasks(
    started_tasks: Callable[[], set[asyncio.Task[object]]],
) -> None:
    from app.api.ws import presence

    bridge = presence.PresencePubSub()

    await bridge.shutdown()
    await bridge.shutdown()

    assert started_tasks() == set()


@pytest.mark.asyncio
async def test_shutdown_stops_listener_without_closing_borrowed_client(
    monkeypatch: pytest.MonkeyPatch,
    started_tasks: Callable[[], set[asyncio.Task[object]]],
) -> None:
    from app.api.ws import presence

    _configure_presence(monkeypatch, url=None)
    borrowed = _BusClient()
    bridge = presence.PresencePubSub()

    await bridge.initialize(borrowed)
    try:
        await borrowed.stream.listening.wait()
    finally:
        await bridge.shutdown()
    await bridge.shutdown()

    assert borrowed.stream.subscribed == ["presence:test"]
    assert borrowed.stream.events == ["unsubscribe:presence:test", "close"]
    assert borrowed.closed == 0
    assert started_tasks() == set()


@pytest.mark.asyncio
async def test_shutdown_cancels_listener_started_without_running(
    monkeypatch: pytest.MonkeyPatch,
    started_tasks: Callable[[], set[asyncio.Task[object]]],
) -> None:
    from app.api.ws import presence

    _configure_presence(monkeypatch, url=None)
    borrowed = _BusClient()
    bridge = presence.PresencePubSub()

    await bridge.initialize(borrowed)
    await bridge.shutdown()

    assert borrowed.stream.subscribed == []
    assert borrowed.closed == 0
    assert started_tasks() == set()


@pytest.mark.asyncio
async def test_shutdown_closes_owned_client_once_and_allows_clean_restart(
    monkeypatch: pytest.MonkeyPatch,
    started_tasks: Callable[[], set[asyncio.Task[object]]],
) -> None:
    from app.api.ws import presence

    _configure_presence(monkeypatch, url="redis://cache.invalid/0")
    first = _BusClient()
    second = _BusClient()
    opened = _install_fallback_clients(monkeypatch, [first, second])
    bridge = presence.PresencePubSub()

    await bridge.initialize()
    try:
        await first.stream.listening.wait()
    finally:
        await bridge.shutdown()
    await bridge.shutdown()

    assert first.stream.events == ["unsubscribe:presence:test", "close"]
    assert first.closed == 1
    assert started_tasks() == set()

    await bridge.initialize()
    try:
        await second.stream.listening.wait()
    finally:
        await bridge.shutdown()

    assert len(opened) == 2
    assert opened[0] == (
        "redis://cache.invalid/0",
        {"decode_responses": True, "max_connections": 5},
    )
    assert opened[1] == (
        "redis://cache.invalid/0",
        {"decode_responses": True, "max_connections": 5},
    )
    assert second.closed == 1
    assert started_tasks() == set()


@pytest.mark.asyncio
@pytest.mark.parametrize("async_close", [False, True], ids=["sync", "async"])
async def test_shutdown_uses_close_when_owned_client_lacks_aclose(
    monkeypatch: pytest.MonkeyPatch,
    async_close: bool,
    started_tasks: Callable[[], set[asyncio.Task[object]]],
) -> None:
    from app.api.ws import presence

    _configure_presence(monkeypatch, url="redis://cache.invalid/0")
    client = _LegacyCloseClient(async_close=async_close)
    _install_fallback_clients(monkeypatch, [client])
    bridge = presence.PresencePubSub()

    await bridge.initialize()
    try:
        await client.stream.listening.wait()
    finally:
        await bridge.shutdown()
    await bridge.shutdown()

    assert client.closed == 1
    assert started_tasks() == set()


@pytest.mark.asyncio
async def test_shutdown_handles_owned_client_without_close_methods(
    monkeypatch: pytest.MonkeyPatch,
    started_tasks: Callable[[], set[asyncio.Task[object]]],
) -> None:
    from app.api.ws import presence

    _configure_presence(monkeypatch, url="redis://cache.invalid/0")
    first = _NoCloseClient()
    second = _BusClient()
    opened = _install_fallback_clients(monkeypatch, [first, second])
    bridge = presence.PresencePubSub()

    await bridge.initialize()
    try:
        await first.stream.listening.wait()
    finally:
        await bridge.shutdown()

    await bridge.initialize()
    try:
        await second.stream.listening.wait()
    finally:
        await bridge.shutdown()

    assert len(opened) == 2
    assert second.closed == 1
    assert started_tasks() == set()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "error_name"),
    [
        (RedisError("redis failure"), "RedisError"),
        (ConnectionError("socket reset"), "ConnectionError"),
        (TimeoutError("close timed out"), "TimeoutError"),
        (OSError("broken pipe"), "OSError"),
    ],
)
async def test_shutdown_logs_and_suppresses_owned_client_close_errors(
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
    error_name: str,
    started_tasks: Callable[[], set[asyncio.Task[object]]],
) -> None:
    from app.api.ws import presence

    _configure_presence(monkeypatch, url="redis://cache.invalid/0")
    failing = _FailingCloseClient(error)
    replacement = _BusClient()
    opened = _install_fallback_clients(monkeypatch, [failing, replacement])
    bridge = presence.PresencePubSub()

    await bridge.initialize()
    try:
        await failing.stream.listening.wait()
    finally:
        with captured_log_events(presence) as logged:
            await bridge.shutdown()

    assert failing.closed == 1
    assert logged == [
        {
            "event": "Failed closing presence fallback Redis client: %s",
            "log_level": "debug",
            "positional_args": (error_name,),
        }
    ]
    assert started_tasks() == set()

    await bridge.initialize()
    try:
        await replacement.stream.listening.wait()
    finally:
        await bridge.shutdown()

    assert len(opened) == 2
    assert replacement.closed == 1
    assert started_tasks() == set()
