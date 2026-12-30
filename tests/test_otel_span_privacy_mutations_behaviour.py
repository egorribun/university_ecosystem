"""Behavioral mutation tests for OpenTelemetry span privacy scrubbing."""

from __future__ import annotations

import sqlite3
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import asyncpg
import pytest
from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from sqlalchemy import create_engine, text
from sqlalchemy import event as sqlalchemy_event
from sqlalchemy.engine import Engine
from sqlalchemy.exc import IntegrityError, OperationalError

import app.core.otel_span_privacy as span_privacy
from app.core.otel_span_privacy import ScrubbingSpanExporter

_VALUE = "ivanov"
_DETAIL = f"DETAIL:  Key (login)=({_VALUE}) already exists."
_UNIQUE = 'duplicate key value violates unique constraint "uq_users_login"'
_FIELDS = "UniqueViolationError: SQLSTATE 23505, constraint uq_users_login, table users"


def _violation() -> IntegrityError:
    driver = asyncpg.exceptions.UniqueViolationError(f"{_UNIQUE} {_DETAIL}")
    driver.__dict__.update(constraint_name="uq_users_login", table_name="users")
    return IntegrityError("INSERT", {}, driver)


@pytest.mark.parametrize(
    "original_error",
    [ValueError("plain"), sqlite3.OperationalError("boom")],
    ids=["plain-value-error", "sqlite-operational-error"],
)
def test_name_database_error_prefers_sqlalchemy_exception_over_original(
    original_error: Exception,
) -> None:
    statement = TracerProvider().get_tracer(__name__).start_span("SELECT")
    context = SimpleNamespace(
        sqlalchemy_exception=_violation(),
        original_exception=original_error,
        execution_context=SimpleNamespace(_otel_span=statement),
    )

    span_privacy._name_database_error(context)

    assert statement.attributes is not None
    assert statement.attributes["db.error"] == _FIELDS


def test_connect_span_recognizes_db_system_name_and_ignores_missing_attributes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = TracerProvider()
    context = SimpleNamespace(
        sqlalchemy_exception=None,
        original_exception=_violation(),
        execution_context=None,
    )

    with provider.get_tracer(__name__).start_as_current_span("connect") as span:
        span.set_attribute("db.system.name", "postgresql")
        span_privacy._name_database_error(context)

    assert span.attributes is not None
    assert "db.system" not in span.attributes
    assert span.attributes["db.error"] == _FIELDS

    missing_attrs_span = SimpleNamespace(
        name="connect", attributes=None, set_attribute=MagicMock()
    )
    monkeypatch.setattr(
        span_privacy.trace, "get_current_span", lambda: missing_attrs_span
    )

    span_privacy._name_database_error(context)

    missing_attrs_span.set_attribute.assert_not_called()

    no_attrs_span = SimpleNamespace(name="connect", set_attribute=MagicMock())
    monkeypatch.setattr(span_privacy.trace, "get_current_span", lambda: no_attrs_span)

    span_privacy._name_database_error(context)

    no_attrs_span.set_attribute.assert_not_called()


def test_second_scrubbing_exporter_does_not_register_duplicate_engine_listener(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if sqlalchemy_event.contains(
        Engine, "handle_error", span_privacy._name_database_error
    ):
        sqlalchemy_event.remove(
            Engine, "handle_error", span_privacy._name_database_error
        )

    exported = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(ScrubbingSpanExporter(exported)))
    ScrubbingSpanExporter(InMemorySpanExporter())

    probe = provider.get_tracer(__name__).start_span("probe")
    span_cls = type(probe)
    probe.end()
    original_set_attribute = span_cls.set_attribute
    db_error_calls: list[tuple[str, object]] = []

    def _record_set_attribute(self: Any, key: str, value: object) -> None:
        if key == "db.error":
            db_error_calls.append((key, value))
        original_set_attribute(self, key, value)

    monkeypatch.setattr(span_cls, "set_attribute", _record_set_attribute)

    engine = create_engine("sqlite://")
    instrumentor = SQLAlchemyInstrumentor()
    instrumentor.instrument(engine=engine, tracer_provider=provider)
    try:
        with pytest.raises(OperationalError), engine.connect() as connection:
            connection.execute(text(f"SELECT {_VALUE}"))
    finally:
        instrumentor.uninstrument()
        engine.dispose()

    assert db_error_calls == [
        ("db.error", "OperationalError: connection or server failure")
    ]
