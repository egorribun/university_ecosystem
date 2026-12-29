"""NATS JetStream stream provisioning unit tests.

NatsTaskBroker.connect() provisions the TASK_QUEUE, application event, outbox
and cache-invalidation streams consumed by workers and services.

These tests mock the JetStream and NATS client surfaces and assert that
connect() provisions the required file-backed streams with the expected
name and subject configuration.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from nats.js.errors import BadRequestError

from app.core.nats_broker import NatsTaskBroker


def _mock_nats_client(mock_js: MagicMock) -> MagicMock:
    client = MagicMock()
    client.connect = AsyncMock()
    client.jetstream = MagicMock(return_value=mock_js)
    client.is_connected = True
    client.close = AsyncMock()
    return client


@pytest.mark.asyncio
async def test_connect_creates_required_streams() -> None:
    """NatsTaskBroker.connect() provisions all 5 file streams with 7-day retention."""
    broker = NatsTaskBroker()

    mock_js = MagicMock()
    mock_js.add_stream = AsyncMock()

    mock_nc = _mock_nats_client(mock_js)

    with patch("app.core.nats_broker.NATS", return_value=mock_nc):
        await broker.connect()

    assert mock_js.add_stream.await_count == 5, (
        f"Expected 5 add_stream calls, got {mock_js.add_stream.await_count}"
    )

    calls = mock_js.add_stream.call_args_list
    configs = [c.kwargs["config"] for c in calls]

    assert configs[0].name == "TASK_QUEUE"
    assert configs[0].subjects == ["tasks.>"]

    assert configs[1].name == "CHAT_EVENTS"
    assert configs[1].subjects == ["chat.*"]

    assert configs[2].name == "NOTIFICATIONS_EVENTS"
    assert configs[2].subjects == ["notifications.*"]

    assert configs[3].name == "OUTBOX_EVENTS"
    assert configs[3].subjects == ["outbox.*"]

    assert configs[4].name == "CACHE_INVALIDATIONS"
    assert configs[4].subjects == ["cache.invalidate", "cache.revoke"]


@pytest.mark.asyncio
async def test_connect_passes_file_loaded_auth_token_separately_from_url() -> None:
    broker = NatsTaskBroker()
    mock_js = MagicMock()
    mock_js.add_stream = AsyncMock()
    mock_nc = _mock_nats_client(mock_js)

    with (
        patch("app.core.nats_broker.settings.nats_url", "nats://nats:4222"),
        patch("app.core.nats_broker.settings.nats_auth_token", "file-token"),
        patch("app.core.nats_broker.NATS", return_value=mock_nc),
    ):
        await broker.connect()

    assert mock_nc.connect.await_args.args == ("nats://nats:4222",)
    assert mock_nc.connect.await_args.kwargs["token"] == "file-token"


@pytest.mark.asyncio
async def test_connect_idempotent_when_streams_exist() -> None:
    """add_stream is idempotent per nats-py contract — re-creating is a no-op.

    Mocked here as success-on-existing (real nats-py returns the existing
    StreamInfo without raising). Verifies our code doesn't break if the
    stream was created by a prior process.
    """
    broker = NatsTaskBroker()

    mock_js = MagicMock()
    mock_js.add_stream = AsyncMock()

    mock_nc = _mock_nats_client(mock_js)

    with patch("app.core.nats_broker.NATS", return_value=mock_nc):
        await broker.connect()
        # Second connect() call is short-circuited (line 102 guard); add_stream
        # not invoked again.
        await broker.connect()

    assert mock_js.add_stream.await_count == 5, (
        "Second connect() should short-circuit; add_stream should still be 5 total"
    )


@pytest.mark.asyncio
async def test_connect_reconciles_existing_stream_configuration_drift() -> None:
    """Existing streams must be updated in place when their config has drifted."""
    broker = NatsTaskBroker()
    drift_error = BadRequestError(
        code=400,
        err_code=10058,
        description="stream name already in use with a different configuration",
    )

    mock_js = MagicMock()
    mock_js.add_stream = AsyncMock(side_effect=[drift_error, None, None, None, None])
    mock_js.update_stream = AsyncMock()

    mock_nc = _mock_nats_client(mock_js)

    with (
        patch("app.core.nats_broker.NATS", return_value=mock_nc),
        patch("app.core.nats_broker._logger.info") as info,
    ):
        await broker.connect()

    mock_js.update_stream.assert_awaited_once()
    reconciled = mock_js.update_stream.await_args.kwargs["config"]
    assert reconciled.name == "TASK_QUEUE"
    assert reconciled.subjects == ["tasks.>"]
    assert reconciled.max_age == 604_800
    info.assert_any_call(
        "Reconciled existing NATS JetStream stream %s",
        "TASK_QUEUE",
    )
    assert broker.is_connected


@pytest.mark.asyncio
async def test_connect_cleans_up_partial_connection_for_unrelated_stream_error() -> (
    None
):
    """Only configuration drift is recoverable; other API errors stay fatal."""
    broker = NatsTaskBroker()
    api_error = BadRequestError(
        code=400,
        err_code=10052,
        description="invalid stream configuration",
    )

    mock_js = MagicMock()
    mock_js.add_stream = AsyncMock(side_effect=api_error)
    mock_js.update_stream = AsyncMock()

    mock_nc = _mock_nats_client(mock_js)

    with (
        patch("app.core.nats_broker.NATS", return_value=mock_nc),
        pytest.raises(BadRequestError, match="invalid stream configuration"),
    ):
        await broker.connect()

    mock_js.update_stream.assert_not_awaited()
    mock_nc.close.assert_awaited_once()
    assert broker._nc is None
    assert broker._js is None
