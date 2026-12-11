from dataclasses import dataclass
from unittest.mock import AsyncMock

import pytest

from app.core.event_dlq import DeadLetterQueue
from app.core.events import DomainEvent


@dataclass
class DummyEvent(DomainEvent):
    event_type = "dummy.event"
    some_value: str = "test"


@pytest.mark.asyncio
async def test_dead_letter_queue():
    dlq = DeadLetterQueue(max_size=10)
    event = DummyEvent(event_id="dlq-1")

    await dlq.add(event, ValueError("test error"), "my_handler")
    assert dlq.size == 1

    events = await dlq.get_all()
    assert len(events) == 1
    assert events[0].event.event_id == "dlq-1"
    assert events[0].error_type == "ValueError"

    # Test get_by_type
    by_type = await dlq.get_by_type("dummy.event")
    assert len(by_type) == 1

    # Test remove
    removed = await dlq.remove("dlq-1")
    assert removed is True
    assert dlq.size == 0

    # Test replay
    bus = AsyncMock()
    bus.publish = AsyncMock()

    await dlq.add(event, ValueError("test error"))
    success, fail = await dlq.replay(bus)

    assert success == 1
    assert fail == 0
    assert dlq.size == 0
    bus.publish.assert_called_once()


@pytest.mark.asyncio
async def test_dead_letter_queue_stats():
    dlq = DeadLetterQueue(max_size=10)
    event1 = DummyEvent(event_id="dlq-1")
    event2 = DummyEvent(event_id="dlq-2")

    await dlq.add(event1, ValueError("error 1"))
    await dlq.add(event2, TypeError("error 2"))

    stats = await dlq.get_stats()
    assert stats["size"] == 2
    assert stats["max_size"] == 10
    assert stats["by_type"]["dummy.event"] == 2
    assert stats["by_error"]["ValueError"] == 1
    assert stats["by_error"]["TypeError"] == 1


def test_capture_domain_events_serializes_nested_uuids_and_datetimes_for_json():
    """BE-CORE-009: Outbox StoredEvent payload & metadata must be stdlib JSON serializable."""
    import json
    from dataclasses import field
    from datetime import UTC, datetime
    from types import SimpleNamespace
    from typing import Any
    from uuid import uuid4

    from app.core.events import EventMetadata, capture_domain_events

    uid = uuid4()
    participant_a = uuid4()
    participant_b = uuid4()
    when = datetime(2026, 7, 1, 12, 30, 0, tzinfo=UTC)

    @dataclass
    class NestedEvent(DomainEvent):
        event_type = "chat.participants.changed"
        participant_ids: list[Any] = field(default_factory=list)
        occurred_custom: datetime = when
        nested: dict[str, Any] = field(default_factory=dict)

    ev = NestedEvent(
        participant_ids=[participant_a, participant_b],
        nested={
            "actor": uid,
            "at": when,
            "tuple_ids": (participant_a,),
            "label": "room",
        },
        metadata=EventMetadata(user_id=uid, correlation_id="corr-1"),
    )

    class _Emitter:
        def __init__(self) -> None:
            self.id = uid
            self._pending_domain_events = [ev]

        def clear_events(self) -> None:
            self._pending_domain_events = []

    emitter = _Emitter()
    fake_session = SimpleNamespace(
        new={emitter},
        dirty=set(),
        deleted=set(),
        info={},
    )

    capture_domain_events(fake_session, None, None)

    stored = fake_session.info["_pending_stored_events"]
    assert len(stored) == 1
    se = stored[0]
    # Must serialize cleanly via stdlib json.dumps (SQLAlchemy JSON column serializer)
    encoded_payload = json.loads(json.dumps(se.payload))
    encoded_meta = json.loads(json.dumps(se.metadata_))
    assert encoded_meta["user_id"] == str(uid)
    assert encoded_payload["participant_ids"] == [
        str(participant_a),
        str(participant_b),
    ]
    assert encoded_payload["occurred_custom"] == when.isoformat()
    assert encoded_payload["nested"] == {
        "actor": str(uid),
        "at": when.isoformat(),
        "tuple_ids": [str(participant_a)],
        "label": "room",
    }
