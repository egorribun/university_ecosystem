"""Behaviour tests for edge cases in push notification batch delivery."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

import pytest

from app.services import push_service
from app.services.push_topics import get_allowed_topics
from app.services.webpush import WebPushResult
from tests.helpers.log_events import captured_log_events

if TYPE_CHECKING:
    from collections.abc import Callable


def _sent_result(subscription: SimpleNamespace) -> WebPushResult:
    return WebPushResult(
        subscription_id=subscription.id,
        endpoint="https://push.example.com/item",
        user_id=uuid4(),
        status="sent",
    )


def _quiet_hours_user() -> SimpleNamespace:
    return SimpleNamespace(
        preferences=SimpleNamespace(
            dnd_enabled=True,
            dnd_start=None,
            dnd_end=None,
            timezone="UTC",
        )
    )


async def _yield_turn() -> None:
    loop = asyncio.get_running_loop()
    ready: asyncio.Future[None] = loop.create_future()
    loop.call_soon(ready.set_result, None)
    await ready


@pytest.mark.asyncio
async def test_empty_sequence_returns_empty_without_sending() -> None:
    send_slot = AsyncMock()

    with patch.object(push_service, "send_in_push_slot", new=send_slot):
        results = await push_service.deliver_push_to_subscriptions(
            (), {"title": "Notice"}, topic=None
        )

    assert results == []
    assert send_slot.await_count == 0


@pytest.mark.asyncio
async def test_missing_user_attribute_delivers_unmodified_payload() -> None:
    subscription = SimpleNamespace(id=uuid4(), topics=None)
    assert not hasattr(subscription, "user")
    expected = _sent_result(subscription)
    calls: list[tuple[Callable[..., object], SimpleNamespace, dict[str, object]]] = []

    async def fake_send_slot(
        func: Callable[..., object],
        sub: SimpleNamespace,
        payload: dict[str, object],
    ) -> WebPushResult:
        calls.append((func, sub, payload))
        return expected

    with (
        patch.object(push_service, "send_in_push_slot", new=fake_send_slot),
        captured_log_events(push_service) as events,
    ):
        results = await push_service.deliver_push_to_subscriptions(
            [subscription],
            {"title": "Notice", "body": "Ready"},
            topic=None,
        )

    assert results == [expected]
    assert calls == [
        (
            push_service.send_web_push,
            subscription,
            {"title": "Notice", "body": "Ready"},
        )
    ]
    assert events == []


@pytest.mark.asyncio
async def test_subscription_with_user_in_quiet_hours_receives_silenced_copy() -> None:
    sub_quiet = SimpleNamespace(id=uuid4(), topics=None, user=_quiet_hours_user())
    sub_missing_user = SimpleNamespace(id=uuid4(), topics=None)
    assert not hasattr(sub_missing_user, "user")
    original_payload = {"title": "Alert", "data": {"kind": "notice"}}
    sent_by_id: dict[UUID, dict[str, object]] = {}

    async def fake_send_slot(
        _func: Callable[..., object],
        sub: SimpleNamespace,
        payload: dict[str, object],
    ) -> WebPushResult:
        sent_by_id[sub.id] = payload
        return _sent_result(sub)

    with patch.object(push_service, "send_in_push_slot", new=fake_send_slot):
        results = await push_service.deliver_push_to_subscriptions(
            [sub_quiet, sub_missing_user],
            original_payload,
            topic=None,
        )

    assert [result.subscription_id for result in results] == [
        sub_quiet.id,
        sub_missing_user.id,
    ]
    assert sent_by_id[sub_quiet.id] == {
        "title": "Alert",
        "silent": True,
        "vibrate": [],
        "renotify": False,
        "requireInteraction": False,
        "data": {"kind": "notice", "dnd_suppressed": True},
    }
    assert sent_by_id[sub_missing_user.id] == {
        "title": "Alert",
        "data": {"kind": "notice"},
    }
    assert original_payload == {"title": "Alert", "data": {"kind": "notice"}}


@pytest.mark.asyncio
async def test_mixed_topics_filter_out_non_matching_and_preserve_order() -> None:
    first_topic, second_topic = get_allowed_topics()[:2]
    sub_match_first = SimpleNamespace(id=uuid4(), topics=[first_topic])
    sub_other = SimpleNamespace(id=uuid4(), topics=[second_topic])
    sub_all = SimpleNamespace(id=uuid4(), topics=[])
    sub_match_last = SimpleNamespace(id=uuid4(), topics=[first_topic, second_topic])
    delivered_ids: list[UUID] = []

    async def fake_send_slot(
        _func: Callable[..., object],
        sub: SimpleNamespace,
        _payload: dict[str, object],
    ) -> WebPushResult:
        delivered_ids.append(sub.id)
        return _sent_result(sub)

    with patch.object(push_service, "send_in_push_slot", new=fake_send_slot):
        results = await push_service.deliver_push_to_subscriptions(
            [sub_match_first, sub_other, sub_all, sub_match_last],
            {"title": "Update"},
            topic=first_topic,
        )

    expected_ids = [sub_match_first.id, sub_all.id, sub_match_last.id]
    assert delivered_ids == expected_ids
    assert [result.subscription_id for result in results] == expected_ids


@pytest.mark.asyncio
async def test_all_topics_filtered_out_returns_empty_without_sending() -> None:
    first_topic, second_topic = get_allowed_topics()[:2]
    other_subscription = SimpleNamespace(id=uuid4(), topics=[second_topic])
    send_slot = AsyncMock()

    with patch.object(push_service, "send_in_push_slot", new=send_slot):
        results = await push_service.deliver_push_to_subscriptions(
            [other_subscription],
            {"title": "Update"},
            topic=first_topic,
        )

    assert results == []
    assert send_slot.await_count == 0


@pytest.mark.asyncio
async def test_blank_topic_delivers_to_all_subscriptions() -> None:
    first_topic, second_topic = get_allowed_topics()[:2]
    sub_first = SimpleNamespace(id=uuid4(), topics=[first_topic])
    sub_second = SimpleNamespace(id=uuid4(), topics=[second_topic])

    async def fake_send_slot(
        _func: Callable[..., object],
        sub: SimpleNamespace,
        _payload: dict[str, object],
    ) -> WebPushResult:
        return _sent_result(sub)

    with patch.object(push_service, "send_in_push_slot", new=fake_send_slot):
        results = await push_service.deliver_push_to_subscriptions(
            [sub_first, sub_second],
            {"title": "Announcement"},
            topic="   ",
        )

    assert [result.subscription_id for result in results] == [
        sub_first.id,
        sub_second.id,
    ]


@pytest.mark.asyncio
async def test_one_delivery_exception_keeps_neighbor_results_in_order() -> None:
    sub_first = SimpleNamespace(id=uuid4(), topics=None, user=None)
    sub_fail = SimpleNamespace(id=uuid4(), topics=None)
    sub_third = SimpleNamespace(id=uuid4(), topics=None, user=SimpleNamespace())
    expected_first = _sent_result(sub_first)
    expected_third = _sent_result(sub_third)
    finished_order: list[UUID] = []

    async def fake_send_slot(
        _func: Callable[..., object],
        sub: SimpleNamespace,
        _payload: dict[str, object],
    ) -> WebPushResult:
        if sub.id == sub_first.id:
            await _yield_turn()
            finished_order.append(sub.id)
            return expected_first
        if sub.id == sub_fail.id:
            finished_order.append(sub.id)
            raise RuntimeError("private-detail-value")
        finished_order.append(sub.id)
        return expected_third

    with (
        patch.object(push_service, "send_in_push_slot", new=fake_send_slot),
        captured_log_events(push_service) as events,
    ):
        results = await push_service.deliver_push_to_subscriptions(
            [sub_first, sub_fail, sub_third],
            {"title": "Notice"},
            topic=None,
        )

    assert finished_order[-1] == sub_first.id
    assert len(results) == 3
    assert results[0] is expected_first
    assert results[1].subscription_id == sub_fail.id
    assert results[1].endpoint == "unknown"
    assert results[1].user_id == UUID(int=0)
    assert results[1].status == "error"
    assert results[1].error == "push delivery failed"
    assert results[2] is expected_third
    assert events == [
        {
            "event": "push delivery exception",
            "log_level": "warning",
            "exception_type": "RuntimeError",
        }
    ]


@pytest.mark.asyncio
async def test_custom_concurrency_bounds_simultaneous_deliveries() -> None:
    subscriptions = [SimpleNamespace(id=uuid4(), topics=None) for _ in range(6)]
    active = 0
    peak = 0

    async def fake_send_slot(
        _func: Callable[..., object],
        sub: SimpleNamespace,
        _payload: dict[str, object],
    ) -> WebPushResult:
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await _yield_turn()
        active -= 1
        return _sent_result(sub)

    with patch.object(push_service, "send_in_push_slot", new=fake_send_slot):
        results = await push_service.deliver_push_to_subscriptions(
            subscriptions,
            {"title": "Batch"},
            topic=None,
            concurrency=2,
        )

    assert [result.subscription_id for result in results] == [
        sub.id for sub in subscriptions
    ]
    assert peak == 2
