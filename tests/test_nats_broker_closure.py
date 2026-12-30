"""Focused closure tests for the NATS broker quality hotspot."""

from __future__ import annotations

import asyncio
import json
import math
import threading
import uuid
from collections.abc import Iterator
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import nats
import pytest
from nats.js.api import RetentionPolicy, StorageType
from nats.js.errors import BadRequestError
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from opentelemetry.trace import SpanKind
from structlog.testing import capture_logs

import app.core.nats_broker as nats_broker_module
from app.core.logging import get_logger
from app.core.nats_broker import NatsTaskBroker, Task, _NatsTaskPayload, set_app
from app.workers.dead_letter_queue import (
    DeadLetterPlaintextLinkError,
    DeadLetterQuarantineContentionError,
    compute_job_hash,
)
from tests.helpers.log_events import captured_log_events


def _message(payload: dict) -> AsyncMock:
    message = AsyncMock()
    message.data = json.dumps(payload).encode()
    return message


def _payload(name: str, *, args: list | None = None) -> dict:
    return {
        "id": "task-id",
        "name": name,
        "args": args or [],
        "kwargs": {},
        "trace_context": {},
    }


async def test_connect_registers_streams_and_lifecycle_callbacks() -> None:
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    mock_js = AsyncMock()
    mock_nc.jetstream = MagicMock(return_value=mock_js)

    legacy_connect = AsyncMock(return_value=mock_nc)
    with (
        patch("app.core.nats_broker.nats.connect", new=legacy_connect),
        patch("app.core.nats_broker.NATS", return_value=mock_nc) as client_factory,
    ):
        await broker.connect()

        kwargs = (
            legacy_connect.await_args.kwargs
            if legacy_connect.await_count
            else mock_nc.connect.call_args.kwargs
        )
        assert client_factory.call_count + legacy_connect.await_count == 1
        assert mock_nc.connect.await_count + legacy_connect.await_count == 1
        assert kwargs["connect_timeout"] == 2
        await kwargs["reconnected_cb"]()
        await kwargs["disconnected_cb"]()

    assert mock_js.add_stream.await_count == 3
    configs = [c.kwargs["config"] for c in mock_js.add_stream.await_args_list]
    assert configs[0].name == "TASK_QUEUE"
    assert configs[0].subjects == ["tasks.>"]
    assert configs[1].name == "CHAT_EVENTS"
    assert configs[1].subjects == ["chat.*"]
    assert configs[2].name == "CACHE_INVALIDATIONS"
    assert configs[2].subjects == ["cache.invalidate", "cache.revoke"]


async def test_concurrent_connects_share_one_initialization() -> None:
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    mock_js = AsyncMock()
    mock_nc.jetstream = MagicMock(return_value=mock_js)
    started = asyncio.Event()
    release = asyncio.Event()

    async def add_stream(**kwargs: object) -> None:
        del kwargs
        started.set()
        await asyncio.wait_for(release.wait(), timeout=1)

    mock_js.add_stream.side_effect = add_stream
    legacy_connect = AsyncMock(return_value=mock_nc)
    first: asyncio.Task[None] | None = None
    second: asyncio.Task[None] | None = None
    try:
        with (
            patch("app.core.nats_broker.nats.connect", new=legacy_connect),
            patch("app.core.nats_broker.NATS", return_value=mock_nc) as client_factory,
        ):
            first = asyncio.create_task(broker.connect())
            await asyncio.wait_for(started.wait(), timeout=1)
            assert broker._js is None
            second = asyncio.create_task(broker.connect())
            await asyncio.sleep(0)
            assert not second.done()
            release.set()
            await asyncio.wait_for(asyncio.gather(first, second), timeout=1)
            assert client_factory.call_count + legacy_connect.await_count == 1
            assert mock_nc.connect.await_count + legacy_connect.await_count == 1
            assert mock_js.add_stream.await_count == 3
    finally:
        release.set()
        tasks = [task for task in (first, second) if task is not None]
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.wait_for(
                asyncio.gather(*tasks, return_exceptions=True), timeout=1
            )


async def test_connect_cancellation_closes_partial_client() -> None:
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    started = asyncio.Event()
    wait_forever = asyncio.Event()

    async def connect(*args: object, **kwargs: object) -> None:
        del args, kwargs
        started.set()
        await wait_forever.wait()

    async def legacy_connect_impl(*args: object, **kwargs: object) -> AsyncMock:
        await mock_nc.connect(*args, **kwargs)
        return mock_nc

    mock_nc.connect.side_effect = connect
    legacy_connect = AsyncMock(side_effect=legacy_connect_impl)
    task: asyncio.Task[None] | None = None
    with (
        patch("app.core.nats_broker.nats.connect", new=legacy_connect),
        patch("app.core.nats_broker.NATS", return_value=mock_nc),
    ):
        try:
            task = asyncio.create_task(broker.connect())
            await asyncio.wait_for(started.wait(), timeout=1)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=1)
        finally:
            if task is not None and not task.done():
                task.cancel()
            if task is not None:
                await asyncio.wait_for(
                    asyncio.gather(task, return_exceptions=True), timeout=1
                )

    assert mock_nc.close.await_count == 1
    assert broker._nc is None
    assert broker._js is None


async def test_connect_has_a_total_deadline_and_cleans_up() -> None:
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    wait_forever = asyncio.Event()

    async def connect(*args: object, **kwargs: object) -> None:
        del args, kwargs
        await wait_forever.wait()

    async def legacy_connect_impl(*args: object, **kwargs: object) -> AsyncMock:
        await mock_nc.connect(*args, **kwargs)
        return mock_nc

    mock_nc.connect.side_effect = connect
    legacy_connect = AsyncMock(side_effect=legacy_connect_impl)

    deadline_guard = asyncio.Event()

    async def expire_outer_guard() -> None:
        await asyncio.sleep(0.4)
        deadline_guard.set()

    outer_guard = asyncio.create_task(expire_outer_guard())
    try:
        with (
            patch("app.core.nats_broker.nats.connect", new=legacy_connect),
            patch("app.core.nats_broker.NATS", return_value=mock_nc),
            patch("app.core.nats_broker._CONNECT_TIMEOUT_S", 0.01, create=True),
            pytest.raises(TimeoutError),
        ):
            await asyncio.wait_for(broker.connect(), timeout=0.5)
        assert not deadline_guard.is_set()
    finally:
        if not outer_guard.done():
            outer_guard.cancel()
        await asyncio.wait_for(
            asyncio.gather(outer_guard, return_exceptions=True), timeout=1
        )

    assert legacy_connect.await_count + mock_nc.connect.await_count >= 1
    assert mock_nc.close.await_count == 1
    assert broker._nc is None
    assert broker._js is None


@pytest.mark.asyncio
async def test_connect_preserves_cleanup_failure_detail_when_provisioning_fails() -> (
    None
):
    broker = NatsTaskBroker()
    mock_js = MagicMock()
    mock_js.add_stream = AsyncMock(side_effect=RuntimeError("provisioning failed"))
    mock_nc = MagicMock()
    mock_nc.connect = AsyncMock()
    mock_nc.jetstream.return_value = mock_js

    legacy_connect = AsyncMock(return_value=mock_nc)
    close_legacy = AsyncMock(side_effect=RuntimeError("cleanup failed"))
    close_unlocked = AsyncMock(side_effect=RuntimeError("cleanup failed"))
    with (
        patch("app.core.nats_broker.nats.connect", new=legacy_connect),
        patch("app.core.nats_broker.NATS", return_value=mock_nc) as client_factory,
        patch.object(broker, "close", new=close_legacy),
        patch.object(broker, "_close_unlocked", new=close_unlocked, create=True),
        patch.object(nats_broker_module._logger, "warning") as warning,
        pytest.raises(RuntimeError, match="provisioning failed"),
    ):
        await broker.connect()

    assert client_factory.call_count + legacy_connect.await_count == 1
    assert close_legacy.await_count + close_unlocked.await_count == 1
    assert warning.call_args.args[0] == "Failed to close partial NATS connection: %s"
    assert isinstance(warning.call_args.args[1], RuntimeError)
    assert str(warning.call_args.args[1]) == "cleanup failed"


async def test_close_clears_disconnected_client_without_close_call() -> None:
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    mock_nc.is_connected = False
    broker._nc = mock_nc
    broker._js = AsyncMock()

    await broker.close()

    mock_nc.close.assert_awaited_once()
    assert broker._nc is None
    assert broker._js is None


async def test_close_swallows_network_error_and_clears_state() -> None:
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    mock_nc.is_connected = True
    mock_nc.close.side_effect = OSError("connection already gone")
    broker._nc = mock_nc
    broker._js = AsyncMock()

    await broker.close()

    assert broker._nc is None
    assert broker._js is None


async def test_task_kick_enqueues_registered_task() -> None:
    broker = NatsTaskBroker()

    @broker.task(name="closure.kick")
    async def task_handler(value: int) -> None:
        del value

    with patch.object(broker, "enqueue", new_callable=AsyncMock) as enqueue:
        await task_handler.kick(42)

    enqueue.assert_awaited_once_with("closure.kick", 42)


async def test_task_protocol_stubs_are_executable_type_contracts() -> None:
    assert await Task.__call__(object()) is None
    assert await Task.kick(object()) is None


def test_task_payload_rejects_blank_names() -> None:
    with pytest.raises(ValueError, match="task name must not be empty"):
        _NatsTaskPayload(id="task-id", name=" ")


@pytest.mark.parametrize("method_name", ["publish", "enqueue"])
async def test_jetstream_methods_raise_when_connect_does_not_provide_js(
    method_name: str,
) -> None:
    broker = NatsTaskBroker()

    with patch.object(broker, "connect", new_callable=AsyncMock) as connect:
        method = getattr(broker, method_name)
        with pytest.raises(RuntimeError, match=r"^NATS JetStream not available$"):
            if method_name == "publish":
                await method("events.test", {"value": 1})
            else:
                await method("closure.task")

    connect.assert_awaited_once()


@pytest.mark.parametrize("method_name", ["publish", "enqueue"])
async def test_jetstream_methods_skip_publish_for_falsy_context(
    method_name: str,
) -> None:
    broker = NatsTaskBroker()
    mock_js = MagicMock()
    mock_js.__bool__.return_value = False
    broker._js = mock_js

    method = getattr(broker, method_name)
    if method_name == "publish":
        result = await method("events.test", {"value": 1})
    else:
        result = await method("closure.task")

    assert result is None or isinstance(result, str)
    mock_js.publish.assert_not_called()


async def test_publish_core_swallows_network_error() -> None:
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    mock_nc.is_connected = True
    mock_nc.publish.side_effect = ConnectionError("NATS unavailable")
    broker._nc = mock_nc

    await broker.publish_core("chat.direct", {"value": 1})

    mock_nc.publish.assert_awaited_once()


@pytest.mark.asyncio
async def test_connect_cancellation_while_waiting_for_lock_preserves_lock_owner() -> (
    None
):
    broker = NatsTaskBroker()
    await broker._connect_lock.acquire()
    task: asyncio.Task[None] | None = None

    try:
        with patch("app.core.nats_broker.NATS") as client_factory:
            task = asyncio.create_task(broker.connect())
            await asyncio.sleep(0)
            assert not task.done()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=1)
            client_factory.assert_not_called()

        assert broker._nc is None
        assert broker._js is None
        assert broker._connect_lock.locked()
    finally:
        if task is not None and not task.done():
            task.cancel()
        if task is not None:
            await asyncio.wait_for(
                asyncio.gather(task, return_exceptions=True), timeout=1
            )
        broker._connect_lock.release()


@pytest.mark.asyncio
async def test_connect_timeout_while_waiting_for_lock_preserves_lock_owner() -> None:
    broker = NatsTaskBroker()
    await broker._connect_lock.acquire()

    try:
        with (
            patch("app.core.nats_broker._CONNECT_TIMEOUT_S", 0.01),
            patch("app.core.nats_broker.NATS") as client_factory,
            pytest.raises(TimeoutError),
        ):
            await broker.connect()

        client_factory.assert_not_called()
        assert broker._nc is None
        assert broker._js is None
        assert broker._connect_lock.locked()
    finally:
        broker._connect_lock.release()


@pytest.mark.asyncio
async def test_run_worker_propagates_cancellation_during_initial_connect() -> None:
    broker = NatsTaskBroker()
    connect_started = asyncio.Event()
    never_ready = asyncio.Event()

    async def wait_for_connection() -> None:
        connect_started.set()
        await never_ready.wait()

    broker._js = None
    task: asyncio.Task[None] | None = None
    with (
        patch.object(broker, "connect", side_effect=wait_for_connection),
        patch("app.core.nats_broker.asyncio.sleep", new_callable=AsyncMock) as sleep,
    ):
        try:
            task = asyncio.create_task(broker.run_worker())
            await asyncio.wait_for(connect_started.wait(), timeout=1)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=1)
        finally:
            if task is not None and not task.done():
                task.cancel()
            if task is not None:
                await asyncio.wait_for(
                    asyncio.gather(task, return_exceptions=True), timeout=1
                )

    sleep.assert_not_awaited()


@pytest.mark.parametrize(
    "outage",
    [nats.errors.NoServersError(), OSError("backend endpoint 192.0.2.24 unavailable")],
)
async def test_run_worker_retries_initial_nats_outage(
    monkeypatch: pytest.MonkeyPatch, outage: OSError | nats.errors.NoServersError
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    mock_sub.fetch.side_effect = asyncio.CancelledError()
    attempts = 0

    async def connect() -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise outage
        broker._js = mock_js

    with (
        capture_logs() as logs,
        patch.object(broker, "connect", side_effect=connect),
        patch("app.core.nats_broker.asyncio.sleep", new=AsyncMock()),
        pytest.raises(asyncio.CancelledError),
    ):
        monkeypatch.setattr(
            nats_broker_module, "_logger", get_logger(nats_broker_module.__name__)
        )
        await broker.run_worker()

    assert [entry for entry in logs if entry["log_level"] == "warning"] == [
        {
            "event": "NATS task worker connection failed; retrying",
            "error_type": type(outage).__name__,
            "retry_delay_seconds": nats_broker_module._WORKER_RETRY_DELAY_S,
            "log_level": "warning",
        }
    ]
    assert attempts == 2
    mock_js.pull_subscribe.assert_awaited_once_with(
        subject="tasks.>", durable="python-worker"
    )


async def test_run_worker_connects_before_subscribing() -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    mock_sub.fetch.side_effect = asyncio.CancelledError()

    async def connect() -> None:
        broker._js = mock_js

    with patch.object(broker, "connect", side_effect=connect) as connect_mock:
        with pytest.raises(asyncio.CancelledError):
            await broker.run_worker()

    connect_mock.assert_awaited_once()
    mock_js.pull_subscribe.assert_awaited_once()


async def test_run_worker_executes_sync_handler_without_dishka() -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    message = _message(_payload("closure.sync", args=[7]))
    mock_sub.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = mock_js
    received: list[int] = []

    @broker.task(name="closure.sync")
    def sync_handler(value: int) -> None:
        received.append(value)

    set_app(None)
    with pytest.raises(asyncio.CancelledError):
        await broker.run_worker()

    assert received == [7]
    message.ack.assert_awaited_once()


async def test_run_worker_executes_sync_handler_inside_dishka_container() -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    message = _message(_payload("closure.sync.di", args=[11]))
    mock_sub.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = mock_js
    received: list[int] = []

    @broker.task(name="closure.sync.di")
    def sync_handler(value: int) -> None:
        received.append(value)

    request_container = AsyncMock()
    request_container.__aenter__.return_value = object()
    app = SimpleNamespace(
        state=SimpleNamespace(
            dishka_container=MagicMock(return_value=request_container)
        )
    )
    set_app(app)
    try:
        with patch(
            "dishka.integrations.base.wrap_injection", lambda func, **kwargs: func
        ):
            with pytest.raises(asyncio.CancelledError):
                await broker.run_worker()
    finally:
        set_app(None)

    assert received == [11]
    message.ack.assert_awaited_once()


async def test_run_worker_naks_timed_out_task() -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    message = _message(_payload("closure.timeout"))
    mock_sub.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = mock_js

    @broker.task(name="closure.timeout")
    async def timeout_handler() -> None:
        await asyncio.sleep(1)

    with (
        patch.object(nats_broker_module, "_DEFAULT_TASK_TIMEOUT_S", 0),
        pytest.raises(asyncio.CancelledError),
    ):
        await broker.run_worker()

    message.nak.assert_awaited_once()
    message.ack.assert_not_awaited()


async def test_run_worker_naks_handler_failure() -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    message = _message(_payload("closure.failure"))
    mock_sub.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = mock_js

    @broker.task(name="closure.failure")
    async def failing_handler() -> None:
        raise RuntimeError("handler failed")

    with pytest.raises(asyncio.CancelledError):
        await broker.run_worker()

    message.nak.assert_awaited_once()
    message.ack.assert_not_awaited()


async def test_run_worker_continues_after_fetch_timeout() -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    mock_sub.fetch.side_effect = [nats.errors.TimeoutError(), asyncio.CancelledError()]
    broker._js = mock_js

    with pytest.raises(asyncio.CancelledError):
        await broker.run_worker()

    assert mock_sub.fetch.await_count == 2


async def test_run_worker_sleeps_after_unexpected_fetch_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    mock_sub.fetch.side_effect = [
        RuntimeError("backend endpoint 192.0.2.25 unavailable"),
        asyncio.CancelledError(),
    ]
    broker._js = mock_js

    with (
        capture_logs() as logs,
        patch.object(
            nats_broker_module.asyncio, "sleep", new_callable=AsyncMock
        ) as sleep,
    ):
        monkeypatch.setattr(
            nats_broker_module, "_logger", get_logger(nats_broker_module.__name__)
        )
        with pytest.raises(asyncio.CancelledError):
            await broker.run_worker()

    sleep.assert_awaited_once_with(1)
    assert [entry for entry in logs if entry["log_level"] == "error"] == [
        {
            "event": "Broker worker error",
            "error_type": "RuntimeError",
            "retry_delay_seconds": 1,
            "log_level": "error",
        }
    ]


def test_jetstream_property_returns_current_context() -> None:
    broker = NatsTaskBroker()
    context = object()
    broker._js = context  # type: ignore[assignment]

    assert broker.js is context


# --- Bounded redelivery / dead-letter queue -----------------------------------


def _task(name: str = "demo") -> _NatsTaskPayload:
    return _NatsTaskPayload(
        id="task-1", name=name, args=[1, "two"], kwargs={"flag": True}
    )


def _delivered(count: int) -> AsyncMock:
    message = AsyncMock()
    message.metadata = SimpleNamespace(num_delivered=count)
    return message


def test_num_delivered_defaults_to_one_without_jetstream_metadata() -> None:
    assert NatsTaskBroker._num_delivered(_delivered(4)) == 4
    assert NatsTaskBroker._num_delivered(object()) == 1
    assert NatsTaskBroker._num_delivered(SimpleNamespace(metadata=None)) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(("delivered", "delay"), [(1, 5.0), (2, 10.0), (4, 40.0)])
async def test_failed_task_is_nacked_with_exponential_backoff(
    delivered: int, delay: float
) -> None:
    broker = NatsTaskBroker()
    message = _delivered(delivered)
    broker._dead_letter = AsyncMock()  # type: ignore[method-assign]

    with patch.object(nats_broker_module, "_MAX_DELIVERIES", 10):
        await broker._retry_or_dead_letter(message, _task(), "boom")

    message.nak.assert_awaited_once_with(delay=delay)
    message.term.assert_not_awaited()
    broker._dead_letter.assert_not_awaited()


@pytest.mark.asyncio
async def test_backoff_is_capped() -> None:
    broker = NatsTaskBroker()
    message = _delivered(30)
    with patch.object(nats_broker_module, "_MAX_DELIVERIES", 100):
        await broker._retry_or_dead_letter(message, _task(), "boom")
    message.nak.assert_awaited_once_with(delay=nats_broker_module._RETRY_MAX_DELAY_S)


@pytest.mark.asyncio
async def test_exhausted_task_is_parked_in_dlq_and_terminated() -> None:
    broker = NatsTaskBroker()
    message = _delivered(nats_broker_module._MAX_DELIVERIES)
    broker._dead_letter = AsyncMock(return_value=True)  # type: ignore[method-assign]

    await broker._retry_or_dead_letter(message, _task(), "boom")

    broker._dead_letter.assert_awaited_once()
    message.term.assert_awaited_once()
    message.nak.assert_not_awaited()


@pytest.mark.asyncio
async def test_task_is_kept_alive_when_dlq_persistence_fails() -> None:
    broker = NatsTaskBroker()
    message = _delivered(nats_broker_module._MAX_DELIVERIES)
    broker._dead_letter = AsyncMock(return_value=False)  # type: ignore[method-assign]

    await broker._retry_or_dead_letter(message, _task(), "boom")

    message.term.assert_not_awaited()
    message.nak.assert_awaited_once()


@pytest.mark.asyncio
async def test_dead_letter_persists_task_and_commits() -> None:
    session = AsyncMock()
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=session)
    context.__aexit__ = AsyncMock(return_value=False)
    queue = MagicMock(add_failed_job=AsyncMock())

    with (
        patch("app.core.database.async_session", return_value=context),
        patch("app.workers.dead_letter_queue.DeadLetterQueue", return_value=queue),
    ):
        stored = await NatsTaskBroker()._dead_letter(_task(), "x" * 5000, 5)

    assert stored is True
    queue.add_failed_job.assert_awaited_once()
    call = queue.add_failed_job.await_args.kwargs
    assert call["job_type"] == "demo"
    assert call["payload"] == {"args": [1, "two"], "kwargs": {"flag": True}}
    assert len(call["error_message"]) == 2000
    session.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_dead_letter_reports_persistence_failure() -> None:
    from sqlalchemy.exc import OperationalError

    with patch(
        "app.core.database.async_session",
        side_effect=OperationalError("stmt", {}, Exception("db down")),
    ):
        assert await NatsTaskBroker()._dead_letter(_task(), "boom", 5) is False


@pytest.mark.asyncio
async def test_replay_dead_letter_reenqueues_original_arguments() -> None:
    broker = NatsTaskBroker()
    broker.enqueue = AsyncMock()  # type: ignore[method-assign]

    await broker.replay_dead_letter("demo", {"args": [1], "kwargs": {"a": 2}})
    await broker.replay_dead_letter("bare", {})

    assert broker.enqueue.await_args_list[0].args == ("demo", 1)
    assert broker.enqueue.await_args_list[0].kwargs == {"a": 2}
    assert broker.enqueue.await_args_list[1].args == ("bare",)


async def test_run_worker_dead_letters_task_after_max_deliveries() -> None:
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    message = _message(_payload("closure.poison"))
    message.metadata = SimpleNamespace(num_delivered=nats_broker_module._MAX_DELIVERIES)
    mock_sub.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = mock_js
    broker._dead_letter = AsyncMock(return_value=True)  # type: ignore[method-assign]

    @broker.task(name="closure.poison")
    async def poison_handler() -> None:
        raise RuntimeError("always fails")

    with pytest.raises(asyncio.CancelledError):
        await broker.run_worker()

    broker._dead_letter.assert_awaited_once()
    message.term.assert_awaited_once()
    message.nak.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("persistence_succeeds", [True, False])
async def test_run_worker_unknown_handler_at_limit_persists_before_term_or_naks(
    persistence_succeeds: bool,
) -> None:
    """Persist real DLQ rows before termination; retain delivery on commit failure."""
    from sqlalchemy.exc import OperationalError

    from app.models.dead_letter import DeadLetterJob

    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub
    task_name = "closure.unregistered"
    message = _message(_payload(task_name, args=[7]))
    deliveries = nats_broker_module._MAX_DELIVERIES
    message.metadata = SimpleNamespace(num_delivered=deliveries)
    mock_sub.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = mock_js

    events: list[str] = []
    persisted_jobs: list[DeadLetterJob] = []
    session = AsyncMock()
    context = MagicMock()

    async def enter_session() -> AsyncMock:
        events.append("dlq.session_open")
        return session

    async def exit_session(*_args: object) -> bool:
        events.append("dlq.session_close")
        return False

    async def find_existing_job(*_args: object, **_kwargs: object) -> SimpleNamespace:
        events.append("dlq.query")
        return SimpleNamespace(scalar_one_or_none=MagicMock(return_value=None))

    def add_job(job: DeadLetterJob) -> None:
        events.append("dlq.add")
        persisted_jobs.append(job)

    async def flush() -> None:
        events.append("dlq.flush")

    async def commit() -> None:
        if persistence_succeeds:
            events.append("dlq.commit")
            return
        events.append("dlq.commit_failed")
        raise OperationalError("insert", {}, OSError("database unavailable"))

    async def terminate() -> None:
        events.append("message.term")

    async def negative_ack(*, delay: float) -> None:
        del delay
        events.append("message.nak")

    context.__aenter__ = AsyncMock(side_effect=enter_session)
    context.__aexit__ = AsyncMock(side_effect=exit_session)
    session.execute.side_effect = find_existing_job
    session.add = MagicMock(side_effect=add_job)
    session.flush.side_effect = flush
    session.commit.side_effect = commit
    message.term.side_effect = terminate
    message.nak.side_effect = negative_ack

    with (
        patch("app.core.database.async_session", return_value=context),
        patch.object(nats_broker_module, "_RETRY_BASE_DELAY_S", 0.125),
        pytest.raises(asyncio.CancelledError),
    ):
        await broker.run_worker()

    assert len(persisted_jobs) == 1
    row = persisted_jobs[0]
    assert isinstance(row, DeadLetterJob)
    assert row.job_type == task_name
    assert json.loads(row.payload) == {"args": [7], "kwargs": {}}
    assert row.error_message == f"no handler registered for task: {task_name}"
    assert len(row.job_hash) == 64
    assert row.next_retry_at is not None
    session.execute.assert_awaited_once()
    session.add.assert_called_once_with(row)
    session.flush.assert_awaited_once()
    session.commit.assert_awaited_once()
    message.ack.assert_not_awaited()

    if persistence_succeeds:
        assert events == [
            "dlq.session_open",
            "dlq.query",
            "dlq.add",
            "dlq.flush",
            "dlq.commit",
            "dlq.session_close",
            "message.term",
        ]
        message.term.assert_awaited_once()
        message.nak.assert_not_awaited()
    else:
        assert events == [
            "dlq.session_open",
            "dlq.query",
            "dlq.add",
            "dlq.flush",
            "dlq.commit_failed",
            "dlq.session_close",
            "message.nak",
        ]
        message.term.assert_not_awaited()
        expected_delay = min(
            0.125 * 2 ** (deliveries - 1), nats_broker_module._RETRY_MAX_DELAY_S
        )
        message.nak.assert_awaited_once_with(delay=expected_delay)


@pytest.mark.parametrize(
    "error_kind",
    ["invalid_url", "authorization", "invalid_credentials", "bad_subject"],
)
async def test_run_worker_propagates_permanent_connect_errors_without_retry(
    error_kind: str,
) -> None:
    """Only transient broker outages should enter the reconnect backoff."""
    from nats.aio.client import Client
    from nats.errors import (
        AuthorizationError,
        BadSubjectError,
        Error,
        InvalidUserCredentialsError,
    )

    if error_kind == "invalid_url":
        with pytest.raises(Error) as parsed_error:
            Client._parse_server_uri("nats://example.invalid:not-a-port")
        assert type(parsed_error.value) is Error
        error = parsed_error.value
    else:
        error_type = {
            "authorization": AuthorizationError,
            "invalid_credentials": InvalidUserCredentialsError,
            "bad_subject": BadSubjectError,
        }[error_kind]
        error = error_type()

    broker = NatsTaskBroker()
    connect = AsyncMock(side_effect=error)
    retry_sleep = AsyncMock(
        side_effect=AssertionError("permanent NATS error entered retry backoff")
    )

    with (
        patch.object(broker, "connect", new=connect),
        patch("app.core.nats_broker.asyncio.sleep", new=retry_sleep),
        pytest.raises(type(error)) as raised_error,
    ):
        await broker.run_worker()

    assert raised_error.value is error
    connect.assert_awaited_once_with()
    retry_sleep.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("delivered", "base_delay", "expected"),
    [
        (5, 5.0, 80.0),
        (7, 5.0, 300.0),
        (1025, 5.0, 300.0),
        (100_000, 5.0, 300.0),
        (100_000, 0.0, 0.0),
        (1075, float.fromhex("0x0.0000000000001p-1022"), 1.0),
        (1084, float.fromhex("0x0.0000000000001p-1022"), 300.0),
        (1025, 400.0, 300.0),
    ],
)
async def test_dlq_outage_keeps_large_delivery_backoff_bounded(
    delivered: int, base_delay: float, expected: float
) -> None:
    broker = NatsTaskBroker()
    message = _delivered(delivered)
    task = _task()
    broker._dead_letter = AsyncMock(return_value=False)  # type: ignore[method-assign]

    with (
        patch.object(nats_broker_module, "_MAX_DELIVERIES", 5),
        patch.object(nats_broker_module, "_RETRY_BASE_DELAY_S", base_delay),
    ):
        await broker._retry_or_dead_letter(message, task, "synthetic failure")

    broker._dead_letter.assert_awaited_once_with(task, "synthetic failure", delivered)
    message.nak.assert_awaited_once_with(delay=expected)
    message.term.assert_not_awaited()
    message.ack.assert_not_awaited()


@pytest.mark.asyncio
async def test_large_delivery_still_terminates_only_after_successful_dlq() -> None:
    broker = NatsTaskBroker()
    message = _delivered(100_000)
    task = _task()
    broker._dead_letter = AsyncMock(return_value=True)  # type: ignore[method-assign]

    with patch.object(nats_broker_module, "_MAX_DELIVERIES", 5):
        await broker._retry_or_dead_letter(message, task, "synthetic failure")

    broker._dead_letter.assert_awaited_once_with(task, "synthetic failure", 100_000)
    message.term.assert_awaited_once()
    message.nak.assert_not_awaited()
    message.ack.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "base_delay", [-5.0, float("inf"), float("-inf"), float("nan")]
)
async def test_retry_keeps_existing_invalid_configuration_semantics(
    base_delay: float,
) -> None:
    broker = NatsTaskBroker()
    message = _delivered(5)
    broker._dead_letter = AsyncMock(return_value=False)  # type: ignore[method-assign]
    expected = min(base_delay * 2**4, nats_broker_module._RETRY_MAX_DELAY_S)

    with (
        patch.object(nats_broker_module, "_MAX_DELIVERIES", 5),
        patch.object(nats_broker_module, "_RETRY_BASE_DELAY_S", base_delay),
    ):
        await broker._retry_or_dead_letter(message, _task(), "synthetic failure")

    message.nak.assert_awaited_once()
    actual = message.nak.await_args.kwargs["delay"]
    if math.isnan(expected):
        assert math.isnan(actual)
    else:
        assert actual == expected
    message.term.assert_not_awaited()


# --- Observable contracts: connection, publishing, consuming, clean stop -------


@pytest.fixture
def spans(monkeypatch: pytest.MonkeyPatch) -> Iterator[InMemorySpanExporter]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider(shutdown_on_exit=False)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(nats_broker_module, "tracer", provider.get_tracer("tests"))
    try:
        yield exporter
    finally:
        provider.shutdown()


def _logged(events: list, name: str) -> list:
    return [event for event in events if event["event"] == name]


def _client(js: AsyncMock) -> AsyncMock:
    client = AsyncMock()
    client.is_connected = True
    client.jetstream = MagicMock(return_value=js)
    return client


async def _work(broker: NatsTaskBroker, *messages: AsyncMock) -> AsyncMock:
    """Run the worker over one batch and stop it at the next fetch."""
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.return_value = subscription
    subscription.fetch.side_effect = [list(messages), asyncio.CancelledError()]
    broker._js = js
    with pytest.raises(asyncio.CancelledError):
        await broker.run_worker()
    return subscription


async def test_connect_uses_the_configured_server_and_durable_file_streams(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    client = _client(js)
    token = uuid.uuid4().hex
    monkeypatch.setattr(
        nats_broker_module,
        "settings",
        SimpleNamespace(nats_url="nats://broker.test:4222", nats_auth_token=token),
    )

    with (
        patch.object(nats_broker_module, "NATS", return_value=client),
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        await broker.connect()
        options = client.connect.await_args.kwargs
        await options["reconnected_cb"]()
        await options["disconnected_cb"]()
        await options["error_cb"](nats.errors.AuthorizationError())
        await options["error_cb"](OSError("Connect call failed ('10.0.0.5', 4222)"))

    assert client.connect.await_args.args == ("nats://broker.test:4222",)
    assert options["token"] == token
    assert options["max_reconnect_attempts"] == -1
    assert options["connect_timeout"] == 2

    configs = [call.kwargs["config"] for call in js.add_stream.await_args_list]
    assert [(config.name, config.subjects) for config in configs] == [
        ("TASK_QUEUE", ["tasks.>"]),
        ("CHAT_EVENTS", ["chat.*"]),
        ("CACHE_INVALIDATIONS", ["cache.invalidate", "cache.revoke"]),
    ]
    for config in configs:
        assert config.storage == StorageType.FILE
        assert config.retention == RetentionPolicy.LIMITS
        assert config.max_age == 7 * 24 * 60 * 60

    assert [(event["event"], event["log_level"]) for event in events] == [
        ("Connected to NATS JetStream (3 file-backed streams provisioned)", "info"),
        ("NATS reconnected to server", "warning"),
        ("NATS disconnected from server", "warning"),
        ("NATS connection event: %s", "warning"),
        ("NATS connection event: %s", "warning"),
    ]
    assert [event["positional_args"] for event in events[-2:]] == [
        ("AuthorizationError",),
        ("OSError",),
    ]


async def test_connect_updates_an_existing_stream_and_keeps_its_messages() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    js.add_stream.side_effect = [BadRequestError(err_code=10058), *([None] * 3)]

    with (
        patch.object(nats_broker_module, "NATS", return_value=_client(js)),
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        await broker.connect()

    first = js.add_stream.await_args_list[0].kwargs["config"]
    js.update_stream.assert_awaited_once_with(config=first)
    js.delete_stream.assert_not_awaited()
    assert broker.js is js
    (reconciled,) = _logged(events, "Reconciled existing NATS JetStream stream %s")
    assert reconciled["log_level"] == "info"
    assert reconciled["positional_args"] == ("TASK_QUEUE",)


async def test_connect_reports_a_stream_the_server_refuses() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    refusal = BadRequestError(err_code=10052)
    js.add_stream.side_effect = refusal
    client = _client(js)

    with (
        patch.object(nats_broker_module, "NATS", return_value=client),
        captured_log_events(nats_broker_module, "_logger") as events,
        pytest.raises(BadRequestError),
    ):
        await broker.connect()

    js.update_stream.assert_not_awaited()
    client.close.assert_awaited_once()
    assert broker.js is None
    (failure,) = _logged(events, "Failed to connect to NATS: %s")
    assert failure["log_level"] == "error"
    assert failure["positional_args"] == (refusal,)


async def test_failed_cleanup_after_a_failed_connect_leaves_a_clean_broker() -> None:
    broker = NatsTaskBroker()
    client = _client(AsyncMock())
    client.connect.side_effect = ConnectionError("unreachable")
    client.close.side_effect = RuntimeError("cleanup failed")

    with (
        patch.object(nats_broker_module, "NATS", return_value=client),
        pytest.raises(ConnectionError, match="unreachable"),
    ):
        await broker.connect()

    assert broker.is_connected is False
    assert broker.js is None


async def test_connect_gives_up_on_a_busy_lock_after_its_deadline() -> None:
    broker = NatsTaskBroker()
    await broker._connect_lock.acquire()
    attempt: asyncio.Task[None] | None = None
    try:
        with (
            patch.object(nats_broker_module, "_CONNECT_TIMEOUT_S", 0.01),
            patch.object(nats_broker_module, "NATS") as client_factory,
        ):
            attempt = asyncio.create_task(broker.connect())
            done, _ = await asyncio.wait({attempt}, timeout=2)
        assert attempt in done
        assert isinstance(attempt.exception(), TimeoutError)
        client_factory.assert_not_called()
    finally:
        if attempt is not None and not attempt.done():
            attempt.cancel()
            await asyncio.gather(attempt, return_exceptions=True)
        broker._connect_lock.release()


async def test_close_reports_a_failed_shutdown() -> None:
    broker = NatsTaskBroker()
    client = AsyncMock()
    failure = OSError("socket already closed")
    client.close.side_effect = failure
    broker._nc = client

    with captured_log_events(nats_broker_module, "_logger") as events:
        await broker.close()

    assert events == [
        {
            "event": "Error during NATS closure: %s",
            "positional_args": (failure,),
            "log_level": "warning",
        }
    ]
    assert broker.is_connected is False


async def test_task_without_a_name_is_queued_under_its_module_path() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js

    @broker.task()
    async def send_digest(user_id: int, *, urgent: bool) -> None:
        return None

    await send_digest.kick(7, urgent=True)

    subject, body = js.publish.await_args.args
    queued = json.loads(body)
    assert subject == f"tasks.{__name__}.send_digest"
    assert queued["name"] == f"{__name__}.send_digest"
    assert queued["args"] == [7]
    assert queued["kwargs"] == {"urgent": True}


async def test_enqueue_writes_a_traced_and_deduplicable_task(
    spans: InMemorySpanExporter,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js
    owner = uuid.uuid4()

    task_id = await broker.enqueue("demo.task", owner, size=3)

    assert str(uuid.UUID(task_id)) == task_id
    subject, body = js.publish.await_args.args
    headers = js.publish.await_args.kwargs["headers"]
    assert subject == "tasks.demo.task"
    assert headers["Nats-Msg-Id"] == task_id
    assert json.loads(body) == {
        "id": task_id,
        "name": "demo.task",
        "args": [str(owner)],
        "kwargs": {"size": 3},
        "trace_context": headers,
    }
    (span,) = spans.get_finished_spans()
    assert span.name == "nats.enqueue:demo.task"
    assert span.kind == SpanKind.PRODUCER
    assert dict(span.attributes) == {
        "messaging.system": "nats",
        "messaging.destination": "demo.task",
        "messaging.message_id": task_id,
    }
    assert format(span.context.trace_id, "032x") in headers["traceparent"]


async def test_enqueue_connects_when_there_is_no_context_yet() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()

    async def connect() -> None:
        broker._js = js

    with patch.object(broker, "connect", side_effect=connect):
        await broker.enqueue("demo.task")

    js.publish.assert_awaited_once()


class _Printable:
    def __str__(self) -> str:
        return "printable-value"


@pytest.mark.parametrize("method_name", ["publish", "publish_core"])
@pytest.mark.parametrize(
    ("msg_id", "payload", "expected"),
    [
        ("explicit", {"id": "own", "event_id": "event"}, "explicit"),
        (None, {"id": "own", "event_id": "event"}, "own"),
        (None, {"event_id": "event"}, "event"),
        (None, {}, None),
    ],
    ids=["caller", "payload_id", "event_id", "generated"],
)
async def test_publishers_carry_headers_deduplication_id_and_span(
    spans: InMemorySpanExporter,
    method_name: str,
    msg_id: str | None,
    payload: dict,
    expected: str | None,
) -> None:
    broker = NatsTaskBroker()
    transport = AsyncMock()
    transport.is_connected = True
    broker._js = transport
    broker._nc = transport
    headers = {"x-origin": "tests"}
    body = {**payload, "value": _Printable()}

    await getattr(broker, method_name)("events.demo", body, headers, msg_id)

    subject, data = transport.publish.await_args.args
    sent = transport.publish.await_args.kwargs["headers"]
    assert subject == "events.demo"
    assert json.loads(data) == {**payload, "value": "printable-value"}
    assert sent["x-origin"] == "tests"
    assert headers == {"x-origin": "tests"}
    dedup_id = sent["Nats-Msg-Id"]
    if expected is None:
        assert str(uuid.UUID(dedup_id)) == dedup_id
    else:
        assert dedup_id == expected
    (span,) = spans.get_finished_spans()
    assert span.name == f"nats.{method_name}:events.demo"
    assert span.kind == SpanKind.PRODUCER
    assert dict(span.attributes) == {
        "messaging.system": "nats",
        "messaging.destination": "events.demo",
        "messaging.message_id": dedup_id,
    }
    assert format(span.context.trace_id, "032x") in sent["traceparent"]


async def test_publish_core_reports_a_frame_skipped_while_disconnected() -> None:
    broker = NatsTaskBroker()
    skipped = nats_broker_module.nats_publish_core_skipped_total
    before = skipped._value.get()

    with captured_log_events(nats_broker_module, "_logger") as events:
        with pytest.raises(nats_broker_module.NatsNotConnectedError) as refused:
            await broker.publish_core("chat.demo", {}, strict=True)
        await broker.publish_core("chat.demo", {})

    assert str(refused.value) == "NATS core publisher is not connected"
    assert skipped._value.get() == before + 2
    assert events == 2 * [
        {
            "event": "nats_publish_skipped_not_connected",
            "subject": "chat.demo",
            "log_level": "warning",
        }
    ]


async def test_publish_core_failure_is_reported_without_the_frame() -> None:
    broker = NatsTaskBroker()
    client = AsyncMock()
    client.is_connected = True
    failure = ConnectionError("broker gone")
    client.publish.side_effect = failure
    broker._nc = client

    with captured_log_events(nats_broker_module, "_logger") as events:
        await broker.publish_core("chat.demo", {"text": "private words"})
        with pytest.raises(ConnectionError):
            await broker.publish_core("chat.demo", {}, strict=True)

    assert events == 2 * [
        {
            "event": "publish_core failed (self-heal via refetch): subject=%s err=%s",
            "positional_args": ("chat.demo", failure),
            "log_level": "debug",
        }
    ]


async def test_auth_email_link_never_enters_the_queue_in_plain_text() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js
    secret_part = uuid.uuid4().hex

    await broker.enqueue(
        "app.tasks.email.send_auth_email",
        "user@example.test",
        f"https://example.test/reset?token={secret_part}",
        "Reset",
        "password-reset",
    )

    _subject, body = js.publish.await_args.args
    assert secret_part.encode() not in body


@pytest.mark.parametrize(
    ("configured", "batch_size"),
    [(None, 20), ("7", 7), ("0", 1), ("1000", 100)],
)
async def test_worker_fetches_bounded_batches(
    monkeypatch: pytest.MonkeyPatch, configured: str | None, batch_size: int
) -> None:
    if configured is None:
        monkeypatch.delenv("NATS_FETCH_BATCH_SIZE", raising=False)
    else:
        monkeypatch.setenv("NATS_FETCH_BATCH_SIZE", configured)

    with captured_log_events(nats_broker_module, "_logger") as events:
        subscription = await _work(NatsTaskBroker())

    subscription.fetch.assert_awaited_with(batch_size, timeout=5)
    (started,) = _logged(events, "NATS Task Worker started (batch_size=%d)")
    assert started["log_level"] == "info"
    assert started["positional_args"] == (batch_size,)


async def test_worker_waits_before_it_subscribes_again() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    js.pull_subscribe.side_effect = [OSError("down"), asyncio.CancelledError()]
    broker._js = js

    with (
        patch.object(
            nats_broker_module.asyncio, "sleep", new_callable=AsyncMock
        ) as pause,
        pytest.raises(asyncio.CancelledError),
    ):
        await broker.run_worker()

    pause.assert_awaited_once_with(1.0)


async def test_processed_task_continues_the_trace_of_its_producer(
    spans: InMemorySpanExporter,
) -> None:
    broker = NatsTaskBroker()
    received: list[tuple] = []

    @broker.task(name="closure.traced")
    async def traced(value: int, *, flag: bool) -> None:
        received.append((value, flag))

    trace_id = uuid.uuid4().hex
    message = _message(
        {
            "id": "task-7",
            "name": "closure.traced",
            "args": [5],
            "kwargs": {"flag": True},
            "trace_context": {"traceparent": f"00-{trace_id}-{'1' * 16}-01"},
        }
    )

    with captured_log_events(nats_broker_module, "_logger") as events:
        await _work(broker, message)

    assert received == [(5, True)]
    message.ack.assert_awaited_once()
    (span,) = spans.get_finished_spans()
    assert span.name == "nats.process:closure.traced"
    assert span.kind == SpanKind.CONSUMER
    assert format(span.context.trace_id, "032x") == trace_id
    assert dict(span.attributes) == {
        "messaging.system": "nats",
        "messaging.operation": "process",
        "messaging.message_id": "task-7",
    }
    (started,) = _logged(events, "Processing task: %s (id: %s)")
    assert started["log_level"] == "info"
    assert started["positional_args"] == ("closure.traced", "task-7")


async def test_unregistered_task_is_reported_by_name() -> None:
    with captured_log_events(nats_broker_module, "_logger") as events:
        await _work(NatsTaskBroker(), _message(_payload("closure.nobody")))

    (missing,) = _logged(events, "No handler registered for task: %s")
    assert missing["log_level"] == "error"
    assert missing["positional_args"] == ("closure.nobody",)


async def test_unreadable_message_is_acknowledged_and_reported_without_content() -> (
    None
):
    message = AsyncMock()
    message.data = b"private words, not json"

    with captured_log_events(nats_broker_module, "_logger") as events:
        await _work(NatsTaskBroker(), message)

    message.ack.assert_awaited_once()
    (rejected,) = _logged(events, "nats_invalid_payload: %s bytes=%d")
    assert rejected == {
        "event": "nats_invalid_payload: %s bytes=%d",
        "positional_args": ("JSONDecodeError", len(message.data)),
        "log_level": "error",
    }


async def test_failed_task_is_recorded_and_the_batch_goes_on() -> None:
    broker = NatsTaskBroker()
    failure = RuntimeError("handler failed")
    done: list[str] = []

    @broker.task(name="closure.breaks")
    async def breaks() -> None:
        raise failure

    @broker.task(name="closure.slow")
    async def slow() -> None:
        await asyncio.Event().wait()

    @broker.task(name="closure.fine")
    async def fine() -> None:
        done.append("fine")

    messages = [
        _message(_payload(name))
        for name in ("closure.slow", "closure.breaks", "closure.fine")
    ]
    for message in messages:
        message.metadata = SimpleNamespace(
            num_delivered=nats_broker_module._MAX_DELIVERIES
        )
    park = AsyncMock(return_value=True)

    with (
        patch.object(broker, "_dead_letter", park),
        patch.object(nats_broker_module, "_DEFAULT_TASK_TIMEOUT_S", 0.05),
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        await _work(broker, *messages)

    assert [(c.args[0].name, c.args[1]) for c in park.await_args_list] == [
        ("closure.slow", "task timed out"),
        ("closure.breaks", "handler failed"),
    ]
    assert done == ["fine"]
    (timed_out,) = _logged(events, "nats_task_timeout: task=%s id=%s timeout=%.0fs")
    assert timed_out["log_level"] == "error"
    assert timed_out["positional_args"] == ("closure.slow", "task-id", 0.05)
    (crashed,) = _logged(events, "Error processing task %s: %s")
    assert crashed["log_level"] == "error"
    assert crashed["positional_args"] == ("closure.breaks", failure)


@pytest.mark.parametrize("with_container", [False, True], ids=["plain", "scoped"])
async def test_timeout_does_not_wait_for_a_blocking_handler(
    with_container: bool,
) -> None:
    broker = NatsTaskBroker()
    release = threading.Event()
    finished = threading.Event()
    received: list[tuple] = []

    @broker.task(name="closure.blocking")
    def blocking(value: int, *, flag: bool) -> None:
        received.append((value, flag))
        release.wait(5)
        finished.set()

    message = _message(
        {
            "id": "task-id",
            "name": "closure.blocking",
            "args": [3],
            "kwargs": {"flag": True},
        }
    )
    settled_while_running: list[bool] = []
    message.nak.side_effect = lambda **_: settled_while_running.append(
        not finished.is_set()
    )
    scope = AsyncMock()
    application = SimpleNamespace(
        state=SimpleNamespace(dishka_container=MagicMock(return_value=scope))
    )
    set_app(application if with_container else None)
    try:
        with patch.object(nats_broker_module, "_DEFAULT_TASK_TIMEOUT_S", 0.5):
            await _work(broker, message)
    finally:
        set_app(None)
        release.set()
        assert await asyncio.to_thread(finished.wait, 5)

    assert received == [(3, True)]
    assert settled_while_running == [True]


@pytest.mark.parametrize("is_async", [True, False], ids=["async", "sync"])
async def test_handler_runs_inside_its_own_request_scope(is_async: bool) -> None:
    broker = NatsTaskBroker()
    order: list[str] = []

    if is_async:

        @broker.task(name="closure.scoped")
        async def scoped_async(value: int, *, flag: bool) -> None:
            order.append(f"run {value} {flag}")

    else:

        @broker.task(name="closure.scoped")
        def scoped_sync(value: int, *, flag: bool) -> None:
            order.append(f"run {value} {flag}")

    request_container = object()
    scope = AsyncMock()

    async def enter() -> object:
        order.append("enter")
        return request_container

    async def leave(*_: object) -> bool:
        order.append("leave")
        return False

    scope.__aenter__.side_effect = enter
    scope.__aexit__.side_effect = leave
    injected: list[tuple[object, bool, bool]] = []

    def inject(func, *, container_getter, remove_depends=True, is_async=False):
        injected.append((container_getter(None, None), remove_depends, is_async))
        return func

    message = _message(
        {
            "id": "task-id",
            "name": "closure.scoped",
            "args": [3],
            "kwargs": {"flag": True},
        }
    )
    set_app(
        SimpleNamespace(
            state=SimpleNamespace(dishka_container=MagicMock(return_value=scope))
        )
    )
    try:
        with patch("dishka.integrations.base.wrap_injection", inject):
            await _work(broker, message)
    finally:
        set_app(None)

    assert order == ["enter", "run 3 True", "leave"]
    # Only a coroutine task may have its dependencies awaited by the wrapper.
    assert injected == [(request_container, True, is_async)]


async def test_dead_lettered_auth_task_without_subject_is_left_in_the_stream() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js

    await broker._erase_auth_email_message(SimpleNamespace())

    js.delete_msg.assert_not_awaited()


def _queue_session(queue: MagicMock) -> tuple:
    session = AsyncMock()
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=session)
    context.__aexit__ = AsyncMock(return_value=False)
    factory = MagicMock(return_value=queue)
    return (
        session,
        factory,
        (
            patch("app.core.database.async_session", return_value=context),
            patch("app.workers.dead_letter_queue.DeadLetterQueue", factory),
        ),
    )


def _auth_task() -> tuple[_NatsTaskPayload, str]:
    args = [
        "user@example.test",
        f"https://example.test/reset?token={uuid.uuid4().hex}",
        "Reset",
        "password-reset",
    ]
    task = _NatsTaskPayload(
        id="task-9", name="app.tasks.email.send_auth_email", args=args
    )
    return task, compute_job_hash(task.name, {"args": args, "kwargs": {}})


async def test_refused_auth_payload_quarantines_the_row_of_the_same_task() -> None:
    task, job_hash = _auth_task()
    queue = MagicMock(
        add_failed_job=AsyncMock(side_effect=DeadLetterPlaintextLinkError()),
        quarantine_auth_payload=AsyncMock(),
    )
    session, factory, patches = _queue_session(queue)

    with (
        patches[0],
        patches[1],
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        assert await NatsTaskBroker()._dead_letter(task, "boom", 5) is True

    queue.quarantine_auth_payload.assert_awaited_once_with(job_hash)
    assert factory.call_args_list[-1].args == (session,)
    session.commit.assert_awaited_once()
    assert events == [
        {
            "event": "nats_auth_email_payload_protection_failed",
            "log_level": "warning",
        },
        {
            "event": "nats_auth_email_dropped: id=%s deliveries=%d",
            "positional_args": ("task-9", 5),
            "log_level": "error",
        },
    ]


@pytest.mark.parametrize(
    "failure",
    [OSError("database unavailable"), DeadLetterQuarantineContentionError()],
    ids=["database-down", "row-held-by-another"],
)
async def test_refused_auth_task_stays_queued_while_its_row_is_not_cleared(
    failure: Exception,
) -> None:
    task, _job_hash = _auth_task()
    queue = MagicMock(
        add_failed_job=AsyncMock(side_effect=DeadLetterPlaintextLinkError()),
        quarantine_auth_payload=AsyncMock(side_effect=failure),
    )
    _session, _factory, patches = _queue_session(queue)

    with patches[0], patches[1]:
        assert await NatsTaskBroker()._dead_letter(task, "boom", 5) is False


# The ids name the row that each case fails to write.
@pytest.mark.parametrize(
    "stage",
    ["dead_letter", "quarantine"],
    ids=["dead-letter-row", "auth-quarantine-row"],
)
async def test_database_outage_while_parking_is_reported_by_task(stage: str) -> None:
    task, _job_hash = _auth_task()
    failure = OSError("database unavailable")
    queue = MagicMock(
        add_failed_job=AsyncMock(side_effect=failure),
        quarantine_auth_payload=AsyncMock(side_effect=failure),
    )
    _session, _factory, patches = _queue_session(queue)
    broker = NatsTaskBroker()

    with (
        patches[0],
        patches[1],
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        if stage == "dead_letter":
            assert await broker._dead_letter(task, "boom", 5) is False
            name = "nats_task_dlq_persist_failed: task=%s id=%s err=%s"
        else:
            await broker._quarantine_auth_payload(task)
            name = "nats_auth_payload_quarantine_failed: task=%s id=%s err=%s"

    assert events == [
        {
            "event": name,
            "positional_args": (task.name, "task-9", failure),
            "log_level": "error",
        }
    ]


async def test_parked_task_is_reported_with_its_delivery_count() -> None:
    queue = MagicMock(add_failed_job=AsyncMock())
    _session, _factory, patches = _queue_session(queue)

    with (
        patches[0],
        patches[1],
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        assert await NatsTaskBroker()._dead_letter(_task(), "boom", 6) is True

    assert events == [
        {
            "event": "nats_task_dead_lettered: task=%s id=%s deliveries=%d",
            "positional_args": ("demo", "task-1", 6),
            "log_level": "error",
        }
    ]


async def test_run_worker_does_not_dead_letter_succeeded_task_when_ack_loses_connection() -> (
    None
):
    broker = NatsTaskBroker()
    js = AsyncMock()
    failed_client = _client(js)
    reconnected_client = _client(js)
    sub1 = AsyncMock()
    sub2 = AsyncMock()
    js.pull_subscribe.side_effect = [sub1, sub2]
    message = _message(_payload("closure.ack_closed"))
    message.metadata = SimpleNamespace(num_delivered=nats_broker_module._MAX_DELIVERIES)
    message.ack.side_effect = nats.errors.ConnectionClosedError()
    message.term.side_effect = nats.errors.ConnectionClosedError()
    sub1.fetch.return_value = [message]
    sub2.fetch.side_effect = asyncio.CancelledError()
    broker._nc = failed_client
    broker._js = js
    dead_letter = AsyncMock(return_value=True)
    executed = 0

    @broker.task(name="closure.ack_closed")
    async def ok_handler() -> None:
        nonlocal executed
        executed += 1

    async def _sleep(delay: float) -> None:
        if delay == nats_broker_module._IN_PROGRESS_INTERVAL_S:
            await asyncio.Event().wait()

    with (
        patch.object(broker, "_dead_letter", new=dead_letter),
        patch.object(nats_broker_module, "NATS", return_value=reconnected_client),
        patch.object(nats_broker_module.asyncio, "sleep", new=_sleep),
        pytest.raises(asyncio.CancelledError),
    ):
        await broker.run_worker()

    assert executed == 1
    assert message.ack.await_count == 1
    dead_letter.assert_not_awaited()
    message.term.assert_not_awaited()
    message.nak.assert_not_awaited()
    failed_client.close.assert_awaited_once()
    assert js.pull_subscribe.await_count == 2


async def test_run_worker_does_not_nak_succeeded_task_when_ack_hits_outbound_buffer_limit() -> (
    None
):
    broker = NatsTaskBroker()
    js = AsyncMock()
    sub1 = AsyncMock()
    js.pull_subscribe.return_value = sub1
    message = _message(_payload("closure.ack_buffer"))
    message.metadata = SimpleNamespace(num_delivered=1)
    message.ack.side_effect = nats.errors.OutboundBufferLimitError()
    sub1.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = js
    executed = 0

    @broker.task(name="closure.ack_buffer")
    async def ok_handler() -> None:
        nonlocal executed
        executed += 1

    async def _sleep(delay: float) -> None:
        if delay == nats_broker_module._IN_PROGRESS_INTERVAL_S:
            await asyncio.Event().wait()

    with (
        patch.object(nats_broker_module.asyncio, "sleep", new=_sleep),
        pytest.raises(asyncio.CancelledError),
    ):
        await broker.run_worker()

    assert executed == 1
    assert message.ack.await_count == 1
    message.term.assert_not_awaited()
    message.nak.assert_not_awaited()


async def test_run_worker_settles_missing_handler_once_when_nak_loses_connection() -> (
    None
):
    broker = NatsTaskBroker()
    js = AsyncMock()
    failed_client = _client(js)
    reconnected_client = _client(js)
    sub1 = AsyncMock()
    sub2 = AsyncMock()
    js.pull_subscribe.side_effect = [sub1, sub2]
    message = _message(_payload("closure.unregistered_closed"))
    message.metadata = SimpleNamespace(num_delivered=1)
    message.nak.side_effect = nats.errors.ConnectionClosedError()
    sub1.fetch.return_value = [message]
    sub2.fetch.side_effect = asyncio.CancelledError()
    broker._nc = failed_client
    broker._js = js

    async def _sleep(delay: float) -> None:
        if delay == nats_broker_module._IN_PROGRESS_INTERVAL_S:
            await asyncio.Event().wait()

    with (
        patch.object(nats_broker_module, "NATS", return_value=reconnected_client),
        patch.object(nats_broker_module.asyncio, "sleep", new=_sleep),
        pytest.raises(asyncio.CancelledError),
    ):
        await broker.run_worker()

    assert message.nak.await_count == 1
    failed_client.close.assert_awaited_once()
    assert js.pull_subscribe.await_count == 2
