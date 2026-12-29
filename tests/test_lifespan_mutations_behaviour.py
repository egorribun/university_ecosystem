"""Behaviour checks for periodic scheduler message IDs and failure reporting."""

from __future__ import annotations

import asyncio
import datetime as dt
from collections.abc import Coroutine
from datetime import UTC, datetime, tzinfo
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.core import lifespan
from app.core.nats_broker import _SCHEDULED_MSG_ID, NatsTaskBroker, broker
from tests.helpers.log_events import captured_log_events

_HOURLY_TASK_NAMES = (
    "cleanup_stories_task",
    "cleanup_password_reset_tokens_task",
    "cleanup_email_change_tokens_task",
    "cleanup_mfa_challenges_task",
)


class _StopAfterTickEvent:
    def __init__(self) -> None:
        self.done = False

    def is_set(self) -> bool:
        return self.done

    async def wait(self) -> None:
        if not self.done:
            await asyncio.Event().wait()


def _freeze_datetime(monkeypatch: pytest.MonkeyPatch, instant: datetime) -> None:
    class _DatetimeMeta(type):
        def __instancecheck__(cls, value: object) -> bool:
            return isinstance(value, datetime)

    class _Clock(datetime, metaclass=_DatetimeMeta):
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> datetime:
            if tz is None:
                return instant.replace(tzinfo=None)
            return instant.astimezone(tz)

    monkeypatch.setattr(dt, "datetime", _Clock)


def _observe_child_msg_ids(monkeypatch: pytest.MonkeyPatch) -> list[str | None]:
    original_create_task = asyncio.TaskGroup.create_task
    after_kick: list[str | None] = []

    def _create_observed_task(
        self: asyncio.TaskGroup,
        coro: Coroutine[object, object, object],
    ) -> asyncio.Task[object]:
        async def _run() -> object:
            try:
                return await coro
            finally:
                after_kick.append(_SCHEDULED_MSG_ID.get())

        return original_create_task(self, _run())

    monkeypatch.setattr(asyncio.TaskGroup, "create_task", _create_observed_task)
    return after_kick


@pytest.mark.asyncio
async def test_periodic_scheduler_formats_exact_msg_id_and_resets_context_var(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    instant = datetime(2026, 11, 29, 3, 15, tzinfo=UTC)
    assert instant.timetuple().tm_yday == 333
    _freeze_datetime(monkeypatch, instant)
    stop_event = _StopAfterTickEvent()
    published: dict[str, str] = {}

    async def _record_publish(
        subject: str,
        payload: Any,
        *,
        headers: dict[str, str] | None = None,
    ) -> None:
        del payload
        stop_event.done = True
        assert headers is not None
        published[subject] = headers["Nats-Msg-Id"]

    fake_js = MagicMock()
    fake_js.publish = AsyncMock(side_effect=_record_publish)

    monkeypatch.setattr(lifespan.random, "uniform", lambda _a, _b: 0.0)
    monkeypatch.setattr(lifespan, "_SCHEDULER_STOP", stop_event)
    monkeypatch.setattr(broker, "_js", fake_js)
    monkeypatch.setattr(
        broker, "enqueue", NatsTaskBroker.enqueue.__get__(broker, NatsTaskBroker)
    )
    after_kick = _observe_child_msg_ids(monkeypatch)

    await asyncio.wait_for(lifespan._periodic_scheduler_loop(), timeout=5.0)

    expected = {
        f"{broker._subject_prefix}.app.tasks.cleanups.{name}": (
            f"periodic:{name}:2026-333-3"
        )
        for name in _HOURLY_TASK_NAMES
    }
    assert published == expected
    assert after_kick == [None] * len(_HOURLY_TASK_NAMES)
    assert _SCHEDULED_MSG_ID.get() is None


@pytest.mark.asyncio
async def test_periodic_scheduler_reports_function_name_and_resets_msg_id_on_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    instant = datetime(2026, 11, 29, 3, 15, tzinfo=UTC)
    _freeze_datetime(monkeypatch, instant)
    stop_event = _StopAfterTickEvent()
    counted: list[str] = []
    seen_during_kick: list[str | None] = []

    async def cleanup_stories_task() -> None:
        return None

    async def _failing_kick() -> None:
        seen_during_kick.append(_SCHEDULED_MSG_ID.get())
        stop_event.done = True
        raise RuntimeError("boom")

    cleanup_stories_task.__dict__["kick"] = _failing_kick

    async def _record_publish(
        subject: str,
        payload: Any,
        *,
        headers: dict[str, str] | None = None,
    ) -> None:
        del subject, payload, headers
        stop_event.done = True

    fake_js = MagicMock()
    fake_js.publish = AsyncMock(side_effect=_record_publish)

    monkeypatch.setattr(lifespan.random, "uniform", lambda _a, _b: 0.0)
    monkeypatch.setattr(lifespan, "_SCHEDULER_STOP", stop_event)
    monkeypatch.setattr(broker, "_js", fake_js)
    monkeypatch.setattr(
        broker, "enqueue", NatsTaskBroker.enqueue.__get__(broker, NatsTaskBroker)
    )
    monkeypatch.setattr("app.tasks.cleanups.cleanup_stories_task", cleanup_stories_task)
    monkeypatch.setattr("app.core.metrics.record_background_task_error", counted.append)
    after_kick = _observe_child_msg_ids(monkeypatch)

    with captured_log_events(lifespan, "_logger") as logged:
        await asyncio.wait_for(lifespan._periodic_scheduler_loop(), timeout=5.0)

    assert seen_during_kick == ["periodic:cleanup_stories_task:2026-333-3"]
    assert counted == ["cleanup_stories_task"]
    assert [entry for entry in logged if entry["log_level"] == "error"] == [
        {
            "event": "Cleanup failed for %s",
            "log_level": "error",
            "positional_args": ("cleanup_stories_task",),
            "exc_info": True,
        }
    ]
    assert after_kick == [None] * len(_HOURLY_TASK_NAMES)
    assert _SCHEDULED_MSG_ID.get() is None
