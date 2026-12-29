"""Cross-worker deduplication tests for the periodic cleanup scheduler."""

from __future__ import annotations

import asyncio
import datetime as dt
from datetime import UTC, datetime, tzinfo
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.core import lifespan
from app.core import nats_broker as nats_broker_module
from app.core.nats_broker import NatsTaskBroker, broker


class _StopAfterPublishEvent:
    """Stop event that stays unset during jitter and triggers right after publish."""

    def __init__(self) -> None:
        self.published = False

    def is_set(self) -> bool:
        return self.published

    async def wait(self) -> None:
        if not self.published:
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


async def _run_scheduler_once(
    monkeypatch: pytest.MonkeyPatch, instant: datetime
) -> dict[str, str]:
    _freeze_datetime(monkeypatch, instant)
    stop_event = _StopAfterPublishEvent()
    published: dict[str, str] = {}

    async def _record_publish(
        subject: str,
        payload: Any,
        *,
        headers: dict[str, str] | None = None,
    ) -> None:
        stop_event.published = True
        assert headers is not None
        assert subject not in published
        published[subject] = headers["Nats-Msg-Id"]

    fake_js = MagicMock()
    fake_js.publish = AsyncMock(side_effect=_record_publish)

    monkeypatch.setattr(lifespan.random, "uniform", lambda _a, _b: 0.0)
    monkeypatch.setattr(lifespan, "_SCHEDULER_STOP", stop_event)
    monkeypatch.setattr(broker, "_js", fake_js)
    monkeypatch.setattr(
        broker, "enqueue", NatsTaskBroker.enqueue.__get__(broker, NatsTaskBroker)
    )

    await asyncio.wait_for(lifespan._periodic_scheduler_loop(), timeout=5.0)
    return published


@pytest.mark.asyncio
async def test_periodic_scheduler_uses_stable_msg_id_per_utc_hour(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    same_hour = datetime(2026, 11, 29, 3, 15, tzinfo=UTC)
    next_hour = datetime(2026, 11, 29, 4, 15, tzinfo=UTC)

    first_run = await _run_scheduler_once(monkeypatch, same_hour)
    second_run = await _run_scheduler_once(monkeypatch, same_hour)
    third_run = await _run_scheduler_once(monkeypatch, next_hour)

    assert len(first_run) == 4
    assert first_run == second_run
    assert set(third_run) == set(second_run)
    for subject, msg_id in third_run.items():
        assert msg_id != second_run[subject]


@pytest.mark.asyncio
async def test_task_queue_stream_config_sets_one_hour_duplicate_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    test_broker = NatsTaskBroker()
    fake_js = MagicMock()
    fake_js.add_stream = AsyncMock()
    fake_js.update_stream = AsyncMock()

    fake_client = MagicMock()
    fake_client.connect = AsyncMock()
    fake_client.jetstream = MagicMock(return_value=fake_js)

    monkeypatch.setattr(nats_broker_module, "NATS", lambda: fake_client)

    await test_broker.connect()

    configs = {
        call.kwargs["config"].name: call.kwargs["config"]
        for call in fake_js.add_stream.await_args_list
    }
    assert "TASK_QUEUE" in configs
    assert configs["TASK_QUEUE"].duplicate_window == 3600


_HOURLY_TASK_NAMES = (
    "cleanup_stories_task",
    "cleanup_password_reset_tokens_task",
    "cleanup_email_change_tokens_task",
    "cleanup_mfa_challenges_task",
)


@pytest.mark.asyncio
async def test_periodic_scheduler_formats_exact_msg_id_and_resets_context_var(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    instant = datetime(2026, 11, 29, 3, 15, tzinfo=UTC)

    published = await _run_scheduler_once(monkeypatch, instant)

    expected = {
        f"{broker._subject_prefix}.app.tasks.cleanups.{name}": (
            f"periodic:{name}:2026-333-3"
        )
        for name in _HOURLY_TASK_NAMES
    }
    assert published == expected
