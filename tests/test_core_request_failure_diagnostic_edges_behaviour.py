"""Edge behaviour for request-failure diagnostic logging with inherited context."""

from __future__ import annotations

import logging
from uuid import uuid4

import pytest
import structlog

import app.core.logging as logging_mod
from app.core.request_failure_diagnostic import log_request_failure

pytestmark = pytest.mark.usefixtures("preserve_logging_configuration")


def _single_diagnostic_record(caplog: pytest.LogCaptureFixture) -> logging.LogRecord:
    (record,) = [
        item
        for item in caplog.records
        if item.name == "app.core.request_failure_diagnostic"
    ]
    return record


@pytest.mark.parametrize("json_output", [True, False], ids=["json", "console"])
def test_inherited_exc_and_stack_context_are_suppressed_during_handling(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    json_output: bool,
) -> None:
    request_id = str(uuid4())
    monkeypatch.setattr(logging_mod, "_configured", False)
    logging_mod.configure_logging(json_output=json_output)

    with (
        caplog.at_level(logging.ERROR, logger="app.core.request_failure_diagnostic"),
        structlog.contextvars.bound_contextvars(exc_info=True, stack_info=True),
    ):
        try:
            raise RuntimeError("private-boom")
        except RuntimeError as error:
            log_request_failure(error, request_id)

    record = _single_diagnostic_record(caplog)
    assert record.levelname == "ERROR"
    assert isinstance(record.msg, dict)
    assert record.msg["message"] == "request_failure_diagnostic"
    assert record.msg["logger"] == "app.core.request_failure_diagnostic"
    assert record.msg["level"] == "error"
    assert record.msg["diagnostic_request_id"] == request_id
    assert record.msg["diagnostic_category"] == "other"
    assert record.msg["diagnostic_kind"] == "runtime_error"
    assert record.msg["diagnostic_sqlstate"] == "UNKNOWN"
    assert "exception" not in record.msg
    assert "stack" not in record.msg
    assert "exc_info" not in record.msg
    assert "stack_info" not in record.msg
    assert record.exc_info is None
    assert record.stack_info is None
    assert "private-boom" not in str(record.msg)


@pytest.mark.parametrize("json_output", [True, False], ids=["json", "console"])
def test_inherited_exception_object_and_stack_label_are_suppressed(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    json_output: bool,
) -> None:
    request_id = str(uuid4())
    monkeypatch.setattr(logging_mod, "_configured", False)
    logging_mod.configure_logging(json_output=json_output)

    with (
        caplog.at_level(logging.ERROR, logger="app.core.request_failure_diagnostic"),
        structlog.contextvars.bound_contextvars(
            exc_info=RuntimeError("context-failure"),
            stack_info="inherited-stack",
        ),
    ):
        log_request_failure(ValueError("private-value"), request_id)

    record = _single_diagnostic_record(caplog)
    assert record.levelname == "ERROR"
    assert isinstance(record.msg, dict)
    assert record.msg["message"] == "request_failure_diagnostic"
    assert record.msg["logger"] == "app.core.request_failure_diagnostic"
    assert record.msg["level"] == "error"
    assert record.msg["diagnostic_request_id"] == request_id
    assert record.msg["diagnostic_category"] == "other"
    assert record.msg["diagnostic_kind"] == "other"
    assert record.msg["diagnostic_sqlstate"] == "UNKNOWN"
    assert "exception" not in record.msg
    assert "stack" not in record.msg
    assert "exc_info" not in record.msg
    assert "stack_info" not in record.msg
    assert record.exc_info is None
    assert record.stack_info is None
    assert "context-failure" not in str(record.msg)
    assert "private-value" not in str(record.msg)
    assert "inherited-stack" not in str(record.msg)
