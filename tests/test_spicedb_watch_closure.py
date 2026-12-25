"""Closure tests for watch clean reconnect and metrics guard paths."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from authzed.api.v1 import WatchRequest

from app.core import spicedb_watch
from app.core.spicedb_watch import _invalidate_for_update, start_permission_watch
from tests.helpers.log_events import captured_log_events


def _update():
    from authzed.api.v1 import RelationshipUpdate

    return SimpleNamespace(
        operation=RelationshipUpdate.OPERATION_DELETE,
        relationship=SimpleNamespace(
            resource=SimpleNamespace(object_type="document", object_id="doc-1"),
            subject=SimpleNamespace(
                object=SimpleNamespace(object_type="user", object_id="user-1")
            ),
        ),
    )


@pytest.mark.asyncio
async def test_invalidate_for_update_swallows_metrics_failure():
    cache = {}
    redis_cache = MagicMock()
    redis_cache.invalidate = AsyncMock()
    ws_client = MagicMock()
    ws_client.publish_control_event = AsyncMock()

    with (
        patch("app.deps.cache.get_cache", return_value=redis_cache),
        patch("app.services.ws_hub_client._get_client", return_value=ws_client),
        patch(
            "app.core.metrics.record_spicedb_watch_event",
            side_effect=RuntimeError("metrics unavailable"),
        ),
    ):
        await _invalidate_for_update(_update(), cache)

    redis_cache.invalidate.assert_awaited_once()
    ws_client.publish_control_event.assert_awaited_once()


@pytest.mark.asyncio
async def test_start_permission_watch_resets_backoff_after_clean_stream_end():
    stale = {("u", "doc", "1", "read"): (True, 0.0)}
    with (
        patch("app.core.spicedb_watch.settings") as settings,
        patch("app.auth.rbac._permission_cache", stale),
        patch(
            "app.core.spicedb_watch._watch_once",
            new=AsyncMock(side_effect=[None, asyncio.CancelledError()]),
        ) as watch_once,
        patch("app.core.spicedb_watch.asyncio.sleep", new=AsyncMock()) as sleep,
    ):
        settings.spicedb_endpoint = "localhost:50051"
        settings.spicedb_preshared_key = "secret"

        await start_permission_watch()

    assert watch_once.await_count == 2
    sleep.assert_awaited_once_with(1.0)
    # Decisions cached while no stream was open may be stale.
    assert stale == {}


@pytest.mark.asyncio
async def test_a_decision_without_a_permission_part_is_evicted_too():
    cache = {("user-1", "document", "doc-1"): (True, 0.0), ("short", "key"): (True, 0)}

    with (
        patch("app.deps.cache.get_cache", return_value=AsyncMock()),
        patch("app.services.ws_hub_client._get_client", return_value=AsyncMock()),
    ):
        await _invalidate_for_update(_update(), cache)

    assert list(cache) == [("short", "key")]


@pytest.mark.asyncio
async def test_an_update_without_an_operation_revokes_nothing():
    update = _update()
    del update.operation
    ws_client = AsyncMock()

    with (
        patch("app.deps.cache.get_cache", return_value=AsyncMock()),
        patch("app.services.ws_hub_client._get_client", return_value=ws_client),
    ):
        await _invalidate_for_update(update, {})

    ws_client.publish_control_event.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_failed_metric_is_recorded_with_its_traceback():
    with (
        patch("app.deps.cache.get_cache", return_value=AsyncMock()),
        patch("app.services.ws_hub_client._get_client", return_value=AsyncMock()),
        patch(
            "app.core.metrics.record_spicedb_watch_event",
            side_effect=RuntimeError("metrics unavailable"),
        ),
        captured_log_events(spicedb_watch) as events,
    ):
        await _invalidate_for_update(_update(), {})

    assert events == [
        {
            "event": "SpiceDB Watch: failed to record metrics",
            "log_level": "debug",
            "exc_info": True,
        }
    ]


@pytest.mark.asyncio
async def test_the_stream_asks_for_every_object_type_on_the_configured_server():
    requests = []
    channel = AsyncMock()

    async def watch(request):
        requests.append(request)
        for response in ():
            yield response

    with (
        patch.object(
            spicedb_watch, "create_async_spicedb_channel", return_value=channel
        ) as create,
        patch(
            "authzed.api.v1.WatchServiceStub",
            return_value=SimpleNamespace(Watch=watch),
        ) as stub,
        captured_log_events(spicedb_watch) as events,
    ):
        await spicedb_watch._watch_once("key", "spicedb.test", 50051, False)

    create.assert_called_once_with("spicedb.test:50051", "key", use_ssl=False)
    stub.assert_called_once_with(channel)
    assert requests == [WatchRequest(optional_object_types=[])]
    channel.close.assert_awaited_once_with()
    assert events == [
        {
            "event": "SpiceDB Watch stream connected to %s",
            "log_level": "info",
            "positional_args": ("spicedb.test:50051",),
        }
    ]


@pytest.mark.parametrize(("endpoint", "key"), [("host:1", ""), ("", "key")])
@pytest.mark.asyncio
async def test_the_watch_needs_both_an_endpoint_and_a_key(endpoint, key):
    watch = AsyncMock(side_effect=asyncio.CancelledError)
    with (
        patch.object(spicedb_watch, "settings") as config,
        patch.object(spicedb_watch, "_watch_once", new=watch),
    ):
        config.spicedb_endpoint = endpoint
        config.spicedb_preshared_key = key
        await start_permission_watch()

    watch.assert_not_awaited()


@pytest.mark.asyncio
async def test_reconnects_slow_down_to_one_a_minute_and_say_what_happens():
    watch = AsyncMock(side_effect=[OSError("down")] * 8 + [asyncio.CancelledError()])
    sleep = AsyncMock()

    with (
        patch.object(spicedb_watch, "settings") as config,
        patch.object(spicedb_watch, "_watch_once", new=watch),
        patch.object(spicedb_watch.asyncio, "sleep", new=sleep),
        patch("app.auth.rbac._permission_cache", {}),
        captured_log_events(spicedb_watch) as events,
    ):
        config.spicedb_endpoint = "spicedb.test:50051"
        config.spicedb_preshared_key = "key"
        await start_permission_watch()

    assert [call.args[0] for call in sleep.await_args_list] == [
        1.0,
        2.0,
        4.0,
        8.0,
        16.0,
        32.0,
        60.0,
        60.0,
    ]
    assert {call.args for call in watch.await_args_list} == {
        ("key", "spicedb.test", 50051, True)
    }
    assert [event["event"] for event in events[:3]] == [
        "SpiceDB Watch: stream error, reconnecting",
        "SpiceDB Watch: permission cache cleared after disconnect",
        "SpiceDB Watch: reconnecting...",
    ]
    assert events[-1] == {
        "event": "SpiceDB Watch: task cancelled, stopping",
        "log_level": "info",
    }
