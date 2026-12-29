"""Edge behaviours of logging configuration, redaction, formatting, and exceptions."""

from __future__ import annotations

import io
import json
import logging
import re
import sys
from collections.abc import Iterator, Mapping
from contextlib import contextmanager

import pytest
import structlog

from app.core import logging as app_logging

pytestmark = pytest.mark.usefixtures("preserve_logging_configuration")

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


def _raised_value_error(message: str = "boom") -> ValueError:
    try:
        raise ValueError(message)
    except ValueError as error:
        return error


def test_exception_control_returns_real_exception_and_traceback() -> None:
    raised = _raised_value_error("with trace")
    unraised = ValueError("without trace")

    resolved_raised = app_logging._exception_control(raised)
    resolved_unraised = app_logging._exception_control(unraised)

    assert resolved_raised is not None
    assert resolved_raised[0] is raised
    assert resolved_raised[1] is raised.__traceback__
    assert resolved_raised[1] is not None
    assert resolved_unraised == (unraised, None)


def _render_record(
    _logger: object,
    method_name: str,
    event_dict: Mapping[str, object],
) -> str:
    record = event_dict["_record"]
    has_logger_attr = isinstance(record, logging.LogRecord) and (
        "_logger" in record.__dict__
    )
    has_name_attr = isinstance(record, logging.LogRecord) and (
        "_name" in record.__dict__
    )
    return json.dumps(
        {
            "email": event_dict.get("email"),
            "event": event_dict.get("event"),
            "from_structlog": event_dict["_from_structlog"],
            "has_logger_attr": has_logger_attr,
            "has_name_attr": has_name_attr,
            "method": method_name,
        },
        sort_keys=True,
    )


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("user@example.com", "[REDACTED]"),
        ("to:user@example.com", "to:[REDACTED]"),
        ("send user@example.com now", "send [REDACTED] now"),
        ("plain email user@example.com trailing", "plain email [REDACTED] trailing"),
        (
            "first user@example.com and second ops@example.org!",
            "first [REDACTED] and second [REDACTED]!",
        ),
        ("a@b.co,c@d.io", "[REDACTED],[REDACTED]"),
        ("_hidden@example.com", "[REDACTED]"),
        ("_user@example.com", "[REDACTED]"),
        ("x_user@example.com", "[REDACTED]"),
        ("user_name@example.com", "[REDACTED]"),
        ("user._name@example.com", "[REDACTED]"),
        ("foo._bar@example.com", "[REDACTED]"),
        ("x-._alice@example.com", "[REDACTED]"),
        ("__+bob@example.com", "[REDACTED]"),
        ("._bob@example.com", ".[REDACTED]"),
        ("a.b_c@example.com", "[REDACTED]"),
        ("!a_b@example.com", "![REDACTED]"),
        ("user+tag@example.com", "[REDACTED]"),
        ("user-name@example.com", "[REDACTED]"),
        ("..a@example.com", "..[REDACTED]"),
        ("--@example.com", "--@example.com"),
        ("éuser@example.com", "éuser@example.com"),
        ("é.user@example.com", "é[REDACTED]"),
        ("é_user@example.com", "é_user@example.com"),
        ("éuser.name@example.com", "éuser[REDACTED]"),
        ("not-an-email user@local", "not-an-email user@local"),
        ("user.name@10.0.0.1", "user.name@10.0.0.1"),
        ("user@example.com_next", "user@example.com_next"),
        ("user@example.com_b@example.org", "user@[REDACTED]"),
        ("user@", "user@"),
        ("user", "user"),
    ],
)
def test_redact_emails_handles_word_boundaries_and_underscores(
    text: str,
    expected: str,
) -> None:
    assert app_logging._redact_emails(text) == expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("555-0199", "[REDACTED]"),
        ("   555-0199", "   [REDACTED]"),
        (": 555-0199", ": [REDACTED]"),
        ("  : 555-0199", "  : [REDACTED]"),
        ("version 555-0199", "version 555-0199"),
        ("version   555-0199", "version   555-0199"),
        ("version:555-0199", "version:555-0199"),
        ("version   : 555-0199", "version   : 555-0199"),
        ("version   :  555-0199", "version   :  555-0199"),
        ("version :: 555-0199", "version :: [REDACTED]"),
        ("version X 555-0199", "version X [REDACTED]"),
        ("id=555-0199", "id=555-0199"),
        ("id  =  555-0199", "id  =  555-0199"),
        ("id   = 555-0199", "id   = 555-0199"),
        ("id   =   555-0199", "id   =   555-0199"),
        ("kid: 555-0199", "kid: [REDACTED]"),
        ("ticket#555-0199", "ticket#555-0199"),
        ("ticket # 555-0199", "ticket # 555-0199"),
        ("ticket   #   555-0199", "ticket   #   555-0199"),
        ("ver-555-0199", "ver-555-0199"),
        ("ver - 555-0199", "ver - 555-0199"),
        ("ver   -   555-0199", "ver   -   555-0199"),
        ("identifier: 555-0199", "identifier: 555-0199"),
        ("x identifier: 555-0199", "x identifier: 555-0199"),
        ("myidentifier: 555-0199", "myidentifier: [REDACTED]"),
        ("v 555-0199", "v 555-0199"),
        ("av 555-0199", "av [REDACTED]"),
        ("build=555-0199", "build=555-0199"),
        ("release: 555-0199", "release: 555-0199"),
        ("record#555-0199", "record#555-0199"),
        ("202.555.0199", "202.555.0199"),
        ("123.456.7890", "123.456.7890"),
        ("call 123.456.7890", "call [REDACTED]"),
        ("call   : 123.456.7890", "call   : [REDACTED]"),
        ("call  :  123.456.7890", "call  :  [REDACTED]"),
        ("call X 123.456.7890", "call X 123.456.7890"),
        ("tel:123.456.7890", "tel:[REDACTED]"),
        ("phone = 123.456.7890", "phone = [REDACTED]"),
        ("phone   = 123.456.7890", "phone   = [REDACTED]"),
        ("mobile # 123.456.7890", "mobile # [REDACTED]"),
        ("mobile   # 123.456.7890", "mobile   # [REDACTED]"),
        ("dial - 123.456.7890", "dial - [REDACTED]"),
        ("dial   - 123.456.7890", "dial   - [REDACTED]"),
        ("telephone  :  123.456.7890", "telephone  :  [REDACTED]"),
        ("+1 555.123.4567", "[REDACTED]"),
        ("note +1 555.123.4567", "note [REDACTED]"),
        ("version +1 555.123.4567", "version +1 555.123.4567"),
        ("call 555-0199", "call [REDACTED]"),
    ],
)
def test_mask_phone_numbers_respects_context_separators_and_dots(
    text: str,
    expected: str,
) -> None:
    assert app_logging._mask_phone_numbers(text) == expected


@pytest.mark.parametrize(
    "case",
    [
        "plain_dict",
        "name_only",
        "logger_only",
        "non_logger_and_name",
        "str_subclass_name",
        "string_msg",
        "dict_subclass_msg",
    ],
)
def test_redacting_processor_formatter_redacts_and_strips_foreign_records(
    case: str,
) -> None:
    class _DictSubclass(dict[str, str]):
        pass

    class _StrSubclass(str):
        pass

    formatter = app_logging._RedactingProcessorFormatter(
        processors=[_render_record],
        foreign_pre_chain=None,
        use_get_message=False,
    )
    base_logger = logging.Logger("edge_foreign_logger")
    msg: object = {"email": "alice@example.com", "cookie": "sample-cookie"}
    expected_event = "{'email': '[REDACTED]', 'cookie': '[REDACTED]'}"

    if case == "string_msg":
        msg = "contact alice@example.com"
        expected_event = "contact [REDACTED]"
    elif case == "dict_subclass_msg":
        msg = _DictSubclass({"email": "alice@example.com"})
        expected_event = "{'email': '[REDACTED]'}"

    record = logging.LogRecord(
        name="edge.foreign",
        level=logging.WARNING,
        pathname="edge.py",
        lineno=1,
        msg=msg,
        args=(),
        exc_info=None,
    )
    if case == "name_only":
        record.__dict__["_name"] = "fake"
    elif case == "logger_only":
        record.__dict__["_logger"] = base_logger
    elif case == "non_logger_and_name":
        record.__dict__["_logger"] = "fake"
        record.__dict__["_name"] = "fake"
    elif case == "str_subclass_name":
        record.__dict__["_logger"] = base_logger
        record.__dict__["_name"] = _StrSubclass("fake")
    elif case in ("string_msg", "dict_subclass_msg"):
        record.__dict__["_logger"] = base_logger
        record.__dict__["_name"] = "fake"

    parsed = json.loads(formatter.format(record))

    assert parsed == {
        "email": None,
        "event": expected_event,
        "from_structlog": False,
        "has_logger_attr": False,
        "has_name_attr": False,
        "method": "warning",
    }
    assert record.msg == msg


@pytest.mark.parametrize("use_subclass", [False, True])
def test_redacting_processor_formatter_preserves_native_structlog_records(
    use_subclass: bool,
) -> None:
    class _LoggerSubclass(logging.Logger):
        pass

    formatter = app_logging._RedactingProcessorFormatter(
        processors=[_render_record],
        foreign_pre_chain=None,
        use_get_message=False,
    )
    logger = (
        _LoggerSubclass("edge_native_subclass")
        if use_subclass
        else logging.Logger("edge_native_logger")
    )
    record = logging.LogRecord(
        name="edge.native",
        level=logging.WARNING,
        pathname="edge.py",
        lineno=1,
        msg={"event": "hello", "email": "alice@example.com"},
        args=(),
        exc_info=None,
    )
    record.__dict__["_logger"] = logger
    record.__dict__["_name"] = "info"

    parsed = json.loads(formatter.format(record))

    assert parsed == {
        "email": "alice@example.com",
        "event": "hello",
        "from_structlog": True,
        "has_logger_attr": True,
        "has_name_attr": True,
        "method": "info",
    }


@contextmanager
def _isolated_logging_state(
    *,
    level: int = logging.INFO,
    json_output: bool = True,
    configure: bool = True,
) -> Iterator[io.StringIO]:
    """Isolate and restore all global logging state changed by configure_logging."""
    root_logger = logging.getLogger()
    saved_configured = app_logging._configured
    saved_structlog_configured = structlog.is_configured()
    saved_structlog_config = dict(structlog.get_config())
    saved_contextvars = dict(structlog.contextvars.get_contextvars())
    saved_root_handlers = root_logger.handlers[:]
    saved_handler_formatters = [
        (handler, handler.formatter) for handler in saved_root_handlers
    ]
    saved_root_level = root_logger.level
    saved_stdout = sys.stdout
    saved_stderr = sys.stderr
    server_loggers = [logging.getLogger(name) for name in app_logging._SERVER_LOGGERS]
    saved_server_filters = [
        server_logger.filters[:] for server_logger in server_loggers
    ]
    had_server_formatter = hasattr(app_logging._server_log_formatting, "formatter")
    saved_server_formatter: logging.Formatter | None = None
    if had_server_formatter:
        saved_server_formatter = app_logging._server_log_formatting.formatter
    stream = io.StringIO()
    try:
        app_logging._configured = False
        structlog.reset_defaults()
        structlog.contextvars.clear_contextvars()
        root_logger.handlers.clear()
        sys.stdout = stream
        if configure:
            app_logging.configure_logging(level=level, json_output=json_output)
        yield stream
    finally:
        sys.stdout = saved_stdout
        sys.stderr = saved_stderr
        root_logger.handlers[:] = saved_root_handlers
        for handler, formatter in saved_handler_formatters:
            handler.setFormatter(formatter)
        root_logger.setLevel(saved_root_level)
        for server_logger, filters in zip(
            server_loggers, saved_server_filters, strict=True
        ):
            server_logger.filters[:] = filters
        if had_server_formatter and saved_server_formatter is not None:
            app_logging._server_log_formatting.formatter = saved_server_formatter
        elif hasattr(app_logging._server_log_formatting, "formatter"):
            delattr(app_logging._server_log_formatting, "formatter")
        structlog.contextvars.clear_contextvars()
        if saved_contextvars:
            structlog.contextvars.bind_contextvars(**saved_contextvars)
        structlog.reset_defaults()
        if saved_structlog_configured:
            structlog.configure(**saved_structlog_config)
        app_logging._configured = saved_configured


def _non_empty_lines(stream: io.StringIO) -> list[str]:
    return [line for line in stream.getvalue().splitlines() if line]


def _strip_ansi(text: str) -> str:
    return _ANSI_RE.sub("", text)


@pytest.mark.parametrize("json_output", [True, False])
def test_configure_logging_wires_stdlib_logger_factory(json_output: bool) -> None:
    handler_stream = io.StringIO()
    logger_name = (
        "test.configure.factory.json"
        if json_output
        else "test.configure.factory.console"
    )
    with _isolated_logging_state(configure=False) as stdout_stream:
        assert isinstance(
            structlog.get_config()["logger_factory"],
            structlog.PrintLoggerFactory,
        )

        app_logging.configure_logging(level=logging.INFO, json_output=json_output)
        config = structlog.get_config()
        assert isinstance(config["logger_factory"], structlog.stdlib.LoggerFactory)
        assert config["wrapper_class"] is structlog.stdlib.BoundLogger
        assert config["cache_logger_on_first_use"] is True

        stream_handlers = [
            handler
            for handler in logging.getLogger().handlers
            if isinstance(handler, logging.StreamHandler)
        ]
        assert len(stream_handlers) == 1
        stream_handlers[0].setStream(handler_stream)

        app_logging.get_logger(logger_name).info("factory_check", extra_key="kept")
        assert stdout_stream.getvalue() == ""

    lines = _non_empty_lines(handler_stream)
    assert len(lines) == 1
    if json_output:
        payload = json.loads(lines[0])
        assert payload["message"] == "factory_check"
        assert payload["level"] == "info"
        assert payload["logger"] == logger_name
        assert payload["extra_key"] == "kept"
        assert payload["service"] == "backend"
    else:
        plain = _strip_ansi(lines[0])
        assert f"[{logger_name}]" in plain
        assert "message=factory_check" in plain
        assert "extra_key=kept" in plain
        assert "service=backend" in plain
