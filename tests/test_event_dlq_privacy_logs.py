from unittest.mock import AsyncMock, patch

from app.core import event_dlq
from app.core.events import EventBus, EventUpdated


async def test_in_memory_dlq_add_and_remove_only_log_event_types() -> None:
    queue = event_dlq.DeadLetterQueue()
    event = EventUpdated()

    with (
        patch.object(event_dlq.logger, "warning") as warning,
        patch.object(event_dlq.logger, "info") as info,
    ):
        await queue.add(event, RuntimeError("synthetic storage detail"))
        assert await queue.remove(event.event_id)

    assert queue.size == 0
    warning.assert_called_once_with(
        "Event added to DLQ",
        event_type=event.event_type,
        error_type="RuntimeError",
    )
    info.assert_called_once_with("Event removed from DLQ", event_type=event.event_type)


async def test_terminal_dlq_replay_failure_logs_type_and_retry_count() -> None:
    queue = event_dlq.DeadLetterQueue()
    event = EventUpdated()
    await queue.add(event, RuntimeError("initial"))
    bus = AsyncMock(spec=EventBus)
    bus.publish.side_effect = OSError("synthetic transport detail")

    with patch.object(event_dlq.logger, "error") as error:
        assert await queue.auto_replay(
            bus=bus, max_retries=1, base_backoff=0, jitter=0, rate_limit_delay=0
        ) == (0, 1)

    assert queue.size == 0
    error.assert_called_once_with(
        "Event permanently failed DLQ replay",
        event_type=event.event_type,
        retry_count=1,
        error_type="OSError",
    )
