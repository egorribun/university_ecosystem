"""Behavioural tests for the Redis rate-limit circuit breaker."""

from __future__ import annotations

import asyncio
import gc
import weakref
from collections.abc import Generator
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.core.ratelimit import circuit_breaker as cb_module
from app.core.ratelimit.circuit_breaker import (
    CircuitState,
    RedisCircuitBreaker,
    circuit_state_gauge,
    circuit_transitions_total,
)
from tests.helpers.log_events import captured_log_events


class _YieldToLoop:
    def __await__(self) -> Generator[None]:
        yield


def _gauge_value() -> float:
    for metric in circuit_state_gauge.collect():
        for sample in metric.samples:
            if sample.name == "rate_limit_circuit_state":
                return float(sample.value)
    raise AssertionError("rate_limit_circuit_state sample missing")


def _transition_count(from_state: str, to_state: str) -> float:
    for metric in circuit_transitions_total.collect():
        for sample in metric.samples:
            if (
                sample.name == "rate_limit_circuit_transitions_total"
                and sample.labels == {"from_state": from_state, "to_state": to_state}
            ):
                return float(sample.value)
    return 0.0


def test_transitions_backoff_cap_recovery_metrics_and_logs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1000.0]
    monkeypatch.setattr(cb_module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    stand_in = SimpleNamespace(logger=None)

    open_before = _transition_count("CLOSED", "OPEN")
    half_before = _transition_count("OPEN", "HALF_OPEN")
    reopen_before = _transition_count("HALF_OPEN", "OPEN")
    close_before = _transition_count("HALF_OPEN", "CLOSED")

    with (
        captured_log_events(stand_in) as events,
        patch.object(cb_module, "_log", stand_in.logger),
    ):
        breaker = RedisCircuitBreaker(
            failure_threshold=2,
            recovery_timeout=10.0,
            max_recovery_timeout=25.0,
        )
        assert breaker.state is CircuitState.CLOSED
        assert _gauge_value() == 0.0

        breaker.record_failure()
        assert breaker.state is CircuitState.CLOSED
        breaker.record_success()
        breaker.record_failure()
        assert breaker.state is CircuitState.CLOSED

        breaker.record_failure()
        assert breaker.state is CircuitState.OPEN
        assert _gauge_value() == 1.0
        assert _transition_count("CLOSED", "OPEN") == open_before + 1.0

        clock[0] = 1009.9
        assert breaker.state is CircuitState.OPEN
        assert breaker.admit_request().allowed is False

        clock[0] = 1010.0
        assert breaker.state is CircuitState.HALF_OPEN
        assert _gauge_value() == 2.0
        assert _transition_count("OPEN", "HALF_OPEN") == half_before + 1.0

        probe_one = breaker.admit_request()
        assert probe_one.allowed is True
        assert breaker.admit_request().allowed is False
        breaker.record_failure(probe_one)
        assert breaker.state is CircuitState.OPEN
        assert _transition_count("HALF_OPEN", "OPEN") == reopen_before + 1.0

        clock[0] = 1029.0
        assert breaker.state is CircuitState.OPEN
        clock[0] = 1030.0
        assert breaker.state is CircuitState.HALF_OPEN

        probe_two = breaker.admit_request()
        assert probe_two.allowed is True
        breaker.record_failure(probe_two)
        assert breaker.state is CircuitState.OPEN

        clock[0] = 1054.0
        assert breaker.state is CircuitState.OPEN
        clock[0] = 1055.0
        assert breaker.state is CircuitState.HALF_OPEN

        probe_three = breaker.admit_request()
        assert probe_three.allowed is True
        breaker.record_success(probe_three)
        assert breaker.state is CircuitState.CLOSED
        assert _gauge_value() == 0.0
        assert _transition_count("HALF_OPEN", "CLOSED") == close_before + 1.0

        breaker.record_failure()
        assert breaker.state is CircuitState.CLOSED
        breaker.record_failure()
        assert breaker.state is CircuitState.OPEN
        clock[0] = 1064.9
        assert breaker.state is CircuitState.OPEN
        clock[0] = 1065.0
        assert breaker.state is CircuitState.HALF_OPEN

    assert events[0] == {
        "event": "rate_limit_circuit_breaker_transition",
        "log_level": "info",
        "extra": {
            "from_state": "CLOSED",
            "to_state": "OPEN",
            "failure_count": 2,
            "recovery_timeout": 10.0,
        },
    }
    assert events[1] == {
        "event": "rate_limit_circuit_breaker_transition",
        "log_level": "info",
        "extra": {
            "from_state": "OPEN",
            "to_state": "HALF_OPEN",
            "failure_count": 2,
            "recovery_timeout": 10.0,
        },
    }
    assert events[2] == {
        "event": "rate_limit_circuit_breaker_transition",
        "log_level": "info",
        "extra": {
            "from_state": "HALF_OPEN",
            "to_state": "OPEN",
            "failure_count": 3,
            "recovery_timeout": 20.0,
        },
    }
    assert events[4] == {
        "event": "rate_limit_circuit_breaker_transition",
        "log_level": "info",
        "extra": {
            "from_state": "HALF_OPEN",
            "to_state": "OPEN",
            "failure_count": 4,
            "recovery_timeout": 25.0,
        },
    }
    assert events[6] == {
        "event": "rate_limit_circuit_breaker_transition",
        "log_level": "info",
        "extra": {
            "from_state": "HALF_OPEN",
            "to_state": "CLOSED",
            "failure_count": 4,
            "recovery_timeout": 25.0,
        },
    }


def test_admission_ownership_reuse_and_generation_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [200.0]
    monkeypatch.setattr(cb_module, "time", SimpleNamespace(monotonic=lambda: clock[0]))

    foreign_owner = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=10.0)
    foreign_ticket = foreign_owner.admit_request()

    breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=10.0)
    breaker.record_failure(foreign_ticket)
    assert breaker.state is CircuitState.CLOSED

    two_step = RedisCircuitBreaker(failure_threshold=2, recovery_timeout=10.0)
    single_ticket = two_step.admit_request()
    two_step.record_failure(single_ticket)
    two_step.record_failure(single_ticket)
    assert two_step.state is CircuitState.CLOSED

    old_closed = breaker.admit_request()
    breaker.record_failure()
    assert breaker.state is CircuitState.OPEN
    old_forced_open = breaker.admit_request(force=True)
    assert old_forced_open.allowed is True

    clock[0] = 210.0
    assert breaker.state is CircuitState.HALF_OPEN
    failed_probe = breaker.admit_request()
    assert failed_probe.allowed is True
    breaker.record_failure(failed_probe)
    assert breaker.state is CircuitState.OPEN

    breaker.record_success(old_forced_open)
    assert breaker.state is CircuitState.OPEN

    clock[0] = 230.0
    assert breaker.state is CircuitState.HALF_OPEN
    ok_probe = breaker.admit_request()
    breaker.record_success(ok_probe)
    assert breaker.state is CircuitState.CLOSED

    breaker.record_failure(old_closed)
    assert breaker.state is CircuitState.CLOSED


def test_reset_for_testing_restores_state_generation_and_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [500.0]
    monkeypatch.setattr(cb_module, "time", SimpleNamespace(monotonic=lambda: clock[0]))

    breaker = RedisCircuitBreaker(failure_threshold=2, recovery_timeout=10.0)
    before_open_ticket = breaker.admit_request()
    breaker.record_failure()
    breaker.record_failure()
    assert breaker.state is CircuitState.OPEN

    clock[0] = 510.0
    assert breaker.state is CircuitState.HALF_OPEN
    breaker.abandon_request(breaker.admit_request())
    assert breaker.state is CircuitState.OPEN

    breaker.reset_for_testing()
    assert breaker.state is CircuitState.CLOSED
    assert _gauge_value() == 0.0

    breaker.record_failure(before_open_ticket)
    assert breaker.state is CircuitState.CLOSED

    after_first_reset = breaker.admit_request()
    breaker.reset_for_testing()
    breaker.record_failure(after_first_reset)
    assert breaker.state is CircuitState.CLOSED

    breaker.record_failure()
    assert breaker.state is CircuitState.CLOSED
    breaker.record_failure()
    assert breaker.state is CircuitState.OPEN
    clock[0] = 519.9
    assert breaker.state is CircuitState.OPEN
    clock[0] = 520.0
    assert breaker.state is CircuitState.HALF_OPEN

    probe = breaker.admit_request()
    assert probe.allowed is True
    denied = breaker.admit_request()
    assert denied.allowed is False
    breaker.abandon_request(denied)
    assert breaker.state is CircuitState.HALF_OPEN
    breaker.record_success(probe)
    assert breaker.state is CircuitState.CLOSED
    closed_ticket = breaker.admit_request()
    assert closed_ticket.allowed is True
    breaker.abandon_request(closed_ticket)
    breaker.record_failure()
    assert breaker.state is CircuitState.CLOSED

    single_breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=10.0)
    stale_ticket = single_breaker.admit_request()
    single_breaker.record_failure()
    assert single_breaker.state is CircuitState.OPEN
    single_breaker.reset_for_testing()
    assert single_breaker.state is CircuitState.CLOSED
    single_breaker.record_failure(stale_ticket)
    assert single_breaker.state is CircuitState.CLOSED


def test_sync_and_failing_state_listeners_and_no_loop_async_listener(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [300.0]
    monkeypatch.setattr(cb_module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    stand_in = SimpleNamespace(logger=None)
    seen: list[tuple[CircuitState, CircuitState]] = []
    async_seen: list[tuple[CircuitState, CircuitState]] = []
    boom = RuntimeError("listener boom")

    def failing_listener(_old: CircuitState, _new: CircuitState) -> None:
        raise boom

    def recording_listener(old: CircuitState, new: CircuitState) -> None:
        seen.append((old, new))

    async def async_listener(old: CircuitState, new: CircuitState) -> None:
        async_seen.append((old, new))

    breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=5.0)
    breaker.add_state_listener(failing_listener)
    breaker.add_state_listener(recording_listener)
    breaker.add_state_listener(recording_listener)
    breaker.add_state_listener(async_listener)

    with (
        captured_log_events(stand_in) as events,
        patch.object(cb_module, "_log", stand_in.logger),
    ):
        breaker.record_failure()

    assert breaker.state is CircuitState.OPEN
    assert seen == [(CircuitState.CLOSED, CircuitState.OPEN)]
    assert async_seen == [(CircuitState.CLOSED, CircuitState.OPEN)]
    assert events[1] == {
        "event": "Error executing circuit breaker state listener: %s",
        "log_level": "error",
        "positional_args": (boom,),
        "exc_info": True,
    }


@pytest.mark.asyncio
async def test_async_listener_task_is_retained_until_done_and_released() -> None:
    loop = asyncio.get_running_loop()
    previous_handler = loop.get_exception_handler()
    loop_errors: list[dict[str, object]] = []
    loop.set_exception_handler(lambda _loop, context: loop_errors.append(context))

    gate_refs: list[weakref.ReferenceType[asyncio.Future[None]]] = []
    task_refs: list[weakref.ReferenceType[asyncio.Task[object]]] = []
    completed: list[tuple[CircuitState, CircuitState]] = []

    async def waiting_listener(old: CircuitState, new: CircuitState) -> None:
        gate: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        gate_refs.append(weakref.ref(gate))
        current = asyncio.current_task()
        if current is not None:
            task_refs.append(weakref.ref(current))
        await gate
        completed.append((old, new))

    try:
        breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=30.0)
        breaker.add_state_listener(waiting_listener)
        breaker.record_failure()

        await _YieldToLoop()
        gc.collect()
        gc.collect()
        assert len(gate_refs) == 1
        assert len(task_refs) == 1
        assert gate_refs[0]() is not None
        assert task_refs[0]() is not None

        live_gate = gate_refs[0]()
        assert live_gate is not None
        live_gate.set_result(None)
        del live_gate

        await _YieldToLoop()
        await _YieldToLoop()
        gc.collect()
        gc.collect()

        assert completed == [(CircuitState.CLOSED, CircuitState.OPEN)]
        assert loop_errors == []
        assert task_refs[0]() is None
    finally:
        if gate_refs:
            remaining = gate_refs[0]()
            if remaining is not None and not remaining.done():
                remaining.cancel()
        loop.set_exception_handler(previous_handler)
