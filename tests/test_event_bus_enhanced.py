"""Tests for Enhanced Domain Events System.

Tests for:
- EventMetadata
- Decorator-based subscriptions
- Middleware pipeline
- Retry mechanism
"""

from unittest.mock import AsyncMock

import pytest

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


def test_event_bus_clear():
    """Test EventBus clear method."""
    bus = EventBus()
    bus.subscribe("test", AsyncMock())
    bus.subscribe_all(AsyncMock())
    bus.add_middleware(AsyncMock())

    bus.clear()

    assert bus.get_handler_count() == 0
    assert len(bus._middleware) == 0
