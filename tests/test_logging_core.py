import io
import json
import logging
import sys
import uuid
from datetime import datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from opentelemetry import trace

import app.core.logging as logging_mod
from app.core.config import settings
from app.core.logging import (
    _json_serializer,
    _redact_pii,
    add_otel_context,
    bind_context,
    configure_logging,
    get_logger,
    is_logger_enabled,
)
from tests.helpers.configured_logging import (
    configured,
    fresh_logger,
    last_line,
    last_record,
)

pytestmark = pytest.mark.usefixtures("preserve_logging_configuration")


def test_redact_pii():
    """Verify _redact_pii replaces matching fields and masks email/phone values."""
    event = {
        "password": "my-secret-password",  # pragma: allowlist secret
        "email": "user@example.com",
        "phone": "+1-555-0199",
        "message": "Public info",
    }
    redacted = _redact_pii(None, None, event)

    assert redacted["password"] == "[REDACTED]"
    assert redacted["email"] == "[REDACTED]"
    assert redacted["phone"] == "[REDACTED]"
    assert redacted["message"] == "Public info"


class DummyContext:
    def __init__(self, trace_id: int, span_id: int):
        self.trace_id = trace_id
        self.span_id = span_id


def test_add_otel_context_recording():
    """Test add_otel_context formats trace and span IDs when span is recording."""
    mock_span = MagicMock()
    mock_span.is_recording.return_value = True
    mock_span.get_span_context.return_value = DummyContext(
        0x1234567890ABCDEF1234567890ABCDEF, 0x1234567890ABCDEF
    )

    mock_trace = MagicMock()
    mock_trace.trace.get_current_span.return_value = mock_span

    with patch.dict("sys.modules", {"opentelemetry": mock_trace}):
        event = {}
        res = add_otel_context(None, None, event)
        assert res["trace_id"] == "1234567890abcdef1234567890abcdef"
        assert res["span_id"] == "1234567890abcdef"


def test_add_otel_context_import_error():
    """Test add_otel_context handles opentelemetry ImportError gracefully."""
    with patch.dict("sys.modules", {"opentelemetry": None}):
        event = {}
        res = add_otel_context(None, None, event)
        assert res == {}


def test_configure_logging_already_configured():
    """Verify configure_logging returns early if it has already been run."""
    with (
        patch.object(logging_mod, "_configured", True),
        patch("structlog.configure") as mock_structlog_conf,
    ):
        configure_logging()
        mock_structlog_conf.assert_not_called()


def test_configure_logging_first_time_json(monkeypatch):
    """Structlog setup leaves OpenTelemetry provider ownership to observability."""
    from types import SimpleNamespace

    mock_set_logger_provider = MagicMock()
    mock_logging_instrumentor_cls = MagicMock()

    modules_to_mock = {
        "opentelemetry._logs": MagicMock(set_logger_provider=mock_set_logger_provider),
        "opentelemetry.instrumentation.logging": MagicMock(
            LoggingInstrumentor=mock_logging_instrumentor_cls
        ),
        "opentelemetry.sdk._logs": MagicMock(),
        "opentelemetry.exporter.otlp.proto.grpc._log_exporter": MagicMock(),
        "opentelemetry.sdk._logs._internal.export.otlp": MagicMock(),
        "opentelemetry.sdk._logs.export": MagicMock(),
    }

    mock_settings = SimpleNamespace(
        enable_otel=True,
        enable_otel_logs=True,
        environment="production",
    )
    monkeypatch.setattr("app.core.config.settings", mock_settings)

    with (
        patch.object(logging_mod, "_configured", False),
        patch("structlog.configure") as mock_structlog_conf,
        patch("logging.basicConfig"),
        patch.dict("sys.modules", modules_to_mock),
    ):
        configure_logging(json_output=True)

        mock_structlog_conf.assert_called_once()
        mock_set_logger_provider.assert_not_called()
        mock_logging_instrumentor_cls.return_value.instrument.assert_not_called()


def test_configure_logging_skips_otel_in_testing_environment(monkeypatch):
    """OTel exporter must NOT be registered when environment is 'testing'."""
    from types import SimpleNamespace

    mock_set_logger_provider = MagicMock()

    modules_to_mock = {
        "opentelemetry._logs": MagicMock(set_logger_provider=mock_set_logger_provider),
    }

    mock_settings = SimpleNamespace(
        enable_otel=True,
        enable_otel_logs=True,
        environment="testing",
    )
    monkeypatch.setattr("app.core.config.settings", mock_settings)

    with (
        patch.object(logging_mod, "_configured", False),
        patch("structlog.configure"),
        patch("logging.basicConfig"),
        patch.dict("sys.modules", modules_to_mock),
    ):
        configure_logging(json_output=True)
        mock_set_logger_provider.assert_not_called()


def test_configure_logging_first_time_console_no_otel():
    """Test configure_logging fallback when OTel SDK is not available."""
    # ``configure_logging`` intentionally replaces formatters on existing
    # root handlers.  This test patches the renderer with a MagicMock, so the
    # formatter must be restored before the next test emits a real event;
    # otherwise ProcessorFormatter would retain the mock across test orderings.
    root_handlers = [
        (handler, handler.formatter) for handler in logging.getLogger().handlers
    ]
    try:
        with (
            patch.object(logging_mod, "_configured", False),
            patch("structlog.configure") as mock_structlog_conf,
            patch("structlog.dev.ConsoleRenderer") as renderer,
            patch("logging.basicConfig"),
            patch.dict("sys.modules", {"opentelemetry._logs": None}),
        ):
            configure_logging(json_output=False)

            mock_structlog_conf.assert_called_once()
            renderer.assert_called_once()
            assert renderer.call_args.kwargs["colors"] is True
    finally:
        for handler, formatter in root_handlers:
            handler.setFormatter(formatter)


def test_console_logging_formats_positional_arguments(monkeypatch, caplog):
    """Console/testing logging must accept stdlib-style ``%s`` arguments."""
    monkeypatch.setattr(logging_mod, "_configured", False)
    configure_logging(json_output=False)

    with caplog.at_level(logging.INFO):
        get_logger("logging-regression").info("pool size=%s", 7)

    assert "pool size=7" in caplog.text


def test_json_serializer():
    """Verify _json_serializer encodes dictionaries as compact JSON."""
    res = _json_serializer({"hello": "world"})
    assert res == '{"hello":"world"}'


def test_get_logger():
    """Verify get_logger returns BoundLogger from structlog."""
    logger = get_logger("test-logger")
    assert logger is not None


def test_is_logger_enabled():
    """Verify is_logger_enabled works for both PEP 8 method names and standard library fallbacks."""
    # PEP 8 (structlog BoundLogger wrapper)
    logger_pep8 = MagicMock()
    logger_pep8.is_enabled_for.return_value = True
    assert is_logger_enabled(logger_pep8, logging.INFO) is True
    logger_pep8.is_enabled_for.assert_called_once_with(logging.INFO)

    # Stdlib fallback (standard Logger)
    logger_stdlib = MagicMock(spec=["isEnabledFor"])
    logger_stdlib.isEnabledFor.return_value = True
    assert is_logger_enabled(logger_stdlib, logging.WARNING) is True
    logger_stdlib.isEnabledFor.assert_called_once_with(logging.WARNING)


def test_bind_and_clear_context():
    """Verify bound fields are visible and clearing the context removes them."""
    contextvars = logging_mod.structlog.contextvars
    previous_context = contextvars.get_contextvars()
    try:
        contextvars.clear_contextvars()
        assert contextvars.get_contextvars() == {}

        bind_context(request_id="abc-123", user_id=42)
        assert contextvars.get_contextvars() == {
            "request_id": "abc-123",
            "user_id": 42,
        }

        contextvars.clear_contextvars()
        assert contextvars.get_contextvars() == {}
    finally:
        contextvars.clear_contextvars()
        bind_context(**previous_context)


HIDDEN = "[REDACTED]"


MAIL = "person@example.com"


SERVER_LOGGERS = ("uvicorn", "uvicorn.error", "uvicorn.access", "gunicorn.error")


def test_json_record_carries_the_shared_fields(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sentry_registration = MagicMock()
    monkeypatch.setattr(settings, "environment", "rehearsal")
    name = f"tests.pipeline.{uuid.uuid4().hex}"

    with configured(sentry_registration=sentry_registration) as out:
        logging_mod.bind_context(request_id="abc")
        fresh_logger(name).info("sent %s", "twice", contact=MAIL, stack_info=True)
        record = last_record(out)

    assert record["message"] == "sent twice"
    assert record["level"] == "info"
    assert record["logger"] == name
    assert record["service"] == "backend"
    assert record["environment"] == "rehearsal"
    assert record["request_id"] == "abc"
    assert record["contact"] == HIDDEN
    assert record["timestamp"].endswith("Z")
    assert datetime.fromisoformat(record["timestamp"]).utcoffset().total_seconds() == 0
    assert "test_json_record_carries_the_shared_fields" in record["stack"]
    sentry_registration.assert_called_once_with()


def test_environment_defaults_to_production(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.core.config.settings", SimpleNamespace())

    with configured() as out:
        fresh_logger().info("ready")
        assert last_record(out)["environment"] == "production"


@pytest.mark.parametrize("recording", [True, False], ids=["recording", "idle"])
def test_trace_identifiers_follow_the_current_span(
    monkeypatch: pytest.MonkeyPatch, recording: bool
) -> None:
    span = SimpleNamespace(
        is_recording=lambda: recording,
        get_span_context=lambda: SimpleNamespace(trace_id=0xAB, span_id=0xCD),
    )
    monkeypatch.setattr(trace, "get_current_span", lambda: span)

    with configured() as out:
        fresh_logger().info("ready")
        record = last_record(out)

    expected = ("0" * 30 + "ab", "0" * 14 + "cd") if recording else (None, None)
    assert (record.get("trace_id"), record.get("span_id")) == expected


def test_logging_works_without_the_tracing_library(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with configured() as out:
        monkeypatch.setitem(sys.modules, "opentelemetry", None)
        fresh_logger().info("ready")
        record = last_record(out)

    assert record["message"] == "ready"
    assert "trace_id" not in record


@pytest.mark.parametrize(
    ("options", "written"),
    [
        ({}, ["info", "warning"]),
        ({"level": logging.DEBUG}, ["debug", "info", "warning"]),
        ({"level": logging.WARNING}, ["warning"]),
    ],
    ids=["default", "debug", "warning"],
)
def test_configured_level_filters_records(options, written) -> None:
    name = "tests.pipeline.level_filter"
    with configured(**options) as out:
        log = fresh_logger(name)
        log.debug("one")
        log.info("two")
        log.warning("three")
        records = [json.loads(line) for line in out.getvalue().splitlines()]

    # The root logger also carries library records, such as the debug line that asyncio
    # writes when it creates an event loop.
    assert [
        record["level"] for record in records if record["logger"] == name
    ] == written


def test_second_configuration_call_changes_nothing() -> None:
    with configured() as out:
        logging_mod.configure_logging(json_output=False)
        fresh_logger().info("ready")
        assert last_record(out)["message"] == "ready"


def test_console_output_is_text_with_the_exception() -> None:
    with configured(json_output=False) as out:
        try:
            raise ValueError(f"broken for {MAIL}")
        except ValueError:
            fresh_logger().exception("failed")
        text = out.getvalue()

    assert not text.startswith("{")
    assert "failed" in text
    assert f"ValueError: broken for {HIDDEN}" in text
    assert "Traceback (most recent call last):" in text


@pytest.mark.parametrize(
    ("message", "args", "expected"),
    [
        ("mail %s now", (MAIL,), f"mail {HIDDEN} now"),
        (f"mail {MAIL}", (), f"mail {HIDDEN}"),
    ],
    ids=["arguments", "text"],
)
def test_standard_library_record_is_redacted(message, args, expected) -> None:
    with configured() as out:
        logging.getLogger("tests.foreign").warning(message, *args)
        record = last_record(out)

    assert record["message"] == expected
    assert record["logger"] == "tests.foreign"
    assert record["level"] == "warning"


def test_mapping_message_from_the_standard_library_is_redacted() -> None:
    payload = {"email": MAIL, "count": 2}

    with configured() as out:
        logging.getLogger("tests.foreign").warning(payload)
        line = last_line(out)

    assert MAIL not in line
    assert HIDDEN in line
    assert payload == {"email": MAIL, "count": 2}


@pytest.mark.parametrize(
    "extra",
    [
        {"_logger": "not a logger", "_name": "warning"},
        {"_logger": logging.getLogger("tests.foreign"), "_name": 5},
        {"_logger": logging.getLogger("tests.foreign"), "_name": "warning"},
    ],
    ids=["logger-type", "name-type", "message-type"],
)
def test_record_that_only_looks_native_is_still_redacted(extra) -> None:
    record = logging.makeLogRecord(
        {
            "name": "tests.foreign",
            "msg": f"mail {MAIL}",
            "levelname": "WARNING",
            **extra,
        }
    )

    with configured():
        formatter = logging.getLogger().handlers[0].formatter
        line = formatter.format(record)

    assert json.loads(line)["message"] == f"mail {HIDDEN}"
    assert record.msg == f"mail {MAIL}"


@pytest.mark.parametrize("name", SERVER_LOGGERS)
def test_handler_installed_by_the_server_later_is_redacted(name) -> None:
    server_out = io.StringIO()

    with configured():
        server = logging.getLogger(name)
        server.handlers[:] = [logging.StreamHandler(server_out)]
        server.error("mail %s", MAIL)

    assert json.loads(server_out.getvalue().splitlines()[0])["message"] == (
        f"mail {HIDDEN}"
    )


@pytest.mark.parametrize("propagate", [True, False], ids=["propagates", "stops"])
def test_server_formatting_follows_propagation(propagate) -> None:
    parent = logging.getLogger("tests_server_tree")
    child = logging.getLogger("tests_server_tree.child")
    formatting = logging_mod._ServerLogFormatting()
    formatting.formatter = logging.Formatter("redacting %(message)s")
    plain = logging.Formatter("plain %(message)s")
    handlers = [logging.StreamHandler(io.StringIO()) for _ in range(2)]
    other = logging.NullHandler()
    root_handler = logging.StreamHandler(io.StringIO())
    for handler in (*handlers, other, root_handler):
        handler.setFormatter(plain)
    state = (parent.handlers[:], child.handlers[:], child.propagate)
    root = logging.getLogger()
    try:
        child.handlers[:] = [handlers[0], other]
        parent.handlers[:] = [handlers[1]]
        child.propagate = propagate
        root.addHandler(root_handler)
        record = logging.makeLogRecord({"name": child.name})

        assert formatting.filter(record) is True
    finally:
        root.removeHandler(root_handler)
        parent.handlers[:], child.handlers[:], child.propagate = state

    assert handlers[0].formatter is formatting.formatter
    assert handlers[1].formatter is (formatting.formatter if propagate else plain)
    assert other.formatter is plain
    assert root_handler.formatter is plain


HANDSHAKE = "internal_mtls_handshake_rejected"


REASON = "PEER_DID_NOT_RETURN_A_CERTIFICATE"


PROBE = "01234567-89ab-cdef-0123-456789abcdef"


def _console_line(logger_name: str, event: str, **fields: Any) -> str:
    with configured(json_output=False) as out:
        fresh_logger(logger_name).warning(event, **fields)
        return last_line(out)


def test_handshake_rejection_is_written_as_a_closed_record() -> None:
    line = _console_line(
        "app.server.spiffe_transport",
        HANDSHAKE,
        reason=REASON,
        probe_id=PROBE,
        peer="hidden",
    )

    assert json.loads(line) == {
        "event": HANDSHAKE,
        "logger": "app.server.spiffe_transport",
        "probe_id": PROBE,
        "reason": REASON,
    }


@pytest.mark.parametrize(
    "change",
    [
        {"logger_name": "app.server.other"},
        {"event": "other_event"},
        {"reason": "OTHER"},
        {"probe_id": None},
        {"probe_id": 5},
        {"probe_id": PROBE.upper()},
        {"probe_id": PROBE + "0"},
    ],
    ids=["logger", "event", "reason", "missing", "number", "case", "length"],
)
def test_other_transport_events_stay_ordinary_lines(change) -> None:
    fields = {
        "logger_name": "app.server.spiffe_transport",
        "event": HANDSHAKE,
        "reason": REASON,
        "probe_id": PROBE,
        **change,
    }
    logger_name = fields.pop("logger_name")
    event = fields.pop("event")

    line = _console_line(logger_name, event, **fields)

    assert not line.startswith("{")
    assert event in line


@pytest.mark.parametrize(
    ("event_id", "kept"),
    [(PROBE, True), ("not-an-id", False), (7, False), (None, False)],
    ids=["valid", "text", "number", "missing"],
)
def test_deferred_outbox_row_is_written_as_a_closed_record(event_id, kept) -> None:
    line = _console_line(
        "app.workers.outbox",
        "outbox_event_deferred",
        stored_event_id=event_id,
        payload="hidden",
    )

    expected = {"message": "outbox_event_deferred", "logger": "app.workers.outbox"}
    if kept:
        expected["stored_event_id"] = PROBE
    assert json.loads(line) == expected


def test_request_failure_diagnostic_keeps_only_its_own_fields() -> None:
    line = _console_line(
        "app.core.request_failure_diagnostic",
        "request_failure_diagnostic",
        diagnostic_kind="database",
        user="hidden",
    )

    assert json.loads(line) == {
        "message": "request_failure_diagnostic",
        "logger": "app.core.request_failure_diagnostic",
        "diagnostic_kind": "database",
    }


@pytest.mark.parametrize(
    ("logger_name", "event"),
    [
        ("app.workers.outbox", "other_event"),
        ("app.workers.other", "outbox_event_deferred"),
        ("app.core.request_failure_diagnostic", "other_event"),
        ("app.core.other", "request_failure_diagnostic"),
    ],
)
def test_other_producers_stay_ordinary_lines(logger_name, event) -> None:
    line = _console_line(logger_name, event)

    assert not line.startswith("{")
    assert event in line
