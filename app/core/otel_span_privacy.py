"""Keep database values out of the spans that leave the process.

The SQLAlchemy instrumentation puts the driver's message into the status of a
span, and ``start_as_current_span`` records an exception as an event with its
message and traceback. The exporter sends a scrubbed copy of each span.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from opentelemetry.sdk.trace import Event, ReadableSpan
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult
from opentelemetry.trace import Status

from app.core.database_error_privacy import hide_database_values, is_database_type

_DATABASE_SPAN_ATTRIBUTES = ("db.system", "db.system.name")
# What the SQLAlchemy instrumentation puts there for our drivers. Other spans with
# the attribute, Redis for one, keep their status for diagnosis.
_RELATIONAL_SYSTEMS = ("postgresql", "sqlite")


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
        from_database = any(
            attributes.get(name) in _RELATIONAL_SYSTEMS
            for name in _DATABASE_SPAN_ATTRIBUTES
        ) or any(
            is_database_type(str((event.attributes or {}).get("exception.type")))
            for event in span.events
        )
        status = Status(
            status.status_code,
            hide_database_values(description, from_database=from_database),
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

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        return self._exporter.export([_clean_span(span) for span in spans])

    def shutdown(self) -> None:
        self._exporter.shutdown()

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return self._exporter.force_flush(timeout_millis)
