"""Behavioural tests for the Redis rate-limit circuit breaker."""

from __future__ import annotations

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


def test_circuit_breaker_can_disable_prometheus_metrics(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [300.0]
    monkeypatch.setattr(cb_module, "time", SimpleNamespace(monotonic=lambda: clock[0]))

    baseline_owner = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=10.0)
    try:
        baseline_owner.record_failure()
        clock[0] = 310.0
        assert baseline_owner.state is CircuitState.HALF_OPEN

        gauge_before = _gauge_value()
        open_before = _transition_count("CLOSED", "OPEN")
        half_before = _transition_count("OPEN", "HALF_OPEN")
        close_before = _transition_count("HALF_OPEN", "CLOSED")

        breaker = RedisCircuitBreaker(
            failure_threshold=1,
            recovery_timeout=10.0,
            record_metrics=False,
            transition_event="dlq_circuit_breaker_transition",
        )
        assert breaker.state is CircuitState.CLOSED
        assert _gauge_value() == gauge_before

        with captured_log_events(cb_module, "_log") as events:
            breaker.record_failure()
            assert breaker.state is CircuitState.OPEN
            assert _gauge_value() == gauge_before
            assert _transition_count("CLOSED", "OPEN") == open_before

            clock[0] = 320.0
            assert breaker.state is CircuitState.HALF_OPEN
            assert _gauge_value() == gauge_before
            assert _transition_count("OPEN", "HALF_OPEN") == half_before

            probe = breaker.admit_request()
            assert probe.allowed is True
            breaker.record_success(probe)
            assert breaker.state is CircuitState.CLOSED
            assert _gauge_value() == gauge_before
            assert _transition_count("HALF_OPEN", "CLOSED") == close_before

        assert [entry["event"] for entry in events] == [
            "dlq_circuit_breaker_transition"
        ] * 3
        assert "rate_limit_circuit_breaker_transition" not in {
            entry["event"] for entry in events
        }

        breaker.reset_for_testing()
        assert breaker.state is CircuitState.CLOSED
        assert _gauge_value() == gauge_before
    finally:
        baseline_owner.reset_for_testing()
