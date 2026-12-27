"""Behaviour tests for the permission watch stream and cache age reporting."""

from __future__ import annotations

import asyncio
import uuid
from collections import OrderedDict
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass, field
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import authzed.api.v1 as authzed_v1
import pytest

from app.auth import rbac
from app.core import metrics, spicedb_watch
from app.core.spicedb_watch import get_watch_task_age, start_permission_watch
from app.deps import cache as cache_deps
from app.services import ws_hub_client
from tests.helpers.log_events import captured_log_events


def _relationship_update(
    *,
    operation: int,
    resource_type: str = "document",
    resource_id: str = "doc-1",
    subject_type: str = "user",
    subject_id: str = "user-1",
) -> SimpleNamespace:
    return SimpleNamespace(
        operation=operation,
        relationship=SimpleNamespace(
            resource=SimpleNamespace(object_type=resource_type, object_id=resource_id),
            subject=SimpleNamespace(
                object=SimpleNamespace(object_type=subject_type, object_id=subject_id)
            ),
        ),
    )


class _ConcurrentEvictionCache(OrderedDict[tuple[str, ...], tuple[bool, float]]):
    """Cache mapping where one entry disappears right after scanning starts."""

    def __init__(
        self,
        entries: dict[tuple[str, ...], tuple[bool, float]],
        vanishing_key: tuple[str, ...],
    ) -> None:
        super().__init__(entries)
        self._vanishing_key = vanishing_key
        self._dropped = False

    def __iter__(self) -> Iterator[tuple[str, ...]]:
        snapshot = list(super().__iter__())
        if not self._dropped:
            self._dropped = True
            super().pop(self._vanishing_key, None)
        return iter(snapshot)


@dataclass
class _StreamHarness:
    auth_value: str
    cache: OrderedDict[tuple[str, ...], tuple[bool, float]]
    channel: AsyncMock
    create_channel: MagicMock
    pause_mock: AsyncMock
    requests: list[object] = field(default_factory=list)
    steps: list[str] = field(default_factory=list)
    redis_calls: list[tuple[str, ...]] = field(default_factory=list)
    ws_calls: list[tuple[str, str, str]] = field(default_factory=list)
    watch_metric_calls: list[str] = field(default_factory=list)
    revoked_metric_calls: list[str] = field(default_factory=list)


def _install_stream(
    monkeypatch: pytest.MonkeyPatch,
    *,
    cache: OrderedDict[tuple[str, ...], tuple[bool, float]],
    updates: list[object],
    redis_error: Exception | None = None,
    ws_error: Exception | None = None,
) -> _StreamHarness:
    auth_value = uuid.uuid4().hex
    channel = AsyncMock()
    create_channel = MagicMock(return_value=channel)
    pause_mock = AsyncMock()
    harness = _StreamHarness(
        auth_value=auth_value,
        cache=cache,
        channel=channel,
        create_channel=create_channel,
        pause_mock=pause_mock,
    )

    async def watch_stream(request: object) -> AsyncIterator[SimpleNamespace]:
        harness.requests.append(request)
        yield SimpleNamespace(updates=updates)
        raise asyncio.CancelledError

    class _FakeRedisCache:
        async def invalidate(self, *patterns: str) -> None:
            harness.steps.append("redis")
            harness.redis_calls.append(patterns)
            if redis_error is not None:
                raise redis_error

    class _FakeWsClient:
        async def publish_control_event(
            self,
            *,
            user_id: str,
            action: str,
            reason: str,
        ) -> None:
            harness.steps.append("ws")
            harness.ws_calls.append((user_id, action, reason))
            if ws_error is not None:
                raise ws_error

    def record_watch(*, event_type: str) -> None:
        harness.steps.append("watch_metric")
        harness.watch_metric_calls.append(event_type)

    def record_revoked(*, reason: str) -> None:
        harness.steps.append("revoked_metric")
        harness.revoked_metric_calls.append(reason)

    monkeypatch.delenv("SPICEDB_INSECURE", raising=False)
    monkeypatch.setattr(
        spicedb_watch,
        "settings",
        SimpleNamespace(
            spicedb_endpoint="spicedb.example:50051",
            spicedb_preshared_key=auth_value,
        ),
    )
    monkeypatch.setattr(rbac, "_permission_cache", cache)
    monkeypatch.setattr(spicedb_watch, "create_async_spicedb_channel", create_channel)
    monkeypatch.setattr(spicedb_watch.asyncio, "sleep", pause_mock)
    monkeypatch.setattr(
        authzed_v1,
        "WatchServiceStub",
        lambda _channel: SimpleNamespace(Watch=watch_stream),
    )
    monkeypatch.setattr(cache_deps, "get_cache", _FakeRedisCache)
    monkeypatch.setattr(ws_hub_client, "_get_client", _FakeWsClient)
    monkeypatch.setattr(metrics, "record_spicedb_watch_event", record_watch)
    monkeypatch.setattr(metrics, "record_ws_hub_session_revoked", record_revoked)
    return harness


@pytest.mark.asyncio
async def test_user_delete_evicts_matching_entries_in_order_and_logs_details(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache: OrderedDict[tuple[str, ...], tuple[bool, float]] = OrderedDict(
        {
            ("user-1", "document", "doc-1", "view", "t1", "c1"): (True, 10.0),
            ("user-1", "document", "doc-1"): (False, 11.0),
            ("user-1", "document", "doc-2", "view", "t1", "c1"): (True, 12.0),
            ("user-1", "course", "doc-1", "view", "t1", "c1"): (True, 13.0),
            ("user-2", "document", "doc-1", "view", "t1", "c1"): (True, 14.0),
            ("user-1", "document"): (True, 15.0),
        }
    )
    update = _relationship_update(
        operation=authzed_v1.RelationshipUpdate.OPERATION_DELETE,
        resource_type="document",
        resource_id="doc-1",
        subject_type="user",
        subject_id="user-1",
    )
    harness = _install_stream(monkeypatch, cache=cache, updates=[update])

    observed_during_redis: list[tuple[str, ...]] = []
    original_get_cache = cache_deps.get_cache

    def capturing_get_cache() -> object:
        observed_during_redis.extend(cache.keys())
        return original_get_cache()

    monkeypatch.setattr(cache_deps, "get_cache", capturing_get_cache)

    with captured_log_events(spicedb_watch) as events:
        await start_permission_watch()

    expected_remaining = [
        ("user-1", "document", "doc-2", "view", "t1", "c1"),
        ("user-1", "course", "doc-1", "view", "t1", "c1"),
        ("user-2", "document", "doc-1", "view", "t1", "c1"),
        ("user-1", "document"),
    ]
    assert observed_during_redis == expected_remaining
    assert list(cache.keys()) == expected_remaining
    assert harness.steps == ["redis", "ws", "watch_metric", "revoked_metric"]
    assert harness.redis_calls == [("auth:perms:user-1*", "auth:perms:user-1")]
    assert harness.ws_calls == [("user-1", "disconnect", "access_revoked")]
    assert harness.watch_metric_calls == ["update"]
    assert harness.revoked_metric_calls == ["access_revoked"]
    assert harness.requests == [authzed_v1.WatchRequest(optional_object_types=[])]
    harness.create_channel.assert_called_once_with(
        "spicedb.example:50051", harness.auth_value, use_ssl=True
    )
    harness.channel.close.assert_awaited_once_with()
    harness.pause_mock.assert_not_awaited()
    assert events == [
        {
            "event": "SpiceDB Watch stream connected to %s",
            "log_level": "info",
            "positional_args": ("spicedb.example:50051",),
        },
        {
            "event": "SpiceDB Watch: evicted local cache entries",
            "log_level": "debug",
            "entry_count": 2,
            "resource_type": "document",
        },
        {
            "event": "SpiceDB Watch: task cancelled, stopping",
            "log_level": "info",
        },
    ]


@pytest.mark.asyncio
async def test_concurrent_entry_removal_during_eviction_does_not_abort_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    vanishing_key = ("user-1", "document", "doc-1", "view", "t1", "c1")
    cache = _ConcurrentEvictionCache(
        {
            vanishing_key: (True, 10.0),
            ("user-1", "document", "doc-1", "edit", "t1", "c1"): (True, 11.0),
            ("user-2", "document", "doc-1", "view", "t1", "c1"): (True, 12.0),
        },
        vanishing_key=vanishing_key,
    )
    update = _relationship_update(
        operation=authzed_v1.RelationshipUpdate.OPERATION_DELETE,
        resource_type="document",
        resource_id="doc-1",
        subject_type="user",
        subject_id="user-1",
    )
    harness = _install_stream(monkeypatch, cache=cache, updates=[update])

    with captured_log_events(spicedb_watch) as events:
        await start_permission_watch()

    assert list(cache.keys()) == [("user-2", "document", "doc-1", "view", "t1", "c1")]
    assert harness.redis_calls == [("auth:perms:user-1*", "auth:perms:user-1")]
    assert harness.ws_calls == [("user-1", "disconnect", "access_revoked")]
    assert harness.watch_metric_calls == ["update"]
    assert harness.revoked_metric_calls == ["access_revoked"]
    harness.channel.close.assert_awaited_once_with()
    harness.pause_mock.assert_not_awaited()
    assert events == [
        {
            "event": "SpiceDB Watch stream connected to %s",
            "log_level": "info",
            "positional_args": ("spicedb.example:50051",),
        },
        {
            "event": "SpiceDB Watch: evicted local cache entries",
            "log_level": "debug",
            "entry_count": 2,
            "resource_type": "document",
        },
        {
            "event": "SpiceDB Watch: task cancelled, stopping",
            "log_level": "info",
        },
    ]


@pytest.mark.asyncio
async def test_user_grant_evicts_and_invalidates_redis_without_disconnect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache: OrderedDict[tuple[str, ...], tuple[bool, float]] = OrderedDict(
        {
            ("user-1", "document", "doc-1", "view", "t1", "c1"): (False, 10.0),
            ("user-1", "document", "doc-2", "view", "t1", "c1"): (True, 11.0),
        }
    )
    update = _relationship_update(
        operation=authzed_v1.RelationshipUpdate.OPERATION_CREATE,
        resource_type="document",
        resource_id="doc-1",
        subject_type="user",
        subject_id="user-1",
    )
    harness = _install_stream(monkeypatch, cache=cache, updates=[update])

    with captured_log_events(spicedb_watch) as events:
        await start_permission_watch()

    assert list(cache.keys()) == [("user-1", "document", "doc-2", "view", "t1", "c1")]
    assert harness.redis_calls == [("auth:perms:user-1*", "auth:perms:user-1")]
    assert harness.ws_calls == []
    assert harness.watch_metric_calls == ["update"]
    assert harness.revoked_metric_calls == []
    assert events == [
        {
            "event": "SpiceDB Watch stream connected to %s",
            "log_level": "info",
            "positional_args": ("spicedb.example:50051",),
        },
        {
            "event": "SpiceDB Watch: evicted local cache entries",
            "log_level": "debug",
            "entry_count": 1,
            "resource_type": "document",
        },
        {
            "event": "SpiceDB Watch: task cancelled, stopping",
            "log_level": "info",
        },
    ]


@pytest.mark.asyncio
async def test_non_user_delete_evicts_all_matching_users_without_disconnect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache: OrderedDict[tuple[str, ...], tuple[bool, float]] = OrderedDict(
        {
            ("user-1", "document", "doc-1", "view", "t1", "c1"): (True, 10.0),
            ("user-2", "document", "doc-1", "edit", "t1", "c1"): (True, 11.0),
            ("user-1", "document", "doc-2", "view", "t1", "c1"): (True, 12.0),
        }
    )
    update = _relationship_update(
        operation=authzed_v1.RelationshipUpdate.OPERATION_DELETE,
        resource_type="document",
        resource_id="doc-1",
        subject_type="group",
        subject_id="team-a",
    )
    harness = _install_stream(monkeypatch, cache=cache, updates=[update])

    with captured_log_events(spicedb_watch) as events:
        await start_permission_watch()

    assert list(cache.keys()) == [("user-1", "document", "doc-2", "view", "t1", "c1")]
    assert harness.redis_calls == [("auth:perms:*:doc-1",)]
    assert harness.ws_calls == []
    assert harness.watch_metric_calls == ["update"]
    assert harness.revoked_metric_calls == []
    assert events == [
        {
            "event": "SpiceDB Watch stream connected to %s",
            "log_level": "info",
            "positional_args": ("spicedb.example:50051",),
        },
        {
            "event": "SpiceDB Watch: evicted local cache entries",
            "log_level": "debug",
            "entry_count": 2,
            "resource_type": "document",
        },
        {
            "event": "SpiceDB Watch: task cancelled, stopping",
            "log_level": "info",
        },
    ]


@pytest.mark.asyncio
async def test_unrecognised_and_unmatched_updates_emit_expected_events(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache: OrderedDict[tuple[str, ...], tuple[bool, float]] = OrderedDict(
        {("user-1", "document", "doc-1", "view", "t1", "c1"): (True, 10.0)}
    )
    malformed = SimpleNamespace(
        operation=authzed_v1.RelationshipUpdate.OPERATION_DELETE
    )
    unmatched = _relationship_update(
        operation=authzed_v1.RelationshipUpdate.OPERATION_DELETE,
        resource_type="folder",
        resource_id="fld-9",
        subject_type="user",
        subject_id="user-9",
    )
    harness = _install_stream(monkeypatch, cache=cache, updates=[malformed, unmatched])

    with captured_log_events(spicedb_watch) as events:
        await start_permission_watch()

    assert list(cache.keys()) == [("user-1", "document", "doc-1", "view", "t1", "c1")]
    assert harness.redis_calls == [("auth:perms:user-9*", "auth:perms:user-9")]
    assert harness.ws_calls == [("user-9", "disconnect", "access_revoked")]
    assert harness.watch_metric_calls == ["update"]
    assert harness.revoked_metric_calls == ["access_revoked"]
    assert events == [
        {
            "event": "SpiceDB Watch stream connected to %s",
            "log_level": "info",
            "positional_args": ("spicedb.example:50051",),
        },
        {
            "event": "SpiceDB Watch: unrecognised update shape",
            "log_level": "debug",
            "update_type": "SimpleNamespace",
        },
        {
            "event": "SpiceDB Watch: task cancelled, stopping",
            "log_level": "info",
        },
    ]


@pytest.mark.asyncio
async def test_downstream_failures_are_logged_without_blocking_later_steps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache: OrderedDict[tuple[str, ...], tuple[bool, float]] = OrderedDict(
        {
            ("user-1", "course", "crs-7", "view", "t1", "c1"): (True, 10.0),
            ("user-2", "course", "crs-7", "view", "t1", "c1"): (True, 11.0),
        }
    )
    update = _relationship_update(
        operation=authzed_v1.RelationshipUpdate.OPERATION_DELETE,
        resource_type="course",
        resource_id="crs-7",
        subject_type="user",
        subject_id="user-1",
    )
    harness = _install_stream(
        monkeypatch,
        cache=cache,
        updates=[update],
        redis_error=ConnectionError("redis down"),
        ws_error=RuntimeError("broker down"),
    )

    with captured_log_events(spicedb_watch) as events:
        await start_permission_watch()

    assert list(cache.keys()) == [("user-2", "course", "crs-7", "view", "t1", "c1")]
    assert harness.steps == ["redis", "ws", "watch_metric", "revoked_metric"]
    assert harness.redis_calls == [("auth:perms:user-1*", "auth:perms:user-1")]
    assert harness.ws_calls == [("user-1", "disconnect", "access_revoked")]
    assert harness.watch_metric_calls == ["update"]
    assert harness.revoked_metric_calls == ["access_revoked"]
    harness.pause_mock.assert_not_awaited()
    assert events == [
        {
            "event": "SpiceDB Watch stream connected to %s",
            "log_level": "info",
            "positional_args": ("spicedb.example:50051",),
        },
        {
            "event": "SpiceDB Watch: evicted local cache entries",
            "log_level": "debug",
            "entry_count": 1,
            "resource_type": "course",
        },
        {
            "event": "SpiceDB Watch: failed to invalidate Redis authorization cache",
            "log_level": "warning",
            "error_type": "ConnectionError",
        },
        {
            "event": "SpiceDB Watch: failed to publish NATS control disconnect event",
            "log_level": "warning",
            "error_type": "RuntimeError",
        },
        {
            "event": "SpiceDB Watch: task cancelled, stopping",
            "log_level": "info",
        },
    ]


def test_watch_task_age_tracks_oldest_cached_entry_and_empty_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache: OrderedDict[tuple[str, ...], tuple[bool, float]] = OrderedDict()
    now = 112.5
    monkeypatch.setattr(rbac, "_permission_cache", cache)
    monkeypatch.setattr(spicedb_watch.time, "monotonic", lambda: now)

    assert get_watch_task_age() is None

    cache[("user-1", "document", "doc-1", "view", "t1", "c1")] = (True, 100.0)
    assert get_watch_task_age() == 12.5

    now = 125.5
    cache[("user-2", "document", "doc-2", "view", "t1", "c1")] = (True, 120.0)
    oldest_key = ("user-3", "document", "doc-3", "view", "t1", "c1")
    cache[oldest_key] = (False, 95.5)
    cache[("user-4", "document", "doc-4", "view", "t1", "c1")] = (True, 110.25)
    assert get_watch_task_age() == 30.0

    del cache[oldest_key]
    assert get_watch_task_age() == 25.5

    del cache[("user-1", "document", "doc-1", "view", "t1", "c1")]
    assert get_watch_task_age() == 15.25

    cache.clear()
    now = 50.0
    cache[("user-5", "document", "doc-5", "view", "t1", "c1")] = (True, 50.0)
    assert get_watch_task_age() == 0.0

    cache.clear()
    assert get_watch_task_age() is None
