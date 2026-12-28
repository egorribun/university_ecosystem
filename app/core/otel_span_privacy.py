"""Keep database values out of the spans that leave the process.

The SQLAlchemy instrumentation puts the driver's message into the status of a
span, and ``start_as_current_span`` records an exception as an event with its
message and traceback. The exporter sends a scrubbed copy of each span.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from opentelemetry import trace
from opentelemetry.sdk.trace import Event, ReadableSpan
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult
from opentelemetry.trace import Status
from sqlalchemy import event as sqlalchemy_event
from sqlalchemy.engine import Engine, ExceptionContext

from app.core.database_error_privacy import (
    database_error_text,
    hide_database_values,
    is_database_type,
)

# The span attribute with the value-free fields of a database error.
_ERROR_ATTRIBUTE = "db.error"

_DATABASE_SPAN_ATTRIBUTES = ("db.system", "db.system.name")
# What the SQLAlchemy instrumentation puts there for our drivers. Other spans with
# the attribute, Redis for one, keep their status for diagnosis.
_RELATIONAL_SYSTEMS = ("postgresql", "sqlite")


def _is_relational(attributes: Mapping[str, Any]) -> bool:
    return any(
        attributes.get(name) in _RELATIONAL_SYSTEMS
        for name in _DATABASE_SPAN_ATTRIBUTES
    )


def _current_connect_span() -> Any:
    """The instrumentation's span of a connect, if that is what runs now."""
    span: Any = trace.get_current_span()
    if getattr(span, "name", None) == "connect" and _is_relational(
        getattr(span, "attributes", None) or {}
    ):
        return span
    return None


def _name_database_error(context: ExceptionContext) -> None:
    """Put the fields of a database error on its span, while the error is here.

    An exported span holds only text, and no field is read out of a message. The
    instrumentation keeps the span of a statement on the execution context and
    ends it in its own listener, which runs after this one of the Engine class.
    A failed connect has no execution context: its span is the current one then.
    Any other span, the request's for one, is left alone.
    """
    error = context.sqlalchemy_exception or context.original_exception
    described = database_error_text(error)
    if described is None:
        return
    if context.execution_context is None:
        span = _current_connect_span()
    else:
        span = getattr(context.execution_context, "_otel_span", None)
    if span is not None:
        span.set_attribute(_ERROR_ATTRIBUTE, described)


def _clean(value: Any) -> Any:
    if isinstance(value, str):
        return hide_database_values(value)
    if isinstance(value, list | tuple):
        return tuple(_clean(item) for item in value)
    return value


def _clean_attributes(attributes: Mapping[str, Any]) -> dict[str, Any]:
    return {name: _clean(value) for name, value in attributes.items()}


def _clean_event(event: Event) -> Event:
    attributes = event.attributes or {}
    cleaned = _clean_attributes(attributes)
    message = attributes.get("exception.message")
    if isinstance(message, str) and is_database_type(
        str(attributes.get("exception.type"))
    ):
        cleaned["exception.message"] = hide_database_values(message, from_database=True)
    return Event(event.name, cleaned, event.timestamp)


def _clean_span(span: ReadableSpan) -> ReadableSpan:
    attributes = span.attributes or {}
    status = span.status
    description = status.description
    if description is not None:
        relational = _is_relational(attributes)
        from_database = relational or any(
            is_database_type(str((event.attributes or {}).get("exception.type")))
            for event in span.events
        )
        named = attributes.get(_ERROR_ATTRIBUTE) if relational else None
        status = Status(
            status.status_code,
            str(named)
            if named
            else hide_database_values(description, from_database=from_database),
        )
    return ReadableSpan(
        name=span.name,
        context=span.context,
        parent=span.parent,
        resource=span.resource,
        attributes=_clean_attributes(attributes),
        events=[_clean_event(event) for event in span.events],
        links=span.links,
        kind=span.kind,
        status=status,
        start_time=span.start_time,
        end_time=span.end_time,
        instrumentation_scope=span.instrumentation_scope,
    )


class ScrubbingSpanExporter(SpanExporter):
    """Pass spans on to another exporter without their database values."""

    def __init__(self, exporter: SpanExporter) -> None:
        self._exporter = exporter
        if not sqlalchemy_event.contains(Engine, "handle_error", _name_database_error):
            sqlalchemy_event.listen(Engine, "handle_error", _name_database_error)

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        return self._exporter.export([_clean_span(span) for span in spans])

    def shutdown(self) -> None:
        self._exporter.shutdown()

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return self._exporter.force_flush(timeout_millis)
