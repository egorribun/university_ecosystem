"""Behavioral mutation-hardening tests for MFA reset email queueing."""

from __future__ import annotations

import importlib
import json
import logging
import uuid
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import nats.errors
import pytest
import structlog

from app.services import mfa_reset_notice
from app.tasks import email as email_tasks


@pytest.mark.asyncio
async def test_queue_mfa_reset_notice_requires_keyword_arguments(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    kick = AsyncMock()
    monkeypatch.setattr(email_tasks.send_mfa_reset_notice, "kick", kick)
    call: Any = mfa_reset_notice.queue_mfa_reset_notice
    expected_message = (
        r"^queue_mfa_reset_notice\(\) takes 0 positional arguments "
        r"but 2 were given$"
    )

    with pytest.raises(TypeError, match=expected_message):
        await call(uuid.uuid4(), "owner@example.test")

    kick.assert_not_awaited()


@pytest.mark.asyncio
async def test_queue_mfa_reset_notice_returns_none_and_preserves_email(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    kick = AsyncMock(return_value="queued")
    monkeypatch.setattr(email_tasks.send_mfa_reset_notice, "kick", kick)
    user_id = uuid.uuid4()
    address = "Owner@Example.Test"

    result = await mfa_reset_notice.queue_mfa_reset_notice(
        user_id=user_id, email=address
    )

    assert result is None
    kick.assert_awaited_once_with(address, str(user_id))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [nats.errors.Error("broker down"), nats.errors.ConnectionClosedError()],
    ids=["base-nats-error", "connection-closed"],
)
async def test_queue_failure_catches_base_and_other_nats_errors(
    monkeypatch: pytest.MonkeyPatch, failure: nats.errors.Error
) -> None:
    kick = AsyncMock(side_effect=failure)
    log = MagicMock()
    monkeypatch.setattr(email_tasks.send_mfa_reset_notice, "kick", kick)
    monkeypatch.setattr(mfa_reset_notice, "logger", log)
    user_id = uuid.uuid4()

    result = await mfa_reset_notice.queue_mfa_reset_notice(
        user_id=user_id, email="owner@example.test"
    )

    assert result is None
    log.warning.assert_called_once_with(
        "mfa_reset_notice_not_queued",
        error_type=type(failure).__name__,
        user_id=str(user_id),
    )


@pytest.mark.asyncio
@pytest.mark.usefixtures("preserve_logging_configuration")
async def test_queue_failure_logs_real_warning_under_module_logger(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    class LocalQueueError(RuntimeError):
        pass

    user_id = uuid.uuid4()
    address = "Owner@Example.Test"
    kick = AsyncMock(side_effect=LocalQueueError(f"down for {address}"))
    monkeypatch.setattr(email_tasks.send_mfa_reset_notice, "kick", kick)
    original_logger = mfa_reset_notice.logger
    original_func = mfa_reset_notice.queue_mfa_reset_notice
    original_logger_class = logging.getLoggerClass()

    try:
        structlog.configure(
            processors=[
                structlog.stdlib.add_log_level,
                structlog.stdlib.add_logger_name,
                structlog.processors.JSONRenderer(),
            ],
            logger_factory=structlog.stdlib.LoggerFactory(),
            wrapper_class=structlog.stdlib.BoundLogger,
            cache_logger_on_first_use=False,
        )
        importlib.reload(mfa_reset_notice)
        with caplog.at_level(logging.INFO):
            result = await mfa_reset_notice.queue_mfa_reset_notice(
                user_id=user_id, email=address
            )
    finally:
        mfa_reset_notice.logger = original_logger
        mfa_reset_notice.queue_mfa_reset_notice = original_func
        logging.setLoggerClass(original_logger_class)

    assert result is None
    records = [
        record
        for record in caplog.records
        if record.name == "app.services.mfa_reset_notice"
        or "mfa_reset_notice_not_queued" in record.getMessage()
    ]
    assert len(records) == 1
    record = records[0]
    assert record.name == "app.services.mfa_reset_notice"
    assert record.levelno == logging.WARNING
    assert record.exc_info is None
    assert json.loads(record.getMessage()) == {
        "event": "mfa_reset_notice_not_queued",
        "error_type": "LocalQueueError",
        "user_id": str(user_id),
        "level": "warning",
        "logger": "app.services.mfa_reset_notice",
    }
    assert address not in record.getMessage()
