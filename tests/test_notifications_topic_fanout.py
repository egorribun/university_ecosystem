"""Each notification source persists and dispatches its canonical topic."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select

from app import models
from app.core import database
from app.core.events import (
    EventBus,
    EventCreated,
    NewsCreated,
    NotificationsRequested,
    ScheduleUpdated,
)
from app.models.domain_events import StoredEvent
from app.services import event_handlers, webpush
from app.services.notifications import delivery
from app.services.notifications.system_release import announce_release
from app.workers import outbox


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("source", "topic", "notification_type"),
    [
        ("news", "news.published", "news.new"),
        ("schedule", "schedule.changed", "schedule.change"),
        ("events", "events.published", "events.new"),
        ("release", "system.release", "system.message"),
    ],
)
async def test_topic_fanout_persists_and_dispatches(
    source, topic, notification_type, db_session, user_factory, monkeypatch
) -> None:
    group = models.Group(name="topic fanout")
    db_session.add(group)
    await db_session.flush()
    group_id = group.id
    first = await user_factory(group_id=group_id)
    second = await user_factory(group_id=group_id)
    opted_out = await user_factory(group_id=group_id)
    await user_factory(group_id=group_id, is_active=False)
    users = [first.id, second.id]
    subscribed_users = list(users)
    if source == "schedule":
        other_group = models.Group(name="other topic fanout group")
        db_session.add(other_group)
        await db_session.flush()
        outsider = await user_factory(group_id=other_group.id)
        subscribed_users.append(outsider.id)
    other_topic = "news.published" if topic != "news.published" else "events.published"
    db_session.add_all(
        [
            models.UserPushTopic(user_id=first.id, topics=[topic]),
            models.UserPushTopic(user_id=second.id, topics=[topic]),
            models.UserPushTopic(user_id=opted_out.id, topics=[other_topic]),
        ]
    )
    subscriptions = [
        models.PushSubscription(
            user_id=user_id,
            endpoint=f"https://push.example.test/{uuid.uuid4().hex}",
            p256dh="test-p256dh",
            auth="test-auth",
            topics=[topic],
        )
        for user_id in subscribed_users
    ]
    wrong_topic_subscription = models.PushSubscription(
        user_id=first.id,
        endpoint=f"https://push.example.test/{uuid.uuid4().hex}",
        p256dh="test-p256dh",
        auth="test-auth",
        topics=[other_topic],
    )
    db_session.add_all([*subscriptions, wrong_topic_subscription])
    await db_session.commit()
    subscription_by_user = {sub.user_id: sub.id for sub in subscriptions}

    async def provider(subscription, payload):
        return webpush.WebPushResult(
            subscription_id=subscription.id,
            endpoint=subscription.endpoint,
            user_id=subscription.user_id,
            status="sent",
            status_code=201,
            _binding_version=subscription.binding_version or 0,
        )

    send = AsyncMock(side_effect=provider)
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(webpush, "_send_push_async", send)
    monkeypatch.setattr(webpush, "_ensure_async_sessionmaker", AsyncMock())
    bus = EventBus()
    bus.subscribe(
        NotificationsRequested.EVENT_TYPE, event_handlers.handle_notifications_requested
    )
    monkeypatch.setattr(outbox, "event_bus", bus)

    source_id = uuid.uuid4()
    if source == "news":
        db_session.add(
            models.News(id=source_id, title="Campus news", content="News details")
        )
        await db_session.commit()
        await event_handlers.handle_news_created_notification(
            NewsCreated(news_id=source_id, locale="en")
        )
        expected_url = f"/news/{source_id}"
        extra_key, extra_value = "newsId", str(source_id)
    elif source == "events":
        starts = datetime.now(UTC) + timedelta(days=1)
        db_session.add(
            models.Event(
                id=source_id,
                title="Campus event",
                starts_at=starts,
                ends_at=starts + timedelta(hours=1),
            )
        )
        await db_session.commit()
        await event_handlers.handle_event_created_notification(
            EventCreated(event_id_entity=source_id, locale="en")
        )
        expected_url = f"/events/{source_id}"
        extra_key, extra_value = "eventId", str(source_id)
    elif source == "schedule":
        previous = {"group_id": str(group_id), "subject": "Physics", "room": "101"}
        await event_handlers.handle_schedule_changed(
            ScheduleUpdated(
                schedule_id=source_id,
                previous_state=previous,
                current_state={**previous, "room": "202"},
            )
        )
        expected_url = "/schedule"
        extra_key, extra_value = "lessonId", str(source_id)
    else:
        result = await announce_release(db_session, version="1.4.0")
        assert result.created == 2
        await db_session.commit()
        expected_url = "/"
        extra_key, extra_value = "version", "1.4.0"

    # These producers defer provider I/O until after the notification commits.
    send.assert_not_awaited()
    async with database.async_session() as reader:
        notifications = list((await reader.scalars(select(models.Notification))).all())
        assert len(notifications) == 2
        assert {row.user_id for row in notifications} == set(users)
        assert all(
            row.type == notification_type and row.url == expected_url
            for row in notifications
        )
        notification_by_user = {row.user_id: row.id for row in notifications}
        requests = list(
            (
                await reader.scalars(
                    select(StoredEvent).where(
                        StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
                    )
                )
            ).all()
        )
        assert len(requests) == 1
        request = requests[0]
        assert set(request.payload["notification_ids"]) == {
            str(value) for value in notification_by_user.values()
        }
        assert request.payload["channel"] == "push"
        assert request.payload["payload_data"][extra_key] == extra_value

    await outbox.OutboxWorker()._dispatch_event(request)

    assert send.await_count == 2
    assert {call.args[0].id for call in send.await_args_list} == {
        subscription_by_user[user_id] for user_id in users
    }
    assert {call.args[0].user_id for call in send.await_args_list} == set(users)
    for call in send.await_args_list:
        subscription, payload = call.args
        user_id = subscription.user_id
        assert subscription.id == subscription_by_user[user_id]
        assert payload["topic"] == topic
        assert payload["type"] == notification_type
        assert payload["url"] == expected_url
        assert payload["data"]["notificationId"] == str(notification_by_user[user_id])
        assert payload["data"]["recipientUserId"] == str(user_id)
        assert payload["data"]["topic"] == topic
        assert payload["data"][extra_key] == extra_value

    async with database.async_session() as reader:
        deliveries = list(
            (await reader.scalars(select(models.NotificationDelivery))).all()
        )
        assert {
            (row.notification_id, row.subscription_id, row.status) for row in deliveries
        } == {
            (notification_by_user[user_id], subscription_by_user[user_id], "sent")
            for user_id in users
        }
