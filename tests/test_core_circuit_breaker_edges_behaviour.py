"""Cross-loop wakeup behaviour for CircuitBreaker."""

from __future__ import annotations

import asyncio
import threading

from app.core.circuit_breaker import (
    CircuitBreaker,
    CircuitBreakerConfig,
    CircuitBreakerState,
)

# Upper bound for a hand-over between threads; each wait ends on its event.
_WAIT_LIMIT_SECONDS = 10.0


def _run_loop_tick(loop: asyncio.AbstractEventLoop) -> None:
    loop.call_soon(loop.stop)
    loop.run_forever()


def _drain_and_close_loop[T](
    loop: asyncio.AbstractEventLoop | None,
    task: asyncio.Task[T] | None,
) -> None:
    if loop is None or loop.is_closed():
        return
    if task is not None and not task.done():
        task.cancel()
        _run_loop_tick(loop)
    loop.close()


def test_release_after_closed_waiter_wakes_live_loop() -> None:
    events: list[tuple[str, CircuitBreakerState, CircuitBreakerState]] = []
    holder_entered = threading.Event()
    holder_release = threading.Event()
    holder_errors: list[BaseException] = []

    def on_change(
        service: str,
        old_state: CircuitBreakerState,
        new_state: CircuitBreakerState,
    ) -> None:
        events.append((service, old_state, new_state))
        if new_state is CircuitBreakerState.OPEN:
            holder_entered.set()
            if not holder_release.wait(_WAIT_LIMIT_SECONDS):
                holder_errors.append(TimeoutError("the holder was never released"))

    breaker = CircuitBreaker(
        "closed-loop-skip",
        config=CircuitBreakerConfig(failure_threshold=1),
        on_state_change=on_change,
    )

    def run_holder() -> None:
        async def trip_breaker() -> None:
            try:
                async with breaker:
                    raise ValueError("trip")
            except ValueError:
                return

        try:
            asyncio.run(trip_breaker())
        except BaseException as exc:
            holder_errors.append(exc)
        finally:
            holder_entered.set()

    holder_thread = threading.Thread(target=run_holder, daemon=True)
    closed_loop: asyncio.AbstractEventLoop | None = None
    live_loop: asyncio.AbstractEventLoop | None = None
    live_task: asyncio.Task[None] | None = None

    holder_thread.start()
    try:
        assert holder_entered.wait(_WAIT_LIMIT_SECONDS)
        assert holder_errors == []
        assert breaker.state is CircuitBreakerState.OPEN

        closed_loop = asyncio.new_event_loop()
        closed_task = closed_loop.create_task(breaker.reset())
        _run_loop_tick(closed_loop)
        assert not closed_task.done()
        closed_loop.close()

        live_loop = asyncio.new_event_loop()
        live_task = live_loop.create_task(breaker.reset())
        _run_loop_tick(live_loop)
        assert not live_task.done()

        holder_release.set()
        holder_thread.join(_WAIT_LIMIT_SECONDS)
        assert holder_errors == []
        assert not holder_thread.is_alive()

        _run_loop_tick(live_loop)
        _run_loop_tick(live_loop)

        assert live_task.done() is True
        assert live_task.exception() is None
        assert breaker.state is CircuitBreakerState.CLOSED
        assert breaker.failure_count == 0
        assert breaker.metrics.failed_calls == 1
        assert breaker.metrics.state_transitions == 2
        assert events == [
            (
                "closed-loop-skip",
                CircuitBreakerState.CLOSED,
                CircuitBreakerState.OPEN,
            ),
            (
                "closed-loop-skip",
                CircuitBreakerState.OPEN,
                CircuitBreakerState.CLOSED,
            ),
        ]
    finally:
        holder_release.set()
        holder_thread.join(_WAIT_LIMIT_SECONDS)
        _drain_and_close_loop(live_loop, live_task)
        if closed_loop is not None and not closed_loop.is_closed():
            closed_loop.close()


def test_release_wakes_two_queued_live_loops() -> None:
    events: list[tuple[str, CircuitBreakerState, CircuitBreakerState]] = []
    holder_entered = threading.Event()
    holder_release = threading.Event()
    holder_errors: list[BaseException] = []

    def on_change(
        service: str,
        old_state: CircuitBreakerState,
        new_state: CircuitBreakerState,
    ) -> None:
        events.append((service, old_state, new_state))
        if new_state is CircuitBreakerState.OPEN:
            holder_entered.set()
            if not holder_release.wait(_WAIT_LIMIT_SECONDS):
                holder_errors.append(TimeoutError("the holder was never released"))

    breaker = CircuitBreaker(
        "dual-live-loops",
        config=CircuitBreakerConfig(failure_threshold=1),
        on_state_change=on_change,
    )

    def run_holder() -> None:
        async def trip_breaker() -> None:
            try:
                async with breaker:
                    raise ValueError("trip")
            except ValueError:
                return

        try:
            asyncio.run(trip_breaker())
        except BaseException as exc:
            holder_errors.append(exc)
        finally:
            holder_entered.set()

    async def call_service() -> str:
        async with breaker:
            return "ok"

    holder_thread = threading.Thread(target=run_holder, daemon=True)
    first_loop: asyncio.AbstractEventLoop | None = None
    second_loop: asyncio.AbstractEventLoop | None = None
    first_task: asyncio.Task[None] | None = None
    second_task: asyncio.Task[str] | None = None

    holder_thread.start()
    try:
        assert holder_entered.wait(_WAIT_LIMIT_SECONDS)
        assert holder_errors == []
        assert breaker.state is CircuitBreakerState.OPEN

        first_loop = asyncio.new_event_loop()
        first_task = first_loop.create_task(breaker.reset())
        _run_loop_tick(first_loop)
        assert not first_task.done()

        second_loop = asyncio.new_event_loop()
        second_task = second_loop.create_task(call_service())
        _run_loop_tick(second_loop)
        assert not second_task.done()

        holder_release.set()
        holder_thread.join(_WAIT_LIMIT_SECONDS)
        assert holder_errors == []
        assert not holder_thread.is_alive()

        _run_loop_tick(first_loop)
        _run_loop_tick(first_loop)
        _run_loop_tick(second_loop)
        _run_loop_tick(second_loop)

        assert first_task.done() is True
        assert first_task.exception() is None
        assert second_task.done() is True
        assert second_task.result() == "ok"
        assert breaker.state is CircuitBreakerState.CLOSED
        assert breaker.failure_count == 0
        assert breaker.metrics.total_calls == 2
        assert breaker.metrics.successful_calls == 1
        assert breaker.metrics.failed_calls == 1
        assert breaker.metrics.state_transitions == 2
        assert events == [
            (
                "dual-live-loops",
                CircuitBreakerState.CLOSED,
                CircuitBreakerState.OPEN,
            ),
            (
                "dual-live-loops",
                CircuitBreakerState.OPEN,
                CircuitBreakerState.CLOSED,
            ),
        ]
    finally:
        holder_release.set()
        holder_thread.join(_WAIT_LIMIT_SECONDS)
        _drain_and_close_loop(first_loop, first_task)
        _drain_and_close_loop(second_loop, second_task)
