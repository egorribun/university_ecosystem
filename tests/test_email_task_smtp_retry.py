"""A failed SMTP delivery raises, so the broker retries and then dead-letters it."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import secrets
import uuid
from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import aiosmtplib
import pytest

import app.core.nats_broker as nats_broker_module
from app.core.nats_broker import NatsTaskBroker
from app.tasks import email as email_tasks

_ADDRESS = "student@example.test"
_LINK = "https://example.test/reset?token=abc123"
_LOCKOUT_TASK = "app.tasks.email.send_lockout_alert"


@pytest.fixture
def smtp_settings(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    settings = SimpleNamespace(
        smtp_host="smtp.example.test",
        smtp_port=587,
        smtp_user="",
        smtp_password=secrets.token_urlsafe(24),
        smtp_security="starttls",
        smtp_starttls=False,
        mail_from="sender@example.test",
        is_development=False,
        environment="production",
    )
    monkeypatch.setattr("app.core.config.settings", settings)
    # The lockout job reads the owner's language from the database.
    monkeypatch.setattr(
        email_tasks, "_language_of_address", AsyncMock(return_value="ru")
    )
    return settings


def _client(send: AsyncMock | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        connect=AsyncMock(),
        login=AsyncMock(),
        send_message=send or AsyncMock(),
        close=MagicMock(),
        transport=SimpleNamespace(abort=MagicMock()),
    )


def _inner(task: Any) -> Callable[..., Awaitable[None]]:
    return getattr(task, "__wrapped__", task)


async def _send_auth() -> None:
    await _inner(email_tasks.send_auth_email)(_ADDRESS, _LINK, "Student")


async def _send_lockout() -> None:
    await _inner(email_tasks.send_lockout_alert)(_ADDRESS, "Student")


async def _send_mfa_reset() -> None:
    owner = AsyncMock(return_value=("Student", "en"))
    with patch.object(email_tasks, "_account_owner", new=owner):
        await _inner(email_tasks.send_mfa_reset_notice)(_ADDRESS, str(uuid.uuid4()))


_TASKS = pytest.mark.parametrize(
    "send",
    [_send_auth, _send_lockout, _send_mfa_reset],
    ids=["password-reset", "lockout-alert", "mfa-reset-notice"],
)


_EVENT_PREFIX = {
    _send_auth: "password.reset_email",
    _send_lockout: "auth.lockout_email",
    _send_mfa_reset: "auth.mfa_reset_email",
}


def _frame_locals(error: BaseException) -> str:
    """Everything an error reporter could read from the traceback after the caller."""
    frames = []
    traceback = error.__traceback__
    while traceback is not None:
        frames.append(repr(traceback.tb_frame.f_locals))
        traceback = traceback.tb_next
    # The first frame is the test itself, which owns the plaintext arguments.
    return " ".join(frames[1:])


@_TASKS
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        OSError("connection refused for student@example.test"),
        TimeoutError("smtp timeout"),
        aiosmtplib.SMTPException("greylisted student@example.test"),
        aiosmtplib.SMTPDataError(554, "mailbox unavailable for student@example.test"),
    ],
    ids=["refused", "timeout", "smtp-error", "smtp-554"],
)
async def test_smtp_failure_raises_a_sanitized_error(
    monkeypatch: pytest.MonkeyPatch,
    smtp_settings: SimpleNamespace,
    send: Callable[[], Awaitable[None]],
    failure: Exception,
) -> None:
    client = _client(AsyncMock(side_effect=failure))
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", MagicMock(return_value=client))
    monkeypatch.setattr(email_tasks.email_utils, "_log_event", MagicMock())

    with pytest.raises(RuntimeError) as raised:
        await send()

    error = raised.value
    shown = f"{error} {error!r}"
    assert _ADDRESS not in shown
    assert "abc123" not in shown
    # No chained SMTP error: its text and traceback can carry the recipient.
    assert error.__cause__ is None
    assert error.__context__ is None or error.__suppress_context__
    assert _ADDRESS not in _frame_locals(error)
    assert "abc123" not in _frame_locals(error)
    # The aborted connection is still cleaned up before the error escapes.
    client.transport.abort.assert_called_once()
    client.close.assert_called_once()


@_TASKS
@pytest.mark.asyncio
async def test_connect_failure_raises_too(
    monkeypatch: pytest.MonkeyPatch,
    smtp_settings: SimpleNamespace,
    send: Callable[[], Awaitable[None]],
) -> None:
    client = _client()
    client.transport = None
    client.connect.side_effect = OSError("network unreachable")
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", MagicMock(return_value=client))
    monkeypatch.setattr(email_tasks.email_utils, "_log_event", MagicMock())

    with pytest.raises(RuntimeError):
        await send()


@_TASKS
@pytest.mark.asyncio
async def test_missing_smtp_is_a_hard_error_outside_development(
    monkeypatch: pytest.MonkeyPatch,
    smtp_settings: SimpleNamespace,
    send: Callable[[], Awaitable[None]],
) -> None:
    monkeypatch.setattr(smtp_settings, "smtp_host", "")
    smtp_factory = MagicMock()
    log_event = MagicMock()
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", smtp_factory)
    monkeypatch.setattr(email_tasks.email_utils, "_log_event", log_event)

    with pytest.raises(RuntimeError) as raised:
        await send()

    smtp_factory.assert_not_called()
    assert _ADDRESS not in f"{raised.value} {raised.value!r}"
    assert log_event.call_args.args[0] == logging.ERROR
    assert log_event.call_args.kwargs == {
        "extra": {"email": _ADDRESS, "error_type": "SmtpNotConfigured"}
    }
    assert "abc123" not in repr(log_event.call_args)


@_TASKS
@pytest.mark.asyncio
async def test_missing_smtp_only_logs_in_development(
    monkeypatch: pytest.MonkeyPatch,
    smtp_settings: SimpleNamespace,
    send: Callable[[], Awaitable[None]],
) -> None:
    monkeypatch.setattr(smtp_settings, "smtp_host", "")
    monkeypatch.setattr(smtp_settings, "is_development", True)
    log_event = MagicMock()
    monkeypatch.setattr(email_tasks.email_utils, "_log_event", log_event)

    await send()

    assert log_event.call_args.args[0] == logging.WARNING
    assert log_event.call_args.args[1].endswith(".fallback")


@_TASKS
@pytest.mark.asyncio
async def test_insecure_authenticated_transport_is_a_hard_error(
    monkeypatch: pytest.MonkeyPatch,
    smtp_settings: SimpleNamespace,
    send: Callable[[], Awaitable[None]],
) -> None:
    monkeypatch.setattr(smtp_settings, "smtp_security", "none")
    monkeypatch.setattr(smtp_settings, "smtp_user", "mailer")
    smtp_factory = MagicMock()
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", smtp_factory)
    log_event = MagicMock()
    monkeypatch.setattr(email_tasks.email_utils, "_log_event", log_event)

    with pytest.raises(RuntimeError):
        await send()

    smtp_factory.assert_not_called()
    assert log_event.call_args.args[0] == logging.ERROR
    assert log_event.call_args.kwargs == {
        "extra": {
            "email": _ADDRESS,
            "smtp_security": "none",
            "environment": smtp_settings.environment,
        }
    }


@pytest.mark.asyncio
async def test_successful_delivery_still_returns_normally(
    monkeypatch: pytest.MonkeyPatch, smtp_settings: SimpleNamespace
) -> None:
    client = _client()
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", MagicMock(return_value=client))

    await _send_lockout()
    await _send_auth()

    assert client.send_message.await_count == 2


def _sent_message(client: SimpleNamespace) -> Any:
    return client.send_message.await_args.args[0]


@_TASKS
@pytest.mark.asyncio
async def test_the_delivered_message_has_standard_headers_and_an_html_part(
    monkeypatch: pytest.MonkeyPatch,
    smtp_settings: SimpleNamespace,
    send: Callable[[], Awaitable[None]],
) -> None:
    client = _client()
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", MagicMock(return_value=client))

    await send()

    message = _sent_message(client)
    assert [name for name in message.keys()][:3] == ["Subject", "From", "To"]
    assert message["From"] == "sender@example.test"
    assert message["To"] == _ADDRESS
    plain, html = message.iter_parts()
    assert str(plain["Content-Type"]).startswith("text/plain")
    assert str(html["Content-Type"]) == 'text/html; charset="utf-8"'
    assert "Student" in html.get_content()


@_TASKS
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("overrides", "development", "ending", "fields"),
    [
        (
            {"smtp_security": "none", "smtp_user": "mailer"},
            False,
            ".insecure_smtp",
            {"smtp_security": "none", "environment": "production"},
        ),
        ({"smtp_host": ""}, False, ".error", {"error_type": "SmtpNotConfigured"}),
    ],
    ids=["insecure", "unconfigured"],
)
async def test_a_refused_delivery_is_reported_through_the_real_log_call(
    monkeypatch: pytest.MonkeyPatch,
    smtp_settings: SimpleNamespace,
    send: Callable[[], Awaitable[None]],
    overrides: dict[str, str],
    development: bool,
    ending: str,
    fields: dict[str, str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    for name, value in overrides.items():
        monkeypatch.setattr(smtp_settings, name, value)
    monkeypatch.setattr(smtp_settings, "is_development", development)
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", MagicMock())

    with (
        caplog.at_level(logging.INFO, logger="app.utils.email"),
        pytest.raises(RuntimeError, match=r"(?i)email delivery failed$"),
    ):
        await send()

    (record,) = [r for r in caplog.records if r.getMessage().endswith(ending)]
    assert record.getMessage() == _EVENT_PREFIX[send] + ending
    assert record.levelno == logging.ERROR
    assert record.email == "[REDACTED]"
    assert {name: getattr(record, name) for name in fields} == fields


@_TASKS
@pytest.mark.asyncio
async def test_the_development_stand_in_is_logged_without_address_or_token(
    monkeypatch: pytest.MonkeyPatch,
    smtp_settings: SimpleNamespace,
    send: Callable[[], Awaitable[None]],
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(smtp_settings, "smtp_host", "")
    monkeypatch.setattr(smtp_settings, "is_development", True)

    with caplog.at_level(logging.INFO, logger="app.utils.email"):
        await send()

    (record,) = [r for r in caplog.records if r.getMessage().endswith(".fallback")]
    assert record.getMessage() == _EVENT_PREFIX[send] + ".fallback"
    assert record.levelno == logging.WARNING
    assert record.email == "[REDACTED]"
    assert "abc123" not in str(record.__dict__)


@pytest.mark.asyncio
async def test_failed_lockout_alert_is_nacked_then_dead_lettered(
    monkeypatch: pytest.MonkeyPatch, smtp_settings: SimpleNamespace
) -> None:
    """The broker only retries what raises: SMTP failures must reach it."""
    client = _client(AsyncMock(side_effect=OSError("greylisted")))
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", MagicMock(return_value=client))
    monkeypatch.setattr(email_tasks.email_utils, "_log_event", MagicMock())
    payload = json.dumps(
        {
            "id": "lockout-task",
            "name": _LOCKOUT_TASK,
            "args": [_ADDRESS, "Student"],
            "kwargs": {},
            "trace_context": {},
        }
    ).encode()

    def message(delivery: int) -> SimpleNamespace:
        return SimpleNamespace(
            data=payload,
            metadata=SimpleNamespace(num_delivered=delivery),
            ack=AsyncMock(),
            nak=AsyncMock(),
            term=AsyncMock(),
        )

    first = message(1)
    last = message(nats_broker_module._MAX_DELIVERIES)
    broker = NatsTaskBroker()
    broker.task(name=_LOCKOUT_TASK)(_inner(email_tasks.send_lockout_alert))
    dead_letter = AsyncMock(return_value=True)
    monkeypatch.setattr(broker, "_dead_letter", dead_letter)
    fetches = 0
    drained = asyncio.Event()

    async def fetch(_batch_size: int, *, timeout: int) -> list[SimpleNamespace]:
        nonlocal fetches
        del timeout
        fetches += 1
        if fetches == 1:
            return [first, last]
        drained.set()
        raise asyncio.CancelledError

    broker._js = SimpleNamespace(
        pull_subscribe=AsyncMock(return_value=SimpleNamespace(fetch=fetch))
    )
    monkeypatch.setattr(nats_broker_module, "_app", None)
    monkeypatch.setattr(nats_broker_module, "_RETRY_BASE_DELAY_S", 0)

    worker = asyncio.create_task(broker.run_worker())
    try:
        await asyncio.wait_for(drained.wait(), timeout=2)
        with pytest.raises(asyncio.CancelledError):
            await worker
    finally:
        if not worker.done():
            worker.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await worker

    first.nak.assert_awaited_once()
    first.ack.assert_not_awaited()
    dead_letter.assert_awaited_once()
    last.term.assert_awaited_once()
    last.ack.assert_not_awaited()
