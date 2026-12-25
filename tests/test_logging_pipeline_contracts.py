"""What the configured logging pipeline writes and what the redactor lets through."""

from __future__ import annotations

import io
import json
import logging
import re
import sys
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import pytest
import structlog
from opentelemetry import trace

import app.core.logging as logging_mod
from app.core import database_error_privacy
from app.core.config import settings

HIDDEN = "[REDACTED]"
MAIL = "person@example.com"
SERVER_LOGGERS = ("uvicorn", "uvicorn.error", "uvicorn.access", "gunicorn.error")


@contextmanager
def configured(**options: Any) -> Iterator[io.StringIO]:
    """Configure logging into a buffer and give the process back unchanged."""
    root = logging.getLogger()
    handlers = root.handlers[:]
    handler_state = [(item, item.formatter, item.level) for item in handlers]
    root_level = root.level
    configuration = structlog.get_config().copy()
    was_configured = structlog.is_configured()
    app_configured = logging_mod._configured
    servers = [logging.getLogger(name) for name in SERVER_LOGGERS]
    server_state = [(item.filters[:], item.handlers[:]) for item in servers]
    filter_state = dict(vars(logging_mod._server_log_formatting))
    context = structlog.contextvars.get_contextvars()
    buffer = io.StringIO()
    stdout = sys.stdout
    try:
        structlog.contextvars.clear_contextvars()
        root.handlers[:] = []
        sys.stdout = buffer
        logging_mod._configured = False
        logging_mod.configure_logging(**options)
        yield buffer
    finally:
        sys.stdout = stdout
        root.handlers[:] = handlers
        root.setLevel(root_level)
        for handler, formatter, level in handler_state:
            handler.setFormatter(formatter)
            handler.setLevel(level)
        structlog.configure(**configuration)
        if not was_configured:
            structlog.reset_defaults()
        logging_mod._configured = app_configured
        for server, (filters, own) in zip(servers, server_state, strict=True):
            server.filters[:] = filters
            server.handlers[:] = own
        vars(logging_mod._server_log_formatting).clear()
        vars(logging_mod._server_log_formatting).update(filter_state)
        structlog.contextvars.clear_contextvars()
        structlog.contextvars.bind_contextvars(**context)


@pytest.fixture(autouse=True)
def sentry_registration(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    register = MagicMock()
    monkeypatch.setattr(database_error_privacy, "register_sentry_processor", register)
    return register


def _logger(name: str | None = None) -> Any:
    return logging_mod.get_logger(name or f"tests.pipeline.{uuid.uuid4().hex}")


def _last(buffer: io.StringIO) -> str:
    return buffer.getvalue().rstrip("\n").split("\n")[-1]


def _record(buffer: io.StringIO) -> dict[str, Any]:
    return json.loads(_last(buffer))


def _exception_text(error: BaseException) -> str:
    with configured() as out:
        _logger().error("failed", exc_info=error)
        return _record(out)["exception"]


# Configuration


def test_json_record_carries_the_shared_fields(
    monkeypatch: pytest.MonkeyPatch, sentry_registration: MagicMock
) -> None:
    monkeypatch.setattr(settings, "environment", "rehearsal")
    name = f"tests.pipeline.{uuid.uuid4().hex}"

    with configured() as out:
        logging_mod.bind_context(request_id="abc")
        _logger(name).info("sent %s", "twice", contact=MAIL, stack_info=True)
        record = _record(out)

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
        _logger().info("ready")
        assert _record(out)["environment"] == "production"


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
        _logger().info("ready")
        record = _record(out)

    expected = ("0" * 30 + "ab", "0" * 14 + "cd") if recording else (None, None)
    assert (record.get("trace_id"), record.get("span_id")) == expected


def test_logging_works_without_the_tracing_library(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with configured() as out:
        monkeypatch.setitem(sys.modules, "opentelemetry", None)
        _logger().info("ready")
        record = _record(out)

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
    with configured(**options) as out:
        log = _logger()
        log.debug("one")
        log.info("two")
        log.warning("three")
        levels = [json.loads(line)["level"] for line in out.getvalue().splitlines()]

    assert levels == written


def test_second_configuration_call_changes_nothing() -> None:
    with configured() as out:
        logging_mod.configure_logging(json_output=False)
        _logger().info("ready")
        assert _record(out)["message"] == "ready"


def test_console_output_is_text_with_the_exception() -> None:
    with configured(json_output=False) as out:
        try:
            raise ValueError(f"broken for {MAIL}")
        except ValueError:
            _logger().exception("failed")
        text = out.getvalue()

    assert not text.startswith("{")
    assert "failed" in text
    assert f"ValueError: broken for {HIDDEN}" in text
    assert "Traceback (most recent call last):" in text


# Records from the standard library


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
        record = _record(out)

    assert record["message"] == expected
    assert record["logger"] == "tests.foreign"
    assert record["level"] == "warning"


def test_mapping_message_from_the_standard_library_is_redacted() -> None:
    payload = {"email": MAIL, "count": 2}

    with configured() as out:
        logging.getLogger("tests.foreign").warning(payload)
        line = _last(out)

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


# Server loggers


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


# Closed diagnostic events

HANDSHAKE = "internal_mtls_handshake_rejected"
REASON = "PEER_DID_NOT_RETURN_A_CERTIFICATE"
PROBE = "01234567-89ab-cdef-0123-456789abcdef"


def _console_line(logger_name: str, event: str, **fields: Any) -> str:
    with configured(json_output=False) as out:
        _logger(logger_name).warning(event, **fields)
        return _last(out)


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


# Exceptions


def _group(*children: Exception) -> ExceptionGroup:
    return ExceptionGroup("several", list(children))


def _noted(error: BaseException, notes: object) -> BaseException:
    error.__dict__["__notes__"] = notes
    return error


def _chained(
    error: BaseException,
    *,
    cause: BaseException | None = None,
    context: BaseException | None = None,
) -> BaseException:
    if cause is not None:
        error.__cause__ = cause
    error.__context__ = context
    return error


CAUSE_LINE = "The above exception was the direct cause of the following exception:"
CONTEXT_LINE = "During handling of the above exception, another exception occurred:"


@pytest.mark.parametrize(
    ("error", "text"),
    [
        (ValueError(), "ValueError"),
        (ValueError("plain"), "ValueError: plain"),
        (ValueError(f"for {MAIL}"), f"ValueError: for {HIDDEN}"),
        (ValueError("a", 2), 'ValueError: {"args":["a",2]}'),
        (ValueError(7), 'ValueError: {"args":[7]}'),
        (
            _chained(ValueError("v"), cause=KeyError("k")),
            f"KeyError: k\n\n{CAUSE_LINE}\n\nValueError: v",
        ),
        (
            _chained(ValueError("v"), context=KeyError("k")),
            f"KeyError: k\n\n{CONTEXT_LINE}\n\nValueError: v",
        ),
        (
            _group(ValueError("a"), KeyError("b")),
            "ExceptionGroup: several (2 sub-exceptions)\n"
            "+---------------- 1 ----------------\n"
            "  ValueError: a\n"
            "+---------------- 2 ----------------\n"
            "  KeyError: b",
        ),
        (
            _noted(ValueError("v"), ["first", {"n": 1}]),
            'ValueError: v\nfirst\n{"note":{"n":1}}',
        ),
        (_noted(ValueError("v"), "whole"), "ValueError: v\nwhole"),
    ],
    ids=[
        "empty",
        "text",
        "private",
        "several",
        "number",
        "cause",
        "context",
        "group",
        "notes",
        "single-note",
    ],
)
def test_exception_text(error, text) -> None:
    assert _exception_text(error) == text


def test_exception_cycle_and_depth_are_cut() -> None:
    first, second = ValueError("first"), ValueError("second")
    first.__cause__, second.__cause__ = second, first
    assert _exception_text(first).split("\n")[0] == (
        "ValueError: [exception cycle omitted]"
    )

    error = ValueError("link")
    for _ in range(40):
        error = _chained(ValueError("link"), cause=error)
    text = _exception_text(error)

    assert text.split("\n")[0] == "ValueError: [exception chain truncated]"
    assert text.count("ValueError: link") == 32


def test_raised_exception_lists_its_frames() -> None:
    def fail() -> None:
        raise KeyError("gone")

    with configured() as out:
        try:
            fail()
        except KeyError:
            _logger().error("failed", exc_info=True)
        lines = _record(out)["exception"].split("\n")

    assert lines[0] == "Traceback (most recent call last):"
    frame = r'  File ".+test_logging_pipeline_contracts\.py", line \d+, in '
    assert re.fullmatch(frame + "test_raised_exception_lists_its_frames", lines[1])
    assert re.fullmatch(frame + "fail", lines[2])
    assert lines[3:] == ["KeyError: gone"]


def test_exception_is_accepted_as_a_triple_and_ignored_when_absent() -> None:
    error = ValueError("triple")

    with configured() as out:
        _logger().error("failed", exc_info=(ValueError, error, None))
        assert _record(out)["exception"] == "ValueError: triple"
        _logger().error("failed", exc_info=True)
        assert "exception" not in _record(out)
        _logger().error("failed", exc_info=False)
        assert "exception" not in _record(out)


def test_exception_attributes_for_tracing() -> None:
    assert logging_mod._safe_exception_attributes(None) == {}
    assert logging_mod._safe_exception_attributes(ValueError(f"for {MAIL}")) == {
        "exception.type": "ValueError",
        "exception.message": f"for {HIDDEN}",
        "exception.stacktrace": f"ValueError: for {HIDDEN}",
    }


# Redaction of fields and text


def _redact(**event: Any) -> dict[str, Any]:
    return logging_mod._redact_pii(None, "info", event)


@pytest.mark.parametrize(
    "key",
    [
        "Email",
        "APIKey",
        "apiKey",
        "X-CSRF-Token",
        "SessionID",
        "Set-Cookie",
        "JWTSigningKeys",
        "__password__",
        "oauth2Token",
        "my_secret",
        "userPassword",
    ],
)
def test_private_field_names(key: str) -> None:
    assert _redact(**{key: "value"}) == {key: HIDDEN}


@pytest.mark.parametrize(
    "key", ["token_type", "secret_name", "passwords_total", "HTTPServer", "emails"]
)
def test_public_field_names(key: str) -> None:
    assert _redact(**{key: "value"}) == {key: "value"}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (MAIL, HIDDEN),
        ("_a@example.com", HIDDEN),
        (".a@example.com", f".{HIDDEN}"),
        ("to a.b+c-d@ex.co.uk now", f"to {HIDDEN} now"),
        ("a@example.com,b@example.org", f"{HIDDEN},{HIDDEN}"),
        ("éab.c@example.com", f"éab{HIDDEN}"),
        ("éabc@example.com", "éabc@example.com"),
        ("...@example.com", "...@example.com"),
        ("user@localhost", "user@localhost"),
        ("redis@10.0.0.1", "redis@10.0.0.1"),
        ("trailing word", "trailing word"),
        ("ends with@", "ends with@"),
        ("@example.com", "@example.com"),
    ],
)
def test_addresses_in_text(text: str, expected: str) -> None:
    assert _redact(note=text) == {"note": expected}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("555-0199", HIDDEN),
        ("version 555-0199", "version 555-0199"),
        ("Version: 555-0199", "Version: 555-0199"),
        ("ticket #555-0199", "ticket #555-0199"),
        ("identifier =  555-0199", "identifier =  555-0199"),
        ("v 555-0199", "v 555-0199"),
        ("dev 555-0199", f"dev {HIDDEN}"),
        ("xidentifier 555-0199", f"xidentifier {HIDDEN}"),
        ("555.123.4567", "555.123.4567"),
        ("call 555.123.4567", f"call {HIDDEN}"),
        ("Telephone: 555.123.4567", f"Telephone: {HIDDEN}"),
        ("phone - 555.123.4567", f"phone - {HIDDEN}"),
        ("+7.999.123.4567", "+7.999.123.4567"),
        ("+7 999 123-45-67", HIDDEN),
        (f"{PROBE} 555-0199", f"{PROBE} {HIDDEN}"),
        (f"555-0199 {PROBE} 555-0198", f"{HIDDEN} {PROBE} {HIDDEN}"),
    ],
)
def test_phone_numbers_in_text(text: str, expected: str) -> None:
    assert _redact(note=text) == {"note": expected}


def test_nested_values_keep_their_shape() -> None:
    moment = datetime.now(UTC)
    identity = uuid.uuid4()
    kept = [None, True, 3, 1.5, identity, moment]

    result = _redact(
        items=list(kept),
        pair=(MAIL, 1),
        mapping={"inner": MAIL, 5: "dropped"},
        raw=b"bytes",
        chosen={1, 2},
        **{"plain": object()},
    )

    assert result == {
        "items": kept,
        "pair": (HIDDEN, 1),
        "mapping": {"inner": HIDDEN},
        "raw": HIDDEN,
        "chosen": HIDDEN,
        "plain": HIDDEN,
    }


def test_event_that_contains_itself_is_cut() -> None:
    event: dict[str, Any] = {}
    event["again"] = event

    assert logging_mod._redact_pii(None, "info", event) == {"again": HIDDEN}
    assert logging_mod._redact_pii(None, "info", {5: "dropped"}) == {}


def _triple() -> tuple[Any, ...]:
    try:
        raise ValueError("with traceback")
    except ValueError:
        return sys.exc_info()


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("exc_info", True),
        ("exc_info", False),
        ("exc_info", ValueError("x")),
        ("exc_info", (ValueError, ValueError("x"), None)),
        ("exc_info", _triple()),
        ("_record", logging.makeLogRecord({})),
        ("_from_structlog", True),
        ("stack_info", True),
        ("stack_info", "stack text"),
    ],
)
def test_framework_controls_pass_unchanged(key: str, value: Any) -> None:
    assert _redact(**{key: value})[key] is value


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("exc_info", "yes"),
        ("exc_info", 1),
        ("exc_info", (ValueError, ValueError("x"))),
        ("exc_info", ("ValueError", ValueError("x"), None)),
        ("exc_info", (str, ValueError("x"), None)),
        ("exc_info", (ValueError, "x", None)),
        ("exc_info", (ValueError, ValueError("x"), "traceback")),
        ("_record", {"msg": "x"}),
        ("_from_structlog", "yes"),
        ("stack_info", 1),
    ],
)
def test_impostor_controls_are_dropped(key: str, value: Any) -> None:
    assert _redact(**{key: value}) == {}


# Positional arguments


def _interpolate(event: str, args: Any) -> dict[str, Any]:
    return logging_mod._format_safe_positional_args(
        None, "info", {"event": event, "positional_args": args}
    )


@pytest.mark.parametrize(
    ("event", "args", "expected"),
    [
        ("%s and %s", ("a", "b"), "a and b"),
        ("%(n)s items", ({"n": 2},), "2 items"),
        ("%s", ({},), "{}"),
        ("%s@example.com", ("person",), HIDDEN),
        ("unchanged", (), "unchanged"),
    ],
)
def test_arguments_are_interpolated_and_redacted(event, args, expected) -> None:
    assert _interpolate(event, args) == {"event": expected}


@pytest.mark.parametrize(
    ("event", "args"),
    [
        ("%d", ("text",)),
        ("100%", ("x",)),
        ("%(absent)s", ({"n": 1},)),
        ("%c", (10**10,)),
    ],
    ids=["type", "value", "key", "overflow"],
)
def test_failed_interpolation_keeps_template_and_arguments(event, args) -> None:
    result = _interpolate(event, args)

    assert result["event"] == event
    assert result["positional_args"] in (args, args[0])


@pytest.mark.parametrize("method", ["is_enabled_for", "isEnabledFor"])
def test_enabled_check_uses_the_method_of_the_logger(method: str) -> None:
    logger = SimpleNamespace(**{method: lambda level: level >= logging.WARNING})

    assert logging_mod.is_logger_enabled(logger, logging.ERROR) is True
    assert logging_mod.is_logger_enabled(logger, logging.INFO) is False
