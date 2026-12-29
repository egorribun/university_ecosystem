import logging

import pytest

from app.core import events


async def test_handler_failure_logs_class_without_private_detail(
    caplog: pytest.LogCaptureFixture,
) -> None:
    bus = events.EventBus()
    event = events.EventUpdated()

    async def failing_handler(_event: events.DomainEvent) -> None:
        raise ValueError("synthetic private handler detail")

    bus.subscribe(event.event_type, failing_handler)
    with caplog.at_level(logging.ERROR, logger=events.__name__):
        await bus.publish(event)

    assert "synthetic private handler detail" not in caplog.text
    (record,) = [
        entry
        for entry in caplog.records
        if entry.name == events.__name__ and entry.levelno == logging.ERROR
    ]
    payload = vars(record)["msg"]
    assert isinstance(payload, dict)
    assert payload["message"] == "Domain event handler failed"
    assert payload["event_type"] == event.event_type
    assert payload["handler_name"] == "failing_handler"
    assert payload["error_type"] == "ValueError"
