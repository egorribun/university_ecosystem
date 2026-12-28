"""Database error texts lose their values at every exit (ADR-012)."""

from __future__ import annotations

import asyncio
import contextlib
import copy
import errno
import io
import json
import logging
import logging.config
import pathlib
import socket
import sqlite3
import ssl
import uuid
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any, NoReturn
from unittest.mock import AsyncMock, MagicMock, patch

import asyncpg
import psycopg
import pytest
from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import Event, ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from opentelemetry.sdk.util.instrumentation import InstrumentationScope
from opentelemetry.trace import SpanContext, SpanKind, Status, StatusCode
from sentry_sdk._types import AnnotatedValue
from sentry_sdk.scope import global_event_processors
from sentry_sdk.utils import event_hint_with_exc_info
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.ext.asyncio import AsyncSession
from uvicorn.config import LOGGING_CONFIG

import app.core.otel_span_privacy as span_privacy
from app.core import database
from app.core import database_error_privacy as privacy
from app.core import logging as app_logging
from app.core.event_dlq import DeadLetterQueue as EventDeadLetterQueue
from app.core.nats_broker import NatsTaskBroker
from app.core.otel_logging import RedactingLoggingHandler
from app.core.otel_span_privacy import ScrubbingSpanExporter
from app.models.domain_events import StoredEvent
from app.workers import outbox
from app.workers.dead_letter_queue import DeadLetterQueue
from app.workers.outbox import OutboxWorker

_VALUE = "ivanov"
_DETAIL = f"DETAIL:  Key (login)=({_VALUE}) already exists."
_UNIQUE = 'duplicate key value violates unique constraint "uq_users_login"'
_PSYCOPG = "(psycopg.errors.InvalidTextRepresentation) "
_ASYNCPG = (
    "(sqlalchemy.dialects.postgresql.asyncpg.IntegrityError) "
    "<class 'asyncpg.exceptions.UniqueViolationError'>: "
)


@pytest.mark.parametrize(
    "text",
    [
        f"NumericValueOutOfRange('value \"{_VALUE}\" is out of range for type integer')",
        f"{_UNIQUE}\nПОДРОБНОСТИ:  Ключ (login)=({_VALUE}) уже существует.",
        f"{_UNIQUE}\nDÉTAIL :  La clé « (login)=({_VALUE}) » existe déjà.",
        f"\\nПОДРОБНОСТИ:  Ключ (login)=({_VALUE}) уже существует.",
        f'{_PSYCOPG}time zone "{_VALUE}" not recognized\n[SQL: SELECT 1]',
        f'{_PSYCOPG}неверный синтаксис для типа integer: "{_VALUE}"',
        f"{_PSYCOPG}role '{_VALUE}' is not permitted",
        f"{_PSYCOPG}ungültige Eingabe: «{_VALUE}»",
        f'psycopg.errors.UndefinedObject: type "{_VALUE}" does not exist',
        repr(ValueError(f'{_PSYCOPG}наименование "{_VALUE}" не найдено')),
        repr(ValueError(f"{_ASYNCPG}{_UNIQUE}\n{_DETAIL}")),
        f'{_ASYNCPG}{_UNIQUE}: "{_VALUE}"',
        f'{_PSYCOPG}constraint "{_VALUE}',
        f"{_PSYCOPG}DataError('no role \"{_VALUE}\"')",
    ],
)
def test_quoted_values_are_cut(text: str) -> None:
    hidden = privacy.hide_database_values(text)
    assert _VALUE not in hidden
    assert "[REDACTED]" in hidden


@pytest.mark.parametrize(
    "text",
    [
        'user "bob" said "hi"',
        'asyncpg.exceptions is listed by "pip"',
        # Nothing follows the class: there is no message to cut.
        _ASYNCPG,
        _PSYCOPG,
    ],
)
def test_texts_without_a_database_message_stay(text: str) -> None:
    assert privacy.hide_database_values(text) == text


@pytest.mark.parametrize(
    ("prefix", "message"),
    [
        # A RAISE of a database function writes its value bare.
        (
            "(sqlalchemy.dialects.postgresql.asyncpg.Error) "
            "<class 'asyncpg.exceptions.RaiseError'>: ",
            f"no account for {_VALUE}",
        ),
        ("(psycopg.errors.RaiseException) ", f"login {_VALUE} is taken\nat line 1"),
        ("(sqlite3.OperationalError) ", f"no such column: {_VALUE}"),
        ("psycopg.errors.NumericValueOutOfRange: ", f"{_VALUE} is out of range"),
        ("asyncpg.exceptions._base.DataError: ", f"{_VALUE} is out of range"),
        (f"sqlalchemy.exc.IntegrityError: {_ASYNCPG}", _UNIQUE),
        (_ASYNCPG, f"{_UNIQUE}\n[SQL: SELECT 1]"),
        (_PSYCOPG, f'null value in column "n" of relation "{_VALUE}"'),
    ],
)
def test_no_part_of_a_database_message_is_kept(prefix: str, message: str) -> None:
    assert privacy.hide_database_values(prefix + message) == f"{prefix}[REDACTED]"


_CHAINED = (
    f"{_PSYCOPG}could not serialize access\n[SQL: UPDATE t]\n"
    "During handling of the above exception, another exception occurred:\n"
    "asyncpg.exceptions.InvalidParameterValueError: "
    f'time zone "{_VALUE}" not recognized'
)


@pytest.mark.parametrize(
    "text",
    [
        _CHAINED,
        f"{_CHAINED}\n{_DETAIL}",
        repr(ValueError(f"{_PSYCOPG}refused\n[SQL: x]\nrole '{_VALUE}'")),
        # A quote right before the marker: the text after it is a value too.
        f'{_PSYCOPG}no role "\n[SQL: {_VALUE} "x"]',
    ],
    ids=["chained", "chained with detail", "representation", "quote at marker"],
)
def test_a_value_quoted_after_a_statement_is_removed(text: str) -> None:
    hidden = privacy.hide_database_values(text)

    assert _VALUE not in hidden
    assert hidden.endswith("[REDACTED]")


def test_the_class_stays_readable_and_nothing_follows_the_cut() -> None:
    hidden = privacy.hide_database_values(
        f"{_ASYNCPG}{_UNIQUE}\n{_DETAIL}\n[SQL: INSERT INTO users]"
    )
    assert hidden == f"{_ASYNCPG}[REDACTED]"


def test_a_whole_database_message_needs_no_marker() -> None:
    text = f'неверный синтаксис для типа integer: "{_VALUE}"'
    assert privacy.hide_database_values(text) == text
    assert _VALUE not in privacy.hide_database_values(text, from_database=True)


def _violation() -> IntegrityError:
    driver = asyncpg.exceptions.UniqueViolationError(f"{_UNIQUE} {_DETAIL}")
    driver.__dict__.update(constraint_name="uq_users_login", table_name="users")
    return IntegrityError("INSERT", {}, driver)


_FIELDS = "UniqueViolationError: SQLSTATE 23505, constraint uq_users_login, table users"


def _raised_from(cause: Exception) -> RuntimeError:
    try:
        raise RuntimeError("could not save") from cause
    except RuntimeError as error:
        return error


def _fail_to_save() -> NoReturn:
    raise RuntimeError("could not save")


def _raised_while_handling(first: Exception) -> RuntimeError:
    try:
        try:
            raise first
        except Exception:
            # Raised by a helper, so the context stays the implicit one.
            _fail_to_save()
    except RuntimeError as error:
        return error


def test_database_errors_are_described_by_their_fields() -> None:
    expected = (
        "UniqueViolationError: SQLSTATE 23505, constraint uq_users_login, table users"
    )
    assert privacy.database_error_text(_violation()) == expected
    assert privacy.safe_error_text(_violation()) == expected

    adapter = psycopg.errors.NotNullViolation(_DETAIL)
    assert privacy.database_error_text(adapter) == "NotNullViolation: SQLSTATE 23502"


@pytest.mark.parametrize(
    "error",
    [
        _raised_from(_violation()),
        _raised_while_handling(_violation()),
        ExceptionGroup("could not save", [_violation(), _violation()]),
        _raised_from(ExceptionGroup("tasks", [_violation()])),
    ],
    ids=["cause", "context", "group", "wrapped group"],
)
def test_a_wrapped_database_error_keeps_its_fields(error: Exception) -> None:
    described = privacy.safe_error_text(error)

    assert described.startswith(f"{_FIELDS} | could not save")
    assert described.count("23505") == 1
    assert privacy.hide_database_values(described) == described
    assert _VALUE not in described
    hint = {"exc_info": (type(error), error, None)}
    hidden = privacy.hide_database_values_in_event({}, hint)
    assert hidden["extra"]["database_error"] == _FIELDS


def test_an_error_chain_that_loops_is_read_once() -> None:
    first, second = RuntimeError("a"), _violation()
    first.__cause__, second.__context__ = second, first

    assert privacy.database_error_texts(first) == [_FIELDS]


class ConnectionTimeout(Exception):
    pass


class ConnectionDoesNotExistError(Exception):
    pass


class OperationalError_(Exception):
    pass


OperationalError_.__name__ = "OperationalError"
_HOST = f'connection to server at "{_VALUE}.example" failed for user "{_VALUE}"'


@pytest.mark.parametrize(
    ("cause", "kind"),
    [
        (ssl.SSLError(1, _HOST), "TLS failure"),
        (socket.gaierror(-2, _HOST), "host name not resolved"),
        (ConnectionRefusedError(errno.ECONNREFUSED, _HOST), "connection refused"),
        (ConnectionResetError(errno.ECONNRESET, _HOST), "connection closed"),
        (ConnectionDoesNotExistError(_HOST), "connection closed"),
        (TimeoutError(_HOST), "timeout"),
        (ConnectionTimeout(_HOST), "timeout"),
        (
            OSError(errno.ENETUNREACH, _HOST),
            f"system error {errno.errorcode[errno.ENETUNREACH]}",
        ),
        (OperationalError_(_HOST), "connection or server failure"),
        (asyncpg.InterfaceError(_HOST), "driver interface failure"),
        (Exception(_HOST), None),
    ],
)
def test_a_failure_without_sqlstate_is_named_by_its_class_and_errno(
    cause: Exception, kind: str | None
) -> None:
    # The dialect's adapter error has the driver's error as its cause.
    adapter = Exception(_HOST)
    adapter.__cause__ = cause
    error = OperationalError("SELECT 1", {}, adapter)

    name = type(cause).__name__
    expected = name if kind is None else f"{name}: {kind}"
    assert privacy.database_error_text(error) == expected


def test_the_kind_is_found_below_the_driver_error() -> None:
    driver = OperationalError_(_HOST)
    driver.__context__ = ConnectionRefusedError(errno.ECONNREFUSED, _HOST)
    driver.__context__.__context__ = driver

    error = OperationalError("SELECT 1", {}, driver)

    # The driver error has no cause, so its own class names the error.
    assert privacy.database_error_text(error) == (
        "OperationalError: connection refused"
    )


@pytest.mark.parametrize(
    ("error", "name"),
    [
        (
            OperationalError(
                "SELECT 1", {}, sqlite3.OperationalError(f"DETAIL:  {_VALUE}")
            ),
            "OperationalError: connection or server failure",
        ),
        (
            sqlite3.OperationalError(f'near "{_VALUE}": syntax error'),
            "OperationalError: connection or server failure",
        ),
        (
            asyncpg.InterfaceError(f"invalid input for query argument $1: {_VALUE}"),
            "InterfaceError: driver interface failure",
        ),
    ],
)
def test_an_error_without_sqlstate_is_described_by_its_class(
    error: Exception, name: str
) -> None:
    assert privacy.database_error_text(error) == name


def test_a_schema_name_stands_without_an_sqlstate() -> None:
    driver = Exception(_VALUE)
    driver.__dict__.update(table_name="users")

    error = IntegrityError("INSERT", {}, driver)

    assert privacy.database_error_text(error) == "Exception: table users"


def test_other_errors_keep_their_message() -> None:
    error = ValueError('task "demo" failed')
    assert privacy.database_error_text(error) is None
    assert privacy.safe_error_text(error) == 'task "demo" failed'


def test_log_exception_of_a_database_error_holds_fields_only() -> None:
    attributes = app_logging._safe_exception_attributes(_violation())
    assert attributes["exception.message"].endswith(
        "SQLSTATE 23505, constraint uq_users_login, table users"
    )
    assert _VALUE not in attributes["exception.stacktrace"]


def test_sentry_event_is_cleaned_when_the_hint_names_no_error() -> None:
    # What capture_exception() builds outside an ``except`` block. A processor
    # that raises is skipped by Sentry, and the event would leave uncleaned.
    hint = event_hint_with_exc_info()
    assert hint == {"exc_info": None}

    hidden = privacy.hide_database_values_in_event({"message": _DETAIL}, hint)

    assert hidden == {"message": "DETAIL:  [REDACTED]"}


def test_sentry_event_that_cannot_be_cleaned_is_dropped(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class _Unreadable(dict):
        def items(self) -> NoReturn:
            raise RuntimeError(_DETAIL)

    with caplog.at_level(logging.WARNING, logger=privacy.__name__):
        hidden = privacy.hide_database_values_in_event(_Unreadable(), {})

    # None drops the event; raising would make Sentry send it as it came in.
    assert hidden is None
    assert [record.getMessage() for record in caplog.records] == [
        "sentry event dropped: it could not be cleaned (RuntimeError)"
    ]
    assert _VALUE not in caplog.text


def test_sentry_event_cuts_the_whole_message_of_a_driver_exception() -> None:
    message = f'неверный синтаксис для типа integer: "{_VALUE}"'
    event = {
        "exception": {
            "values": [
                {"module": "psycopg.errors", "value": message},
                {"module": "app.core", "value": 'task "demo"'},
                {"module": "psycopg.errors", "value": None},
            ]
        }
    }
    hidden = privacy.hide_database_values_in_event(event, {})
    values = [item["value"] for item in hidden["exception"]["values"]]
    assert _VALUE not in values[0]
    assert values[1:] == ['task "demo"', None]


def test_exported_spans_hold_no_database_values() -> None:
    exported = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(exported)
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = provider.get_tracer(__name__)
    bare = f'неверный синтаксис для типа integer: "{_VALUE}"'

    # The SQLAlchemy instrumentation: the status is the driver's bare message.
    with tracer.start_as_current_span("select") as span:
        span.set_attribute("db.system", "postgresql")
        span.set_attribute("db.statement", "SELECT $1")
        span.set_attribute("db.lines", [_DETAIL, "kept"])
        span.set_attribute("db.rows", 2)
        span.set_status(Status(StatusCode.ERROR, bare))
    # start_as_current_span records the exception as an event.
    with pytest.raises(psycopg.errors.InvalidTextRepresentation):
        with tracer.start_as_current_span("dispatch"):
            raise psycopg.errors.InvalidTextRepresentation(bare)
    with tracer.start_as_current_span("plain") as span:
        span.add_event("note")
        span.set_status(Status(StatusCode.ERROR, 'task "demo"'))
    with tracer.start_as_current_span("fine"):
        pass

    select, dispatch, plain, fine = exported.get_finished_spans()
    for item in (select, dispatch):
        assert _VALUE not in item.to_json()
        assert "[REDACTED]" in (item.status.description or "")
    assert select.attributes is not None
    assert select.attributes["db.statement"] == "SELECT $1"
    assert select.attributes["db.lines"] == ("DETAIL:  [REDACTED]", "kept")
    assert select.attributes["db.rows"] == 2
    (event,) = dispatch.events
    assert event.attributes is not None
    assert event.attributes["exception.type"] == (
        "psycopg.errors.InvalidTextRepresentation"
    )
    assert plain.status.description == 'task "demo"'
    assert [item.name for item in plain.events] == ["note"]
    assert fine.status.description is None
    assert exporter.force_flush() is True
    exporter.shutdown()


@pytest.mark.parametrize("attribute", ["db.system", "db.system.name"])
@pytest.mark.parametrize(
    ("system", "kept"),
    [("redis", True), ("postgresql", False), ("sqlite", False)],
)
def test_only_a_relational_database_span_status_is_a_database_message(
    attribute: str, system: str, kept: bool
) -> None:
    exported = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(ScrubbingSpanExporter(exported)))
    message = "Error connecting to 'redis:6379'. Connection refused."

    with provider.get_tracer(__name__).start_as_current_span("call") as span:
        span.set_attribute(attribute, system)
        span.set_status(Status(StatusCode.ERROR, message))

    (finished,) = exported.get_finished_spans()
    expected = message if kept else "[REDACTED]"
    assert finished.status.description == expected


_SERVER_LOGGERS = ("uvicorn", "uvicorn.error", "uvicorn.access", "gunicorn.error")


@pytest.fixture
def server_logging(monkeypatch: pytest.MonkeyPatch) -> Iterator[io.StringIO]:
    """Give the server loggers and the configuration a private, empty state."""
    stream = io.StringIO()
    monkeypatch.setattr(app_logging, "_configured", False)
    monkeypatch.setattr(app_logging.structlog, "configure", MagicMock())
    loggers = [logging.getLogger(name) for name in (None, *_SERVER_LOGGERS)]
    saved = [
        (item.handlers[:], item.filters[:], item.propagate, item.level)
        for item in loggers
    ]
    formatters = [(h, h.formatter) for h in loggers[0].handlers]
    for item in loggers:
        item.handlers, item.filters, item.propagate = [], [], True
    loggers[0].handlers = [logging.StreamHandler(stream)]
    try:
        yield stream
    finally:
        for item, (handlers, filters, propagate, level) in zip(
            loggers, saved, strict=True
        ):
            item.handlers, item.filters, item.propagate = handlers, filters, propagate
            item.setLevel(level)
        for handler, formatter in formatters:
            handler.setFormatter(formatter)


@pytest.mark.parametrize("uvicorn_configured", ["before", "after"])
def test_server_loggers_write_each_line_once_and_redacted(
    server_logging: io.StringIO, uvicorn_configured: str
) -> None:
    config = copy.deepcopy(LOGGING_CONFIG)
    for handler in config["handlers"].values():
        handler["stream"] = server_logging
    if uvicorn_configured == "before":
        logging.config.dictConfig(config)
        app_logging.configure_logging()
    else:
        app_logging.configure_logging()
        logging.config.dictConfig(config)
    # gunicorn's own handler, which its worker shares with uvicorn.error.
    gunicorn = logging.getLogger("gunicorn.error")
    gunicorn.addHandler(logging.StreamHandler(server_logging))
    gunicorn.addHandler(logging.NullHandler())
    gunicorn.propagate = False

    try:
        raise _violation()
    except IntegrityError:
        logging.getLogger("uvicorn.error").error("unhandled", exc_info=True)
    logging.getLogger("uvicorn.access").info(
        '%s - "%s %s HTTP/%s" %d', "127.0.0.1:1", "GET", "/x", "1.1", 200
    )
    logging.getLogger("uvicorn").warning("uvicorn %s", _DETAIL)
    gunicorn.error("gunicorn %s", _DETAIL)

    lines = [json.loads(line) for line in server_logging.getvalue().splitlines()]
    assert [line["message"] for line in lines] == [
        "unhandled",
        '127.0.0.1:1 - "GET /x HTTP/1.1" 200',
        "uvicorn DETAIL:  [REDACTED]",
        "gunicorn DETAIL:  [REDACTED]",
    ]
    assert _VALUE not in server_logging.getvalue()
    assert privacy.hide_database_values_in_event in global_event_processors


def test_server_record_leaves_other_root_handlers_as_they_are(
    server_logging: io.StringIO,
) -> None:
    app_logging.configure_logging()
    written = io.StringIO()
    other = logging.StreamHandler(written)
    other.setFormatter(logging.Formatter("own format: %(message)s"))
    logging.getLogger().addHandler(other)

    logging.getLogger("uvicorn.error").warning("stopping")

    assert written.getvalue() == "own format: stopping\n"
    assert json.loads(server_logging.getvalue())["message"] == "stopping"


def test_in_memory_event_queue_stores_the_description() -> None:
    queue = EventDeadLetterQueue()
    event = SimpleNamespace(event_type="news.created")
    asyncio.run(queue.add(event, _violation()))
    (stored,) = list(queue._queue)
    assert stored.error.startswith("UniqueViolationError: SQLSTATE 23505")


async def test_dead_letter_row_stores_no_database_value() -> None:
    session = AsyncMock()
    session.add = MagicMock()
    session.execute.return_value = MagicMock(
        scalar_one_or_none=MagicMock(return_value=None)
    )
    job = await DeadLetterQueue(session).add_failed_job(
        "sync_record", {"record_id": 1}, f"{_ASYNCPG}{_UNIQUE}\n{_DETAIL}"
    )
    assert job is not None
    assert job.error_message is not None
    assert _VALUE not in job.error_message
    assert "UniqueViolationError" in job.error_message


async def test_dead_letter_replay_stores_the_description() -> None:
    session = AsyncMock()
    queue = DeadLetterQueue(session)
    job = SimpleNamespace(
        id=7,
        job_type="sync_record",
        job_hash="hash-value",
        payload="{}",
        retry_count=0,
        max_retries=3,
    )
    queue.get_jobs_ready_for_retry = AsyncMock(side_effect=[[job], []])

    async def handler(*_args: object) -> None:
        raise _violation()

    assert await queue.auto_replay_jobs(handler=handler, rate_limit_delay=0) == (0, 1)
    assert job.error_message.startswith("UniqueViolationError: SQLSTATE 23505")


async def test_task_worker_hands_the_description_to_the_dead_letter_path() -> None:
    broker = NatsTaskBroker()
    message = AsyncMock()
    message.data = json.dumps(
        {"id": "1", "name": "privacy.failure", "args": [], "kwargs": {}}
    ).encode()
    subscription = AsyncMock()
    subscription.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js = AsyncMock()
    broker._js.pull_subscribe.return_value = subscription
    broker._retry_or_dead_letter = AsyncMock()

    @broker.task(name="privacy.failure")
    async def failing_handler() -> None:
        raise _violation()

    with pytest.raises(asyncio.CancelledError):
        await broker.run_worker()

    assert broker._retry_or_dead_letter.await_args.args[2].startswith(
        "UniqueViolationError: SQLSTATE 23505"
    )


@pytest.mark.parametrize(
    ("error", "kept"),
    [
        (_violation(), "UniqueViolationError: SQLSTATE 23505"),
        (RuntimeError(f"{_ASYNCPG}{_UNIQUE}\n{_DETAIL}"), "UniqueViolationError"),
        (_raised_from(_violation()), "constraint uq_users_login"),
    ],
)
async def test_outbox_row_stores_no_database_value(
    db_session, monkeypatch: pytest.MonkeyPatch, error: Exception, kept: str
) -> None:
    worker = OutboxWorker()
    event_id = uuid.uuid4()
    db_session.add(
        StoredEvent(
            id=event_id,
            event_type="fail_event",
            aggregate_type="test_agg",
            aggregate_id="1",
            payload={},
            error_count=0,
        )
    )
    await db_session.flush()

    async def fail(*_args: object) -> None:
        raise error

    monkeypatch.setattr(worker, "_dispatch_event", fail)

    @contextlib.asynccontextmanager
    async def outbox_session() -> AsyncIterator[AsyncSession]:
        yield db_session

    # The worker and the check below both read the test's transaction.
    monkeypatch.setattr("app.workers.outbox.async_session", outbox_session)
    assert await worker.process_batch() == 1

    row = await db_session.get(StoredEvent, event_id)
    assert row is not None
    assert row.last_error is not None
    assert kept in row.last_error
    assert _VALUE not in row.last_error


@pytest.mark.parametrize(
    ("error", "described"),
    [
        (
            _violation(),
            "UniqueViolationError: SQLSTATE 23505, constraint uq_users_login, "
            "table users",
        ),
        (ValueError("plain"), None),
        (None, None),
    ],
)
def test_sentry_event_names_the_fields_of_a_captured_database_error(
    error: Exception | None, described: str | None
) -> None:
    hint = {} if error is None else {"exc_info": (type(error), error, None)}

    hidden = privacy.hide_database_values_in_event({"level": "error"}, hint)

    assert hidden.get("extra", {}).get("database_error") == described


def test_a_line_written_while_an_error_is_handled_names_it(
    server_logging: io.StringIO,
) -> None:
    app_logging.configure_logging()

    try:
        raise _violation()
    except IntegrityError as error:
        logging.getLogger("uvicorn.error").warning("save failed: %s", str(error))

    line = json.loads(server_logging.getvalue())
    assert line["database_error"] == _FIELDS
    assert _VALUE not in server_logging.getvalue()


@pytest.mark.parametrize("error", [None, ValueError("plain")])
def test_a_line_without_a_database_error_gets_no_field(
    error: Exception | None,
) -> None:
    try:
        if error is not None:
            raise error
        event = privacy.add_database_error(None, "info", {})
    except ValueError:
        event = privacy.add_database_error(None, "info", {})

    assert event == {}


def test_the_exported_log_record_carries_the_field() -> None:
    def attributes(**extra: str) -> dict[str, Any]:
        record = logging.getLogger("privacy").makeRecord(
            "privacy", logging.ERROR, __file__, 1, "failed", (), None, extra=extra
        )
        return RedactingLoggingHandler._get_attributes(record)

    try:
        raise _violation()
    except IntegrityError:
        assert attributes()["database_error"] == _FIELDS
        assert attributes(database_error="own")["database_error"] == "own"
        kept = privacy.add_database_error(None, "", {"database_error": "own"})
        assert kept == {"database_error": "own"}
    assert "database_error" not in attributes()


def test_a_failed_connect_names_its_error_on_the_connect_span(
    tmp_path: pathlib.Path,
) -> None:
    exported = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(ScrubbingSpanExporter(exported)))
    engine = create_engine(f"sqlite:///{tmp_path / 'missing' / 'database.db'}")
    instrumentor = SQLAlchemyInstrumentor()
    instrumentor.instrument(tracer_provider=provider)
    try:
        with provider.get_tracer(__name__).start_as_current_span("request"):
            with pytest.raises(OperationalError), engine.connect():
                pass
    finally:
        instrumentor.uninstrument()
        engine.dispose()

    spans = {span.name: span for span in exported.get_finished_spans()}
    described = "OperationalError: connection or server failure"
    assert spans["connect"].status.description == described
    assert "db.error" not in (spans["request"].attributes or {})


@pytest.mark.parametrize(
    ("name", "system", "written"),
    [
        ("connect", "sqlite", True),
        ("connect", "redis", False),
        ("connect", None, False),
        ("request", "postgresql", False),
    ],
)
def test_without_a_statement_only_a_relational_connect_span_is_named(
    name: str, system: str | None, written: bool
) -> None:
    provider = TracerProvider()
    context = SimpleNamespace(
        sqlalchemy_exception=None,
        original_exception=_violation(),
        execution_context=None,
    )

    with provider.get_tracer(__name__).start_as_current_span(name) as span:
        if system is not None:
            span.set_attribute("db.system", system)
        span_privacy._name_database_error(context)

    assert (span.attributes or {}).get("db.error") == (_FIELDS if written else None)


def test_a_failed_statement_names_its_error_on_the_span() -> None:
    exported = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(ScrubbingSpanExporter(exported)))
    # A second exporter must not listen twice.
    ScrubbingSpanExporter(exported)
    engine = create_engine("sqlite://")
    instrumentor = SQLAlchemyInstrumentor()
    instrumentor.instrument(engine=engine, tracer_provider=provider)
    try:
        with pytest.raises(OperationalError), engine.connect() as connection:
            connection.execute(text(f"SELECT {_VALUE}"))
    finally:
        instrumentor.uninstrument()
        engine.dispose()

    (failed,) = [
        span
        for span in exported.get_finished_spans()
        if span.status.status_code is StatusCode.ERROR
    ]
    described = "OperationalError: connection or server failure"
    assert failed.status.description == described
    assert failed.attributes is not None
    assert failed.attributes["db.error"] == described


@pytest.mark.parametrize(
    ("execution_context", "written"),
    [(SimpleNamespace(), False), ("statement", True)],
)
def test_only_the_span_of_a_statement_is_named(
    execution_context: object, written: bool
) -> None:
    provider = TracerProvider()
    tracer = provider.get_tracer(__name__)
    statement = tracer.start_span("SELECT")
    if execution_context == "statement":
        execution_context = SimpleNamespace(_otel_span=statement)
    context = SimpleNamespace(
        sqlalchemy_exception=None,
        original_exception=_violation(),
        execution_context=execution_context,
    )

    with tracer.start_as_current_span("request") as request:
        span_privacy._name_database_error(context)

    assert "db.error" not in (request.attributes or {})
    assert (statement.attributes or {}).get("db.error") == (
        _FIELDS if written else None
    )


def test_another_error_of_a_statement_is_not_written_on_its_span() -> None:
    statement = TracerProvider().get_tracer(__name__).start_span("SELECT")
    context = SimpleNamespace(
        sqlalchemy_exception=None,
        original_exception=ValueError("plain"),
        execution_context=SimpleNamespace(_otel_span=statement),
    )

    span_privacy._name_database_error(context)

    assert "db.error" not in (statement.attributes or {})


def test_an_engine_without_instrumentation_names_no_span() -> None:
    exported = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(ScrubbingSpanExporter(exported)))
    engine = create_engine("sqlite://")

    with provider.get_tracer(__name__).start_as_current_span("request"):
        with pytest.raises(OperationalError), engine.connect() as connection:
            connection.execute(text(f"SELECT {_VALUE}"))
    engine.dispose()

    (request,) = exported.get_finished_spans()
    assert "db.error" not in (request.attributes or {})


@pytest.mark.parametrize(
    ("system", "description"),
    [("postgresql", _FIELDS), ("redis", "timed out")],
)
def test_the_field_is_the_description_of_a_database_span_only(
    system: str, description: str
) -> None:
    exported = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(ScrubbingSpanExporter(exported)))

    with provider.get_tracer(__name__).start_as_current_span("call") as span:
        span.set_attribute("db.system", system)
        span.set_attribute("db.error", _FIELDS)
        span.set_status(Status(StatusCode.ERROR, "timed out"))

    (finished,) = exported.get_finished_spans()
    assert finished.status.description == description


def test_pool_failures_name_the_database_error() -> None:
    error = _violation()
    pool = MagicMock()
    with patch.object(database.pool_health_logger, "warning") as warning:
        database._on_invalidate(None, None, error)
    with patch.object(database.pool_health_logger, "error") as failure:
        database._on_checkout_failed(error, pool)

    assert warning.call_args.kwargs["database_error"] == _FIELDS
    assert failure.call_args.kwargs["database_error"] == _FIELDS


@pytest.mark.parametrize(
    ("error", "extra"),
    [(_violation(), _FIELDS), (RuntimeError("plain"), None), (None, None)],
)
async def test_the_outbox_failure_line_names_the_database_error(
    error: Exception | None, extra: str | None
) -> None:
    row = SimpleNamespace(
        event_type="fail_event", error_count=1, id=uuid.uuid4(), last_error=None
    )
    with patch.object(outbox.logger, "error") as log:
        await OutboxWorker()._persist_event_outcome(
            AsyncMock(),
            row,
            outcome_kind="failed",
            elapsed=0.0,
            dispatch_exc=error,
            last_error="text",
        )

    assert log.call_args.kwargs["extra"].get("database_error") == extra


class _Unreadable(Exception):
    @property
    def sqlstate(self) -> str:
        raise KeyError(_VALUE)


_Unreadable.__module__ = "psycopg.errors"


def test_an_error_whose_attributes_raise_keeps_its_line_and_itself(
    server_logging: io.StringIO, monkeypatch: pytest.MonkeyPatch
) -> None:
    app_logging.configure_logging()
    original = _Unreadable(_VALUE)

    with pytest.raises(_Unreadable) as raised:
        try:
            raise original
        except _Unreadable:
            logging.getLogger("uvicorn.error").warning("save failed")
            context = SimpleNamespace(
                sqlalchemy_exception=None,
                original_exception=original,
                execution_context=None,
            )
            span_privacy._name_database_error(context)
            raise

    assert raised.value is original
    line = json.loads(server_logging.getvalue())
    assert line["message"] == "save failed"
    assert line["database_error"] == "_Unreadable: fields unreadable"
    assert privacy.safe_error_text(original) == "_Unreadable: fields unreadable"


def test_sentry_event_copy_handles_every_kind_of_value() -> None:
    error = RuntimeError(_DETAIL)
    harmless = object()
    cycle: list[object] = [_DETAIL]
    cycle.append(cycle)
    event = {"error": error, "other": harmless, "cycle": cycle}
    event["cut"] = AnnotatedValue(_DETAIL, {"len": 1})

    hidden = privacy.hide_database_values_in_event(event, {})

    assert _VALUE not in hidden["error"]
    assert hidden["other"] is harmless
    assert hidden["cycle"][0] == "DETAIL:  [REDACTED]"
    assert hidden["cycle"][1] is hidden["cycle"]
    assert hidden["cut"].value == "DETAIL:  [REDACTED]"
    assert hidden["cut"].metadata == {"len": 1}
    assert event["error"] is error


DATABASE_ERROR = 'value "person@example.com" rejected'


def test_database_error_event_of_a_span_is_cleaned() -> None:
    event = Event(
        "exception",
        {"exception.type": "psycopg.Error", "exception.message": DATABASE_ERROR},
        42,
    )

    result = span_privacy._clean_event(event)

    assert (result.name, result.timestamp) == ("exception", 42)
    assert "person@example.com" not in result.attributes["exception.message"]
    assert result.attributes["exception.type"] == "psycopg.Error"


def test_cleaned_span_keeps_everything_but_the_values() -> None:
    context = SpanContext(1, 2, is_remote=False)
    parent = SpanContext(1, 3, is_remote=False)
    resource = Resource.create({"service.name": "backend"})
    scope = InstrumentationScope("tests")
    span = ReadableSpan(
        name="query",
        context=context,
        parent=parent,
        resource=resource,
        attributes={"db.system": "postgresql"},
        events=[],
        kind=SpanKind.CLIENT,
        status=Status(StatusCode.ERROR, DATABASE_ERROR),
        start_time=10,
        end_time=20,
        instrumentation_scope=scope,
    )

    result = span_privacy._clean_span(span)

    assert (result.name, result.context, result.parent) == ("query", context, parent)
    assert (result.resource, result.instrumentation_scope) == (resource, scope)
    assert (result.kind, result.start_time, result.end_time) == (
        SpanKind.CLIENT,
        10,
        20,
    )
    assert dict(result.attributes) == {"db.system": "postgresql"}
    assert result.status.status_code is StatusCode.ERROR
    assert "person@example.com" not in result.status.description


def test_flush_waits_thirty_seconds_unless_told_otherwise() -> None:
    inner = MagicMock()
    exporter = span_privacy.ScrubbingSpanExporter(inner)

    assert exporter.force_flush() is inner.force_flush.return_value
    inner.force_flush.assert_called_once_with(30000)


_QUOTED = f'{_PSYCOPG}no role "{_VALUE}"'
_SQL = "\n[SQL: SELECT 1]"


@pytest.mark.parametrize(
    ("text", "hidden"),
    [
        (f"{_QUOTED}{_SQL}", f"{_PSYCOPG}[REDACTED]"),
        (f"{_DETAIL}{_SQL}", "DETAIL:  [REDACTED]"),
        # A heading whose value is empty, with and without a statement.
        ("CONTEXT:  ", "CONTEXT:  [REDACTED]"),
        (f"DETAIL:  {_SQL}", "DETAIL:  [REDACTED]"),
    ],
)
def test_the_cut_removes_the_rest_of_the_text(text: str, hidden: str) -> None:
    assert privacy.hide_database_values(text) == hidden


# What a user can store to look like a part of the error text.
_LOOKALIKES = [
    "a\n[SQL: {secret}]",
    "a\n[SQL: SELECT 1]\n(Background on this error at: {secret})",
    "a) already exists.\n[SQL: {secret}",
    "a\nDETAIL:  {secret}",
    "a DETAIL:  Key (login)=({secret}",
    "a) Key ({secret}",
    "a\r\n{secret}",
    'a"\n[SQL: {secret}',
    "a'\n[SQL: '{secret}",
]
_SHAPES = [
    # A commit has no statement, so SQLAlchemy appends none.
    f"(psycopg.errors.UniqueViolation) {_UNIQUE}\nDETAIL:  Key (login)=({{value}})",
    f"(psycopg.errors.UniqueViolation) {_UNIQUE}\nDETAIL:  Key (login)=({{value}})"
    f"{_SQL}\n(Background on this error at: https://sqlalche.me/e/20/gkpj)",
    f'{_PSYCOPG}invalid input syntax for type integer: "{{value}}"{_SQL}',
    f'{_PSYCOPG}no role "{{value}}"',
]


@pytest.mark.parametrize("lookalike", _LOOKALIKES)
@pytest.mark.parametrize("shape", _SHAPES)
def test_a_value_that_looks_like_the_error_text_is_removed(
    shape: str, lookalike: str
) -> None:
    text = shape.format(value=lookalike.format(secret=_VALUE))

    for written in (text, repr(ValueError(text))):
        assert _VALUE not in privacy.hide_database_values(written)
    assert _VALUE not in privacy.hide_database_values(text, from_database=True)


def test_a_heading_after_a_statement_marker_is_not_left_as_it_is() -> None:
    text = f"note\n[SQL: x\nDETAIL:  Key (login)=({_VALUE})"

    assert privacy.hide_database_values(text) == "note\n[SQL: x\nDETAIL:  [REDACTED]"


@pytest.mark.parametrize(
    ("text", "hidden"),
    [
        (f'"{_VALUE}" is not valid', "[REDACTED]"),
        (f"no account for {_VALUE}", "[REDACTED]"),
        ("", ""),
    ],
)
def test_nothing_of_a_whole_database_message_is_kept(text: str, hidden: str) -> None:
    assert privacy.hide_database_values(text, from_database=True) == hidden


def _driver_error(sqlstate: str, **names: object) -> IntegrityError:
    driver = Exception(_DETAIL)
    driver.__dict__.update(sqlstate=sqlstate, diag=SimpleNamespace(**names))
    return IntegrityError("INSERT", {}, driver)


def test_the_schema_names_are_read_from_the_diagnostics() -> None:
    error = _driver_error(
        "23502",
        constraint_name="ck_users_login",
        table_name="users",
        column_name="login",
    )

    assert privacy.database_error_text(error) == (
        "Exception: SQLSTATE 23502, constraint ck_users_login, table users, "
        "column login"
    )


@pytest.mark.parametrize("unusable", ["", 7, None])
def test_only_a_filled_text_counts_as_a_schema_name(unusable: object) -> None:
    error = _driver_error("23505", table_name="users")
    error.orig.__dict__.update(table_name=unusable)

    assert privacy.database_error_text(error) == (
        "Exception: SQLSTATE 23505, table users"
    )


def test_sentry_event_copy_follows_wrapped_and_recursive_values() -> None:
    mapping: dict[str, object] = {"detail": _DETAIL}
    mapping["self"] = mapping
    event = {
        "wrapped": AnnotatedValue([_DETAIL], {"len": 1}),
        "first": mapping,
        "second": mapping,
    }

    hidden = privacy.hide_database_values_in_event(event, {})

    assert hidden["wrapped"].value == ["DETAIL:  [REDACTED]"]
    assert hidden["first"]["detail"] == "DETAIL:  [REDACTED]"
    assert hidden["first"]["self"] is hidden["first"]
    assert hidden["second"] is hidden["first"]
    assert mapping["detail"] == _DETAIL


def test_sentry_event_copy_keeps_plain_values_and_cleans_a_quoting_one() -> None:
    class _Status(int):
        def __repr__(self) -> str:
            return _DETAIL

    moment = datetime(2026, 1, 2, 3, 4, tzinfo=UTC)
    plain = {"none": None, "flag": True, "count": 7, "ratio": 0.5, "at": moment}
    event = {**plain, "status": _Status(1)}

    hidden = privacy.hide_database_values_in_event(event, {})

    assert {name: hidden[name] for name in plain} == plain
    assert hidden["at"] is moment
    assert hidden["status"] == "DETAIL:  [REDACTED]"
