"""Tests for in-progress heartbeats during NATS worker batch processing."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import nats
import pytest

import app.core.nats_broker as nats_broker_module
from app.core.nats_broker import NatsTaskBroker


def _payload(name: str) -> bytes:
    return json.dumps(
        {
            "id": f"id-{name}",
            "name": name,
            "args": [],
            "kwargs": {},
            "trace_context": {},
        }
    ).encode()


@pytest.mark.asyncio
async def test_run_worker_sends_in_progress_for_unacked_batch_messages_while_first_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    broker._js = mock_js

    msg1 = AsyncMock()
    msg1.data = _payload("worker.heartbeat.first")
    msg1.metadata = SimpleNamespace(num_delivered=1)
    msg2 = AsyncMock()
    msg2.data = _payload("worker.heartbeat.second")
    msg2.metadata = SimpleNamespace(num_delivered=1)
    mock_sub.fetch.side_effect = [[msg1, msg2], asyncio.CancelledError()]

    first_started = asyncio.Event()
    release_first = asyncio.Event()
    second_started = asyncio.Event()
    release_second = asyncio.Event()
    second_heartbeated = asyncio.Event()
    first_calls = 0
    second_calls = 0

    async def first_in_progress() -> None:
        nonlocal first_calls
        first_calls += 1

    async def second_in_progress() -> None:
        nonlocal second_calls
        second_calls += 1
        second_heartbeated.set()

    msg1.in_progress = AsyncMock(side_effect=first_in_progress)
    msg2.in_progress = AsyncMock(side_effect=second_in_progress)

    @broker.task(name="worker.heartbeat.first")
    async def first_handler() -> None:
        first_started.set()
        await release_first.wait()

    @broker.task(name="worker.heartbeat.second")
    async def second_handler() -> None:
        second_started.set()
        await release_second.wait()

    monkeypatch.setattr(
        nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0.001, raising=False
    )
    monkeypatch.setattr(nats_broker_module, "_app", None)

    worker_task = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(first_started.wait(), timeout=2.0)
        await asyncio.wait_for(second_heartbeated.wait(), timeout=2.0)

        assert second_calls >= 1
        assert first_calls >= 1
        assert not second_started.is_set()

        release_first.set()
        await asyncio.wait_for(second_started.wait(), timeout=2.0)

        # Flush any in-flight tick, then verify the acked message is quiet.
        second_heartbeated.clear()
        await asyncio.wait_for(second_heartbeated.wait(), timeout=2.0)
        first_calls_after_first_acked = first_calls

        second_heartbeated.clear()
        await asyncio.wait_for(second_heartbeated.wait(), timeout=2.0)
        assert first_calls == first_calls_after_first_acked

        release_second.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(worker_task, timeout=2.0)
    finally:
        if not worker_task.done():
            worker_task.cancel()
            await asyncio.gather(worker_task, return_exceptions=True)

    msg1.ack.assert_awaited_once()
    msg2.ack.assert_awaited_once()
    msg1.nak.assert_not_awaited()
    msg2.nak.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_worker_heartbeat_skips_missing_and_failing_in_progress(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    broker._js = mock_js

    msg_no_attr = SimpleNamespace(
        data=_payload("worker.heartbeat.no_attr"),
        metadata=SimpleNamespace(num_delivered=1),
        ack=AsyncMock(),
        nak=AsyncMock(),
    )
    msg_failing = AsyncMock()
    msg_failing.data = _payload("worker.heartbeat.failing")
    msg_failing.metadata = SimpleNamespace(num_delivered=1)
    msg_failing.in_progress = AsyncMock(side_effect=nats.errors.ConnectionClosedError())

    msg_ok = AsyncMock()
    msg_ok.data = _payload("worker.heartbeat.ok")
    msg_ok.metadata = SimpleNamespace(num_delivered=1)
    ok_heartbeated = asyncio.Event()

    async def ok_in_progress() -> None:
        ok_heartbeated.set()

    msg_ok.in_progress = AsyncMock(side_effect=ok_in_progress)
    mock_sub.fetch.side_effect = [
        [msg_no_attr, msg_failing, msg_ok],
        asyncio.CancelledError(),
    ]

    first_started = asyncio.Event()
    release_first = asyncio.Event()
    order: list[str] = []

    @broker.task(name="worker.heartbeat.no_attr")
    async def no_attr_handler() -> None:
        order.append("first")
        first_started.set()
        await release_first.wait()

    @broker.task(name="worker.heartbeat.failing")
    async def failing_handler() -> None:
        order.append("second")

    @broker.task(name="worker.heartbeat.ok")
    async def ok_handler() -> None:
        order.append("third")

    monkeypatch.setattr(
        nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0.001, raising=False
    )
    monkeypatch.setattr(nats_broker_module, "_app", None)

    worker_task = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(first_started.wait(), timeout=2.0)
        await asyncio.wait_for(ok_heartbeated.wait(), timeout=2.0)
        release_first.set()

        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(worker_task, timeout=2.0)
    finally:
        if not worker_task.done():
            worker_task.cancel()
            await asyncio.gather(worker_task, return_exceptions=True)

    assert order == ["first", "second", "third"]
    msg_no_attr.ack.assert_awaited_once()
    msg_failing.ack.assert_awaited_once()
    msg_ok.ack.assert_awaited_once()
    msg_no_attr.nak.assert_not_awaited()
    msg_failing.nak.assert_not_awaited()
    msg_ok.nak.assert_not_awaited()
    assert msg_failing.in_progress.await_count >= 1
