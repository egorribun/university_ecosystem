"""Security and lifecycle closure for WebSocket presence handling."""

from __future__ import annotations

import asyncio
import json
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from redis.exceptions import (
    ConnectionError as RedisConnectionError,
)
from redis.exceptions import (
    TimeoutError as RedisTimeoutError,
)

from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_presence_audience_reads_each_users_current_membership() -> None:
    from app.api.ws import presence

    first_user, second_user = uuid.uuid4(), uuid.uuid4()
    first_audience, second_audience = {uuid.uuid4()}, {uuid.uuid4()}
    audiences = {
        first_user: first_audience,
        second_user: second_audience,
    }
    repository = MagicMock()
    repository.get_presence_audience = AsyncMock(
        side_effect=lambda user_id: audiences[user_id]
    )

    @asynccontextmanager
    async def fake_session():
        yield MagicMock()

    with (
        patch.object(presence, "async_session", fake_session),
        patch.object(presence, "ChatRepository", return_value=repository),
    ):
        assert await presence._get_presence_audience(first_user) == first_audience
        assert await presence._get_presence_audience(second_user) == second_audience
        assert await presence._get_presence_audience(first_user) == first_audience
        assert await presence._get_presence_audience(second_user) == second_audience

    assert repository.get_presence_audience.await_args_list == [
        ((first_user,),),
        ((second_user,),),
        ((first_user,),),
        ((second_user,),),
    ]


@pytest.mark.asyncio
async def test_listener_skips_malformed_last_seen_and_cleans_up_on_cancel() -> None:
    from app.api.ws import presence

    user_id = uuid.uuid4()
    expected_last_seen = datetime(2026, 10, 1, 9, 0, tzinfo=UTC)
    pubsub_client = MagicMock()
    pubsub_client.subscribe = AsyncMock()
    pubsub_client.unsubscribe = AsyncMock()
    pubsub_client.close = AsyncMock()

    async def messages():
        yield {
            "type": "message",
            "data": json.dumps(
                {
                    "user_id": str(user_id),
                    "active": True,
                    "last_seen": 42,
                    "instance_id": "another-instance",
                }
            ),
        }
        yield {
            "type": "message",
            "data": json.dumps(
                {
                    "user_id": str(user_id),
                    "active": False,
                    "last_seen": expected_last_seen.isoformat(),
                    "instance_id": "another-instance",
                }
            ),
        }
        raise asyncio.CancelledError

    pubsub_client.listen.return_value = messages()
    redis = MagicMock()
    redis.pubsub.return_value = pubsub_client
    listener = presence.PresencePubSub()
    listener._redis = redis
    manager = MagicMock()
    manager.is_online.return_value = True
    manager.broadcast_presence = AsyncMock()

    with (
        patch.object(
            presence,
            "settings",
            SimpleNamespace(presence_pubsub_channel="presence:updates"),
        ),
        patch("app.api.ws.connection_manager.manager", manager),
    ):
        await listener._listen_for_updates()

    assert manager.broadcast_presence.await_args_list == [
        (
            (user_id, True, None),
            {
                "source": presence.PRESENCE_SOURCE_PUBSUB,
                "force": True,
                "publish": False,
            },
        ),
        (
            (user_id, False, expected_last_seen),
            {
                "source": presence.PRESENCE_SOURCE_PUBSUB,
                "force": True,
                "publish": False,
            },
        ),
    ]
    pubsub_client.unsubscribe.assert_awaited_once_with("presence:updates")
    pubsub_client.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_listener_skips_non_object_json_and_continues() -> None:
    from app.api.ws import presence

    user_id = uuid.uuid4()
    pubsub_client = MagicMock()
    pubsub_client.subscribe = AsyncMock()
    pubsub_client.unsubscribe = AsyncMock()
    pubsub_client.close = AsyncMock()

    async def messages():
        yield {"type": "message", "data": json.dumps([])}
        yield {
            "type": "message",
            "data": json.dumps(
                {
                    "user_id": str(user_id),
                    "active": True,
                    "instance_id": "another-instance",
                }
            ),
        }
        raise asyncio.CancelledError

    pubsub_client.listen.return_value = messages()
    redis = MagicMock()
    redis.pubsub.return_value = pubsub_client
    listener = presence.PresencePubSub()
    listener._redis = redis
    manager = MagicMock()
    manager.is_online.return_value = True
    manager.broadcast_presence = AsyncMock()

    with (
        patch.object(
            presence,
            "settings",
            SimpleNamespace(presence_pubsub_channel="presence:updates"),
        ),
        patch("app.api.ws.connection_manager.manager", manager),
    ):
        await listener._listen_for_updates()

    manager.broadcast_presence.assert_awaited_once_with(
        user_id,
        True,
        None,
        source=presence.PRESENCE_SOURCE_PUBSUB,
        force=True,
        publish=False,
    )
    pubsub_client.unsubscribe.assert_awaited_once_with("presence:updates")
    pubsub_client.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_listener_closes_pubsub_when_subscribe_fails() -> None:
    from app.api.ws import presence

    pubsub_client = MagicMock()
    pubsub_client.subscribe = AsyncMock(side_effect=ConnectionError("offline"))
    pubsub_client.close = AsyncMock()
    redis = MagicMock()
    redis.pubsub.return_value = pubsub_client
    listener = presence.PresencePubSub()
    listener._redis = redis

    with patch.object(
        presence,
        "settings",
        SimpleNamespace(presence_pubsub_channel="presence:updates"),
    ):
        await listener._listen_for_updates()

    pubsub_client.subscribe.assert_awaited_once_with("presence:updates")
    pubsub_client.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_listener_tolerates_falsey_pubsub_during_redis_error() -> None:
    from app.api.ws import presence

    class FalseyPubSub:
        def __bool__(self) -> bool:
            return False

        subscribe = AsyncMock(side_effect=RedisConnectionError("unavailable"))
        close = AsyncMock()

    pubsub_client = FalseyPubSub()
    redis = MagicMock()
    redis.pubsub.return_value = pubsub_client
    listener = presence.PresencePubSub()
    listener._redis = redis

    with patch.object(
        presence,
        "settings",
        SimpleNamespace(presence_pubsub_channel="presence:updates"),
    ):
        await listener._listen_for_updates()

    pubsub_client.subscribe.assert_awaited_once_with("presence:updates")
    pubsub_client.close.assert_not_awaited()


@pytest.mark.parametrize(
    ("phase", "redis_error"),
    [
        (phase, redis_error)
        for phase in ("subscribe", "listen")
        for redis_error in (RedisConnectionError, RedisTimeoutError)
    ],
)
@pytest.mark.asyncio
async def test_listener_closes_pubsub_on_redis_specific_failures(
    phase: str,
    redis_error: type[Exception],
) -> None:
    from app.api.ws import presence

    pubsub_client = MagicMock()
    pubsub_client.subscribe = AsyncMock()
    pubsub_client.close = AsyncMock()
    if phase == "subscribe":
        pubsub_client.subscribe.side_effect = redis_error("unavailable")
    else:

        async def failing_messages():
            raise redis_error("unavailable")
            yield  # pragma: no cover

        pubsub_client.listen.return_value = failing_messages()

    redis = MagicMock()
    redis.pubsub.return_value = pubsub_client
    listener = presence.PresencePubSub()
    listener._redis = redis

    with patch.object(
        presence,
        "settings",
        SimpleNamespace(presence_pubsub_channel="presence:updates"),
    ):
        await listener._listen_for_updates()

    pubsub_client.close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("redis_error", [RedisConnectionError, RedisTimeoutError])
async def test_initialize_falls_back_for_redis_specific_errors(
    redis_error: type[Exception],
) -> None:
    from app.api.ws import presence

    fallback_redis = MagicMock()
    listener_task = MagicMock()

    def create_task_without_running(coroutine):
        coroutine.close()
        return listener_task

    settings = SimpleNamespace(
        presence_pubsub_enabled=True,
        cache_redis_url="redis://presence",
        presence_pubsub_channel="presence:updates",
        redis_pool_size=3,
    )
    with (
        patch.object(presence, "settings", settings),
        patch(
            "app.deps.cache.get_cache_client",
            new=AsyncMock(side_effect=redis_error("unavailable")),
        ),
        patch.object(
            presence.Redis, "from_url", return_value=fallback_redis
        ) as from_url,
        patch.object(
            presence.asyncio,
            "create_task",
            side_effect=create_task_without_running,
        ),
    ):
        pubsub = presence.PresencePubSub()
        await pubsub.initialize()

    assert pubsub._redis is fallback_redis
    assert pubsub._pubsub_task is listener_task
    from_url.assert_called_once_with(
        "redis://presence", decode_responses=True, max_connections=3
    )


class _ScriptedPubSub:
    def __init__(self, frames: list[dict[str, object]]) -> None:
        self.frames = frames
        self.subscribe = AsyncMock()

    async def listen(self):
        for frame in self.frames:
            yield frame


@pytest.mark.asyncio
async def test_published_envelope_is_complete_and_ignored_by_its_own_listener() -> None:
    from app.api.ws import presence

    user_id = uuid.uuid4()
    redis = MagicMock()
    redis.publish = AsyncMock()
    bridge = presence.PresencePubSub()
    bridge._redis = redis
    settings = SimpleNamespace(
        presence_pubsub_enabled=True, presence_pubsub_channel="presence-test"
    )
    handler = AsyncMock()

    with (
        patch.object(presence, "settings", settings),
        patch.object(presence, "_handle_presence_pubsub", handler),
    ):
        await bridge.publish({"user_id": user_id, "active": True})
        channel, raw = redis.publish.await_args.args
        redis.pubsub = MagicMock(
            return_value=_ScriptedPubSub([{"type": "message", "data": raw}])
        )
        await bridge._listen_for_updates()

    assert channel == "presence-test"
    assert json.loads(raw) == {
        "user_id": str(user_id),
        "active": True,
        "instance_id": presence._PRESENCE_INSTANCE_ID,
    }
    handler.assert_not_awaited()


@pytest.mark.asyncio
async def test_publish_failure_is_reported_by_error_type_only() -> None:
    from app.api.ws import presence

    bridge = presence.PresencePubSub()
    bridge._redis = MagicMock()
    bridge._redis.publish = AsyncMock(side_effect=RedisConnectionError("secret host"))
    settings = SimpleNamespace(
        presence_pubsub_enabled=True, presence_pubsub_channel="presence-test"
    )

    with (
        patch.object(presence, "settings", settings),
        patch.object(presence, "logger") as log,
    ):
        await bridge.publish({"active": True})

    log.warning.assert_called_once_with(
        "Presence pub/sub publish failed: %s", "ConnectionError"
    )


@pytest.mark.asyncio
async def test_listener_handles_blank_frames_and_reports_only_bad_payloads() -> None:
    from app.api.ws import presence

    valid = {"user_id": str(uuid.uuid4()), "instance_id": "other-pod"}
    pubsub = _ScriptedPubSub(
        [
            {"type": "subscribe", "data": 1},
            {"type": "message", "data": None},
            {"type": "message", "data": ""},
            {"type": "message", "data": "not json"},
            {"type": "message", "data": "[1]"},
            {"type": "message", "data": json.dumps(valid)},
        ]
    )
    bridge = presence.PresencePubSub()
    bridge._redis = MagicMock()
    bridge._redis.pubsub = MagicMock(return_value=pubsub)
    settings = SimpleNamespace(presence_pubsub_channel="presence-test")
    handler = AsyncMock()

    with (
        patch.object(presence, "settings", settings),
        patch.object(presence, "_handle_presence_pubsub", handler),
        patch.object(presence, "logger") as log,
    ):
        await bridge._listen_for_updates()

    pubsub.subscribe.assert_awaited_once_with("presence-test")
    assert [call.args[0] for call in handler.await_args_list] == [{}, {}, valid]
    assert [call.args for call in log.warning.call_args_list] == [
        ("Invalid presence payload received from pubsub",),
        ("Invalid presence payload received from pubsub",),
    ]


@pytest.mark.parametrize(
    ("fields", "active", "last_seen"),
    [
        ({}, False, None),
        ({"active": True}, True, None),
        (
            {"active": False, "last_seen": "2026-03-04T05:06:07+00:00"},
            False,
            datetime(2026, 3, 4, 5, 6, 7, tzinfo=UTC),
        ),
        ({"active": True, "last_seen": "yesterday"}, True, None),
    ],
)
@pytest.mark.asyncio
async def test_remote_presence_is_relayed_only_to_the_connected_user(
    fields: dict[str, object], active: bool, last_seen: datetime | None
) -> None:
    from app.api.ws import connection_manager, presence

    user_id = uuid.uuid4()
    manager = MagicMock()
    manager.is_online = MagicMock(side_effect=lambda candidate: candidate == user_id)
    manager.broadcast_presence = AsyncMock()

    with patch.object(connection_manager, "manager", manager):
        await presence._handle_presence_pubsub({"user_id": str(user_id), **fields})
        await presence._handle_presence_pubsub({"user_id": str(uuid.uuid4())})

    manager.broadcast_presence.assert_awaited_once_with(
        user_id,
        active,
        last_seen,
        source=presence.PRESENCE_SOURCE_PUBSUB,
        force=True,
        publish=False,
    )


@pytest.mark.asyncio
async def test_remote_presence_with_a_malformed_user_is_reported() -> None:
    from app.api.ws import presence

    with patch.object(presence, "logger") as log:
        await presence._handle_presence_pubsub({"user_id": "not-a-uuid"})

    log.warning.assert_called_once_with("presence pubsub: invalid user_id in payload")


@pytest.fixture
async def started_tasks():
    """Tell which tasks appeared during the test, and end those left over."""
    earlier = asyncio.all_tasks()

    def started() -> set[asyncio.Task]:
        return asyncio.all_tasks() - earlier - {asyncio.current_task()}

    yield started

    left = started()
    for task in left:
        task.cancel()
    await asyncio.gather(*left, return_exceptions=True)


class _RecordingCache:
    def __init__(self, *, enabled: bool = True, scope: str = "shared") -> None:
        self.enabled = enabled
        self.scope = scope
        self.invalidated: list[tuple[str, ...]] = []

    async def invalidate(self, *keys: str) -> None:
        self.invalidated.append(keys)

    async def invalidate_strict(self, *keys: str) -> str:
        self.invalidated.append(keys)
        return self.scope


@pytest.mark.asyncio
async def test_membership_changes_drop_exactly_the_keys_of_the_people_concerned(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence
    from app.deps.cache import versioned_key

    cache = _RecordingCache()
    monkeypatch.setattr(presence, "get_cache", lambda: cache)
    first, second, chat = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()

    await presence.invalidate_presence_audience_cache(first, second)
    await presence.invalidate_chat_participants_cache(chat)
    await presence.invalidate_presence_audience_cache()

    assert cache.invalidated == [
        (
            versioned_key(f"user:{first}:presence_audience"),
            versioned_key(f"user:{second}:presence_audience"),
        ),
        (versioned_key(f"chat:{chat}:participants"),),
    ]


@pytest.mark.asyncio
async def test_a_disabled_cache_is_not_asked_to_drop_anything(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache(enabled=False)
    monkeypatch.setattr(presence, "get_cache", lambda: cache)

    await presence.invalidate_presence_audience_cache(uuid.uuid4())
    await presence.invalidate_chat_participants_cache(uuid.uuid4())

    assert cache.invalidated == []


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["shared", "process_only", "disabled"])
async def test_strict_invalidation_uses_the_recorded_namespace_and_tells_its_reach(
    monkeypatch: pytest.MonkeyPatch, scope: str
) -> None:
    from app.api.ws import presence
    from app.deps.cache import versioned_key_at

    cache = _RecordingCache(scope=scope)
    monkeypatch.setattr(presence, "get_cache", lambda: cache)
    chat = uuid.uuid4()
    people = [str(uuid.uuid4()) for _ in range(128)]

    reached = await presence.invalidate_participant_caches_strict(str(chat), people, 3)

    assert reached == scope
    assert cache.invalidated == [
        (
            versioned_key_at(f"chat:{chat}:participants", 3),
            *(versioned_key_at(f"user:{p}:presence_audience", 3) for p in people),
        )
    ]


_CHAT = "6f1c2f55-9a43-4f57-9a0e-0d8c4c1b7a10"
_PERSON = "b0b4a1d2-3c55-4d1c-8f53-2f7a9a0d6e21"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("chat_id", "people", "version", "message"),
    [
        (_CHAT, [_PERSON], None, "Invalid cache key version"),
        (_CHAT, [_PERSON], True, "Invalid cache key version"),
        (_CHAT, [_PERSON], "3", "Invalid cache key version"),
        (_CHAT, [], 3, "Invalid participant cache batch"),
        (_CHAT, (_PERSON,), 3, "Invalid participant cache batch"),
        (
            _CHAT,
            [str(uuid.UUID(int=n)) for n in range(1, 130)],
            3,
            "Invalid participant cache batch",
        ),
        (None, [_PERSON], 3, "Invalid participant cache identifier"),
        (_CHAT, ["somebody"], 3, "Invalid participant cache identifier"),
        (_CHAT.upper(), [_PERSON], 3, "Non-canonical participant cache identifier"),
        (_CHAT, [_PERSON, _PERSON], 3, "Duplicate participant cache identifier"),
    ],
)
async def test_strict_invalidation_refuses_a_batch_it_cannot_trust(
    monkeypatch: pytest.MonkeyPatch, chat_id, people, version, message: str
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache()
    monkeypatch.setattr(presence, "get_cache", lambda: cache)

    with pytest.raises(ValueError) as refused:
        await presence.invalidate_participant_caches_strict(chat_id, people, version)

    assert str(refused.value) == message
    assert cache.invalidated == []


@pytest.mark.asyncio
async def test_strict_invalidation_refuses_a_reach_it_does_not_know(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence
    from app.deps.cache import StrictCacheInvalidationError

    cache = _RecordingCache(scope="somewhere")
    monkeypatch.setattr(presence, "get_cache", lambda: cache)

    with pytest.raises(StrictCacheInvalidationError) as refused:
        await presence.invalidate_participant_caches_strict(_CHAT, [_PERSON], 3)

    assert str(refused.value) == "Unknown strict cache invalidation scope"


class _IdlePubSub:
    def __init__(self) -> None:
        self.channels: list[str] = []
        self.left: list[str] = []
        self.listening = asyncio.Event()

    async def subscribe(self, channel: str) -> None:
        self.channels.append(channel)

    async def listen(self):
        self.listening.set()
        await asyncio.Event().wait()
        yield {}

    async def unsubscribe(self, channel: str) -> None:
        self.left.append(channel)

    async def close(self) -> None:
        self.left.append("closed")


class _BusClient:
    def __init__(self) -> None:
        self.bus = _IdlePubSub()
        self.closed = 0

    def pubsub(self) -> _IdlePubSub:
        return self.bus

    async def aclose(self) -> None:
        self.closed += 1


def _presence_settings(
    monkeypatch: pytest.MonkeyPatch, *, url: str | None, **extra: object
) -> SimpleNamespace:
    from app.api.ws import presence

    configured = SimpleNamespace(
        presence_pubsub_enabled=True,
        presence_pubsub_channel="presence-test",
        cache_redis_url=url,
        **extra,
    )
    monkeypatch.setattr(presence, "settings", configured)
    return configured


@pytest.mark.asyncio
async def test_the_bridge_listens_on_the_shared_client_and_leaves_it_open(
    monkeypatch: pytest.MonkeyPatch, started_tasks
) -> None:
    from app.api.ws import presence

    _presence_settings(monkeypatch, url="redis://cache.invalid/0")
    shared = _BusClient()

    async def shared_client() -> _BusClient:
        return shared

    monkeypatch.setattr("app.deps.cache.get_cache_client", shared_client)
    bridge = presence.PresencePubSub()

    await bridge.initialize()
    await asyncio.wait_for(shared.bus.listening.wait(), 5)
    await bridge.initialize(_BusClient())
    await bridge.shutdown()

    assert shared.bus.channels == ["presence-test"]
    assert shared.bus.left == ["presence-test", "closed"]
    assert shared.closed == 0
    assert started_tasks() == set()


@pytest.mark.asyncio
async def test_a_client_given_by_the_caller_is_used_and_not_closed(
    monkeypatch: pytest.MonkeyPatch, started_tasks
) -> None:
    from app.api.ws import presence

    _presence_settings(monkeypatch, url=None)
    given = _BusClient()
    bridge = presence.PresencePubSub()

    await bridge.initialize(given)
    await asyncio.wait_for(given.bus.listening.wait(), 5)
    await bridge.shutdown()

    assert given.bus.channels == ["presence-test"]
    assert given.closed == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("switch", ["disabled", "no-address"])
async def test_the_bridge_stays_off_without_the_switch_or_an_address(
    monkeypatch: pytest.MonkeyPatch, switch: str, started_tasks
) -> None:
    from app.api.ws import presence

    configured = _presence_settings(monkeypatch, url=None)
    given = _BusClient() if switch == "disabled" else None
    if switch == "disabled":
        configured.presence_pubsub_enabled = False
    bridge = presence.PresencePubSub()

    await bridge.initialize(given)

    assert started_tasks() == set()


@pytest.mark.asyncio
@pytest.mark.parametrize(("sizing", "pool"), [({}, 20), ({"redis_pool_size": 7}, 7)])
async def test_an_own_client_replaces_the_shared_one_and_is_closed_at_stop(
    monkeypatch: pytest.MonkeyPatch, sizing: dict[str, int], pool: int, started_tasks
) -> None:
    from app.api.ws import presence

    _presence_settings(monkeypatch, url="redis://cache.invalid/0", **sizing)
    own = [_BusClient(), _BusClient()]
    opened: list[tuple[str, dict]] = []

    async def shared_client() -> None:
        raise RedisConnectionError("down")

    def from_url(url: str, **options):
        opened.append((url, options))
        return own[len(opened) - 1]

    monkeypatch.setattr("app.deps.cache.get_cache_client", shared_client)
    monkeypatch.setattr(presence.Redis, "from_url", from_url)
    bridge = presence.PresencePubSub()

    with captured_log_events(presence) as logged:
        await bridge.initialize()
    await asyncio.wait_for(own[0].bus.listening.wait(), 5)
    await bridge.shutdown()

    assert opened == [
        (
            "redis://cache.invalid/0",
            {"decode_responses": True, "max_connections": pool},
        )
    ]
    assert logged == [
        {
            "event": "Failed to share Redis client for presence pub/sub: %s",
            "log_level": "warning",
            "positional_args": ("ConnectionError",),
        }
    ]
    assert own[0].closed == 1

    # The closed client is forgotten, so the next start opens a new one.
    await bridge.initialize()
    await asyncio.wait_for(own[1].bus.listening.wait(), 5)
    await bridge.shutdown()
    assert own[1].closed == 1


async def _start_on_own_client(monkeypatch: pytest.MonkeyPatch, client: _BusClient):
    """Start a bridge that has to open its own client, and wait until it listens."""
    from app.api.ws import presence

    _presence_settings(monkeypatch, url="redis://cache.invalid/0")

    async def shared_client() -> None:
        raise RedisConnectionError("down")

    monkeypatch.setattr("app.deps.cache.get_cache_client", shared_client)
    monkeypatch.setattr(presence.Redis, "from_url", lambda url, **options: client)
    bridge = presence.PresencePubSub()
    await bridge.initialize()
    await asyncio.wait_for(client.bus.listening.wait(), 5)
    return bridge


@pytest.mark.asyncio
@pytest.mark.parametrize("close_kind", ["sync", "async"], ids=["sync", "async"])
async def test_an_older_own_client_is_closed_through_close(
    monkeypatch: pytest.MonkeyPatch, close_kind: str, started_tasks
) -> None:
    class _Older:
        """A client from before ``aclose``: it only has ``close``."""

        def __init__(self) -> None:
            self.bus = _IdlePubSub()
            self.pubsub = lambda: self.bus
            self.closed = 0
            if close_kind == "async":

                async def close() -> None:
                    self.closed += 1

            else:

                def close() -> None:
                    self.closed += 1

            self.close = close

    client = _Older()
    bridge = await _start_on_own_client(monkeypatch, client)

    await bridge.shutdown()

    assert client.closed == 1


@pytest.mark.asyncio
async def test_a_client_that_fails_to_close_is_reported_by_error_type(
    monkeypatch: pytest.MonkeyPatch, started_tasks
) -> None:
    from app.api.ws import presence

    class _Failing(_BusClient):
        async def aclose(self) -> None:
            raise OSError("socket gone")

    bridge = await _start_on_own_client(monkeypatch, _Failing())

    with captured_log_events(presence) as logged:
        await bridge.shutdown()

    assert logged == [
        {
            "event": "Failed closing presence fallback Redis client: %s",
            "log_level": "debug",
            "positional_args": ("OSError",),
        }
    ]


@pytest.mark.asyncio
async def test_stopping_twice_never_closes_a_borrowed_client(
    monkeypatch: pytest.MonkeyPatch, started_tasks
) -> None:
    from app.api.ws import presence

    _presence_settings(monkeypatch, url=None)
    given = _BusClient()
    bridge = presence.PresencePubSub()
    await bridge.initialize(given)
    await asyncio.wait_for(given.bus.listening.wait(), 5)

    await bridge.shutdown()
    await bridge.shutdown()

    assert given.closed == 0


@pytest.mark.asyncio
async def test_a_bridge_stopped_before_its_listener_ran_stops_quietly(
    monkeypatch: pytest.MonkeyPatch, started_tasks
) -> None:
    from app.api.ws import presence

    _presence_settings(monkeypatch, url=None)
    given = _BusClient()
    bridge = presence.PresencePubSub()
    await bridge.initialize(given)

    await bridge.shutdown()

    assert given.bus.channels == []
    assert started_tasks() == set()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("extra", "active", "last_seen"),
    [
        (
            {"active": True, "last_seen": "2026-05-04T10:00:00+00:00"},
            True,
            datetime(2026, 5, 4, 10, 0, tzinfo=UTC),
        ),
        ({"active": False, "last_seen": ""}, False, None),
        ({}, False, None),
        ({"last_seen": 17}, False, None),
    ],
)
async def test_a_remote_update_reaches_local_listeners_without_being_sent_again(
    monkeypatch: pytest.MonkeyPatch, extra: dict, active: bool, last_seen
) -> None:
    from app.api.ws import presence
    from app.api.ws.connection_manager import manager

    person = uuid.uuid4()
    broadcast = AsyncMock()
    monkeypatch.setattr(manager, "is_online", lambda uid: uid == person)
    monkeypatch.setattr(manager, "broadcast_presence", broadcast)

    await presence._handle_presence_pubsub({"user_id": str(person), **extra})

    broadcast.assert_awaited_once_with(
        person,
        active,
        last_seen,
        source="pubsub",
        force=True,
        publish=False,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["own-session", "given-session"])
async def test_the_presence_map_reads_through_the_session_it_has(
    monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    from app.api.ws import presence
    from app.services import presence_service

    online, away = uuid.uuid4(), uuid.uuid4()
    seen_at = datetime(2026, 5, 4, 10, 0, tzinfo=UTC)
    opened, given = object(), object()
    asked: list[tuple[object, set[uuid.UUID]]] = []

    @asynccontextmanager
    async def own_session():
        yield opened

    class _Repository:
        def __init__(self, session: object) -> None:
            self.session = session

        async def get_last_seen_map(self, ids: list[uuid.UUID]) -> dict:
            asked.append((self.session, set(ids)))
            return {away: seen_at}

    monkeypatch.setattr(presence, "async_session", own_session)
    monkeypatch.setattr(
        "app.repositories.session_repository.SessionRepository", _Repository
    )

    async def online_users(ids: set[uuid.UUID]) -> set[uuid.UUID]:
        return ids & {online}

    monkeypatch.setattr(presence_service, "online_users", online_users)

    session = given if source == "given-session" else None

    statuses = await presence.build_presence_map([online, away, None], session)

    assert asked == [(session or opened, {online, away})]
    assert {uid: (s.active, s.last_seen_at) for uid, s in statuses.items()} == {
        online: (True, None),
        away: (False, seen_at),
    }
