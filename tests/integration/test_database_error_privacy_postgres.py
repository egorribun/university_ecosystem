"""Real PostgreSQL errors keep stored values out of the text, logs and Sentry."""

from __future__ import annotations

import io
import json
import logging
import re
import signal
from collections.abc import AsyncIterator, Iterator
from typing import Any
from uuid import uuid4

import pytest
import sentry_sdk
import structlog
from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from opentelemetry.trace import StatusCode
from sentry_sdk._types import AnnotatedValue
from sentry_sdk.transport import Transport
from sqlalchemy import text
from sqlalchemy.engine import URL
from sqlalchemy.exc import DBAPIError

from app.core import database, database_error_privacy, observability
from app.core import logging as app_logging
from app.core.config import settings
from app.core.otel_span_privacy import ScrubbingSpanExporter
from app.services import webpush
from tests.fixtures import owned_baseline_postgres as owned

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

pytestmark = [
    pytest.mark.integration,
    # One worker, so the module starts one owned PostgreSQL container.
    pytest.mark.xdist_group("database_error_privacy_postgres"),
    pytest.mark.timeout(
        300, method="signal" if hasattr(signal, "SIGALRM") else "thread"
    ),
]

_VALUE = "someone@example.test"
_DIGEST = "stored-digest-value"
# Each statement fails in PostgreSQL or asyncpg with the values in its message.
_FAILURES = {
    "unique": "INSERT INTO {table} VALUES (:value, 1), (:value, 1)",
    "check": "INSERT INTO {table} VALUES (:value, -1)",
    "not_null": "INSERT INTO {table} VALUES (:value, NULL)",
    "conversion": "SELECT CAST(CAST(:value AS text) AS integer)",
}


@pytest.fixture
def server_url(request: pytest.FixtureRequest) -> URL:
    return request.getfixturevalue("owned_baseline_server").url


@pytest.fixture
async def engines(server_url: URL) -> AsyncIterator[list[Any]]:
    url = server_url.set(drivername="postgresql+asyncpg", query={}).render_as_string(
        hide_password=False
    )
    current = settings.model_copy(
        update={"database_url": url, "database_read_replica_url": url}
    )
    engine, _, replica = database.create_session_factory(current)
    assert replica is not None
    try:
        yield [engine, replica]
    finally:
        await engine.dispose()
        await replica.dispose()


async def _failure(engine: Any, name: str, value: str = _VALUE) -> DBAPIError:
    table = f"privacy_{uuid4().hex}"
    with pytest.raises(DBAPIError) as raised:
        async with engine.begin() as connection:
            await connection.execute(
                text(
                    f"CREATE TEMPORARY TABLE {table} "
                    "(value text UNIQUE, n integer NOT NULL CHECK (n > 0))"
                )
            )
            await connection.execute(
                text(_FAILURES[name].format(table=table)), {"value": value}
            )
    return raised.value


def _log_line(error: BaseException) -> str:
    """One record through the application's redaction chain, as JSON."""
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(
        app_logging._RedactingProcessorFormatter(
            processor=structlog.processors.JSONRenderer(),
            foreign_pre_chain=[
                app_logging._redact_pii,
                structlog.processors.EventRenamer("message"),
                app_logging._format_safe_exc_info,
            ],
            use_get_message=False,
            pass_foreign_args=True,
        )
    )
    logger = logging.getLogger(f"privacy.{uuid4().hex}")
    logger.propagate = False
    logger.addHandler(handler)
    try:
        logger.error(str(error), exc_info=error)
    finally:
        logger.removeHandler(handler)
    return stream.getvalue()


@pytest.mark.parametrize("name", list(_FAILURES))
async def test_engines_hide_parameters_and_logs_hide_the_database_message(
    engines: list[Any], name: str
) -> None:
    for engine in engines:
        error = await _failure(engine, name, _DIGEST)
        message = str(error)
        assert "[SQL parameters hidden due to hide_parameters=True]" in message
        # The database message itself still has the value for the code.
        assert _DIGEST in str(error.orig)

        line = _log_line(error)
        assert _DIGEST not in line
        assert "[REDACTED]" in line
        # The class of the error stays; nothing of its message follows.
        logged = json.loads(line)["message"]
        assert logged.startswith(message.split(")", 1)[0])
        assert "[SQL: " not in logged


async def test_constraint_name_stays_readable(engines: list[Any]) -> None:
    line = _log_line(await _failure(engines[0], "unique"))
    # The name comes from the field of the error, never from its message.
    assert ", constraint privacy_" in line
    assert "violates unique constraint" not in line
    assert "Key (value)" not in line


def test_web_push_engine_hides_parameters(
    server_url: URL, monkeypatch: pytest.MonkeyPatch
) -> None:
    url = server_url.set(drivername="postgresql+psycopg", query={})
    monkeypatch.setattr(webpush, "_get_sync_url", lambda: url.render_as_string(False))
    monkeypatch.setattr(webpush, "_Session", None)
    monkeypatch.setattr(webpush, "_sync_engine", None)
    session_factory = webpush._ensure_sync_sessionmaker()
    try:
        with session_factory() as session, pytest.raises(DBAPIError) as raised:
            session.execute(text("SELECT CAST(:value AS integer)"), {"value": _DIGEST})
    finally:
        webpush.cleanup()
    assert "hide_parameters=True" in str(raised.value)
    assert _DIGEST not in _log_line(raised.value)
    # psycopg's own message, without the class that SQLAlchemy puts before it.
    assert _DIGEST not in database_error_privacy.safe_error_text(raised.value)
    assert _DIGEST not in str(
        database_error_privacy.database_error_text(raised.value.orig)
    )


@pytest.mark.parametrize(
    ("name", "fields"),
    [
        ("unique", "SQLSTATE 23505, constraint {table}_value_key, table {table}"),
        ("check", "SQLSTATE 23514, constraint {table}_n_check, table {table}"),
        ("not_null", "SQLSTATE 23502, table {table}, column n"),
        ("conversion", "SQLSTATE 22P02"),
    ],
)
async def test_a_stored_description_names_the_schema_only(
    engines: list[Any], name: str, fields: str
) -> None:
    error = await _failure(engines[0], name, _DIGEST)
    described = database_error_privacy.safe_error_text(error)
    table = re.search(r"privacy_[0-9a-f]{32}", str(error))
    # The failed statement of a conversion names no table.
    assert described.endswith(fields.format(table=table and table.group()))
    assert _DIGEST not in described


async def test_exported_sqlalchemy_spans_have_no_database_values(
    engines: list[Any],
) -> None:
    exported = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(ScrubbingSpanExporter(exported)))
    instrumentor = SQLAlchemyInstrumentor()
    instrumentor.instrument(engine=engines[0].sync_engine, tracer_provider=provider)
    try:
        for name in _FAILURES:
            await _failure(engines[0], name, _DIGEST)
    finally:
        instrumentor.uninstrument()

    failed = [
        span
        for span in exported.get_finished_spans()
        if span.status.status_code is StatusCode.ERROR
    ]
    assert len(failed) == len(_FAILURES)
    for span in failed:
        assert _DIGEST not in span.to_json()
        assert "SQLSTATE " in str(span.status.description)
    assert any(
        ", constraint privacy_" in str(span.status.description) for span in failed
    )


class _Captured(Transport):
    def __init__(self) -> None:
        super().__init__()
        self.events: list[dict[str, Any]] = []

    def capture_envelope(self, envelope: Any) -> None:
        event = envelope.get_event()
        if event is not None:
            self.events.append(event)


@pytest.fixture
def sentry_events(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[dict[str, Any]]]:
    """Run the application's Sentry setup with a transport that keeps events."""
    scope = sentry_sdk.get_global_scope()
    previous = scope.client
    transport = _Captured()
    start = sentry_sdk.init

    def init(**options: Any) -> None:
        options.update(transport=transport, integrations=[], default_integrations=False)
        start(**options)

    monkeypatch.setattr(observability, "sentry_init", init)
    monkeypatch.setattr(settings, "sentry_dsn", "https://public@sentry.invalid/1")
    # As the application does: logging first, then the Sentry client.
    observability._configure_logging()
    observability._configure_sentry(None)
    try:
        yield transport.events
    finally:
        scope.client.close()
        scope.set_client(previous)


async def test_sentry_event_has_no_database_values(
    engines: list[Any], sentry_events: list[dict[str, Any]]
) -> None:
    error = await _failure(engines[0], "unique", _DIGEST)
    cycle: list[Any] = [str(error), 1, None]
    cycle.append(cycle)
    extra = {"text": str(error), "error": error, "again": cycle, "other": object()}
    extra["cut"] = AnnotatedValue(str(error), {"len": 1})
    with sentry_sdk.new_scope() as scope:
        scope.set_extra("kept", extra)
        scope.add_breadcrumb(message=str(error), data={"error": error})
        sentry_sdk.capture_exception(error)

    (event,) = sentry_events
    # Frame locals hold the arguments themselves, whatever the error text says;
    # leaving them out of an event is a separate setting of the Sentry client.
    for value in event["exception"]["values"]:
        for frame in value["stacktrace"]["frames"]:
            frame.pop("vars", None)
    body = json.dumps(event, default=str)
    assert _DIGEST not in body
    assert "violates unique constraint" not in body
    assert ", constraint privacy_" in event["extra"]["database_error"]
    # The objects the application handed over are not changed.
    assert extra["error"] is error
    assert _DIGEST in extra["text"]
