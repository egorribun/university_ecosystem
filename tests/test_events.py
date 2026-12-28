"""Tests for Domain Events System."""

from unittest.mock import AsyncMock

import pytest

from app.core.events import (
    EventBus,
    EventCreated,
    EventUpdated,
    event_bus,
)


def test_event_created_event():
    """Test EventCreated event properties."""
    event = EventCreated(event_id_entity=10, organizer_id=1, title="Test Event")

    assert event.event_type == "event.created"
    assert event.event_id_entity == 10
    assert event.organizer_id == 1
    assert event.title == "Test Event"


def test_event_bus_subscribe():
    """Test EventBus subscription."""
    bus = EventBus()
    handler = AsyncMock()

    bus.subscribe("event.updated", handler)

    assert handler in bus._handlers["event.updated"]


def test_event_bus_subscribe_all():
    """Test EventBus subscribe to all events."""
    bus = EventBus()
    handler = AsyncMock()

    bus.subscribe_all(handler)

    assert handler in bus._all_handlers


def test_event_bus_unsubscribe():
    """Test EventBus unsubscription."""
    bus = EventBus()
    handler = AsyncMock()

    bus.subscribe("event.updated", handler)
    bus.unsubscribe("event.updated", handler)

    assert handler not in bus._handlers["event.updated"]


@pytest.mark.asyncio
async def test_event_bus_publish():
    """Test EventBus publishes to correct handlers."""
    bus = EventBus()
    handler = AsyncMock()
    bus.subscribe("event.updated", handler)

    event = EventUpdated(event_id_entity=1, title="test@example.com")
    await bus.publish(event)

    handler.assert_called_once_with(event)


@pytest.mark.asyncio
async def test_event_bus_publish_to_all_handlers():
    """Test EventBus publishes to wildcard handlers."""
    bus = EventBus()
    specific_handler = AsyncMock()
    all_handler = AsyncMock()

    bus.subscribe("event.updated", specific_handler)
    bus.subscribe_all(all_handler)

    event = EventUpdated(event_id_entity=1, title="test@example.com")
    await bus.publish(event)

    specific_handler.assert_called_once_with(event)
    all_handler.assert_called_once_with(event)


@pytest.mark.asyncio
async def test_event_bus_handles_handler_errors():
    """Test EventBus handles failing handlers gracefully."""
    bus = EventBus()
    failing_handler = AsyncMock(side_effect=ValueError("handler error"))
    success_handler = AsyncMock()

    bus.subscribe("event.updated", failing_handler)
    bus.subscribe("event.updated", success_handler)

    event = EventUpdated(event_id_entity=1, title="test@example.com")
    # Should not raise
    await bus.publish(event)

    # Both handlers were called
    failing_handler.assert_called_once()
    success_handler.assert_called_once()


def test_global_event_bus_exists():
    """Test global event_bus singleton exists."""
    assert event_bus is not None
    assert isinstance(event_bus, EventBus)
