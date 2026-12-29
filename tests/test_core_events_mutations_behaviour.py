"""Behaviour checks for slow durable notification deliveries on the event bus."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest

from app.core import events
from app.core.events import EventBus, NotificationsRequested


def _stall_dispatch_timer(started: asyncio.Event, release: asyncio.Event):
    async def pending_wait(
        tasks: set[asyncio.Task[object]], *, timeout: float
    ) -> tuple[set[asyncio.Task[object]], set[asyncio.Task[object]]]:
        del timeout
        await started.wait()
        release.set()
        return set(), tasks

    return pending_wait


@pytest.mark.asyncio
async def test_durable_notifications_requested_slow_delivery_is_awaited_and_logged() -> (
    None
):
    actions = [{"action": "open", "title": "Open"}]
    event = NotificationsRequested(
        notification_ids=["n1"],
        channel="push",
        actions=actions,
    )
    default_event = NotificationsRequested(notification_ids=["n2"], channel="push")
    bus = EventBus()
    started = asyncio.Event()
    release = asyncio.Event()
    finished = asyncio.Event()
    seen_actions: list[list[dict[str, str]] | None] = []

    async def deliver(evt: NotificationsRequested) -> None:
        started.set()
        await release.wait()
        seen_actions.append(evt.actions)
        finished.set()

    bus.subscribe(event.event_type, deliver)
    with (
        patch.object(
            events.asyncio, "wait", side_effect=_stall_dispatch_timer(started, release)
        ),
        patch.object(events, "logger") as logger,
    ):
        await bus.publish(event, durable=True)

    assert finished.is_set()
    assert event.actions == [{"action": "open", "title": "Open"}]
    assert seen_actions == [[{"action": "open", "title": "Open"}]]
    assert default_event.actions is None
    logger.warning.assert_called_once_with(
        "Durable external delivery exceeded event dispatch timer",
        extra={"event_type": event.event_type, "event_id": event.event_id},
    )
