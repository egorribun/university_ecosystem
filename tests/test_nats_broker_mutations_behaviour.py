"""Behavioral tests for auth-email dead-lettering and quarantine fallbacks."""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock, patch

from sqlalchemy.exc import SQLAlchemyError

import app.core.nats_broker as nats_broker_module
from app.core.nats_broker import NatsTaskBroker, _NatsTaskPayload
from tests.helpers.log_events import captured_log_events


def _queue_session(queue: MagicMock) -> tuple[AsyncMock, tuple[object, object]]:
    session = AsyncMock()
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=session)
    context.__aexit__ = AsyncMock(return_value=False)
    factory = MagicMock(return_value=queue)
    return (
        session,
        (
            patch("app.core.database.async_session", return_value=context),
            patch("app.workers.dead_letter_queue.DeadLetterQueue", factory),
        ),
    )


def _auth_task() -> _NatsTaskPayload:
    return _NatsTaskPayload(
        id="task-9",
        name="app.tasks.email.send_auth_email",
        args=[
            "user@example.test",
            f"https://example.test/reset?token={uuid.uuid4().hex}",
            "Reset",
            "password-reset",
        ],
    )


async def test_quarantine_auth_payload_returns_true_on_invalid_auth_email_payload() -> (
    None
):
    task = _NatsTaskPayload(
        id="task-invalid",
        name="app.tasks.email.send_auth_email",
        args=["only-one-arg"],
    )
    queue = MagicMock(quarantine_auth_payload=AsyncMock())
    _session, patches = _queue_session(queue)

    with patches[0], patches[1]:
        assert await NatsTaskBroker()._quarantine_auth_payload(task) is True

    queue.quarantine_auth_payload.assert_not_awaited()


async def test_quarantine_auth_payload_returns_false_and_logs_on_sqlalchemy_error() -> (
    None
):
    task = _auth_task()
    failure = SQLAlchemyError("db lost")
    queue = MagicMock(quarantine_auth_payload=AsyncMock())
    session, patches = _queue_session(queue)
    session.commit = AsyncMock(side_effect=failure)

    with (
        patches[0],
        patches[1],
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        assert await NatsTaskBroker()._quarantine_auth_payload(task) is False

    assert events == [
        {
            "event": "nats_auth_payload_quarantine_failed: task=%s id=%s err=%s",
            "positional_args": (task.name, "task-9", failure),
            "log_level": "error",
        }
    ]


async def test_dead_letter_does_not_log_dropped_when_quarantine_fails() -> None:
    from app.workers.dead_letter_queue import DeadLetterPlaintextLinkError

    task = _auth_task()
    failure = SQLAlchemyError("db lost")
    queue = MagicMock(
        add_failed_job=AsyncMock(side_effect=DeadLetterPlaintextLinkError()),
        quarantine_auth_payload=AsyncMock(side_effect=failure),
    )
    _session, patches = _queue_session(queue)
    broker = NatsTaskBroker()

    with (
        patches[0],
        patches[1],
        captured_log_events(nats_broker_module, "_logger") as events,
    ):
        assert await broker._dead_letter(task, "boom", 5) is False

    assert events == [
        {
            "event": "nats_auth_payload_quarantine_failed: task=%s id=%s err=%s",
            "positional_args": (task.name, "task-9", failure),
            "log_level": "error",
        },
        {
            "event": "nats_auth_email_payload_protection_failed",
            "log_level": "warning",
        },
    ]
