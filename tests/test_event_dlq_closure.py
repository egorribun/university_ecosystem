"""Branch closure tests for in-memory DeadLetterQueue recovery paths."""

import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.core import event_dlq
from app.core.event_dlq import DeadLetterQueue, FailedEvent
from app.core.events import EventBus, UserCreated
from tests.helpers.log_events import captured_log_events


def _event(event_id="event-1", event_type="test.event"):
    return SimpleNamespace(event_id=event_id, event_type=event_type)


class _Circuit:
    def __init__(self, state="CLOSED", allow=True):
        self.state = SimpleNamespace(name=state)
        self.allow_request = MagicMock(return_value=allow)
        self.admit_request = MagicMock(return_value=SimpleNamespace(allowed=allow))
        self.add_state_listener = MagicMock()
        self.abandon_request = MagicMock()
        self.record_success = MagicMock()
        self.record_failure = MagicMock()


def test_constructor_attaches_circuit_breaker_and_exposes_state():
    circuit = _Circuit()
    bus = AsyncMock()
    dlq = DeadLetterQueue(event_bus=bus, circuit_breaker=circuit)

    assert dlq.is_replaying is False
    circuit.add_state_listener.assert_called_once()


def test_attach_circuit_breaker_without_bus_keeps_existing_bus():
    circuit = _Circuit()
    existing_bus = AsyncMock()
    dlq = DeadLetterQueue(event_bus=existing_bus)

    dlq.attach_circuit_breaker(circuit)

    assert dlq._event_bus is existing_bus


def test_recovery_callback_without_running_loop_is_deferred():
    dlq = DeadLetterQueue()
    dlq._queue.append(FailedEvent(_event(), "error", "RuntimeError"))

    dlq._on_circuit_state_change(
        SimpleNamespace(name="OPEN"), SimpleNamespace(name="CLOSED")
    )

    assert dlq.size == 1


@pytest.mark.asyncio
async def test_auto_replay_pauses_when_circuit_is_open():
    circuit = _Circuit(state="OPEN")
    bus = AsyncMock()
    dlq = DeadLetterQueue(event_bus=bus, circuit_breaker=circuit)
    await dlq.add(_event(), RuntimeError("error"))

    assert await dlq.auto_replay() == (0, 0)
    bus.publish.assert_not_awaited()


@pytest.mark.asyncio
async def test_auto_replay_breaks_on_empty_batch():
    bus = AsyncMock()
    dlq = DeadLetterQueue(event_bus=bus)
    await dlq.add(_event(), RuntimeError("error"))

    assert await dlq.auto_replay(batch_size=0) == (0, 0)
    assert dlq.size == 1


@pytest.mark.asyncio
async def test_auto_replay_stops_when_circuit_rejects_item():
    circuit = _Circuit(allow=False)
    bus = AsyncMock()
    dlq = DeadLetterQueue(event_bus=bus, circuit_breaker=circuit)
    await dlq.add(_event(), RuntimeError("error"))

    assert await dlq.auto_replay(rate_limit_delay=0) == (0, 0)
    bus.publish.assert_not_awaited()


@pytest.mark.asyncio
async def test_auto_replay_failure_without_delays_records_circuit_failure():
    circuit = _Circuit()
    bus = AsyncMock()
    bus.publish.side_effect = RuntimeError("still broken")
    dlq = DeadLetterQueue(event_bus=bus, circuit_breaker=circuit)
    await dlq.add(_event(), RuntimeError("initial"))

    assert await dlq.auto_replay(
        max_retries=1,
        base_backoff=0,
        jitter=0,
        rate_limit_delay=0,
    ) == (0, 1)
    circuit.record_failure.assert_called_once()
    assert dlq.size == 0


@pytest.mark.asyncio
async def test_remove_returns_false_for_unknown_event():
    dlq = DeadLetterQueue()
    await dlq.add(_event("first"), RuntimeError("error"))
    await dlq.add(_event("second"), RuntimeError("error"))

    assert await dlq.remove("second") is True
    assert await dlq.remove("missing") is False


async def _strict_replay(queue, bus, mode):
    if mode == "manual":
        return await queue.replay(bus)
    return await queue.auto_replay(
        bus=bus, base_backoff=0, jitter=0, rate_limit_delay=0
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["manual", "auto"])
@pytest.mark.parametrize(
    "outcome", ["success", "failure", "no-handler", "wildcard-only"]
)
async def test_real_event_bus_replay_requires_handler_success(mode, outcome):
    bus = EventBus()
    queue = DeadLetterQueue()
    bus.set_dlq(queue)
    event = UserCreated()
    effects = []

    async def completed(evt):
        effects.append(evt.event_id)

    async def failed(_evt):
        raise RuntimeError("synthetic-handler-failure")

    if outcome in {"success", "failure"}:
        bus.subscribe(event.event_type, completed)
    if outcome == "wildcard-only":
        bus.subscribe_all(completed)
    if outcome == "failure":
        bus.subscribe(event.event_type, failed)
    await queue.add(event, RuntimeError("initial"))
    original = (await queue.get_all())[0]

    result = await _strict_replay(queue, bus, mode)

    if outcome == "success":
        assert result == (1, 0)
        assert queue.size == 0
        assert effects == [event.event_id]
    else:
        assert result == (0, 1)
        assert await queue.get_all() == [original]
        assert original.retry_count == (1 if mode == "auto" else 0)
        if outcome in {"no-handler", "wildcard-only"}:
            assert effects == []
        if outcome == "failure":
            assert effects == [event.event_id]
            bus.unsubscribe(event.event_type, failed)
            assert await _strict_replay(queue, bus, mode) == (1, 0)
            # Replay is at-least-once: successful siblings run again.
            assert effects == [event.event_id, event.event_id]
            assert queue.size == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["manual", "auto"])
async def test_real_event_bus_replay_cancellation_retains_event(mode):
    bus = EventBus()
    queue = DeadLetterQueue()
    bus.set_dlq(queue)
    event = UserCreated()
    entered = asyncio.Event()
    cleaned = asyncio.Event()

    async def blocked(_evt):
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaned.set()

    bus.subscribe(event.event_type, blocked)
    await queue.add(event, RuntimeError("initial"))
    original = (await queue.get_all())[0]
    task = asyncio.create_task(_strict_replay(queue, bus, mode))
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert cleaned.is_set()
        assert await queue.get_all() == [original]
        assert original.retry_count == 0
        assert queue.is_replaying is False
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_auto_replay_without_bus_preserves_queued_record_and_status():
    queue = DeadLetterQueue()
    event = UserCreated()
    await queue.add(event, RuntimeError("initial"))
    original = (await queue.get_all())[0]
    before = await queue.get_replay_status()

    assert await queue.auto_replay() == (0, 0)

    remaining = await queue.get_all()
    assert len(remaining) == 1
    assert remaining[0] is original
    assert original.retry_count == 0
    assert await queue.get_replay_status() == before
    assert queue.is_replaying is False


# --- Observable contracts of the queue ---------------------------------------

_NOW = datetime(2026, 5, 4, 12, 0, tzinfo=UTC)


class _Clock(datetime):
    """A fixed clock on a host whose local time is five hours ahead of UTC."""

    @classmethod
    def now(cls, tz=None):
        if tz is None:
            return (_NOW + timedelta(hours=5)).replace(tzinfo=None)
        return _NOW.astimezone(tz)


@pytest.fixture
def pauses(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record every pause of the replay engine instead of waiting it out."""
    recorded: list[float] = []

    async def pause(seconds: float) -> None:
        recorded.append(seconds)

    monkeypatch.setattr(event_dlq.asyncio, "sleep", pause)
    return recorded


@pytest.fixture
def scheduled(monkeypatch: pytest.MonkeyPatch) -> set:
    tasks: set = set()
    monkeypatch.setattr(event_dlq, "_dlq_tasks", tasks)
    return tasks


async def _filled(*events, **options) -> DeadLetterQueue:
    queue = DeadLetterQueue(**options)
    for event in events:
        await queue.add(event, RuntimeError("initial"))
    return queue


def _logged(events: list, name: str) -> list:
    return [event for event in events if event["event"] == name]


async def test_new_queue_warns_that_it_is_not_durable_and_starts_empty() -> None:
    with captured_log_events(event_dlq) as events:
        queue = DeadLetterQueue()

    assert events == [
        {
            "event": (
                "DeadLetterQueue is using in-memory storage — all events will be "
                "lost on process restart. Consider a persistent backend for "
                "production use."
            ),
            "log_level": "warning",
        }
    ]
    assert await queue.get_replay_status() == {
        "size": 0,
        "max_size": 1000,
        "is_replaying": False,
        "auto_replay_enabled": False,
        "last_replay_at": None,
        "total_replayed_success": 0,
        "total_replayed_failed": 0,
    }
    assert queue.is_replaying is False


async def test_attached_breaker_is_listened_to_and_reported() -> None:
    circuit = _Circuit()

    with captured_log_events(event_dlq) as events:
        queue = DeadLetterQueue(circuit_breaker=circuit)

    circuit.add_state_listener.assert_called_once_with(queue._on_circuit_state_change)
    assert (await queue.get_replay_status())["auto_replay_enabled"] is True
    assert events[-1] == {
        "event": "Attached RedisCircuitBreaker listener to in-memory DeadLetterQueue",
        "log_level": "info",
    }


async def test_replay_status_counts_outcomes_and_stamps_the_run(
    monkeypatch: pytest.MonkeyPatch, pauses: list[float]
) -> None:
    monkeypatch.setattr(event_dlq, "datetime", _Clock)
    bus = AsyncMock()
    queue = await _filled(*(_event(f"e{index}") for index in range(4)))
    running: list[bool] = []

    async def publish(event, *, durable: bool) -> None:
        running.append(queue.is_replaying)
        if event.event_id in {"e2", "e3"}:
            raise OSError("down")

    bus.publish.side_effect = publish

    assert await queue.auto_replay(bus) == (2, 2)

    assert running == [True] * 4
    assert await queue.get_replay_status() == {
        "size": 2,
        "max_size": 1000,
        "is_replaying": False,
        "auto_replay_enabled": False,
        "last_replay_at": _NOW.isoformat(),
        "total_replayed_success": 2,
        "total_replayed_failed": 2,
    }


@pytest.mark.parametrize(
    "state",
    [SimpleNamespace(name="HALF_OPEN"), SimpleNamespace(name="CLOSED"), "CLOSED"],
    ids=["half_open", "closed", "closed_as_text"],
)
async def test_recovery_schedules_one_replay_and_keeps_it_referenced(
    scheduled: set, state: object
) -> None:
    bus = AsyncMock()
    queue = await _filled(_event(), event_bus=bus)
    before = SimpleNamespace(name="OPEN") if not isinstance(state, str) else "open"

    with captured_log_events(event_dlq) as events:
        queue._on_circuit_state_change(before, state)
        assert len(scheduled) == 1
        (task,) = scheduled
        assert await task == (1, 0)
        await asyncio.sleep(0)

    assert scheduled == set()
    assert queue.size == 0
    (recovered,) = _logged(
        events,
        "Circuit breaker recovered (%s -> %s). Triggering automated DLQ replay "
        "(%d queued events).",
    )
    assert recovered["log_level"] == "info"
    assert recovered["positional_args"] == (
        getattr(before, "name", before),
        getattr(state, "name", state),
        1,
    )


@pytest.mark.parametrize(
    ("queued", "new_state"), [(1, "OPEN"), (0, "CLOSED")], ids=["open", "empty"]
)
async def test_no_replay_without_recovery_or_without_events(
    scheduled: set, queued: int, new_state: str
) -> None:
    queue = await _filled(*[_event()] * queued, event_bus=AsyncMock())

    with captured_log_events(event_dlq) as events:
        queue._on_circuit_state_change(
            SimpleNamespace(name="HALF_OPEN"), SimpleNamespace(name=new_state)
        )

    assert scheduled == set()
    assert events == []


async def test_added_event_keeps_its_failure_details() -> None:
    redelivered = SimpleNamespace(
        event_id="again",
        event_type="test.event",
        metadata=SimpleNamespace(retry_count=2),
    )
    queue = DeadLetterQueue()

    with captured_log_events(event_dlq) as events:
        await queue.add(_event("first"), ValueError("bad"), handler_name="projector")
        await queue.add(redelivered, OSError("down"))

    first, again = await queue.get_all()
    first.failed_at = _NOW
    assert first.to_dict() == {
        "event_id": "first",
        "event_type": "test.event",
        "error": "bad",
        "error_type": "ValueError",
        "failed_at": _NOW.isoformat(),
        "handler_name": "projector",
        "retry_count": 0,
    }
    assert again.retry_count == 2
    assert events[0] == {
        "event": "Event added to DLQ",
        "event_type": "test.event",
        "error_type": "ValueError",
        "log_level": "warning",
    }


async def test_events_are_filtered_by_type_and_cleared_with_a_count() -> None:
    queue = await _filled(_event("a", "users"), _event("b", "chats"))

    assert [item.event.event_id for item in await queue.get_by_type("chats")] == ["b"]

    with captured_log_events(event_dlq) as events:
        assert await queue.clear() == 2

    assert queue.size == 0
    assert events == [
        {
            "event": "DLQ cleared: %d events removed",
            "positional_args": (2,),
            "log_level": "info",
        }
    ]


async def test_statistics_of_an_empty_queue() -> None:
    assert await DeadLetterQueue(max_size=5).get_stats() == {
        "size": 0,
        "max_size": 5,
        "oldest_event": None,
        "newest_event": None,
        "by_type": {},
        "by_error": {},
    }


async def test_statistics_group_events_by_type_and_error() -> None:
    queue = DeadLetterQueue(max_size=5)
    for event_type, error in [
        ("users", ValueError()),
        ("users", OSError()),
        ("chats", OSError()),
    ]:
        await queue.add(_event(event_type=event_type), error)
    for minutes, item in enumerate(await queue.get_all()):
        item.failed_at = _NOW + timedelta(minutes=minutes)

    assert await queue.get_stats() == {
        "size": 3,
        "max_size": 5,
        "oldest_event": _NOW.isoformat(),
        "newest_event": (_NOW + timedelta(minutes=2)).isoformat(),
        "by_type": {"users": 2, "chats": 1},
        "by_error": {"ValueError": 1, "OSError": 2},
    }


async def test_manual_replay_of_one_type_keeps_the_queue_bounded() -> None:
    queue = await _filled(
        _event("a", "users"),
        _event("b", "users"),
        _event("c", "users"),
        _event("d", "users"),
        _event("other", "chats"),
        max_size=5,
    )
    bus = AsyncMock()
    bus.publish.side_effect = [None, None, OSError("x"), OSError("y")]

    with captured_log_events(event_dlq) as events:
        assert await queue.replay(bus, event_type="users") == (2, 2)

    (summary,) = _logged(events, "DLQ replay complete: %d succeeded, %d failed")
    assert summary["positional_args"] == (2, 2)
    assert [item.event.event_id for item in await queue.get_all()] == [
        "c",
        "d",
        "other",
    ]
    for index in range(5):
        await queue.add(_event(f"new{index}"), RuntimeError("x"))
    assert queue.size == 5


async def test_replay_without_a_bus_is_reported() -> None:
    queue = await _filled(_event())

    with captured_log_events(event_dlq) as events:
        assert await queue.auto_replay() == (0, 0)

    assert events == [
        {
            "event": "Auto-replay requested but no EventBus is attached",
            "log_level": "warning",
        }
    ]


async def test_second_replay_is_skipped_while_one_holds_the_lock() -> None:
    queue = await _filled(_event(), event_bus=AsyncMock())
    attempt: asyncio.Task | None = None
    await queue._replay_lock.acquire()
    try:
        with captured_log_events(event_dlq) as events:
            attempt = asyncio.create_task(queue.auto_replay())
            done, _ = await asyncio.wait({attempt}, timeout=2)
        assert attempt in done
        assert attempt.result() == (0, 0)
    finally:
        if attempt is not None and not attempt.done():
            attempt.cancel()
            await asyncio.gather(attempt, return_exceptions=True)
        queue._replay_lock.release()

    assert queue.size == 1
    assert events == [
        {
            "event": (
                "Auto-replay already in progress; skipping trigger "
                "(thundering herd prevention)"
            ),
            "log_level": "info",
        }
    ]


@pytest.mark.parametrize("state", ["OPEN", SimpleNamespace(name="OPEN")])
async def test_open_breaker_pauses_replay_and_says_so(state: object) -> None:
    circuit = _Circuit()
    circuit.state = state
    queue = await _filled(_event(), event_bus=AsyncMock(), circuit_breaker=circuit)

    with captured_log_events(event_dlq) as events:
        assert await queue.auto_replay() == (0, 0)

    circuit.admit_request.assert_not_called()
    assert events == [
        {
            "event": (
                "Circuit breaker is OPEN during auto-replay; pausing replay engine"
            ),
            "log_level": "warning",
        }
    ]


async def test_empty_queue_is_left_alone_even_while_the_breaker_is_open() -> None:
    queue = DeadLetterQueue(
        event_bus=AsyncMock(), circuit_breaker=_Circuit(state="OPEN")
    )

    with captured_log_events(event_dlq) as events:
        assert await queue.auto_replay() == (0, 0)

    assert events == []


async def test_rejected_admission_ends_the_run_at_once() -> None:
    circuit = _Circuit()
    circuit.admit_request.side_effect = [
        SimpleNamespace(allowed=False),
        AssertionError("asked again after a rejection"),
    ]
    queue = await _filled(_event(), event_bus=AsyncMock(), circuit_breaker=circuit)

    assert await queue.auto_replay() == (0, 0)

    circuit.admit_request.assert_called_once_with(force=False)


async def test_breaker_receives_the_admission_of_each_outcome(
    pauses: list[float],
) -> None:
    circuit = _Circuit()
    admissions = [SimpleNamespace(allowed=True), SimpleNamespace(allowed=True)]
    circuit.admit_request.side_effect = admissions
    bus = AsyncMock()
    bus.publish.side_effect = [None, OSError("down")]
    queue = await _filled(
        _event("a"), _event("b"), event_bus=bus, circuit_breaker=circuit
    )

    assert await queue.auto_replay() == (1, 1)

    circuit.record_success.assert_called_once_with(admissions[0])
    circuit.record_failure.assert_called_once_with(admissions[1])


@pytest.mark.parametrize("fails", [False, True], ids=["successes", "forced_failures"])
async def test_replay_totals_cover_every_batch(
    pauses: list[float], fails: bool
) -> None:
    bus = AsyncMock()
    outcome = OSError("down") if fails else None
    # A third publication would mean a record was not removed or not left alone.
    bus.publish.side_effect = [outcome, outcome]
    queue = await _filled(_event("a"), _event("b"), event_bus=bus)

    if fails:
        result = await queue.auto_replay(batch_size=2, max_retries=1, force=True)
        assert result == (0, 2)
    else:
        assert await queue.auto_replay(batch_size=1) == (2, 0)
    assert queue.size == 0


async def test_forced_failures_add_up_over_batches(pauses: list[float]) -> None:
    bus = AsyncMock()
    bus.publish.side_effect = [OSError("a"), OSError("b")]
    queue = await _filled(_event("a"), _event("b"), event_bus=bus)

    assert await queue.auto_replay(batch_size=1, max_retries=1, force=True) == (0, 2)

    assert bus.publish.await_count == 2


async def test_one_failing_run_handles_twenty_events_and_drops_on_third_try(
    pauses: list[float],
) -> None:
    bus = AsyncMock()
    bus.publish.side_effect = OSError("down")
    queue = await _filled(*(_event(f"e{index}") for index in range(25)), event_bus=bus)

    assert await queue.auto_replay() == (0, 20)
    assert await queue.auto_replay() == (0, 20)
    assert queue.size == 25
    with captured_log_events(event_dlq) as events:
        assert await queue.auto_replay() == (0, 20)

    assert queue.size == 5
    assert _logged(events, "Event permanently failed DLQ replay")[0] == {
        "event": "Event permanently failed DLQ replay",
        "event_type": "test.event",
        "retry_count": 3,
        "error_type": "OSError",
        "log_level": "error",
    }


@pytest.mark.parametrize(
    ("previous", "options", "expected"),
    [
        (0, {}, [0.45, 0.01]),
        (2, {}, [1.05, 0.01]),
        (9, {}, [5.0, 0.01]),
        (0, {"rate_limit_delay": 0.5}, [0.45, 0.5]),
        (0, {"rate_limit_delay": 0}, [0.45]),
        (0, {"base_backoff": 0, "jitter": 0, "rate_limit_delay": 0}, []),
    ],
    ids=["first", "third", "capped", "rate", "no_rate", "no_backoff"],
)
async def test_failed_replay_backs_off_exponentially_up_to_a_limit(
    monkeypatch: pytest.MonkeyPatch,
    pauses: list[float],
    previous: int,
    options: dict,
    expected: list[float],
) -> None:
    ranges: list[tuple[float, float]] = []

    def pick(low: float, high: float) -> float:
        ranges.append((low, high))
        return 0.25 if high else 0.0

    monkeypatch.setattr(event_dlq.random, "uniform", pick)
    bus = AsyncMock()
    bus.publish.side_effect = OSError("down")
    queue = await _filled(_event(), event_bus=bus)
    (item,) = await queue.get_all()
    item.retry_count = previous

    await queue.auto_replay(max_retries=20, **options)

    assert ranges == [(0, options.get("jitter", 0.1))]
    assert pauses == pytest.approx(expected)
