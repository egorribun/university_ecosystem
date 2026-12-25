"""What a circuit breaker reports: counters, errors, events and callbacks."""

from __future__ import annotations

import asyncio
import uuid

import pytest

import app.core.circuit_breaker as module
from tests.helpers.log_events import captured_log_events

pytestmark = pytest.mark.anyio

CLOSED = module.CircuitBreakerState.CLOSED
OPEN = module.CircuitBreakerState.OPEN
HALF_OPEN = module.CircuitBreakerState.HALF_OPEN


@pytest.fixture
def recorded(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, ...]]:
    calls: list[tuple[str, ...]] = []
    monkeypatch.setattr(
        module.app_metrics,
        "record_circuit_breaker_state",
        lambda service, state: calls.append(("state", service, state)),
    )
    monkeypatch.setattr(
        module.app_metrics,
        "record_circuit_breaker_trip",
        lambda service: calls.append(("trip", service)),
    )
    return calls


def _breaker(**options) -> module.CircuitBreaker:
    callback = options.pop("on_state_change", None)
    return module.CircuitBreaker(
        "scanner",
        config=module.CircuitBreakerConfig(**options),
        on_state_change=callback,
    )


async def _fail(breaker, error: Exception | None = None) -> None:
    with pytest.raises(type(error or OSError())):
        async with breaker:
            raise error or OSError()


async def _succeed(breaker) -> None:
    async with breaker:
        pass


async def test_counters_follow_every_call(recorded) -> None:
    breaker = _breaker(failure_threshold=2, recovery_timeout_seconds=60)
    await _succeed(breaker)
    await _succeed(breaker)
    await _fail(breaker)
    await _fail(breaker)
    for _ in range(2):
        with pytest.raises(module.CircuitBreakerOpenError) as raised:
            await _succeed(breaker)

    assert raised.value.failure_count == 2
    assert raised.value.service_name == "scanner"
    assert 0 < raised.value.remaining_seconds <= 60
    assert str(raised.value).startswith("Circuit breaker for 'scanner' is open.")
    metrics = breaker.metrics
    assert (metrics.total_calls, metrics.successful_calls, metrics.failed_calls) == (
        4,
        2,
        2,
    )
    assert metrics.rejected_calls == 2
    assert metrics.state_transitions == 1
    assert recorded == [("state", "scanner", "open"), ("trip", "scanner")]


async def test_probes_close_the_breaker_and_clear_the_failures(recorded) -> None:
    changes: list[tuple[str, object, object]] = []
    breaker = _breaker(
        failure_threshold=1,
        recovery_timeout_seconds=0,
        success_threshold=2,
        on_state_change=lambda *change: changes.append(change),
    )
    await _fail(breaker)

    await _succeed(breaker)
    assert breaker.state is HALF_OPEN
    await _succeed(breaker)

    assert breaker.state is CLOSED
    assert breaker.failure_count == 0
    assert breaker.metrics.state_transitions == 3
    assert changes == [
        ("scanner", CLOSED, OPEN),
        ("scanner", OPEN, HALF_OPEN),
        ("scanner", HALF_OPEN, CLOSED),
    ]


async def test_success_in_closed_state_clears_the_failure_run(recorded) -> None:
    breaker = _breaker(failure_threshold=3)
    await _fail(breaker)
    await _fail(breaker)

    await _succeed(breaker)

    assert breaker.failure_count == 0


async def test_each_transition_is_logged_with_its_fields(recorded) -> None:
    breaker = _breaker(failure_threshold=1, recovery_timeout_seconds=60)

    with captured_log_events(module) as events:
        await _fail(breaker)

    assert events == [
        {
            "event": "Circuit breaker state transition",
            "log_level": "info",
            "extra": {
                "event": "circuit_breaker_transition",
                "service": "scanner",
                "from_state": "closed",
                "to_state": "open",
                "failure_count": 1,
            },
        }
    ]


async def test_excluded_error_is_logged_and_not_counted(recorded) -> None:
    breaker = _breaker(failure_threshold=1, excluded_exceptions=(KeyError,))

    with captured_log_events(module) as events:
        await _fail(breaker, KeyError("k"))

    assert events == [
        {
            "event": "Circuit breaker ignoring excluded exception",
            "log_level": "debug",
            "extra": {"service": "scanner", "exception_type": "KeyError"},
        }
    ]
    assert (breaker.state, breaker.failure_count) == (CLOSED, 0)
    assert breaker.metrics.failed_calls == 1


async def test_failing_callback_is_logged_and_does_not_stop_the_change(
    recorded,
) -> None:
    def broken(*change: object) -> None:
        raise LookupError("callback")

    breaker = _breaker(on_state_change=broken)

    with captured_log_events(module) as events:
        await breaker.force_open()

    assert breaker.state is OPEN
    assert events[1:] == [
        {
            "event": "Circuit breaker state change callback failed",
            "log_level": "warning",
            "exc_info": True,
            "extra": {"service": "scanner"},
        },
        {
            "event": "Circuit breaker manually opened",
            "log_level": "warning",
            "extra": {"service": "scanner"},
        },
    ]


async def test_manual_reset_closes_and_is_logged(recorded) -> None:
    breaker = _breaker(failure_threshold=1, recovery_timeout_seconds=60)
    await _fail(breaker)

    with captured_log_events(module) as events:
        await breaker.reset()

    assert (breaker.state, breaker.failure_count) == (CLOSED, 0)
    assert events[-1] == {
        "event": "Circuit breaker manually reset",
        "log_level": "info",
        "extra": {"service": "scanner"},
    }


async def test_cancellation_while_leaving_is_passed_on_after_the_count(
    recorded,
) -> None:
    breaker = _breaker()
    entered = asyncio.Event()
    leave = asyncio.Event()

    async def call() -> None:
        async with breaker:
            entered.set()
            await leave.wait()

    task = asyncio.create_task(call())
    await entered.wait()
    await breaker._acquire_state_lock()
    try:
        leave.set()
        for _ in range(3):
            await asyncio.sleep(0)
        task.cancel()
        await asyncio.wait({task}, timeout=0.05)
    finally:
        breaker._release_state_lock()

    with pytest.raises(asyncio.CancelledError):
        await task
    assert breaker.metrics.successful_calls == 1


async def test_registry_keeps_one_breaker_with_its_first_settings(
    recorded, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(module, "_circuit_breakers", {})
    name = f"service-{uuid.uuid4().hex}"
    changes: list[object] = []

    first = await module.get_circuit_breaker(
        name,
        config=module.CircuitBreakerConfig(failure_threshold=1),
        on_state_change=lambda *change: changes.append(change),
    )
    second = await module.get_circuit_breaker(name)
    await _fail(first)

    assert second is first
    assert first.service_name == name
    assert first.state is OPEN
    assert changes == [(name, CLOSED, OPEN)]
    assert module.get_all_circuit_breakers() == {name: first}
