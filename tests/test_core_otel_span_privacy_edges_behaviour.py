"""Behaviour checks for scrubbing exported OpenTelemetry spans."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import pytest
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import Event, ReadableSpan
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from opentelemetry.sdk.util.instrumentation import InstrumentationScope
from opentelemetry.trace import Link, SpanContext, SpanKind, Status, StatusCode

from app.core.otel_span_privacy import ScrubbingSpanExporter


class _RecordingExporter(SpanExporter):
    """In-test exporter that records calls and returns configured results."""

    def __init__(
        self,
        *,
        result: SpanExportResult = SpanExportResult.SUCCESS,
        flush_result: bool = True,
    ) -> None:
        self.exported: list[ReadableSpan] = []
        self.result = result
        self.flush_result = flush_result
        self.flush_timeouts: list[int] = []
        self.shutdown_calls = 0

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        self.exported.extend(spans)
        return self.result

    def shutdown(self) -> None:
        self.shutdown_calls += 1

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        self.flush_timeouts.append(timeout_millis)
        return self.flush_result


def _make_span(
    *,
    name: str = "operation",
    attributes: dict[str, Any] | None = None,
    events: Sequence[Event] = (),
    links: Sequence[Link] = (),
    status: Status | None = None,
) -> ReadableSpan:
    return ReadableSpan(
        name=name,
        context=SpanContext(1, 2, is_remote=False),
        parent=SpanContext(1, 3, is_remote=False),
        resource=Resource.create({"service.name": "backend"}),
        attributes=attributes,
        events=events,
        links=links,
        kind=SpanKind.CLIENT,
        status=status if status is not None else Status(StatusCode.UNSET),
        start_time=50,
        end_time=250,
        instrumentation_scope=InstrumentationScope("tests.span_privacy", "1.0"),
    )


def test_export_preserves_metadata_links_and_events_while_scrubbing() -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    context = SpanContext(1, 2, is_remote=False)
    parent = SpanContext(1, 3, is_remote=False)
    resource = Resource.create({"service.name": "backend"})
    scope = InstrumentationScope("tests.span_privacy", "1.0")
    first_link_context = SpanContext(2, 10, is_remote=True)
    second_link_context = SpanContext(3, 11, is_remote=False)
    links = (
        Link(first_link_context, attributes={"link.role": "origin", "link.order": 1}),
        Link(second_link_context, attributes={"link.role": "retry"}),
    )
    events = (
        Event("query.started", {"note": "started"}, 100),
        Event("query.note", None, 150),
        Event("query.detail", {"raw": "DETAIL:  Key (login)=(sample-user)"}, 180),
    )
    span = ReadableSpan(
        name="db.query",
        context=context,
        parent=parent,
        resource=resource,
        attributes={
            "db.system": "postgresql",
            "db.statement": "SELECT $1",
            "db.lines": ["DETAIL:  Key (login)=(sample-user)", "kept"],
            "db.counts": (1, 3),
            "db.rows": 2,
            "db.ok": True,
        },
        events=events,
        links=links,
        kind=SpanKind.CLIENT,
        status=Status(StatusCode.ERROR, "driver text with sample-user"),
        start_time=50,
        end_time=250,
        instrumentation_scope=scope,
    )

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    assert (exported.name, exported.context, exported.parent) == (
        "db.query",
        context,
        parent,
    )
    assert (exported.resource, exported.instrumentation_scope) == (resource, scope)
    assert (exported.kind, exported.start_time, exported.end_time) == (
        SpanKind.CLIENT,
        50,
        250,
    )
    assert len(exported.links) == 2
    assert exported.links == links
    assert exported.links[0].context == first_link_context
    assert dict(exported.links[0].attributes or {}) == {
        "link.role": "origin",
        "link.order": 1,
    }
    assert exported.links[1].context == second_link_context
    assert dict(exported.links[1].attributes or {}) == {"link.role": "retry"}
    assert exported.attributes is not None
    assert dict(exported.attributes) == {
        "db.system": "postgresql",
        "db.statement": "SELECT $1",
        "db.lines": ("DETAIL:  [REDACTED]", "kept"),
        "db.counts": (1, 3),
        "db.rows": 2,
        "db.ok": True,
    }
    assert [event.name for event in exported.events] == [
        "query.started",
        "query.note",
        "query.detail",
    ]
    assert [event.timestamp for event in exported.events] == [100, 150, 180]
    assert exported.events[0].attributes is not None
    assert dict(exported.events[0].attributes) == {"note": "started"}
    assert exported.events[1].attributes is not None
    assert dict(exported.events[1].attributes) == {}
    assert exported.events[2].attributes is not None
    assert dict(exported.events[2].attributes) == {"raw": "DETAIL:  [REDACTED]"}
    assert exported.status.status_code is StatusCode.ERROR
    assert exported.status.description == "[REDACTED]"
    # Original span remains untouched.
    assert span.status.description == "driver text with sample-user"
    assert span.attributes is not None
    assert span.attributes["db.lines"] == [
        "DETAIL:  Key (login)=(sample-user)",
        "kept",
    ]


def test_export_preserves_empty_links_and_events() -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    span = _make_span(links=(), events=(), status=Status(StatusCode.OK))

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    assert exported.links == ()
    assert exported.events == ()
    assert exported.status.status_code is StatusCode.OK
    assert exported.status.description is None


@pytest.mark.parametrize(
    "exception_type",
    ["ValueError", "app.core.errors.ValidationError", None],
)
def test_export_keeps_non_database_exception_message_intact(
    exception_type: str | None,
) -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    event_attrs: dict[str, str] = {"exception.message": 'task "demo" failed'}
    if exception_type is not None:
        event_attrs["exception.type"] = exception_type
    span = _make_span(
        events=[Event("exception", event_attrs, 42)],
        status=Status(StatusCode.ERROR, 'request "demo" failed'),
    )

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    (event,) = exported.events
    assert (event.name, event.timestamp) == ("exception", 42)
    assert event.attributes is not None
    assert event.attributes["exception.message"] == 'task "demo" failed'
    assert exported.status.description == 'request "demo" failed'


def test_export_trims_only_marker_tail_for_non_database_exception() -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    span = _make_span(
        events=[
            Event(
                "exception",
                {
                    "exception.type": "RuntimeError",
                    "exception.message": (
                        "task failed; DETAIL:  Key (login)=(sample-user)"
                    ),
                },
                61,
            )
        ],
        status=Status(
            StatusCode.ERROR,
            "handler failed; DETAIL:  Key (login)=(sample-user)",
        ),
    )

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    (event,) = exported.events
    assert (event.name, event.timestamp) == ("exception", 61)
    assert event.attributes is not None
    assert event.attributes["exception.message"] == "task failed; DETAIL:  [REDACTED]"
    assert exported.status.description == "handler failed; DETAIL:  [REDACTED]"


@pytest.mark.parametrize(
    "exception_type",
    [
        "psycopg.errors.InvalidTextRepresentation",
        "asyncpg.exceptions.UniqueViolationError",
        "sqlite3.OperationalError",
        "sqlalchemy.dialects.postgresql.asyncpg.Error",
    ],
)
def test_export_redacts_database_exception_message_and_span_status(
    exception_type: str,
) -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    span = _make_span(
        events=[
            Event(
                "exception",
                {
                    "exception.type": exception_type,
                    "exception.message": "connection dropped for sample-user",
                },
                77,
            )
        ],
        status=Status(StatusCode.ERROR, "outer text for sample-user"),
    )

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    (event,) = exported.events
    assert (event.name, event.timestamp) == ("exception", 77)
    assert event.attributes is not None
    assert event.attributes["exception.type"] == exception_type
    assert event.attributes["exception.message"] == "[REDACTED]"
    assert exported.status.status_code is StatusCode.ERROR
    assert exported.status.description == "[REDACTED]"


def test_export_keeps_empty_database_exception_message_and_status() -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    span = _make_span(
        attributes={"db.system": "postgresql"},
        events=[
            Event(
                "exception",
                {"exception.type": "psycopg.Error", "exception.message": ""},
                78,
            )
        ],
        status=Status(StatusCode.ERROR, ""),
    )

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    (event,) = exported.events
    assert event.attributes is not None
    assert event.attributes["exception.message"] == ""
    assert exported.status.description == ""


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        (123, 123),
        (True, True),
        (
            ["DETAIL:  Key (login)=(sample-user)", "kept"],
            ("DETAIL:  [REDACTED]", "kept"),
        ),
    ],
)
def test_export_leaves_non_string_database_exception_message_intact(
    message: Any, expected: Any
) -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    span = _make_span(
        events=[
            Event(
                "exception",
                {
                    "exception.type": "psycopg.errors.DataError",
                    "exception.message": message,
                },
                88,
            )
        ],
    )

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    (event,) = exported.events
    assert (event.name, event.timestamp) == ("exception", 88)
    assert event.attributes is not None
    assert event.attributes["exception.message"] == expected
    assert type(event.attributes["exception.message"]) is type(expected)


def test_export_does_not_add_missing_database_exception_message() -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    span = _make_span(
        events=[
            Event(
                "exception",
                {"exception.type": "psycopg.errors.DataError"},
                89,
            )
        ],
    )

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    (event,) = exported.events
    assert (event.name, event.timestamp) == ("exception", 89)
    assert event.attributes is not None
    assert "exception.message" not in event.attributes


@pytest.mark.parametrize("system_attr", ["db.system", "db.system.name"])
@pytest.mark.parametrize(
    ("system", "db_error", "description", "expected"),
    [
        (
            "postgresql",
            "UniqueViolationError: SQLSTATE 23505",
            "raw sample-user",
            "UniqueViolationError: SQLSTATE 23505",
        ),
        (
            "sqlite",
            "OperationalError: connection or server failure",
            "raw sample-user",
            "OperationalError: connection or server failure",
        ),
        ("postgresql", "", "raw sample-user", "[REDACTED]"),
        ("sqlite", None, "raw sample-user", "[REDACTED]"),
        ("postgresql", "UniqueViolationError: SQLSTATE 23505", None, None),
        (
            "redis",
            "UniqueViolationError: SQLSTATE 23505",
            "connection refused",
            "connection refused",
        ),
        (
            "redis",
            None,
            "failed: DETAIL:  Key (login)=(sample-user)",
            "failed: DETAIL:  [REDACTED]",
        ),
    ],
)
def test_export_applies_relational_status_and_db_error_precedence(
    system_attr: str,
    system: str,
    db_error: str | None,
    description: str | None,
    expected: str | None,
) -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    attrs: dict[str, str] = {system_attr: system}
    if db_error is not None:
        attrs["db.error"] = db_error
    span = _make_span(
        attributes=attrs,
        status=Status(StatusCode.ERROR, description),
    )

    result = exporter.export([span])

    assert result is SpanExportResult.SUCCESS
    (exported,) = inner.get_finished_spans()
    assert exported.status.status_code is StatusCode.ERROR
    assert exported.status.description == expected


def test_export_handles_multiple_spans_in_order_and_empty_batch() -> None:
    inner = InMemorySpanExporter()
    exporter = ScrubbingSpanExporter(inner)
    db_event_span = _make_span(
        name="db-call",
        events=[
            Event(
                "exception",
                {
                    "exception.type": "psycopg.OperationalError",
                    "exception.message": "sample-user",
                },
                10,
            )
        ],
        status=Status(StatusCode.ERROR, "outer sample-user"),
    )
    plain_span = _make_span(
        name="plain-call",
        status=Status(StatusCode.ERROR, 'plain "demo" error'),
    )

    assert exporter.export([]) is SpanExportResult.SUCCESS
    assert inner.get_finished_spans() == ()

    result = exporter.export([db_event_span, plain_span])

    assert result is SpanExportResult.SUCCESS
    first, second = inner.get_finished_spans()
    assert [first.name, second.name] == ["db-call", "plain-call"]
    assert first.status.description == "[REDACTED]"
    assert second.status.description == 'plain "demo" error'


def test_export_forwards_result_force_flush_and_shutdown() -> None:
    inner = _RecordingExporter(result=SpanExportResult.FAILURE, flush_result=False)
    exporter = ScrubbingSpanExporter(inner)
    span = _make_span(name="forwarded")

    assert exporter.export([span]) is SpanExportResult.FAILURE
    assert [item.name for item in inner.exported] == ["forwarded"]
    assert exporter.force_flush() is False
    assert exporter.force_flush(4500) is False
    assert inner.flush_timeouts == [30000, 4500]
    exporter.shutdown()
    assert inner.shutdown_calls == 1
