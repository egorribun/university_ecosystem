"""Tests for in-progress heartbeats during NATS worker batch processing."""

from __future__ import annotations

import asyncio
import contextlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import nats
import nats.errors
import nats.js.errors
import pytest

import app.core.nats_broker as nats_broker_module
from app.core.nats_broker import NatsTaskBroker
from tests.helpers.log_events import captured_log_events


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

    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0.001)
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

    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0.001)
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


def test_default_heartbeat_interval_is_below_the_jetstream_ack_wait() -> None:
    assert 0 < nats_broker_module._IN_PROGRESS_INTERVAL_S < 30.0


def _message(name: str) -> AsyncMock:
    msg = AsyncMock()
    msg.data = _payload(name)
    msg.metadata = SimpleNamespace(num_delivered=1)
    return msg


def _running_heartbeats() -> list[asyncio.Task[object]]:
    return [
        task
        for task in asyncio.all_tasks()
        if task.get_coro().__qualname__ == "NatsTaskBroker._heartbeat_pending"
        and not task.done()
    ]


def _worker_for(
    monkeypatch: pytest.MonkeyPatch, batch: list[AsyncMock]
) -> tuple[NatsTaskBroker, asyncio.Event, list[list[asyncio.Task[object]]]]:
    """A broker that fetches ``batch`` once; the next fetch blocks and reports."""
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    broker._js = mock_js
    fetched_again = asyncio.Event()
    heartbeats_at_next_fetch: list[list[asyncio.Task[object]]] = []
    batches = [batch]

    async def fetch(*_args: object, **_kwargs: object) -> list[AsyncMock]:
        if batches:
            return batches.pop()
        heartbeats_at_next_fetch.append(_running_heartbeats())
        fetched_again.set()
        await asyncio.Event().wait()
        return []

    mock_sub.fetch.side_effect = fetch
    monkeypatch.setattr(nats_broker_module, "_app", None)
    return broker, fetched_again, heartbeats_at_next_fetch


async def _stop(worker: asyncio.Task[None]) -> None:
    for task in (worker, *_running_heartbeats()):
        task.cancel()
    await asyncio.wait([worker], timeout=2.0)


@pytest.mark.asyncio
async def test_unexpected_heartbeat_error_neither_stops_the_worker_nor_other_beats(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broken = _message("worker.heartbeat.broken")
    healthy = _message("worker.heartbeat.healthy")
    broken.in_progress = AsyncMock(side_effect=RuntimeError("boom"))
    healthy_beat = asyncio.Event()
    healthy.in_progress = AsyncMock(side_effect=lambda: healthy_beat.set())
    broker, fetched_again, heartbeats = _worker_for(monkeypatch, [broken, healthy])
    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0)

    @broker.task(name="worker.heartbeat.broken")
    async def broken_handler() -> None:
        await healthy_beat.wait()

    @broker.task(name="worker.heartbeat.healthy")
    async def healthy_handler() -> None:
        return None

    with captured_log_events(nats_broker_module, "_logger") as logs:
        worker = asyncio.create_task(broker.run_worker())
        try:
            next_fetch = asyncio.create_task(fetched_again.wait())
            await asyncio.wait(
                [worker, next_fetch], timeout=2.0, return_when=asyncio.FIRST_COMPLETED
            )
            next_fetch.cancel()
            assert not worker.done()
            assert fetched_again.is_set()
        finally:
            await _stop(worker)

    broken.ack.assert_awaited_once()
    healthy.ack.assert_awaited_once()
    assert heartbeats == [[]]
    warnings = [entry for entry in logs if entry["log_level"] == "warning"]
    assert warnings
    assert warnings[0]["event"] == "nats_in_progress_unexpected_error: error_type=%s"
    assert warnings[0]["positional_args"] == ("RuntimeError",)


@pytest.mark.asyncio
async def test_cancelling_the_worker_while_its_heartbeat_stops_is_not_swallowed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    msg = _message("worker.heartbeat.slow_stop")
    beating = asyncio.Event()
    stopping = asyncio.Event()
    release = asyncio.Event()

    async def slow_to_stop() -> None:
        beating.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            stopping.set()
            await release.wait()
            raise

    msg.in_progress = AsyncMock(side_effect=slow_to_stop)
    broker, fetched_again, _heartbeats = _worker_for(monkeypatch, [msg])
    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0)

    @broker.task(name="worker.heartbeat.slow_stop")
    async def handler() -> None:
        await beating.wait()

    worker = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(stopping.wait(), timeout=2.0)
        worker.cancel()
        release.set()
        await asyncio.wait([worker], timeout=2.0)

        assert worker.cancelled()
        assert not fetched_again.is_set()
    finally:
        release.set()
        await _stop(worker)


@pytest.mark.asyncio
async def test_worker_goes_on_when_the_client_swallows_the_heartbeat_cancellation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # nats-py's ``Client._flush_pending`` catches ``CancelledError`` itself.
    msg = _message("worker.heartbeat.swallowed")
    beating = asyncio.Event()

    async def swallowing() -> None:
        beating.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            return

    msg.in_progress = AsyncMock(side_effect=swallowing)
    broker, fetched_again, heartbeats = _worker_for(monkeypatch, [msg])
    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0)

    @broker.task(name="worker.heartbeat.swallowed")
    async def handler() -> None:
        await beating.wait()

    worker = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(fetched_again.wait(), timeout=2.0)
        assert heartbeats == [[]]
    finally:
        await _stop(worker)


@pytest.mark.asyncio
async def test_abandoned_messages_get_no_heartbeat_during_the_error_pause(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failing = _message("worker.heartbeat.unsettled")
    abandoned = _message("worker.heartbeat.abandoned")
    failing.ack.side_effect = OSError("ack lost")
    failing.nak.side_effect = OSError("nak lost")
    abandoned_beat = asyncio.Event()
    abandoned.in_progress = AsyncMock(side_effect=lambda: abandoned_beat.set())
    broker, fetched_again, _heartbeats = _worker_for(monkeypatch, [failing, abandoned])
    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0)

    @broker.task(name="worker.heartbeat.unsettled")
    async def handler() -> None:
        await abandoned_beat.wait()

    yield_once = asyncio.sleep
    beats_in_pause: list[int] = []

    async def pause(delay: float) -> None:
        if delay != 1:
            await yield_once(delay)
            return
        before = abandoned.in_progress.await_count
        for _ in range(20):
            await yield_once(0)
        beats_in_pause.append(abandoned.in_progress.await_count - before)

    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", pause)

    worker = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(fetched_again.wait(), timeout=2.0)
    finally:
        await _stop(worker)

    assert beats_in_pause == [0]
    abandoned.ack.assert_not_awaited()
    abandoned.nak.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_slow_beat_sends_nothing_for_a_message_settled_meanwhile(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    slow = _message("worker.heartbeat.slow_publish")
    failing = _message("worker.heartbeat.fails_meanwhile")
    beating = asyncio.Event()

    async def publish_that_outlives_the_batch() -> None:
        beating.set()
        # nats-py can swallow a cancellation while it waits for its buffer.
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.Event().wait()

    slow.in_progress = publish_that_outlives_the_batch
    broker, fetched_again, _ = _worker_for(monkeypatch, [slow, failing])
    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0)

    @broker.task(name="worker.heartbeat.slow_publish")
    async def slow_handler() -> None:
        await beating.wait()

    @broker.task(name="worker.heartbeat.fails_meanwhile")
    async def failing_handler() -> None:
        raise ValueError("retry later")

    worker = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(fetched_again.wait(), timeout=2.0)
    finally:
        await _stop(worker)

    # A beat after the nak would replace its retry delay with the ack wait.
    failing.nak.assert_awaited_once()
    failing.in_progress.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_worker_recovers_after_connection_closed_on_fetch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    old_nc = MagicMock()
    old_nc.is_connected = False
    old_nc.close = AsyncMock()
    new_nc = MagicMock()
    new_nc.is_connected = True
    new_nc.close = AsyncMock()

    mock_js = AsyncMock()
    sub1 = AsyncMock()
    sub2 = AsyncMock()
    mock_js.pull_subscribe.side_effect = [sub1, sub2]

    broker._nc = old_nc
    broker._js = mock_js

    msg = _message("worker.recover.closed")
    handled = asyncio.Event()

    @broker.task(name="worker.recover.closed")
    async def handler() -> None:
        handled.set()

    sub1.fetch.side_effect = [
        nats.errors.ConnectionClosedError(),
        asyncio.CancelledError(),
    ]
    sub2.fetch.side_effect = [[msg], asyncio.CancelledError()]

    connect_state_on_call: list[tuple[object, object]] = []

    async def fake_connect() -> None:
        connect_state_on_call.append((broker._nc, broker._js))
        broker._nc = new_nc
        broker._js = mock_js

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(broker, "connect", fake_connect)
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    assert connect_state_on_call == [(None, None)]
    old_nc.close.assert_awaited_once()
    assert mock_js.pull_subscribe.await_count == 2
    assert sub1.fetch.await_count == 1
    assert handled.is_set()
    msg.ack.assert_awaited_once()
    msg.nak.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fetch_error",
    [
        pytest.param(
            nats.js.errors.NotFoundError(code=404, description="consumer not found"),
            id="not_found",
        ),
        pytest.param(
            nats.js.errors.NoStreamResponseError(),
            id="no_stream_response",
        ),
        pytest.param(
            nats.errors.BadSubscriptionError(),
            id="bad_subscription",
        ),
        pytest.param(
            nats.errors.Error("nats: 409 consumer deleted"),
            id="consumer_deleted_409",
        ),
        pytest.param(
            nats.js.errors.ServiceUnavailableError(),
            id="service_unavailable",
        ),
    ],
)
async def test_run_worker_reprovisions_jetstream_and_resubscribes_after_dead_sub(
    monkeypatch: pytest.MonkeyPatch,
    fetch_error: Exception,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_js.add_stream.return_value = None
    mock_js.update_stream.return_value = None
    sub1 = AsyncMock()
    sub2 = AsyncMock()
    mock_js.pull_subscribe.side_effect = [sub1, sub2]

    mock_nc = MagicMock()
    mock_nc.is_connected = True
    mock_nc.jetstream.return_value = mock_js
    mock_nc.close = AsyncMock()

    broker._nc = mock_nc
    broker._js = mock_js

    msg = _message("worker.recover.dead_sub")
    handled = asyncio.Event()

    @broker.task(name="worker.recover.dead_sub")
    async def handler() -> None:
        handled.set()

    sub1.fetch.side_effect = [fetch_error, asyncio.CancelledError()]
    sub2.fetch.side_effect = [[msg], asyncio.CancelledError()]

    original_connect = broker.connect
    connect_state_on_call: list[tuple[object, object]] = []

    async def spy_connect() -> None:
        connect_state_on_call.append((broker._nc, broker._js))
        await original_connect()

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(broker, "connect", spy_connect)
    monkeypatch.setattr(
        nats_broker_module,
        "NATS",
        MagicMock(
            side_effect=AssertionError("expected reuse of connected NATS client")
        ),
    )
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    assert connect_state_on_call == [(mock_nc, None)]
    assert broker._nc is mock_nc
    mock_nc.close.assert_not_awaited()
    mock_nc.jetstream.assert_called_once()
    assert mock_js.add_stream.await_count == 5
    assert mock_js.pull_subscribe.await_count == 2
    assert sub1.fetch.await_count == 1
    sub1.unsubscribe.assert_awaited_once()
    assert handled.is_set()
    msg.ack.assert_awaited_once()
    msg.nak.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    ["ack_success", "ack_invalid_payload", "nak_retry"],
)
async def test_run_worker_heartbeat_stops_before_settlement(
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    broker._js = mock_js

    target_msg = _message(f"worker.settle.{case}")
    if case == "ack_invalid_payload":
        target_msg.data = b"{not-json"
    sibling_msg = _message(f"worker.settle.{case}.sibling")
    mock_sub.fetch.side_effect = [
        [target_msg, sibling_msg],
        asyncio.CancelledError(),
    ]

    entered_settle = asyncio.Event()
    release_settle = asyncio.Event()
    sibling_twice = asyncio.Event()
    count_at_enter = 0
    sibling_ticks = 0

    async def fake_settle(*_args: object, **_kwargs: object) -> None:
        nonlocal count_at_enter
        count_at_enter = target_msg.in_progress.await_count
        entered_settle.set()
        await release_settle.wait()

    async def sibling_in_progress() -> None:
        nonlocal sibling_ticks
        if entered_settle.is_set():
            sibling_ticks += 1
            if sibling_ticks >= 2:
                sibling_twice.set()

    settle_mock = target_msg.nak if case == "nak_retry" else target_msg.ack
    settle_mock.side_effect = fake_settle
    sibling_msg.in_progress.side_effect = sibling_in_progress

    if case == "ack_success":

        @broker.task(name=f"worker.settle.{case}")
        async def success_handler() -> None:
            return None

    elif case == "nak_retry":

        @broker.task(name=f"worker.settle.{case}")
        async def failing_handler() -> None:
            raise ValueError("retry later")

    @broker.task(name=f"worker.settle.{case}.sibling")
    async def sibling_handler() -> None:
        return None

    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0.01)
    monkeypatch.setattr(nats_broker_module, "_MAX_DELIVERIES", 5)
    monkeypatch.setattr(nats_broker_module, "_app", None)

    worker_task = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(entered_settle.wait(), timeout=2.0)
        await asyncio.wait_for(sibling_twice.wait(), timeout=2.0)
        assert target_msg.in_progress.await_count == count_at_enter

        release_settle.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(worker_task, timeout=2.0)
    finally:
        release_settle.set()
        await _stop(worker_task)

    settle_mock.assert_awaited_once()
    if case == "nak_retry":
        target_msg.ack.assert_not_awaited()
    else:
        target_msg.nak.assert_not_awaited()
    target_msg.term.assert_not_awaited()
    sibling_msg.ack.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_worker_heartbeat_keeps_beating_during_dlq_and_stops_before_term(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    broker._js = mock_js

    target_msg = _message("worker.settle.term_dlq")
    target_msg.metadata = SimpleNamespace(num_delivered=3)
    sibling_msg = _message("worker.settle.term_dlq.sibling")
    mock_sub.fetch.side_effect = [
        [target_msg, sibling_msg],
        asyncio.CancelledError(),
    ]

    entered_dlq = asyncio.Event()
    release_dlq = asyncio.Event()
    target_beat_during_dlq = asyncio.Event()
    entered_term = asyncio.Event()
    release_term = asyncio.Event()
    sibling_twice_during_term = asyncio.Event()
    count_at_dlq_enter = 0
    count_at_term_enter = 0
    sibling_ticks = 0

    async def target_in_progress() -> None:
        if entered_dlq.is_set() and not entered_term.is_set():
            target_beat_during_dlq.set()

    async def sibling_in_progress() -> None:
        nonlocal sibling_ticks
        if entered_term.is_set():
            sibling_ticks += 1
            if sibling_ticks >= 2:
                sibling_twice_during_term.set()

    async def fake_dead_letter(_payload: object, _error: str, _delivered: int) -> bool:
        nonlocal count_at_dlq_enter
        count_at_dlq_enter = target_msg.in_progress.await_count
        entered_dlq.set()
        await release_dlq.wait()
        return True

    async def fake_term() -> None:
        nonlocal count_at_term_enter
        count_at_term_enter = target_msg.in_progress.await_count
        entered_term.set()
        await release_term.wait()

    target_msg.in_progress.side_effect = target_in_progress
    sibling_msg.in_progress.side_effect = sibling_in_progress
    target_msg.term.side_effect = fake_term

    @broker.task(name="worker.settle.term_dlq")
    async def failing_handler() -> None:
        raise ValueError("permanent failure")

    @broker.task(name="worker.settle.term_dlq.sibling")
    async def sibling_handler() -> None:
        return None

    monkeypatch.setattr(broker, "_dead_letter", fake_dead_letter)
    monkeypatch.setattr(nats_broker_module, "_IN_PROGRESS_INTERVAL_S", 0.01)
    monkeypatch.setattr(nats_broker_module, "_MAX_DELIVERIES", 3)
    monkeypatch.setattr(nats_broker_module, "_app", None)

    worker_task = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(entered_dlq.wait(), timeout=2.0)
        await asyncio.wait_for(target_beat_during_dlq.wait(), timeout=2.0)
        assert target_msg.in_progress.await_count > count_at_dlq_enter
        assert not entered_term.is_set()

        release_dlq.set()
        await asyncio.wait_for(entered_term.wait(), timeout=2.0)
        await asyncio.wait_for(sibling_twice_during_term.wait(), timeout=2.0)
        assert target_msg.in_progress.await_count == count_at_term_enter

        release_term.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(worker_task, timeout=2.0)
    finally:
        release_dlq.set()
        release_term.set()
        await _stop(worker_task)

    target_msg.term.assert_awaited_once()
    target_msg.ack.assert_not_awaited()
    target_msg.nak.assert_not_awaited()
    sibling_msg.ack.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_worker_closes_disconnected_client_before_reconnecting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    stale_nc = MagicMock()
    stale_nc.is_connected = False
    stale_nc.close = AsyncMock()
    old_js = AsyncMock()
    sub1 = AsyncMock()
    old_js.pull_subscribe.return_value = sub1

    fresh_nc = MagicMock()
    fresh_nc.is_connected = True
    fresh_nc.connect = AsyncMock()
    fresh_nc.close = AsyncMock()
    new_js = AsyncMock()
    new_js.add_stream = AsyncMock()
    new_js.update_stream = AsyncMock()
    sub2 = AsyncMock()
    new_js.pull_subscribe = AsyncMock(return_value=sub2)
    fresh_nc.jetstream.return_value = new_js

    broker._nc = stale_nc
    broker._js = old_js

    msg = _message("worker.recover.stale_client")
    handled = asyncio.Event()

    @broker.task(name="worker.recover.stale_client")
    async def handler() -> None:
        handled.set()

    sub1.fetch.side_effect = [
        nats.js.errors.NotFoundError(code=404, description="consumer not found"),
        asyncio.CancelledError(),
    ]
    sub2.fetch.side_effect = [[msg], asyncio.CancelledError()]

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(nats_broker_module, "NATS", MagicMock(return_value=fresh_nc))
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    stale_nc.close.assert_awaited_once()
    fresh_nc.connect.assert_awaited_once()
    assert broker._nc is fresh_nc
    assert new_js.pull_subscribe.await_count == 1
    assert handled.is_set()
    msg.ack.assert_awaited_once()
    msg.nak.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "subscribe_error",
    [
        pytest.param(
            nats.js.errors.NotFoundError(code=404, description="consumer not found"),
            id="not_found",
        ),
        pytest.param(
            nats.errors.BadSubscriptionError(),
            id="bad_subscription",
        ),
        pytest.param(
            nats.errors.Error("nats: 409 consumer deleted"),
            id="consumer_deleted_409",
        ),
    ],
)
async def test_run_worker_retries_when_pull_subscribe_fails_with_dead_sub_error(
    monkeypatch: pytest.MonkeyPatch,
    subscribe_error: Exception,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_js.add_stream.return_value = None
    mock_js.update_stream.return_value = None
    sub2 = AsyncMock()
    mock_js.pull_subscribe.side_effect = [subscribe_error, sub2]

    mock_nc = MagicMock()
    mock_nc.is_connected = True
    mock_nc.jetstream.return_value = mock_js
    mock_nc.close = AsyncMock()

    broker._nc = mock_nc
    broker._js = mock_js

    msg = _message("worker.subscribe.retry")
    handled = asyncio.Event()

    @broker.task(name="worker.subscribe.retry")
    async def handler() -> None:
        handled.set()

    sub2.fetch.side_effect = [[msg], asyncio.CancelledError()]

    original_connect = broker.connect
    connect_js_states: list[object] = []

    async def spy_connect() -> None:
        connect_js_states.append(broker._js)
        await original_connect()

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(broker, "connect", spy_connect)
    monkeypatch.setattr(
        nats_broker_module,
        "NATS",
        MagicMock(
            side_effect=AssertionError("expected reuse of connected NATS client")
        ),
    )
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    assert mock_js.pull_subscribe.await_count == 2
    assert connect_js_states == [None]
    assert handled.is_set()
    msg.ack.assert_awaited_once()
    msg.nak.assert_not_awaited()


@pytest.mark.asyncio
async def test_run_worker_propagates_non_dead_nats_error_during_subscribe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_js.pull_subscribe.side_effect = [
        nats.errors.AuthorizationError(),
        asyncio.CancelledError(),
    ]
    broker._js = mock_js

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with pytest.raises(nats.errors.AuthorizationError):
        await broker.run_worker()

    assert mock_js.pull_subscribe.await_count == 1


@pytest.mark.asyncio
async def test_run_worker_propagates_bad_request_from_connect_without_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    broker._nc = None
    broker._js = None

    mock_nc = MagicMock()
    mock_nc.is_connected = True
    mock_nc.connect = AsyncMock()
    mock_nc.close = AsyncMock()
    mock_js = AsyncMock()
    mock_nc.jetstream.return_value = mock_js
    mock_js.add_stream.side_effect = [
        nats.js.errors.BadRequestError(
            code=400, err_code=10052, description="invalid stream configuration"
        ),
        asyncio.CancelledError(),
    ]

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(nats_broker_module, "NATS", MagicMock(return_value=mock_nc))
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with pytest.raises(
        nats.js.errors.BadRequestError, match="invalid stream configuration"
    ):
        await broker.run_worker()

    assert mock_js.add_stream.await_count == 1
    mock_nc.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_worker_propagates_bad_request_from_pull_subscribe_without_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    broker._js = mock_js
    mock_js.pull_subscribe.side_effect = [
        nats.js.errors.BadRequestError(
            code=400, err_code=10052, description="invalid consumer configuration"
        ),
        asyncio.CancelledError(),
    ]

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(
        broker,
        "connect",
        AsyncMock(side_effect=AssertionError("expected no reconnect")),
    )
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with pytest.raises(
        nats.js.errors.BadRequestError, match="invalid consumer configuration"
    ):
        await broker.run_worker()

    assert mock_js.pull_subscribe.await_count == 1


@pytest.mark.asyncio
async def test_run_worker_does_not_reconnect_on_non_dead_409_api_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    mock_nc = MagicMock(is_connected=True, close=AsyncMock())
    mock_js = AsyncMock()
    sub1 = AsyncMock()
    mock_js.pull_subscribe.return_value = sub1
    broker._nc = mock_nc
    broker._js = mock_js

    msg = _message("worker.fetch.non_dead_409")
    handled = asyncio.Event()

    @broker.task(name="worker.fetch.non_dead_409")
    async def handler() -> None:
        handled.set()

    sub1.fetch.side_effect = [
        nats.js.errors.APIError(code=409, description="Exceeded MaxWaiting"),
        [msg],
        asyncio.CancelledError(),
    ]

    connect_spy = AsyncMock(wraps=broker.connect)
    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(broker, "connect", connect_spy)
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    connect_spy.assert_not_awaited()
    assert mock_js.pull_subscribe.await_count == 1
    assert broker._js is mock_js
    assert handled.is_set()
    msg.ack.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_worker_recovers_when_stale_unsubscribe_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_js.add_stream.return_value = None
    mock_js.update_stream.return_value = None
    sub1 = AsyncMock()
    sub2 = AsyncMock()
    mock_js.pull_subscribe.side_effect = [sub1, sub2]

    mock_nc = MagicMock(is_connected=True, close=AsyncMock())
    mock_nc.jetstream.return_value = mock_js
    broker._nc = mock_nc
    broker._js = mock_js

    msg = _message("worker.recover.unsub_error")
    handled = asyncio.Event()

    @broker.task(name="worker.recover.unsub_error")
    async def handler() -> None:
        handled.set()

    sub1.fetch.side_effect = [
        nats.js.errors.NotFoundError(code=404, description="consumer not found")
    ]
    sub1.unsubscribe.side_effect = nats.errors.BadSubscriptionError()
    sub2.fetch.side_effect = [[msg], asyncio.CancelledError()]

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    sub1.unsubscribe.assert_awaited_once()
    assert mock_js.pull_subscribe.await_count == 2
    assert handled.is_set()
    msg.ack.assert_awaited_once()


@pytest.mark.asyncio
async def test_connect_preserves_live_client_when_stream_reprovisioning_fails() -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_js.add_stream.side_effect = nats.js.errors.ServiceUnavailableError()
    mock_nc = MagicMock(is_connected=True, close=AsyncMock())
    mock_nc.jetstream.return_value = mock_js
    broker._nc = mock_nc
    broker._js = None

    with pytest.raises(nats.js.errors.ServiceUnavailableError):
        await broker.connect()

    mock_nc.close.assert_not_awaited()
    assert broker._nc is mock_nc
    assert broker._js is None


@pytest.mark.asyncio
async def test_run_worker_closes_client_when_connect_raises_connection_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    stale_nc = MagicMock(is_connected=True, close=AsyncMock())
    stale_nc.jetstream.side_effect = nats.errors.ConnectionClosedError()

    fresh_nc = MagicMock(is_connected=True, connect=AsyncMock(), close=AsyncMock())
    new_js = AsyncMock()
    new_js.add_stream.return_value = None
    new_js.update_stream.return_value = None
    sub2 = AsyncMock()
    new_js.pull_subscribe.return_value = sub2
    fresh_nc.jetstream.return_value = new_js

    broker._nc = stale_nc
    broker._js = None

    msg = _message("worker.connect.closed")
    handled = asyncio.Event()

    @broker.task(name="worker.connect.closed")
    async def handler() -> None:
        handled.set()

    sub2.fetch.side_effect = [[msg], asyncio.CancelledError()]

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(nats_broker_module, "NATS", MagicMock(return_value=fresh_nc))
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    stale_nc.close.assert_awaited_once()
    fresh_nc.connect.assert_awaited_once()
    assert broker._nc is fresh_nc
    assert handled.is_set()
    msg.ack.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["connect", "pull_subscribe"])
async def test_run_worker_retries_nats_timeout_during_connect_and_subscribe(
    monkeypatch: pytest.MonkeyPatch,
    stage: str,
) -> None:
    broker = NatsTaskBroker()
    mock_nc = MagicMock(is_connected=True, close=AsyncMock())
    mock_nc.connect = AsyncMock()
    mock_js = AsyncMock()
    mock_js.add_stream = AsyncMock()
    mock_js.update_stream = AsyncMock()
    sub = AsyncMock()
    mock_nc.jetstream.return_value = mock_js

    msg = _message(f"worker.timeout.{stage}")
    handled = asyncio.Event()

    @broker.task(name=f"worker.timeout.{stage}")
    async def handler() -> None:
        handled.set()

    sub.fetch.side_effect = [[msg], asyncio.CancelledError()]

    if stage == "connect":
        broker._nc = None
        broker._js = None
        mock_js.add_stream.side_effect = [
            nats.errors.TimeoutError(),
            None,
            None,
            None,
            None,
            None,
            None,
        ]
        mock_js.pull_subscribe.return_value = sub
        monkeypatch.setattr(nats_broker_module, "NATS", MagicMock(return_value=mock_nc))
    else:
        broker._nc = mock_nc
        broker._js = mock_js
        mock_js.pull_subscribe.side_effect = [nats.errors.TimeoutError(), sub]

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    assert handled.is_set()
    msg.ack.assert_awaited_once()
    msg.nak.assert_not_awaited()
    if stage == "connect":
        assert mock_nc.connect.await_count == 2
    else:
        assert mock_js.pull_subscribe.await_count == 2


@pytest.mark.asyncio
async def test_run_worker_does_not_close_concurrently_replaced_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    stale_nc = MagicMock(is_connected=False, close=AsyncMock())
    fresh_nc = MagicMock(is_connected=True, close=AsyncMock())
    old_js = AsyncMock()
    new_js = AsyncMock()
    sub1 = AsyncMock()
    sub2 = AsyncMock()
    old_js.pull_subscribe.return_value = sub1
    new_js.pull_subscribe.return_value = sub2

    broker._nc = stale_nc
    broker._js = old_js

    msg = _message("worker.recover.replaced")
    handled = asyncio.Event()

    @broker.task(name="worker.recover.replaced")
    async def handler() -> None:
        handled.set()

    async def fetch_with_concurrent_reconnect(
        *_args: object, **_kwargs: object
    ) -> list[object]:
        broker._nc = fresh_nc
        broker._js = new_js
        raise nats.errors.ConnectionClosedError()

    sub1.fetch.side_effect = fetch_with_concurrent_reconnect
    sub2.fetch.side_effect = [[msg], asyncio.CancelledError()]

    real_sleep = asyncio.sleep

    async def instant_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(
        broker,
        "connect",
        AsyncMock(
            side_effect=AssertionError("expected concurrent replacement to be reused")
        ),
    )
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module.asyncio, "sleep", instant_sleep)

    with contextlib.suppress(asyncio.CancelledError):
        await broker.run_worker()

    stale_nc.close.assert_not_awaited()
    fresh_nc.close.assert_not_awaited()
    assert broker._nc is fresh_nc
    assert handled.is_set()
    msg.ack.assert_awaited_once()
    msg.nak.assert_not_awaited()
