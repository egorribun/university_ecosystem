"""Closure tests for the SpiceDB provider borrowing the process-wide channel."""

import os
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import grpc.aio
import pytest
from dishka import make_async_container
from dishka.exceptions import NoFactoryError

import app.core.spicedb as spicedb
from app.auth.rbac import PermissionChecker
from app.core.di.spicedb import SpiceDBProvider

_EXPECTED_OPTIONS = [
    ("grpc.keepalive_time_ms", 10_000),
    ("grpc.keepalive_timeout_ms", 5_000),
    ("grpc.keepalive_permit_without_calls", 1),
    ("grpc.max_reconnect_backoff_ms", 5_000),
    ("grpc.http2.min_time_between_pings_ms", 10_000),
]


@pytest.fixture
def isolated_shared_channel(monkeypatch):
    """Start every test without a shared channel and never leave one behind."""
    monkeypatch.setattr(spicedb, "_global_channel", None)
    monkeypatch.setattr(spicedb, "_global_channel_lock", None)
    monkeypatch.setattr(
        spicedb,
        "settings",
        SimpleNamespace(
            spicedb_endpoint="localhost:50051", spicedb_preshared_key="token"
        ),
    )


@pytest.mark.asyncio
async def test_spicedb_provider_borrows_insecure_shared_channel_when_enabled(
    isolated_shared_channel,
):
    provider = SpiceDBProvider()
    channel = AsyncMock()

    with (
        patch.dict(os.environ, {"SPICEDB_INSECURE": "true"}),
        patch("grpc.aio.insecure_channel", return_value=channel) as insecure,
        patch.object(spicedb.logger, "info") as info,
    ):
        assert await provider.spicedb_channel() is channel

    info.assert_called_once_with(
        "SpiceDB shared channel opened: %s (ssl=%s)", "localhost:50051", False
    )
    insecure.assert_called_once()
    assert insecure.call_args.args == ("localhost:50051",)
    # The shared channel's transport policy must reach the gRPC factory intact.
    assert insecure.call_args.kwargs["options"] == _EXPECTED_OPTIONS
    assert spicedb._global_channel is channel
    # Borrowing never closes: the single closer is the shutdown hook.
    channel.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_spicedb_provider_borrows_secure_shared_channel_with_token(
    isolated_shared_channel,
):
    provider = SpiceDBProvider()
    channel = AsyncMock()
    credentials = object()

    with (
        patch.dict(os.environ, {"SPICEDB_INSECURE": "false"}),
        patch(
            "grpcutil.bearer_token_credentials", return_value=credentials
        ) as make_credentials,
        patch("grpc.aio.secure_channel", return_value=channel) as secure,
        patch.object(spicedb.logger, "info") as info,
    ):
        assert await provider.spicedb_channel() is channel

    info.assert_called_once_with(
        "SpiceDB shared channel opened: %s (ssl=%s)", "localhost:50051", True
    )
    make_credentials.assert_called_once_with("token")
    secure.assert_called_once_with(
        "localhost:50051", credentials, options=_EXPECTED_OPTIONS
    )
    channel.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_spicedb_provider_reuses_channel_opened_by_another_caller(
    isolated_shared_channel,
):
    provider = SpiceDBProvider()
    existing = AsyncMock()
    spicedb._global_channel = existing

    with (
        patch("grpc.aio.insecure_channel") as insecure,
        patch("grpc.aio.secure_channel") as secure,
        patch.object(spicedb.logger, "info") as info,
    ):
        assert await provider.spicedb_channel() is existing

    insecure.assert_not_called()
    secure.assert_not_called()
    info.assert_not_called()


def test_spicedb_provider_builds_request_scoped_permission_checker():
    provider = SpiceDBProvider()
    channel = object()

    checker = provider.provide_permission_checker(channel)

    assert isinstance(checker, PermissionChecker)
    assert checker._channel is channel


@pytest.mark.asyncio
async def test_channel_is_app_scoped_and_checker_is_request_scoped(
    isolated_shared_channel,
):
    channel = MagicMock()
    channel.close = AsyncMock()
    container = make_async_container(SpiceDBProvider())

    with (
        patch.dict(os.environ, {"SPICEDB_INSECURE": "true"}),
        patch("grpc.aio.insecure_channel", return_value=channel),
    ):
        # The channel is available from the root (APP) container ...
        assert await container.get(grpc.aio.Channel) is channel
        # ... while the checker needs a request scope.
        with pytest.raises(NoFactoryError):
            await container.get(PermissionChecker)
        await container.close()


@pytest.mark.asyncio
async def test_container_resolves_checker_on_shared_channel_without_closing_it(
    isolated_shared_channel,
):
    channel = MagicMock()
    channel.close = AsyncMock()
    container = make_async_container(SpiceDBProvider())

    with (
        patch.dict(os.environ, {"SPICEDB_INSECURE": "true"}),
        patch("grpc.aio.insecure_channel", return_value=channel) as insecure,
    ):
        async with container() as request_container:
            checker = await request_container.get(PermissionChecker)
        await container.close()

    insecure.assert_called_once()
    assert checker._channel is channel
    assert spicedb._global_channel is channel
    # Container shutdown must not close or drop a channel it only borrowed.
    channel.close.assert_not_awaited()

    with patch.object(spicedb.logger, "info") as info:
        await spicedb.close_global_spicedb_channel()
        await spicedb.close_global_spicedb_channel()

    channel.close.assert_awaited_once()
    assert spicedb._global_channel is None
    info.assert_called_once_with("SpiceDB shared channel closed")
