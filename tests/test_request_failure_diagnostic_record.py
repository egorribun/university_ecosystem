"""The diagnostic record written for a failed request."""

from __future__ import annotations

import logging
from uuid import uuid4

import pytest

from app.core.request_failure_diagnostic import log_request_failure


def test_log_request_failure_suppresses_traceback_and_stack_in_except_block(
    caplog: pytest.LogCaptureFixture,
) -> None:
    request_id = str(uuid4())
    caplog.clear()

    with caplog.at_level(logging.ERROR, logger="app.core.request_failure_diagnostic"):
        try:
            raise RuntimeError("private-boom")
        except RuntimeError as error:
            log_request_failure(error, request_id)

    records = [
        record
        for record in caplog.records
        if record.name == "app.core.request_failure_diagnostic"
    ]
    assert len(records) == 1
    payload = records[0].msg
    assert isinstance(payload, dict)
    assert payload["message"] == "request_failure_diagnostic"
    assert payload["diagnostic_request_id"] == request_id
    assert payload["diagnostic_category"] == "other"
    assert payload["diagnostic_kind"] == "runtime_error"
    assert payload["diagnostic_sqlstate"] == "UNKNOWN"
    assert "exception" not in payload
    assert "stack" not in payload
    assert "private-boom" not in str(payload)
