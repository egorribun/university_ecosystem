"""The /healthz diagnostics probe and request authorisation share one SpiceDB channel.

The first authorised request after a successful ``/healthz`` probe used to open
a second channel of its own (a TCP and HTTP/2 handshake inside the 2 s call
deadline) while the probe had already connected a different one. Nothing else
warms the channel: ``/health/ready`` does not probe SpiceDB, so the first
authorised request still opens it when no probe or writer ran earlier.
"""

import asyncio
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from dishka import make_async_container

import app.core.spicedb as spicedb
from app.auth.rbac import PermissionChecker
from app.core.di.spicedb import SpiceDBProvider
from app.core.health import check_spicedb_health


@pytest.fixture
def channel_factory(monkeypatch):
    """Patch the gRPC factory so every channel the process opens is observable."""
    monkeypatch.setattr(spicedb, "_global_channel", None)
    monkeypatch.setattr(spicedb, "_global_channel_lock", None)
    monkeypatch.setattr(
        spicedb,
        "settings",
        SimpleNamespace(
            spicedb_endpoint="spicedb:50051", spicedb_preshared_key="token"
        ),
    )
    opened: list[MagicMock] = []
    state = SimpleNamespace(opened=opened, factory=None, ready_error=None)

    def open_channel(*args, **kwargs):
        channel = MagicMock(name=f"channel-{len(opened) + 1}")
        channel.channel_ready = AsyncMock(
            return_value=None, side_effect=state.ready_error
        )
        channel.close = AsyncMock(return_value=None)
        opened.append(channel)
        return channel

    with (
        patch.dict(os.environ, {"SPICEDB_INSECURE": "true"}),
        patch("grpc.aio.insecure_channel", side_effect=open_channel) as factory,
    ):
        state.factory = factory
        yield state


async def _first_request_checker(container) -> PermissionChecker:
    async with container() as request_container:
        return await request_container.get(PermissionChecker)


@pytest.mark.asyncio
async def test_first_request_after_successful_diagnostics_probe_opens_no_new_channel(
    channel_factory,
):
    status, _latency_ms = await check_spicedb_health()
    assert status == "ok"
    assert len(channel_factory.opened) == 1
    probed = channel_factory.opened[0]
    probed.channel_ready.assert_awaited_once()

    container = make_async_container(SpiceDBProvider())
    checker = await _first_request_checker(container)

    assert channel_factory.factory.call_count == 1
    assert checker._channel is probed
    # The request path rides the connected channel without touching it.
    probed.channel_ready.assert_awaited_once()
    probed.close.assert_not_awaited()
    await container.close()


@pytest.mark.asyncio
async def test_later_requests_and_probes_keep_using_the_same_channel(channel_factory):
    container = make_async_container(SpiceDBProvider())

    first = await _first_request_checker(container)
    status, _latency_ms = await check_spicedb_health()
    second = await _first_request_checker(container)
    await container.close()

    assert status == "ok"
    assert channel_factory.factory.call_count == 1
    assert first is not second
    assert first._channel is second._channel is channel_factory.opened[0]


@pytest.mark.asyncio
async def test_failed_diagnostics_probe_leaves_requests_the_same_open_channel(
    channel_factory,
):
    channel_factory.ready_error = TimeoutError  # SpiceDB is down at startup
    container = make_async_container(SpiceDBProvider())

    status_down, _ = await check_spicedb_health()
    probed = channel_factory.opened[0]
    checker = await _first_request_checker(container)

    # A probe that cannot connect neither replaces nor closes the channel: the
    # request keeps gRPC's own reconnect and backoff on the one channel.
    assert status_down == "error"
    assert channel_factory.factory.call_count == 1
    assert checker._channel is probed
    probed.close.assert_not_awaited()

    # SpiceDB comes back: the next probe succeeds on that same channel.
    probed.channel_ready.side_effect = None
    status_back, _ = await check_spicedb_health()
    assert status_back == "ok"
    assert channel_factory.factory.call_count == 1
    assert channel_factory.opened == [probed]
    await container.close()


@pytest.mark.asyncio
async def test_probe_before_any_request_and_shutdown_close_the_channel_once(
    channel_factory,
):
    await check_spicedb_health()
    container = make_async_container(SpiceDBProvider())
    await _first_request_checker(container)
    probed = channel_factory.opened[0]

    # Lifespan shutdown closes the container first, then the shared channel.
    await container.close()
    probed.close.assert_not_awaited()
    await spicedb.close_global_spicedb_channel()
    await spicedb.close_global_spicedb_channel()

    probed.close.assert_awaited_once()
    assert spicedb._global_channel is None


@pytest.mark.asyncio
async def test_restarted_container_opens_a_fresh_channel_after_shutdown(
    channel_factory,
):
    first_container = make_async_container(SpiceDBProvider())
    first = await _first_request_checker(first_container)
    await first_container.close()
    await spicedb.close_global_spicedb_channel()

    second_container = make_async_container(SpiceDBProvider())
    second = await _first_request_checker(second_container)
    await second_container.close()

    assert channel_factory.factory.call_count == 2
    assert first._channel is channel_factory.opened[0]
    assert second._channel is channel_factory.opened[1]
    assert first._channel is not second._channel


@pytest.mark.asyncio
async def test_concurrent_first_callers_share_one_newly_opened_channel(
    channel_factory,
):
    # Park the probe and a request-path acquire on the channel lock, then let
    # them race for the first open.
    lock = spicedb._get_channel_lock()
    await lock.acquire()
    probe = asyncio.create_task(check_spicedb_health())
    request = asyncio.create_task(SpiceDBProvider().spicedb_channel())
    await asyncio.sleep(0)
    assert channel_factory.opened == []
    lock.release()

    (status, _latency_ms), borrowed = await asyncio.gather(probe, request)

    assert status == "ok"
    assert channel_factory.factory.call_count == 1
    assert borrowed is channel_factory.opened[0]
    channel_factory.opened[0].channel_ready.assert_awaited_once()


@pytest.mark.asyncio
async def test_failed_close_still_drops_the_channel_so_the_next_caller_reopens(
    channel_factory,
):
    await check_spicedb_health()
    broken = channel_factory.opened[0]
    broken.close.side_effect = OSError("close failed")

    with pytest.raises(OSError, match="close failed"):
        await spicedb.close_global_spicedb_channel()

    # A channel whose close() raised is never handed out again, and the lock
    # is released for the next caller.
    assert spicedb._global_channel is None
    fresh = await spicedb.acquire_shared_spicedb_channel()
    assert fresh is not broken
    assert channel_factory.opened == [broken, fresh]

    await spicedb.close_global_spicedb_channel()
    broken.close.assert_awaited_once()
    fresh.close.assert_awaited_once()
    assert spicedb._global_channel is None
