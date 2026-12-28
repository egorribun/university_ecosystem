"""Tests for Enhanced Domain Events System.

Tests for:
- EventMetadata
- Decorator-based subscriptions
- Middleware pipeline
- Retry mechanism
- Dead Letter Queue
"""

from unittest.mock import AsyncMock

import pytest

from app.core.event_dlq import DeadLetterQueue, FailedEvent
from app.core.events import (
    DomainEvent,
    EventBus,
    EventMetadata,
    EventUpdated,
)

# ============================================================
# EventMetadata Tests
# ============================================================


def test_event_metadata_defaults():
    """Test EventMetadata has correct defaults."""
    metadata = EventMetadata()

    assert metadata.correlation_id is None
    assert metadata.causation_id is None
    assert metadata.user_id is None
    assert metadata.source == "app"
    assert metadata.retry_count == 0
    assert metadata.max_retries == 3


def test_event_metadata_custom_values():
    """Test EventMetadata with custom values."""
    metadata = EventMetadata(
        correlation_id="corr-123",
        causation_id="cause-456",
        user_id=42,
        source="test",
        retry_count=2,
        max_retries=5,
    )

    assert metadata.correlation_id == "corr-123"
    assert metadata.causation_id == "cause-456"
    assert metadata.user_id == 42
    assert metadata.source == "test"
    assert metadata.retry_count == 2
    assert metadata.max_retries == 5


def test_domain_event_has_metadata():
    """Test DomainEvent includes metadata field."""
    event = EventUpdated(event_id_entity=1, title="test@example.com")

    assert event.metadata is not None
    assert isinstance(event.metadata, EventMetadata)
    assert event.metadata.source == "app"


def test_domain_event_custom_metadata():
    """Test DomainEvent with custom metadata."""
    metadata = EventMetadata(correlation_id="test-123", user_id=1)
    event = EventUpdated(event_id_entity=1, title="test@example.com", metadata=metadata)

    assert event.metadata.correlation_id == "test-123"
    assert event.metadata.user_id == 1


# ============================================================
# Decorator Tests
# ============================================================


# ============================================================
# Enhanced EventBus Tests
# ============================================================


@pytest.mark.asyncio
async def test_event_bus_middleware():
    """Test middleware is executed around handlers."""
    bus = EventBus()
    execution_order: list[str] = []

    async def middleware(
        event: DomainEvent,
        next_handler,
    ) -> None:
        execution_order.append("middleware_before")
        await next_handler(event)
        execution_order.append("middleware_after")

    async def handler(event: DomainEvent) -> None:
        execution_order.append("handler")

    bus.add_middleware(middleware)
    bus.subscribe("event.updated", handler)

    event = EventUpdated(event_id_entity=1, title="test@example.com")
    await bus.publish(event)

    assert execution_order == ["middleware_before", "handler", "middleware_after"]


@pytest.mark.asyncio
async def test_event_bus_middleware_chain():
    """Test multiple middleware execute in correct order."""
    bus = EventBus()
    order: list[str] = []

    async def mw1(event: DomainEvent, next_handler) -> None:
        order.append("mw1_before")
        await next_handler(event)
        order.append("mw1_after")

    async def mw2(event: DomainEvent, next_handler) -> None:
        order.append("mw2_before")
        await next_handler(event)
        order.append("mw2_after")

    async def handler(event: DomainEvent) -> None:
        order.append("handler")

    bus.add_middleware(mw1)
    bus.add_middleware(mw2)
    bus.subscribe("event.updated", handler)

    await bus.publish(EventUpdated(event_id_entity=1, title="test@example.com"))

    # First added is outermost
    assert order == [
        "mw1_before",
        "mw2_before",
        "handler",
        "mw2_after",
        "mw1_after",
    ]


@pytest.mark.asyncio
async def test_event_bus_dlq_integration():
    """Test failed handlers send events to DLQ."""
    bus = EventBus()
    dlq = DeadLetterQueue()
    bus.set_dlq(dlq)

    async def failing_handler(event: DomainEvent) -> None:
        raise ValueError("Test error")

    bus.subscribe("event.updated", failing_handler)

    event = EventUpdated(event_id_entity=1, title="test@example.com")
    await bus.publish(event)

    assert dlq.size == 1
    failed_events = list(dlq._queue)
    assert failed_events[0].event.event_id == event.event_id
    assert failed_events[0].error_type == "ValueError"


def test_event_bus_clear():
    """Test EventBus clear method."""
    bus = EventBus()
    bus.subscribe("test", AsyncMock())
    bus.subscribe_all(AsyncMock())
    bus.add_middleware(AsyncMock())

    bus.clear()

    assert bus.get_handler_count() == 0
    assert len(bus._middleware) == 0


# ============================================================
# Retry Middleware Tests
# ============================================================


# ============================================================
# Dead Letter Queue Tests
# ============================================================


@pytest.mark.asyncio
async def test_dlq_add_and_get():
    """Test adding and retrieving failed events."""
    dlq = DeadLetterQueue()
    event = EventUpdated(event_id_entity=1, title="test@example.com")
    error = ValueError("Test error")

    await dlq.add(event, error, "test_handler")

    assert dlq.size == 1
    events = list(dlq._queue)
    assert len(events) == 1
    assert events[0].event.event_id == event.event_id
    assert events[0].error == "Test error"
    assert events[0].handler_name == "test_handler"


@pytest.mark.asyncio
async def test_dlq_max_size():
    """Test DLQ respects max size limit."""
    dlq = DeadLetterQueue(max_size=3)

    for i in range(5):
        event = EventUpdated(event_id_entity=i, title=f"user{i}@example.com")
        await dlq.add(event, ValueError("error"), None)

    assert dlq.size == 3
    events = list(dlq._queue)
    # Should have the last 3 events (oldest dropped)
    user_ids = [e.event.event_id_entity for e in events]
    assert user_ids == [2, 3, 4]


@pytest.mark.asyncio
async def test_dlq_remove():
    """Test removing specific event from DLQ."""
    dlq = DeadLetterQueue()
    event1 = EventUpdated(event_id_entity=1, title="test1@example.com")
    event2 = EventUpdated(event_id_entity=2, title="test2@example.com")

    await dlq.add(event1, ValueError("error1"), None)
    await dlq.add(event2, ValueError("error2"), None)

    removed = await dlq.remove(event1.event_id)

    assert removed is True
    assert dlq.size == 1
    events = list(dlq._queue)
    assert events[0].event.event_id == event2.event_id


def test_failed_event_to_dict():
    """Test FailedEvent serialization."""
    event = EventUpdated(event_id_entity=1, title="test@example.com")
    failed = FailedEvent(
        event=event,
        error="Test error",
        error_type="ValueError",
        handler_name="test_handler",
    )

    data = failed.to_dict()

    assert data["event_id"] == event.event_id
    assert data["event_type"] == "event.updated"
    assert data["error"] == "Test error"
    assert data["error_type"] == "ValueError"
    assert data["handler_name"] == "test_handler"
