"""The request failure record never carries a traceback."""

from __future__ import annotations

import logging
from uuid import uuid4

import pytest

from app.core.request_failure_diagnostic import log_request_failure


def test_record_written_while_handling_the_error_has_no_traceback_or_stack(
    caplog: pytest.LogCaptureFixture,
) -> None:
    request_id = str(uuid4())

    with caplog.at_level(logging.ERROR, logger="app.core.request_failure_diagnostic"):
        try:
            raise RuntimeError("private-boom")
        except RuntimeError as error:
            log_request_failure(error, request_id)

    (record,) = [
        record
        for record in caplog.records
        if record.name == "app.core.request_failure_diagnostic"
    ]
    assert record.msg["diagnostic_request_id"] == request_id
    assert "exception" not in record.msg
    assert "stack" not in record.msg
    assert record.exc_info is None
    assert record.stack_info is None
    assert "private-boom" not in str(record.msg)
