"""Behaviour tests for surviving mutants in ``app.core.otel_logging``."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager

import pytest
from opentelemetry.sdk._logs import LoggerProvider
from opentelemetry.sdk._logs.export import (
    InMemoryLogRecordExporter,
    SimpleLogRecordProcessor,
)

from app.core.otel_logging import RedactingLoggingHandler


@contextmanager
def _handler() -> Iterator[tuple[RedactingLoggingHandler, InMemoryLogRecordExporter]]:
    exporter = InMemoryLogRecordExporter()
    provider = LoggerProvider(shutdown_on_exit=False)
    provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
    with pytest.warns(DeprecationWarning, match="LoggingHandler"):
        handler = RedactingLoggingHandler(logger_provider=provider)
    try:
        yield handler, exporter
    finally:
        handler.close()
        provider.shutdown()


def test_get_attributes_includes_redacted_exception_metadata() -> None:
    try:
        raise ValueError("contact user@example.org")
    except ValueError as exc:
        record = logging.LogRecord(
            "otel.attrs",
            logging.ERROR,
            __file__,
            1,
            "failed",
            (),
            (ValueError, exc, exc.__traceback__),
        )

    attrs = RedactingLoggingHandler._get_attributes(record)

    assert attrs["exception.type"] == "ValueError"
    assert attrs["exception.message"] == "contact [REDACTED]"
    assert "Traceback (most recent call last):" in attrs["exception.stacktrace"]
    assert "user@example.org" not in attrs["exception.stacktrace"]


def test_stdlib_exception_exports_redacted_attributes_and_formatted_traceback() -> None:
    try:
        raise ValueError("reach user@example.org")
    except ValueError as exc:
        record = logging.LogRecord(
            "otel.stdlib.exc",
            logging.ERROR,
            __file__,
            1,
            "request failed",
            (),
            (ValueError, exc, exc.__traceback__),
        )

    with _handler() as (handler, exporter):
        handler.setFormatter(logging.Formatter("%(message)s"))
        handler.handle(record)
        exported = exporter.get_finished_logs()
        assert len(exported) == 1
        log_record = exported[0].log_record
        assert log_record.attributes["exception.type"] == "ValueError"
        assert log_record.attributes["exception.message"] == "reach [REDACTED]"
        assert (
            "ValueError: reach [REDACTED]"
            in log_record.attributes["exception.stacktrace"]
        )
        assert isinstance(log_record.body, str)
        assert log_record.body.startswith("request failed\nTraceback")
        assert "ValueError: reach [REDACTED]" in log_record.body
        assert "user@example.org" not in log_record.body


def test_non_native_dict_record_is_not_treated_as_structlog_native() -> None:
    with _handler() as (handler, exporter):
        plain_dict_record = logging.LogRecord(
            "otel.dict.plain",
            logging.INFO,
            __file__,
            1,
            {"_logger": "kept-value", "note": "contact user@example.org"},
            (),
            None,
        )
        handler.handle(plain_dict_record)

        name_only_record = logging.LogRecord(
            "otel.dict.name_only",
            logging.INFO,
            __file__,
            1,
            {"_logger": "kept-value", "count": 2},
            (),
            None,
        )
        name_only_record._name = "info"
        handler.handle(name_only_record)

        finished = exporter.get_finished_logs()
        assert len(finished) == 2
        assert finished[0].log_record.body == {
            "_logger": "kept-value",
            "note": "contact [REDACTED]",
        }
        assert finished[1].log_record.body == {
            "_logger": "kept-value",
            "count": 2,
        }


def test_native_record_before_processor_chain_renders_exc_info_snapshot() -> None:
    try:
        raise RuntimeError("owner user@example.org")
    except RuntimeError as exc:
        exc_tuple = (RuntimeError, exc, exc.__traceback__)

    record = logging.LogRecord(
        "otel.native.raw",
        logging.ERROR,
        __file__,
        1,
        {"message": "worker failed", "exc_info": exc_tuple},
        (),
        None,
    )
    record._logger = logging.getLogger("otel.native.raw")
    record._name = "error"

    with _handler() as (handler, exporter):
        handler.handle(record)
        exported = exporter.get_finished_logs()
        assert len(exported) == 1
        body = exported[0].log_record.body
        assert isinstance(body, dict)
        assert body["message"] == "worker failed"
        assert "exc_info" not in body
        assert isinstance(body["exception"], str)
        assert body["exception"].startswith("Traceback (most recent call last):")
        assert "RuntimeError: owner [REDACTED]" in body["exception"]
        assert "user@example.org" not in body["exception"]


def test_request_failure_diagnostic_filter_requires_both_logger_and_message() -> None:
    same_logger = logging.LogRecord(
        "app.core.request_failure_diagnostic",
        logging.ERROR,
        __file__,
        1,
        {
            "logger": "app.core.request_failure_diagnostic",
            "message": "other_event",
            "extra_field": "kept",
        },
        (),
        None,
    )
    same_logger._logger = logging.getLogger("app.core.request_failure_diagnostic")
    same_logger._name = "error"

    same_message = logging.LogRecord(
        "otel.other",
        logging.ERROR,
        __file__,
        1,
        {
            "logger": "otel.other",
            "message": "request_failure_diagnostic",
            "extra_field": "kept",
        },
        (),
        None,
    )
    same_message._logger = logging.getLogger("otel.other")
    same_message._name = "error"

    with _handler() as (handler, exporter):
        handler.handle(same_logger)
        handler.handle(same_message)
        finished = exporter.get_finished_logs()
        assert len(finished) == 2
        assert finished[0].log_record.body == {
            "logger": "app.core.request_failure_diagnostic",
            "message": "other_event",
            "extra_field": "kept",
        }
        assert finished[1].log_record.body == {
            "logger": "otel.other",
            "message": "request_failure_diagnostic",
            "extra_field": "kept",
        }


def test_outbox_deferred_record_strips_extras_and_overlapping_exception_keys() -> None:
    event_id = "10000000-0000-4000-8000-000000000005"
    try:
        raise ValueError("private-outbox-error")
    except ValueError as exc:
        exc_tuple = (ValueError, exc, exc.__traceback__)

    record = logging.LogRecord(
        "app.workers.outbox",
        logging.INFO,
        __file__,
        1,
        {
            "logger": "app.workers.outbox",
            "message": "outbox_event_deferred",
            "stored_event_id": event_id,
            "extra_body": "dropped",
        },
        (),
        exc_tuple,
    )
    record._logger = logging.getLogger("app.workers.outbox")
    record._name = "info"
    record.custom_extra = "should-not-export"
    record.__dict__["exception.type"] = "colliding-extra"

    with _handler() as (handler, exporter):
        handler.handle(record)
        exported = exporter.get_finished_logs()
        assert len(exported) == 1
        log_record = exported[0].log_record
        assert log_record.body == {
            "logger": "app.workers.outbox",
            "message": "outbox_event_deferred",
            "stored_event_id": event_id,
        }
        assert "custom_extra" not in log_record.attributes
        assert not any(key.startswith("exception.") for key in log_record.attributes)


def test_formatter_reads_reset_transport_fields_on_every_export_path() -> None:
    """A layout may name any record field: the exported copy shows them as unset."""
    interpolated = logging.LogRecord(
        "otel.layout.interpolated",
        logging.INFO,
        __file__,
        1,
        "worker %s",
        ("one",),
        None,
    )
    native = logging.LogRecord(
        "otel.layout.native",
        logging.INFO,
        __file__,
        1,
        {"message": "ready"},
        (),
        None,
    )
    native._logger = logging.getLogger("otel.layout.native")
    native._name = "info"
    deferred = logging.LogRecord(
        "app.workers.outbox",
        logging.INFO,
        __file__,
        1,
        {"logger": "app.workers.outbox", "message": "outbox_event_deferred"},
        (),
        None,
    )
    deferred._logger = logging.getLogger("app.workers.outbox")
    deferred._name = "info"

    with _handler() as (handler, exporter):
        handler.setFormatter(
            logging.Formatter(
                "args=%(args)s exc_info=%(exc_info)s exc_text=%(exc_text)s"
            )
        )
        for record in (interpolated, native, deferred):
            handler.handle(record)

        assert [item.log_record.body for item in exporter.get_finished_logs()] == [
            "args=() exc_info=None exc_text=None"
        ] * 3
