"""Behaviour tests for domain event registration and registry snapshots."""

from __future__ import annotations

from dataclasses import dataclass
from typing import ClassVar
from unittest.mock import patch

from app.core import events


def test_register_subclass_registers_name_and_event_type() -> None:
    with patch.dict(events._EVENT_REGISTRY, clear=True):

        @dataclass
        class SampleCreated(events.DomainEvent):
            EVENT_TYPE: ClassVar[str] = "sample.created"

        registered = events.register_domain_event(SampleCreated)
        snapshot = events.get_registered_events()

        assert registered is SampleCreated
        assert snapshot == {
            "SampleCreated": SampleCreated,
            "sample.created": SampleCreated,
        }
        assert snapshot["SampleCreated"] is SampleCreated
        assert snapshot["sample.created"] is SampleCreated
        assert SampleCreated().event_type == "sample.created"


def test_register_subclass_without_override_uses_base_event_type() -> None:
    with patch.dict(events._EVENT_REGISTRY, clear=True):

        @dataclass
        class InheritedEvent(events.DomainEvent):
            pass

        registered = events.register_domain_event(InheritedEvent)
        snapshot = events.get_registered_events()

        assert registered is InheritedEvent
        assert snapshot == {
            "InheritedEvent": InheritedEvent,
            "domain_event.base": InheritedEvent,
        }
        assert snapshot["InheritedEvent"] is InheritedEvent
        assert snapshot["domain_event.base"] is InheritedEvent


def test_register_class_with_event_type_constant_only() -> None:
    with patch.dict(events._EVENT_REGISTRY, clear=True):

        class EventTypeConstantOnly:
            EVENT_TYPE: ClassVar[str] = "custom.constant_only"

        registered = events.register_domain_event(EventTypeConstantOnly)
        snapshot = events.get_registered_events()

        assert registered is EventTypeConstantOnly
        assert snapshot == {
            "EventTypeConstantOnly": EventTypeConstantOnly,
            "custom.constant_only": EventTypeConstantOnly,
        }
        assert snapshot["EventTypeConstantOnly"] is EventTypeConstantOnly
        assert snapshot["custom.constant_only"] is EventTypeConstantOnly


def test_register_class_with_lowercase_property_only() -> None:
    with patch.dict(events._EVENT_REGISTRY, clear=True):

        class LowercasePropertyOnly:
            @property
            def event_type(self) -> str:
                return "custom.lowercase_property"

        registered = events.register_domain_event(LowercasePropertyOnly)
        snapshot = events.get_registered_events()

        assert registered is LowercasePropertyOnly
        assert snapshot == {"LowercasePropertyOnly": LowercasePropertyOnly}
        assert snapshot["LowercasePropertyOnly"] is LowercasePropertyOnly


def test_register_class_with_lowercase_attribute_only() -> None:
    with patch.dict(events._EVENT_REGISTRY, clear=True):

        class LowercaseAttributeOnly:
            event_type: ClassVar[str] = "custom.lowercase_attribute"

        registered = events.register_domain_event(LowercaseAttributeOnly)
        snapshot = events.get_registered_events()

        assert registered is LowercaseAttributeOnly
        assert snapshot == {"LowercaseAttributeOnly": LowercaseAttributeOnly}
        assert snapshot["LowercaseAttributeOnly"] is LowercaseAttributeOnly


def test_register_class_without_event_type_attributes() -> None:
    with patch.dict(events._EVENT_REGISTRY, clear=True):

        class PlainRecord:
            pass

        registered = events.register_domain_event(PlainRecord)
        snapshot = events.get_registered_events()

        assert registered is PlainRecord
        assert snapshot == {"PlainRecord": PlainRecord}
        assert snapshot["PlainRecord"] is PlainRecord


def test_register_later_class_replaces_shared_event_type_entry() -> None:
    with patch.dict(events._EVENT_REGISTRY, clear=True):

        @dataclass
        class FirstShared(events.DomainEvent):
            EVENT_TYPE: ClassVar[str] = "sample.shared"

        @dataclass
        class SecondShared(events.DomainEvent):
            EVENT_TYPE: ClassVar[str] = "sample.shared"

        assert events.register_domain_event(FirstShared) is FirstShared
        assert events.register_domain_event(SecondShared) is SecondShared
        snapshot = events.get_registered_events()

        assert snapshot == {
            "FirstShared": FirstShared,
            "SecondShared": SecondShared,
            "sample.shared": SecondShared,
        }
        assert snapshot["sample.shared"] is SecondShared


def test_get_registered_events_returns_isolated_snapshot() -> None:
    with patch.dict(events._EVENT_REGISTRY, clear=True):

        @dataclass
        class FirstEvent(events.DomainEvent):
            EVENT_TYPE: ClassVar[str] = "sample.first"

        @dataclass
        class SecondEvent(events.DomainEvent):
            EVENT_TYPE: ClassVar[str] = "sample.second"

        events.register_domain_event(FirstEvent)
        first_snapshot = events.get_registered_events()
        second_snapshot = events.get_registered_events()

        assert first_snapshot is not second_snapshot
        assert first_snapshot == second_snapshot

        first_snapshot["injected"] = SecondEvent
        first_snapshot.pop("FirstEvent")

        assert events.get_registered_events() == {
            "FirstEvent": FirstEvent,
            "sample.first": FirstEvent,
        }

        events.register_domain_event(SecondEvent)

        assert "SecondEvent" not in second_snapshot
        assert "sample.second" not in second_snapshot
        assert events.get_registered_events() == {
            "FirstEvent": FirstEvent,
            "sample.first": FirstEvent,
            "SecondEvent": SecondEvent,
            "sample.second": SecondEvent,
        }
