"""Behavioural tests for NATS broker scrubbing, erasure, retries, and worker loops."""

from __future__ import annotations

import asyncio
import json
import os
import threading
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import anyio
import nats
import pytest
from dishka import FromDishka, Provider, Scope, make_async_container, provide
from sqlalchemy.exc import OperationalError

import app.core.nats_broker as nats_broker_module
from app.core.nats_broker import NatsTaskBroker, _NatsTaskPayload
from tests.helpers.log_events import captured_log_events

_AUTH_EMAIL_TASK = "app.tasks.email.send_auth_email"
_AUTH_EMAIL_SUBJECT = f"tasks.{_AUTH_EMAIL_TASK}"
_EXAMPLE_MARKER = "example-link-marker"
_STREAM_NAME = "TASK_QUEUE"
_MAX_SIGNED_INT64 = 2**63 - 1


def _task_bytes(
    name: str,
    *,
    task_id: str = "task-1",
    args: list[object] | None = None,
    kwargs: dict[str, object] | None = None,
) -> bytes:
    return json.dumps(
        {
            "id": task_id,
            "name": name,
            "args": args or [],
            "kwargs": kwargs or {},
            "trace_context": {},
        }
    ).encode("utf-8")


def _make_message(
    subject: str,
    data: bytes,
    *,
    delivered: int = 1,
    sequence: int | None = None,
) -> AsyncMock:
    message = AsyncMock()
    message.subject = subject
    message.data = data
    if sequence is None:
        message.metadata = SimpleNamespace(num_delivered=delivered)
    else:
        message.metadata = SimpleNamespace(
            num_delivered=delivered,
            sequence=SimpleNamespace(stream=sequence),
        )
    return message


def _erase_warning(error_type: str) -> dict[str, object]:
    return {
        "event": "auth_email_message_erase_failed: error_type=%s",
        "positional_args": (error_type,),
        "log_level": "warning",
    }


async def _idle_heartbeat_pause(delay: float) -> None:
    if delay != 10.0:
        raise AssertionError(f"unexpected worker retry delay: {delay}")
    await asyncio.Event().wait()


async def _yield_turns(count: int) -> None:
    loop = asyncio.get_running_loop()
    for _ in range(count):
        turn: asyncio.Future[None] = loop.create_future()
        loop.call_soon(turn.set_result, None)
        await turn


def test_stacktrace_scrubbing_removes_only_broker_vars_and_keeps_following_frames() -> (
    None
):
    assert (
        nats_broker_module._worker_stacktrace_without_broker_vars("not-a-dict")
        == "not-a-dict"
    )
    non_list = {"frames": "not-a-list"}
    assert nats_broker_module._worker_stacktrace_without_broker_vars(non_list) is (
        non_list
    )

    leading_frame = {"module": "app.api.routes", "vars": {"user": "kept"}}
    broker_frame_with_vars = {
        "module": nats_broker_module.__name__,
        "function": "run_worker",
        "vars": {"batch": "omitted"},
    }
    broker_frame_without_vars = {
        "module": nats_broker_module.__name__,
        "function": "other",
    }
    non_string_module_frame = {"module": 42, "vars": {"keep": True}}
    trailing_frame = {"module": "app.services.work", "vars": {"job": "kept"}}
    raw_frame = "opaque-frame"
    stacktrace: dict[str, object] = {
        "frames": [
            leading_frame,
            broker_frame_with_vars,
            trailing_frame,
            broker_frame_without_vars,
            non_string_module_frame,
            raw_frame,
        ]
    }

    protected = nats_broker_module._worker_stacktrace_without_broker_vars(stacktrace)

    assert protected is not stacktrace
    assert protected["frames"] == [
        leading_frame,
        {"module": nats_broker_module.__name__, "function": "run_worker"},
        trailing_frame,
        {"module": nats_broker_module.__name__, "function": "other"},
        non_string_module_frame,
        raw_frame,
    ]
    assert protected["frames"][1] is not broker_frame_with_vars
    assert protected["frames"][2] is trailing_frame
    assert broker_frame_with_vars["vars"] == {"batch": "omitted"}


def test_error_event_scrubbing_preserves_entries_without_stacktraces() -> None:
    broker_frame = {
        "module": nats_broker_module.__name__,
        "vars": {"batch": "omitted"},
    }
    plain_entry = {"type": "ValueError", "value": "bad input"}
    string_entry = "stacktrace"
    event = {
        "message": "worker failed",
        "stacktrace": {"frames": [broker_frame]},
        "exception": {
            "values": [
                plain_entry,
                string_entry,
                {"type": "RuntimeError", "stacktrace": {"frames": [broker_frame]}},
            ]
        },
        "threads": {
            "values": [
                {"id": 1},
                {"id": 2, "stacktrace": {"frames": [broker_frame]}},
            ]
        },
    }

    protected = nats_broker_module._worker_error_event_without_broker_vars(event, {})

    assert protected is not event
    assert protected["message"] == "worker failed"
    assert protected["stacktrace"] == {
        "frames": [{"module": nats_broker_module.__name__}]
    }
    assert protected["exception"] == {
        "values": [
            plain_entry,
            string_entry,
            {
                "type": "RuntimeError",
                "stacktrace": {"frames": [{"module": nats_broker_module.__name__}]},
            },
        ]
    }
    assert protected["threads"] == {
        "values": [
            {"id": 1},
            {
                "id": 2,
                "stacktrace": {"frames": [{"module": nats_broker_module.__name__}]},
            },
        ]
    }
    assert broker_frame["vars"] == {"batch": "omitted"}


async def test_enqueue_serializes_uuid_subclass_and_rejects_unknown_objects() -> None:
    class TaggedUUID(uuid.UUID):
        pass

    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js
    tagged_id = TaggedUUID(str(uuid.uuid4()))
    plain_id = uuid.uuid4()

    task_id = await broker.enqueue("demo.identifiers", tagged_id, ref=plain_id)

    assert str(uuid.UUID(task_id)) == task_id
    subject, body = js.publish.await_args.args
    headers = js.publish.await_args.kwargs["headers"]
    assert subject == "tasks.demo.identifiers"
    assert headers["Nats-Msg-Id"] == task_id
    assert json.loads(body.decode("utf-8")) == {
        "id": task_id,
        "name": "demo.identifiers",
        "args": [str(tagged_id)],
        "kwargs": {"ref": str(plain_id)},
        "trace_context": headers,
    }

    with pytest.raises(
        TypeError, match=r"^Object of type object is not JSON serializable"
    ):
        await broker.enqueue("demo.unsupported", object())

    assert js.publish.await_count == 1


@pytest.mark.parametrize(
    ("subject", "js_available", "delete_error", "sequence", "expected_error"),
    [
        ("tasks.other.job", True, None, 41, None),
        (_AUTH_EMAIL_SUBJECT, False, None, 41, "JetStreamUnavailable"),
        (_AUTH_EMAIL_SUBJECT, True, None, 41, None),
        (
            _AUTH_EMAIL_SUBJECT,
            True,
            nats.errors.Error(_EXAMPLE_MARKER),
            41,
            "Error",
        ),
        (
            _AUTH_EMAIL_SUBJECT,
            True,
            TimeoutError(_EXAMPLE_MARKER),
            41,
            "TimeoutError",
        ),
        (_AUTH_EMAIL_SUBJECT, True, KeyError(_EXAMPLE_MARKER), 41, "KeyError"),
        (_AUTH_EMAIL_SUBJECT, True, ValueError(_EXAMPLE_MARKER), 41, "ValueError"),
        (_AUTH_EMAIL_SUBJECT, True, None, None, "AttributeError"),
    ],
    ids=[
        "non_auth_skipped",
        "no_jetstream",
        "deleted",
        "nats_error",
        "timeout_error",
        "key_error",
        "value_error",
        "missing_sequence",
    ],
)
async def test_erase_auth_email_message_handles_subject_availability_and_errors(
    subject: str,
    js_available: bool,
    delete_error: Exception | None,
    sequence: int | None,
    expected_error: str | None,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    if delete_error is not None:
        js.delete_msg.side_effect = delete_error
    broker._js = js if js_available else None
    message = _make_message(subject, _task_bytes(_AUTH_EMAIL_TASK), sequence=sequence)

    with captured_log_events(nats_broker_module, "_logger") as events:
        await broker._erase_auth_email_message(message)

    if subject != _AUTH_EMAIL_SUBJECT or not js_available or sequence is None:
        js.delete_msg.assert_not_awaited()
    else:
        js.delete_msg.assert_awaited_once_with(_STREAM_NAME, sequence)

    if expected_error is None:
        assert events == []
    else:
        assert events == [_erase_warning(expected_error)]


@pytest.mark.parametrize(
    "persist_succeeds", [True, False], ids=["persisted", "commit_failed"]
)
async def test_retry_or_dead_letter_terminates_and_erases_auth_email_after_persist(
    persist_succeeds: bool,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js
    order: list[str] = []
    message = _make_message(
        _AUTH_EMAIL_SUBJECT,
        _task_bytes(_AUTH_EMAIL_TASK, args=[_EXAMPLE_MARKER]),
        delivered=5,
        sequence=41,
    )
    message.term.side_effect = lambda: order.append("term")
    js.delete_msg.side_effect = lambda *_args: order.append("delete")
    task = _NatsTaskPayload(
        id="task-1", name=_AUTH_EMAIL_TASK, args=[_EXAMPLE_MARKER], kwargs={}
    )

    session = AsyncMock()
    if not persist_succeeds:
        session.commit.side_effect = OperationalError(
            "insert", {}, OSError("db unavailable")
        )
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=session)
    context.__aexit__ = AsyncMock(return_value=False)
    queue = MagicMock(add_failed_job=AsyncMock())

    with (
        patch("app.core.database.async_session", return_value=context),
        patch("app.workers.dead_letter_queue.DeadLetterQueue", return_value=queue),
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        await broker._retry_or_dead_letter(message, task, "send failed")

    queue.add_failed_job.assert_awaited_once()
    if persist_succeeds:
        assert order == ["term", "delete"]
        message.term.assert_awaited_once()
        message.nak.assert_not_awaited()
        js.delete_msg.assert_awaited_once_with(_STREAM_NAME, 41)
        assert events == [
            {
                "event": "nats_task_dead_lettered: task=%s id=%s deliveries=%d",
                "positional_args": (_AUTH_EMAIL_TASK, "task-1", 5),
                "log_level": "error",
            }
        ]
    else:
        assert order == []
        message.term.assert_not_awaited()
        js.delete_msg.assert_not_awaited()
        message.nak.assert_awaited_once()
        assert events[0]["event"] == (
            "nats_task_dlq_persist_failed: task=%s id=%s err=%s"
        )
        assert events[0]["log_level"] == "error"


@pytest.mark.parametrize(
    ("delivered", "base_delay", "expected_delay"),
    [
        (1, 5.0, 5.0),
        (2, 5.0, 10.0),
        (7, 5.0, 300.0),
        (4, 400.0, 300.0),
        (_MAX_SIGNED_INT64, 0.0, 0.0),
        (_MAX_SIGNED_INT64, 300.0, 300.0),
        (_MAX_SIGNED_INT64, 5.0, 300.0),
    ],
    ids=[
        "first_delivery",
        "second_delivery",
        "doubles_to_cap",
        "base_above_cap",
        "zero_delay_large_delivery",
        "cap_delay_large_delivery",
        "reaches_cap_large_delivery",
    ],
)
async def test_retry_or_dead_letter_bounds_backoff_at_zero_and_cap(
    monkeypatch: pytest.MonkeyPatch,
    delivered: int,
    base_delay: float,
    expected_delay: float,
) -> None:
    broker = NatsTaskBroker()
    message = _make_message(
        "tasks.demo.retry", _task_bytes("demo.retry"), delivered=delivered
    )
    task = _NatsTaskPayload(id="task-1", name="demo.retry")

    with monkeypatch.context() as mp:
        mp.setattr(nats_broker_module, "_MAX_DELIVERIES", _MAX_SIGNED_INT64 + 1)
        mp.setattr(nats_broker_module, "_RETRY_BASE_DELAY_S", base_delay)
        await broker._retry_or_dead_letter(message, task, "transient")

    message.nak.assert_awaited_once_with(delay=expected_delay)
    message.term.assert_not_awaited()


async def test_worker_connects_before_subscribing_and_keeps_context_on_transient_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.side_effect = [nats.errors.NoServersError(), subscription]
    subscription.fetch.side_effect = asyncio.CancelledError()
    connect_calls = 0
    delays: list[float] = []

    async def fake_connect() -> None:
        nonlocal connect_calls
        connect_calls += 1
        broker._js = js

    async def record_pause(delay: float) -> None:
        delays.append(delay)
        if len(delays) > 1:
            raise AssertionError(f"unexpected extra worker pause: {delays}")

    with (
        monkeypatch.context() as mp,
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        mp.delenv("NATS_FETCH_BATCH_SIZE", raising=False)
        mp.setattr(nats_broker_module, "_app", None)
        mp.setattr(broker, "connect", fake_connect)
        mp.setattr(nats_broker_module.asyncio, "sleep", record_pause)
        with pytest.raises(asyncio.CancelledError):
            await broker.run_worker()

    assert connect_calls == 1
    assert delays == [1.0]
    assert js.pull_subscribe.await_count == 2
    subscription.fetch.assert_awaited_once_with(20, timeout=5)
    assert events == [
        {
            "event": "NATS task worker connection failed; retrying",
            "error_type": "NoServersError",
            "retry_delay_seconds": 1.0,
            "log_level": "warning",
        },
        {
            "event": "NATS Task Worker started (batch_size=%d)",
            "positional_args": (20,),
            "log_level": "info",
        },
    ]


async def test_worker_reconnects_after_connection_closed_during_subscribe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    stale_js = AsyncMock()
    stale_js.pull_subscribe.side_effect = nats.errors.ConnectionClosedError()
    fresh_js = AsyncMock()
    subscription = AsyncMock()
    fresh_js.pull_subscribe.return_value = subscription
    subscription.fetch.side_effect = asyncio.CancelledError()
    broker._js = stale_js

    connect_calls = 0
    delays: list[float] = []

    async def reconnect() -> None:
        nonlocal connect_calls
        connect_calls += 1
        assert broker.js is None
        broker._js = fresh_js

    async def record_pause(delay: float) -> None:
        delays.append(delay)
        if len(delays) > 1:
            raise AssertionError(f"unexpected extra worker pause: {delays}")

    with (
        monkeypatch.context() as mp,
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        mp.delenv("NATS_FETCH_BATCH_SIZE", raising=False)
        mp.setattr(nats_broker_module, "_app", None)
        mp.setattr(broker, "connect", reconnect)
        mp.setattr(nats_broker_module.asyncio, "sleep", record_pause)
        with pytest.raises(asyncio.CancelledError):
            await broker.run_worker()

    assert connect_calls == 1
    assert delays == [1.0]
    stale_js.pull_subscribe.assert_awaited_once_with(
        subject="tasks.>", durable="python-worker"
    )
    fresh_js.pull_subscribe.assert_awaited_once_with(
        subject="tasks.>", durable="python-worker"
    )
    subscription.fetch.assert_awaited_once_with(20, timeout=5)
    assert events == [
        {
            "event": "NATS task worker connection failed; retrying",
            "error_type": "ConnectionClosedError",
            "retry_delay_seconds": 1.0,
            "log_level": "warning",
        },
        {
            "event": "NATS Task Worker started (batch_size=%d)",
            "positional_args": (20,),
            "log_level": "info",
        },
    ]


@pytest.mark.parametrize(
    ("configured", "expected_batch_size"),
    [(None, 20), ("7", 7), ("0", 1), ("1000", 100)],
    ids=["default", "exact_value", "clamped_low", "clamped_high"],
)
async def test_worker_reads_exact_case_fetch_batch_size_and_clamps_bounds(
    monkeypatch: pytest.MonkeyPatch,
    configured: str | None,
    expected_batch_size: int,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.return_value = subscription
    subscription.fetch.side_effect = asyncio.CancelledError()
    broker._js = js

    env = {
        key: value
        for key, value in os.environ.items()
        if key.upper() != "NATS_FETCH_BATCH_SIZE"
    }
    if configured is not None:
        env["NATS_FETCH_BATCH_SIZE"] = configured

    with (
        monkeypatch.context() as mp,
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        mp.setattr(os, "environ", env)
        mp.setattr(nats_broker_module, "_app", None)
        mp.setattr(nats_broker_module.asyncio, "sleep", _idle_heartbeat_pause)
        with pytest.raises(asyncio.CancelledError):
            await broker.run_worker()

    subscription.fetch.assert_awaited_once_with(expected_batch_size, timeout=5)
    assert events == [
        {
            "event": "NATS Task Worker started (batch_size=%d)",
            "positional_args": (expected_batch_size,),
            "log_level": "info",
        }
    ]


async def test_worker_heartbeats_pending_messages_and_stops_after_ack(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.return_value = subscription
    broker._js = js

    msg1 = _make_message("tasks.worker.first", _task_bytes("worker.first"), sequence=1)
    msg2 = _make_message(
        "tasks.worker.second", _task_bytes("worker.second"), sequence=2
    )
    beats: list[str] = []
    msg1.in_progress = AsyncMock(side_effect=lambda: beats.append("first"))
    msg2.in_progress = AsyncMock(side_effect=lambda: beats.append("second"))
    subscription.fetch.side_effect = [[msg1, msg2], asyncio.CancelledError()]

    pause_calls = 0
    observed_delays: list[float] = []
    allow_second_beat = asyncio.Event()
    stop_beating = asyncio.Event()

    async def scripted_pause(delay: float) -> None:
        nonlocal pause_calls
        if delay != 10.0:
            raise AssertionError(f"unexpected worker retry delay: {delay}")
        observed_delays.append(delay)
        pause_calls += 1
        if pause_calls == 1:
            return
        if pause_calls == 2:
            await allow_second_beat.wait()
            return
        await stop_beating.wait()

    beats_during_first: list[str] = []
    beats_during_second: list[str] = []

    @broker.task(name="worker.first")
    async def first_handler() -> None:
        await _yield_turns(3)
        beats_during_first.extend(beats)

    @broker.task(name="worker.second")
    async def second_handler() -> None:
        allow_second_beat.set()
        await _yield_turns(3)
        beats_during_second.extend(beats)

    with monkeypatch.context() as mp:
        mp.delenv("NATS_FETCH_BATCH_SIZE", raising=False)
        mp.setattr(nats_broker_module, "_app", None)
        mp.setattr(nats_broker_module.asyncio, "sleep", scripted_pause)
        with pytest.raises(asyncio.CancelledError):
            await broker.run_worker()

    assert observed_delays == [10.0, 10.0, 10.0]
    assert beats_during_first == ["first", "second"]
    assert beats_during_second == ["first", "second", "second"]
    msg1.ack.assert_awaited_once()
    msg2.ack.assert_awaited_once()
    msg1.nak.assert_not_awaited()
    msg2.nak.assert_not_awaited()


@pytest.mark.parametrize(
    ("case", "data", "error_name"),
    [
        ("success", _task_bytes(_AUTH_EMAIL_TASK, args=[_EXAMPLE_MARKER]), None),
        (
            "invalid_json",
            b'{"id":"task-1","name":"' + _EXAMPLE_MARKER.encode("utf-8"),
            "JSONDecodeError",
        ),
        (
            "invalid_schema",
            json.dumps({"id": "task-1", "name": "", "args": [_EXAMPLE_MARKER]}).encode(
                "utf-8"
            ),
            "ValidationError",
        ),
    ],
    ids=["success", "invalid_json", "invalid_schema"],
)
async def test_worker_erases_auth_email_after_ack_for_success_and_invalid_payload(
    monkeypatch: pytest.MonkeyPatch,
    case: str,
    data: bytes,
    error_name: str | None,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.return_value = subscription
    broker._js = js

    order: list[str] = []
    message = _make_message(_AUTH_EMAIL_SUBJECT, data, sequence=41)
    message.ack.side_effect = lambda: order.append("ack")
    js.delete_msg.side_effect = lambda *_args: order.append("delete")
    subscription.fetch.side_effect = [[message], asyncio.CancelledError()]

    @broker.task(name=_AUTH_EMAIL_TASK)
    async def send_auth_email(_link: str) -> None:
        order.append("handler")

    with (
        monkeypatch.context() as mp,
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        mp.delenv("NATS_FETCH_BATCH_SIZE", raising=False)
        mp.setattr(nats_broker_module, "_app", None)
        mp.setattr(nats_broker_module.asyncio, "sleep", _idle_heartbeat_pause)
        with pytest.raises(asyncio.CancelledError):
            await broker.run_worker()

    message.ack.assert_awaited_once()
    js.delete_msg.assert_awaited_once_with(_STREAM_NAME, 41)
    if case == "success":
        assert order == ["handler", "ack", "delete"]
    else:
        assert order == ["ack", "delete"]
        invalid_events = [
            entry
            for entry in events
            if entry["event"] == "nats_invalid_payload: %s bytes=%d"
        ]
        assert invalid_events == [
            {
                "event": "nats_invalid_payload: %s bytes=%d",
                "positional_args": (error_name, len(data)),
                "log_level": "error",
            }
        ]
        assert _EXAMPLE_MARKER not in repr(events)


async def test_worker_keeps_non_auth_message_in_stream_after_ack(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.return_value = subscription
    broker._js = js
    message = _make_message(
        "tasks.worker.regular", _task_bytes("worker.regular"), sequence=52
    )
    subscription.fetch.side_effect = [[message], asyncio.CancelledError()]
    ran: list[str] = []

    @broker.task(name="worker.regular")
    async def regular() -> None:
        ran.append("ran")

    with monkeypatch.context() as mp:
        mp.delenv("NATS_FETCH_BATCH_SIZE", raising=False)
        mp.setattr(nats_broker_module, "_app", None)
        mp.setattr(nats_broker_module.asyncio, "sleep", _idle_heartbeat_pause)
        with pytest.raises(asyncio.CancelledError):
            await broker.run_worker()

    assert ran == ["ran"]
    message.ack.assert_awaited_once()
    js.delete_msg.assert_not_awaited()


@pytest.mark.parametrize("with_container", [False, True], ids=["plain", "scoped"])
async def test_worker_cancelling_scope_abandons_blocked_sync_handler(
    monkeypatch: pytest.MonkeyPatch,
    with_container: bool,
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.return_value = subscription
    broker._js = js

    message = _make_message(
        "tasks.worker.blocking",
        _task_bytes("worker.blocking", args=[3], kwargs={"flag": True}),
    )
    subscription.fetch.side_effect = [[message], asyncio.CancelledError()]

    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    finished = threading.Event()
    received: list[tuple[int, bool]] = []

    @broker.task(name="worker.blocking")
    def blocking(value: int, *, flag: bool) -> None:
        received.append((value, flag))
        loop.call_soon_threadsafe(started.set)
        release.wait()
        finished.set()

    request_scope = AsyncMock()
    request_scope.__aenter__ = AsyncMock(return_value=object())
    request_scope.__aexit__ = AsyncMock(return_value=False)
    app = SimpleNamespace(
        state=SimpleNamespace(dishka_container=MagicMock(return_value=request_scope))
    )
    active_scopes: list[anyio.CancelScope] = []

    async def run_in_scope() -> None:
        with anyio.CancelScope() as cancel_scope:
            active_scopes.append(cancel_scope)
            await broker.run_worker()

    with monkeypatch.context() as mp:
        mp.delenv("NATS_FETCH_BATCH_SIZE", raising=False)
        mp.setattr(nats_broker_module, "_app", app if with_container else None)
        mp.setattr(nats_broker_module.asyncio, "sleep", _idle_heartbeat_pause)

        worker = asyncio.create_task(run_in_scope())
        abandoned = False
        finished_before_release = True
        try:
            started_waiter = asyncio.create_task(started.wait())
            await asyncio.wait(
                [worker, started_waiter],
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not started_waiter.done():
                started_waiter.cancel()
                await asyncio.gather(started_waiter, return_exceptions=True)
            if not started.is_set():
                outcome = (
                    "cancelled" if worker.cancelled() else repr(worker.exception())
                )
                raise AssertionError(
                    f"worker stopped before handler started: {outcome}"
                )

            active_scopes[0].cancel()
            await _yield_turns(10)
            abandoned = worker.done()
            finished_before_release = finished.is_set()
        finally:
            release.set()
            if not worker.done():
                worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
            if started.is_set():
                await asyncio.to_thread(finished.wait)

    assert abandoned is True
    assert finished_before_release is False
    assert received == [(3, True)]
    message.ack.assert_not_awaited()
    message.nak.assert_not_awaited()


async def test_worker_injects_async_handler_dependencies_from_request_scope(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provided: list[str] = []
    received: list[tuple[int, str]] = []

    class RequestLabelProvider(Provider):
        scope = Scope.REQUEST

        @provide
        def provide_label(self) -> str:
            provided.append("label")
            return f"req-{len(provided)}"

    container = make_async_container(RequestLabelProvider())
    broker = NatsTaskBroker()
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.return_value = subscription
    broker._js = js
    messages = [
        _make_message("tasks.worker.di", _task_bytes("worker.di", args=[3])),
        _make_message("tasks.worker.di", _task_bytes("worker.di", args=[5])),
    ]
    subscription.fetch.side_effect = [messages, asyncio.CancelledError()]

    @broker.task(name="worker.di")
    async def handle_di(value: int, label: FromDishka[str]) -> None:
        received.append((value, label))

    app = SimpleNamespace(state=SimpleNamespace(dishka_container=container))
    try:
        with monkeypatch.context() as mp:
            mp.delenv("NATS_FETCH_BATCH_SIZE", raising=False)
            mp.setattr(nats_broker_module, "_app", app)
            mp.setattr(nats_broker_module.asyncio, "sleep", _idle_heartbeat_pause)
            with pytest.raises(asyncio.CancelledError):
                await broker.run_worker()
    finally:
        await container.close()

    assert provided == ["label", "label"]
    assert received == [(3, "req-1"), (5, "req-2")]
    for message in messages:
        message.ack.assert_awaited_once()
        message.nak.assert_not_awaited()
