"""Settled auth-email task messages leave the task stream (owner decision, 2026-11-29).

A reset or email-change email carries a sealed link. Under the stream's limits
retention an acknowledged message would stay on disk for seven days, so the
worker deletes (and the server overwrites) it once its outcome is final.
"""

from __future__ import annotations

import asyncio
import json
import logging
from types import SimpleNamespace
from unittest.mock import AsyncMock, call, patch

import nats
import pytest

import app.core.nats_broker as nats_broker_module
from app.core.nats_broker import NatsTaskBroker, _NatsTaskPayload
from tests.helpers.log_events import captured_log_events

AUTH_TASK = "app.tasks.email.send_auth_email"
SEQUENCE = 41
MARKER = "private-sealed-link-marker"


def _subject(broker: NatsTaskBroker, task: str) -> str:
    return f"{broker._subject_prefix}.{task}"


def _message(subject: str, data: bytes, *, delivered: int = 1) -> AsyncMock:
    message = AsyncMock()
    message.subject = subject
    message.data = data
    message.metadata = SimpleNamespace(
        num_delivered=delivered, sequence=SimpleNamespace(stream=SEQUENCE)
    )
    return message


def _payload(name: str) -> bytes:
    return json.dumps(
        {
            "id": "task-id",
            "name": name,
            "args": [MARKER],
            "kwargs": {},
            "trace_context": {},
        }
    ).encode()


def _erase_failed(error_type: str) -> dict:
    return {
        "event": "auth_email_message_erase_failed: error_type=%s",
        "positional_args": (error_type,),
        "log_level": "warning",
    }


def _worker(broker: NatsTaskBroker, message: AsyncMock) -> AsyncMock:
    js = AsyncMock()
    subscription = AsyncMock()
    js.pull_subscribe.return_value = subscription
    subscription.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = js
    return js


async def test_successful_auth_email_is_erased_after_its_ack() -> None:
    broker = NatsTaskBroker()
    message = _message(_subject(broker, AUTH_TASK), _payload(AUTH_TASK))
    js = _worker(broker, message)
    order: list[str] = []
    message.ack.side_effect = lambda: order.append("ack")
    js.delete_msg.side_effect = lambda *_: order.append("delete")

    @broker.task(name=AUTH_TASK)
    def send_auth_email(_link: str) -> None:
        return None

    with pytest.raises(asyncio.CancelledError):
        await broker.run_worker()

    js.delete_msg.assert_awaited_once_with(broker._stream_name, SEQUENCE)
    assert order == ["ack", "delete"]


async def test_other_tasks_stay_in_the_stream() -> None:
    broker = NatsTaskBroker()
    message = _message(_subject(broker, "closure.other"), _payload("closure.other"))
    js = _worker(broker, message)

    @broker.task(name="closure.other")
    def other(_value: str) -> None:
        return None

    with pytest.raises(asyncio.CancelledError):
        await broker.run_worker()

    message.ack.assert_awaited_once()
    js.delete_msg.assert_not_awaited()


async def test_dead_lettered_auth_email_is_erased_after_its_term() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js
    message = _message(
        _subject(broker, AUTH_TASK),
        _payload(AUTH_TASK),
        delivered=nats_broker_module._MAX_DELIVERIES,
    )
    order: list[str] = []
    message.term.side_effect = lambda: order.append("term")
    js.delete_msg.side_effect = lambda *_: order.append("delete")
    task = _NatsTaskPayload(id="task-id", name=AUTH_TASK, args=[MARKER], kwargs={})

    with patch.object(broker, "_dead_letter", AsyncMock(return_value=True)):
        await broker._retry_or_dead_letter(message, task, "boom")

    js.delete_msg.assert_awaited_once_with(broker._stream_name, SEQUENCE)
    assert order == ["term", "delete"]


@pytest.mark.parametrize(
    ("delivered", "persisted"),
    [(1, True), (nats_broker_module._MAX_DELIVERIES, False)],
    ids=["retry", "dlq_persistence_failed"],
)
async def test_auth_email_kept_for_redelivery_is_not_erased(
    delivered: int, persisted: bool
) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js
    message = _message(
        _subject(broker, AUTH_TASK), _payload(AUTH_TASK), delivered=delivered
    )
    task = _NatsTaskPayload(id="task-id", name=AUTH_TASK, args=[MARKER], kwargs={})

    with patch.object(broker, "_dead_letter", AsyncMock(return_value=persisted)):
        await broker._retry_or_dead_letter(message, task, "boom")

    message.nak.assert_awaited_once()
    message.term.assert_not_awaited()
    js.delete_msg.assert_not_awaited()


@pytest.mark.parametrize(
    "failure",
    [
        nats.errors.Error(MARKER),
        TimeoutError(MARKER),
        KeyError(MARKER),
        ValueError(MARKER),
    ],
    ids=["nats", "timeout", "missing_success", "value"],
)
async def test_erase_failure_is_logged_by_type_only(failure: Exception) -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    js.delete_msg.side_effect = failure
    broker._js = js
    message = _message(_subject(broker, AUTH_TASK), _payload(AUTH_TASK))

    with captured_log_events(nats_broker_module, "_logger") as events:
        await broker._erase_auth_email_message(message)

    # The whole event: neither the error text nor the stream sequence is in it.
    assert events == [_erase_failed(type(failure).__name__)]


async def test_erase_without_jetstream_is_logged_and_skipped() -> None:
    broker = NatsTaskBroker()
    broker._js = None
    message = _message(_subject(broker, AUTH_TASK), _payload(AUTH_TASK))

    with captured_log_events(nats_broker_module, "_logger") as events:
        await broker._erase_auth_email_message(message)

    assert events == [_erase_failed("JetStreamUnavailable")]


async def test_message_without_sequence_metadata_is_logged_and_skipped() -> None:
    broker = NatsTaskBroker()
    js = AsyncMock()
    broker._js = js
    message = _message(_subject(broker, AUTH_TASK), _payload(AUTH_TASK))
    message.metadata = SimpleNamespace(num_delivered=1)

    with captured_log_events(nats_broker_module, "_logger") as events:
        await broker._erase_auth_email_message(message)

    js.delete_msg.assert_not_awaited()
    assert events == [_erase_failed("AttributeError")]


@pytest.mark.parametrize(
    "data",
    [
        b'{"id": "task-id", "name": "' + MARKER.encode(),
        json.dumps({"id": "task-id", "name": "", "args": [MARKER]}).encode(),
    ],
    ids=["invalid_json", "invalid_shape"],
)
async def test_invalid_auth_payload_is_acked_erased_and_not_logged(
    caplog: pytest.LogCaptureFixture, data: bytes
) -> None:
    broker = NatsTaskBroker()
    message = _message(_subject(broker, AUTH_TASK), data)
    js = _worker(broker, message)

    with caplog.at_level(logging.ERROR), pytest.raises(asyncio.CancelledError):
        await broker.run_worker()

    message.ack.assert_awaited_once()
    assert js.delete_msg.await_args_list == [call(broker._stream_name, SEQUENCE)]
    assert "nats_invalid_payload" in caplog.text
    assert f"bytes={len(data)}" in caplog.text
    assert MARKER not in caplog.text
