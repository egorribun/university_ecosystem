"""Tests for transient JetStream startup retries in the NATS worker."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, patch

import pytest
from nats.errors import (
    BadSubjectError,
    ConnectionClosedError,
    NoRespondersError,
    NoServersError,
)
from nats.js.errors import ServiceUnavailableError

import app.core.nats_broker as nats_broker_module
from app.core.nats_broker import NatsTaskBroker
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        ServiceUnavailableError(),
        NoRespondersError(),
        NoServersError(),
        ConnectionClosedError(),
    ],
)
async def test_run_worker_retries_transient_jetstream_startup_errors(
    error: (
        ServiceUnavailableError
        | NoRespondersError
        | NoServersError
        | ConnectionClosedError
    ),
) -> None:
    broker = NatsTaskBroker()
    mock_sub = AsyncMock()
    mock_sub.fetch.side_effect = asyncio.CancelledError()
    initial_js = AsyncMock()
    reconnected_js = AsyncMock()
    reconnected_js.pull_subscribe.return_value = mock_sub
    broker._js = initial_js
    context_is_dead = isinstance(
        error, (ConnectionClosedError, ServiceUnavailableError)
    )

    if context_is_dead:
        # A second call would mean the dead context was kept: fail, do not loop.
        initial_js.pull_subscribe.side_effect = [
            error,
            AssertionError("subscribed again on the dead context"),
        ]

        async def reconnect() -> None:
            assert broker._js is None
            broker._js = reconnected_js

        connect = AsyncMock(side_effect=reconnect)
    else:
        initial_js.pull_subscribe.side_effect = [error, mock_sub]
        connect = AsyncMock()

    retry_wait = AsyncMock()

    with (
        captured_log_events(nats_broker_module, "_logger") as logs,
        patch.object(broker, "connect", new=connect),
        patch("app.core.nats_broker.asyncio.sleep", new=retry_wait),
        pytest.raises(asyncio.CancelledError),
    ):
        await broker.run_worker()

    retry_wait.assert_awaited_once_with(nats_broker_module._WORKER_RETRY_DELAY_S)
    assert [entry for entry in logs if entry["log_level"] == "warning"] == [
        {
            "event": "NATS task worker connection failed; retrying",
            "error_type": type(error).__name__,
            "retry_delay_seconds": nats_broker_module._WORKER_RETRY_DELAY_S,
            "log_level": "warning",
        }
    ]
    if context_is_dead:
        assert initial_js.pull_subscribe.await_count == 1
        assert connect.await_count == 1
        assert broker._js is reconnected_js
        assert reconnected_js.pull_subscribe.await_count == 1
        reconnected_js.pull_subscribe.assert_awaited_once_with(
            subject="tasks.>", durable="python-worker"
        )
    else:
        assert initial_js.pull_subscribe.await_count == 2
        assert broker._js is initial_js
        connect.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_worker_propagates_permanent_subscribe_error_without_retry() -> None:
    broker = NatsTaskBroker()
    initial_js = AsyncMock()
    initial_js.pull_subscribe.side_effect = BadSubjectError()
    broker._js = initial_js
    retry_wait = AsyncMock()

    with (
        patch("app.core.nats_broker.asyncio.sleep", new=retry_wait),
        pytest.raises(BadSubjectError),
    ):
        await broker.run_worker()

    assert initial_js.pull_subscribe.await_count == 1
    retry_wait.assert_not_awaited()
