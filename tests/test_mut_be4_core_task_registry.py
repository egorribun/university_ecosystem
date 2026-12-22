"""Mutation tests for app.core.task_registry."""

from __future__ import annotations

import asyncio
import logging
from unittest.mock import patch

import pytest

from app.core.task_registry import TaskRegistry


def _logged_messages(caplog: pytest.LogCaptureFixture, level: int) -> list[str]:
    messages: list[str] = []
    for record in caplog.records:
        if record.levelno != level:
            continue
        if isinstance(record.msg, dict) and isinstance(record.msg.get("message"), str):
            messages.append(record.msg["message"])
        else:
            messages.append(record.getMessage())
    return messages


@pytest.mark.asyncio
async def test_create_task_preserves_explicit_name() -> None:
    registry = TaskRegistry()

    async def work() -> int:
        return 42

    task = registry.create_task(work(), name="alpha-worker")
    assert task.get_name() == "alpha-worker"
    assert await task == 42


@pytest.mark.asyncio
async def test_on_done_logs_exact_error_message_name_and_exception(
    caplog: pytest.LogCaptureFixture,
) -> None:
    registry = TaskRegistry()
    boom = RuntimeError("worker exploded")
    callbacks_done = asyncio.Event()

    async def fail() -> None:
        raise boom

    with caplog.at_level(logging.ERROR, logger="app.core.task_registry"):
        task = registry.create_task(fail(), name="boom-worker")
        task.add_done_callback(lambda _t: callbacks_done.set())
        with pytest.raises(RuntimeError) as exc_info:
            await task
        await callbacks_done.wait()

    assert exc_info.value is boom
    error_records = [
        record for record in caplog.records if record.levelno == logging.ERROR
    ]
    assert "Background task 'boom-worker' failed unexpectedly" in _logged_messages(
        caplog, logging.ERROR
    )
    assert any(
        (
            isinstance(record.msg, dict)
            and record.msg.get("exception", {}).get("type") == "RuntimeError"
        )
        or (record.exc_info is not None and record.exc_info[1] is boom)
        for record in error_records
    )


@pytest.mark.asyncio
async def test_shutdown_uses_default_timeout_and_logs_pending_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    registry = TaskRegistry()
    gate = asyncio.Event()
    observed_timeouts: list[float | None] = []

    async def wait_for_gate() -> None:
        await gate.wait()

    async def capture_wait(
        tasks: tuple[asyncio.Task[object], ...],
        *,
        timeout: float | None = None,
    ) -> tuple[set[asyncio.Task[object]], set[asyncio.Task[object]]]:
        observed_timeouts.append(timeout)
        return set(), set(tasks)

    task = registry.create_task(wait_for_gate(), name="pending-worker")
    try:
        with (
            patch("app.core.task_registry.asyncio.wait", side_effect=capture_wait),
            caplog.at_level(logging.WARNING, logger="app.core.task_registry"),
        ):
            await registry.shutdown()
    finally:
        gate.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    assert observed_timeouts == [30.0]
    assert (
        "TaskRegistry.shutdown: 1 task(s) did not finish within 30.0s; "
        "retaining pending tasks until completion."
    ) in _logged_messages(caplog, logging.WARNING)
