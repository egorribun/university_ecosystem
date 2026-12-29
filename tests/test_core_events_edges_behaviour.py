"""Behavioural edge checks for domain event capture, normalization, and dispatch."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import ClassVar
from uuid import UUID

import pytest

from app.core import events as events_module
from app.core.events import (
    DomainEvent,
    DurableEventDeferred,
    EventBus,
    EventEmitterMixin,
    EventMetadata,
    MessageDeleted,
    capture_on_commit,
)
from app.core.tenant import set_current_tenant, tenant_id_ctx
from app.models.domain_events import StoredEvent
from tests.helpers.log_events import captured_log_events


@pytest.fixture(autouse=True)
def _isolate_tenant_context() -> Iterator[None]:
    token = tenant_id_ctx.set("")
    try:
        yield
    finally:
        tenant_id_ctx.reset(token)


class _RecordingSession:
    def __init__(self, new: set[object]) -> None:
        self.new = set(new)
        self.dirty: set[object] = set()
        self.deleted: set[object] = set()
        self.info: dict[str, object] = {}
        self.added: list[object] = []

    def add_all(self, items: list[object]) -> None:
        self.added.extend(items)


class _FailingDlq:
    def __init__(self, failure: Exception) -> None:
        self._failure = failure
        self.calls: list[tuple[DomainEvent, Exception, str]] = []

    async def add(
        self, event: DomainEvent, error: Exception, handler_name: str
    ) -> None:
        self.calls.append((event, error, handler_name))
        raise self._failure


@pytest.mark.asyncio
async def test_durable_publish_reports_failure_when_another_handler_defers() -> None:
    @dataclass
    class SampleEvent(DomainEvent):
        EVENT_TYPE: ClassVar[str] = "custom.durable_check"

    bus = EventBus()
    called: list[str] = []

    async def deferring_handler(_event: DomainEvent) -> None:
        called.append("deferred")
        raise DurableEventDeferred()

    async def failing_handler(_event: DomainEvent) -> None:
        called.append("failed")
        raise ValueError("sensitive detail")

    bus.subscribe("custom.durable_check", deferring_handler)
    bus.subscribe("custom.durable_check", failing_handler)

    with pytest.raises(RuntimeError, match=r"^Durable event handler failed$") as info:
        await bus.publish(SampleEvent(), durable=True)

    assert called == ["deferred", "failed"]
    assert info.value.__cause__ is None
    assert "sensitive detail" not in str(info.value)


@pytest.mark.asyncio
async def test_durable_publish_defers_after_all_handlers_finish() -> None:
    @dataclass
    class SampleEvent(DomainEvent):
        EVENT_TYPE: ClassVar[str] = "custom.durable_defer"

    bus = EventBus()
    called: list[str] = []

    async def deferring_handler(_event: DomainEvent) -> None:
        called.append("deferred")
        raise DurableEventDeferred()

    async def succeeding_handler(_event: DomainEvent) -> None:
        called.append("succeeded")

    bus.subscribe("custom.durable_defer", deferring_handler)
    bus.subscribe("custom.durable_defer", succeeding_handler)

    with pytest.raises(DurableEventDeferred, match=r"^Durable event deferred$"):
        await bus.publish(SampleEvent(), durable=True)

    assert called == ["deferred", "succeeded"]


@pytest.mark.asyncio
async def test_publish_logs_critical_when_handler_and_dlq_both_fail() -> None:
    @dataclass
    class OrderCreated(DomainEvent):
        EVENT_TYPE: ClassVar[str] = "custom.order_created"

    bus = EventBus()
    dlq = _FailingDlq(RuntimeError("dlq offline"))
    bus.set_dlq(dlq)
    called: list[str] = []
    event = OrderCreated(event_id="evt-dlq-1")

    async def failing_handler(_event: DomainEvent) -> None:
        raise ValueError("handler boom")

    async def healthy_handler(_event: DomainEvent) -> None:
        called.append("healthy")

    bus.subscribe("custom.order_created", failing_handler)
    bus.subscribe("custom.order_created", healthy_handler)

    with captured_log_events(events_module) as logged:
        await bus.publish(event)

    assert called == ["healthy"]
    assert len(dlq.calls) == 1
    assert dlq.calls[0][0] is event
    assert isinstance(dlq.calls[0][1], ValueError)
    assert str(dlq.calls[0][1]) == "handler boom"
    assert dlq.calls[0][2] == "failing_handler"
    assert [entry for entry in logged if entry["log_level"] != "debug"] == [
        {
            "event": "Domain event handler failed",
            "event_type": "custom.order_created",
            "handler_name": "failing_handler",
            "error_type": "ValueError",
            "log_level": "error",
        },
        {
            "event": "DOMAIN EVENT LOST: Both handler and DLQ failed",
            "handler_error_type": "ValueError",
            "dlq_error_type": "RuntimeError",
            "event_type": "custom.order_created",
            "handler_name": "failing_handler",
            "log_level": "critical",
        },
    ]


@pytest.mark.parametrize(
    ("raw_message_id", "raw_chat_id", "expected_message_id", "expected_chat_id"),
    [
        pytest.param(None, None, None, None, id="both-none"),
        pytest.param(
            "11111111-1111-1111-1111-111111111111",
            None,
            UUID("11111111-1111-1111-1111-111111111111"),
            None,
            id="message-string-chat-none",
        ),
        pytest.param(
            None,
            "22222222-2222-2222-2222-222222222222",
            None,
            UUID("22222222-2222-2222-2222-222222222222"),
            id="message-none-chat-string",
        ),
        pytest.param(
            "11111111-1111-1111-1111-111111111111",
            "22222222-2222-2222-2222-222222222222",
            UUID("11111111-1111-1111-1111-111111111111"),
            UUID("22222222-2222-2222-2222-222222222222"),
            id="both-strings",
        ),
    ],
)
def test_message_deleted_normalizes_identifiers(
    raw_message_id: str | None,
    raw_chat_id: str | None,
    expected_message_id: UUID | None,
    expected_chat_id: UUID | None,
) -> None:
    event = MessageDeleted(message_id=raw_message_id, chat_id=raw_chat_id)

    assert event.message_id == expected_message_id
    assert event.chat_id == expected_chat_id
    assert (
        event.message_id is None
        if expected_message_id is None
        else isinstance(event.message_id, UUID)
    )
    assert (
        event.chat_id is None
        if expected_chat_id is None
        else isinstance(event.chat_id, UUID)
    )


def test_message_deleted_preserves_existing_uuid_instances() -> None:
    message_uuid = UUID("33333333-3333-3333-3333-333333333333")
    chat_uuid = UUID("44444444-4444-4444-4444-444444444444")

    event = MessageDeleted(message_id=message_uuid, chat_id=chat_uuid)

    assert event.message_id is message_uuid
    assert event.chat_id is chat_uuid


@pytest.mark.parametrize("field_name", ["message_id", "chat_id"])
def test_message_deleted_rejects_invalid_identifier_string(field_name: str) -> None:
    with pytest.raises(ValueError, match=r"^badly formed hexadecimal UUID string$"):
        MessageDeleted(**{field_name: "not-a-uuid"})


def test_capture_persists_versioned_event_and_excludes_base_fields() -> None:
    @dataclass
    class VersionedEvent(DomainEvent):
        EVENT_VERSION: ClassVar[int] = 3
        EVENT_TYPE: ClassVar[str] = "custom.versioned"

        title: str = ""
        ref_id: UUID | None = None
        scheduled_for: datetime | None = None

    class VersionedAggregate(EventEmitterMixin):
        def __init__(self, aggregate_id: UUID) -> None:
            self.id = aggregate_id

    occurred_at = datetime(2026, 6, 15, 10, 30, 0, tzinfo=UTC)
    aggregate_id = UUID("11111111-2222-3333-4444-555555555555")
    ref_id = UUID("22222222-3333-4444-5555-666666666666")
    user_id = UUID("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
    tenant_id = "11111111-1111-1111-1111-111111111111"

    aggregate = VersionedAggregate(aggregate_id)
    event = VersionedEvent(
        event_id="evt-1001",
        occurred_at=occurred_at,
        metadata=EventMetadata(correlation_id="corr-2002", user_id=user_id),
        title="Linear Algebra",
        ref_id=ref_id,
        scheduled_for=occurred_at,
    )
    token = set_current_tenant(tenant_id)
    try:
        aggregate.record_event(event)
    finally:
        tenant_id_ctx.reset(token)

    session = _RecordingSession(new={aggregate})
    with captured_log_events(events_module) as logged:
        capture_on_commit(session)
        capture_on_commit(session)

    assert logged == []
    assert len(session.added) == 1
    stored = session.added[0]
    assert isinstance(stored, StoredEvent)
    assert stored.event_type == "custom.versioned"
    assert stored.aggregate_type == "VersionedAggregate"
    assert stored.aggregate_id == "11111111-2222-3333-4444-555555555555"
    assert stored.aggregate_id_uuid == UUID("11111111-2222-3333-4444-555555555555")
    assert stored.payload == {
        "_schema_version": 3,
        "title": "Linear Algebra",
        "ref_id": "22222222-3333-4444-5555-666666666666",
        "scheduled_for": "2026-06-15T10:30:00+00:00",
    }
    assert stored.metadata_ == {
        "event_id": "evt-1001",
        "occurred_at": "2026-06-15T10:30:00+00:00",
        "correlation_id": "corr-2002",
        "user_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "tenant_id": "11111111-1111-1111-1111-111111111111",
    }


@pytest.mark.parametrize(
    ("raw_id", "expected_aggregate_id"),
    [
        pytest.param("course-42", "course-42", id="string-id"),
        pytest.param(42, "42", id="int-id"),
    ],
)
def test_capture_defaults_schema_version_and_handles_non_uuid_ids(
    raw_id: str | int,
    expected_aggregate_id: str,
) -> None:
    @dataclass
    class UnversionedEvent(DomainEvent):
        EVENT_TYPE: ClassVar[str] = "custom.unversioned"

        note: str = ""

    class StringOrIntAggregate(EventEmitterMixin):
        def __init__(self, aggregate_id: str | int) -> None:
            self.id = aggregate_id

    occurred_at = datetime(2026, 6, 15, 10, 30, 0, tzinfo=UTC)
    aggregate = StringOrIntAggregate(raw_id)
    aggregate.record_event(
        UnversionedEvent(
            event_id="evt-2002",
            occurred_at=occurred_at,
            metadata=EventMetadata(),
            note="updated",
        )
    )

    session = _RecordingSession(new={aggregate})
    with captured_log_events(events_module) as logged:
        capture_on_commit(session)

    assert logged == []
    assert len(session.added) == 1
    stored = session.added[0]
    assert isinstance(stored, StoredEvent)
    assert stored.event_type == "custom.unversioned"
    assert stored.aggregate_type == "StringOrIntAggregate"
    assert stored.aggregate_id == expected_aggregate_id
    assert stored.aggregate_id_uuid is None
    assert stored.payload == {"_schema_version": 1, "note": "updated"}
    assert stored.metadata_ == {
        "event_id": "evt-2002",
        "occurred_at": "2026-06-15T10:30:00+00:00",
        "correlation_id": None,
        "user_id": None,
    }


def test_capture_missing_aggregate_id_uses_unknown_without_warning() -> None:
    @dataclass
    class UnversionedEvent(DomainEvent):
        EVENT_TYPE: ClassVar[str] = "custom.missing_id"

        note: str = ""

    class MissingIdAggregate(EventEmitterMixin):
        pass

    occurred_at = datetime(2026, 6, 15, 10, 30, 0, tzinfo=UTC)
    aggregate = MissingIdAggregate()
    aggregate.record_event(
        UnversionedEvent(
            event_id="evt-3003",
            occurred_at=occurred_at,
            note="missing",
        )
    )

    session = _RecordingSession(new={aggregate})
    with captured_log_events(events_module) as logged:
        capture_on_commit(session)

    assert logged == []
    assert len(session.added) == 1
    stored = session.added[0]
    assert isinstance(stored, StoredEvent)
    assert stored.event_type == "custom.missing_id"
    assert stored.aggregate_type == "MissingIdAggregate"
    assert stored.aggregate_id == "unknown"
    assert stored.aggregate_id_uuid is None
    assert stored.payload == {"_schema_version": 1, "note": "missing"}


@pytest.mark.parametrize(
    "unsafe_id",
    [
        pytest.param(None, id="none-id"),
        pytest.param(["bad-id"], id="list-id"),
        pytest.param({"bad": "id"}, id="dict-id"),
    ],
)
def test_capture_unsafe_aggregate_id_logs_warning_and_uses_unknown(
    unsafe_id: object,
) -> None:
    @dataclass
    class UnversionedEvent(DomainEvent):
        EVENT_TYPE: ClassVar[str] = "custom.unsafe_id"

        note: str = ""

    class UnsafeIdAggregate(EventEmitterMixin):
        def __init__(self, aggregate_id: object) -> None:
            self.id = aggregate_id

    occurred_at = datetime(2026, 6, 15, 10, 30, 0, tzinfo=UTC)
    aggregate = UnsafeIdAggregate(unsafe_id)
    aggregate.record_event(
        UnversionedEvent(
            event_id="evt-4004",
            occurred_at=occurred_at,
            note="unsafe",
        )
    )

    session = _RecordingSession(new={aggregate})
    with captured_log_events(events_module) as logged:
        capture_on_commit(session)

    assert logged == [
        {
            "event": "Unsafe aggregate ID detected",
            "extra": {"aggregate_type": "UnsafeIdAggregate"},
            "log_level": "warning",
        }
    ]
    assert len(session.added) == 1
    stored = session.added[0]
    assert isinstance(stored, StoredEvent)
    assert stored.event_type == "custom.unsafe_id"
    assert stored.aggregate_type == "UnsafeIdAggregate"
    assert stored.aggregate_id == "unknown"
    assert stored.aggregate_id_uuid is None
    assert stored.payload == {"_schema_version": 1, "note": "unsafe"}
