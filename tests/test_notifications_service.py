import asyncio
import datetime as dt
import secrets
import typing
import unittest.mock
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any, cast

import pytest
from sqlalchemy import delete, event, select
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.auth.security import get_password_hash
from app.core.config import settings
from app.core.events import EventCreated, NewsCreated, NotificationsRequested
from app.models import (
    Group,
    Notification,
    NotificationDelivery,
    PushSubscription,
    Schedule,
    User,
)
from app.models.domain_events import StoredEvent
from app.services import notifications as notifications_module
from app.services import webpush as webpush_module
from app.services.notifications import core as notifications_core
from app.services.notifications import (
    create_notifications_for_users,
    is_user_in_quiet_hours,
    prepare_push_payload_for_user,
)
from app.services.notifications import delivery as notifications_delivery
from app.services.notifications import (
    schedule_reminders as notifications_schedule_reminders,
)
from app.services.webpush import WebPushResult
from app.workers import notifications as notifications_worker
from tests.helpers.schedule_lessons import FIXED_MONDAY_UTC


def _reset_vapid_cache() -> None:
    for cached in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
        settings.__dict__.pop(cached, None)


@contextmanager
def _count_queries(session):
    queries = 0
    engine = session.bind
    if engine is None:
        yield lambda: queries
        return

    sync_engine = engine.sync_engine

    def _before_cursor_execute(
        _conn, _cursor, _statement, _parameters, _context, _executemany
    ) -> None:
        nonlocal queries
        queries += 1

    event.listen(sync_engine, "before_cursor_execute", _before_cursor_execute)
    try:
        yield lambda: queries
    finally:
        event.remove(sync_engine, "before_cursor_execute", _before_cursor_execute)


@pytest.fixture
def configured_push_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> typing.Generator[None]:
    _reset_vapid_cache()
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    monkeypatch.setattr(settings, "vapid_subject", "mailto:test@example.com")
    yield
    _reset_vapid_cache()


async def _login(async_client, email: str, password: str) -> dict[str, str]:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": password},
    )
    assert response.status_code == 200
    token = response.cookies.get("access_token_v2")
    async_client.cookies.delete("access_token_v2")
    csrf_refresh = await async_client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == 200
    return {"Authorization": f"Bearer {token}", "X-Query-Budget": "15"}


def test_is_user_in_quiet_hours_crosses_midnight():
    from app.models.users import UserPreferences

    user = User(
        preferences=UserPreferences(
            dnd_enabled=True, dnd_start=dt.time(22, 0), dnd_end=dt.time(7, 0)
        ),
        _allow_system_managed_assignment=True,
    )
    assert is_user_in_quiet_hours(user, now_time=dt.time(23, 15)) is True
    assert is_user_in_quiet_hours(user, now_time=dt.time(6, 45)) is True
    assert is_user_in_quiet_hours(user, now_time=dt.time(12, 0)) is False


def test_is_user_in_quiet_hours_uses_user_timezone(monkeypatch: pytest.MonkeyPatch):
    from app.models.users import UserPreferences

    user = User(
        preferences=UserPreferences(
            dnd_enabled=True,
            dnd_start=dt.time(21, 0),
            dnd_end=dt.time(6, 0),
            timezone="America/New_York",
        ),
        _allow_system_managed_assignment=True,
    )

    base = dt.datetime(2024, 1, 1, 2, 30, tzinfo=dt.UTC)

    class _FixedDatetime(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return base.replace(tzinfo=None)
            return base.astimezone(tz)

    monkeypatch.setattr(notifications_core.dt, "datetime", _FixedDatetime)
    assert is_user_in_quiet_hours(user) is True


def test_is_user_in_quiet_hours_defaults_to_campus_zone(
    monkeypatch: pytest.MonkeyPatch,
):
    from app.models.users import UserPreferences

    user = User(
        preferences=UserPreferences(
            dnd_enabled=True, dnd_start=dt.time(1, 0), dnd_end=dt.time(5, 0)
        ),
        _allow_system_managed_assignment=True,
    )

    base = dt.datetime(2024, 6, 1, 3, 0, tzinfo=dt.UTC)

    class _UtcDatetime(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return base.replace(tzinfo=None)
            return base.astimezone(tz)

    monkeypatch.setattr(notifications_core.dt, "datetime", _UtcDatetime)
    assert is_user_in_quiet_hours(user) is True

    user.preferences.timezone = "Invalid/Zone"
    assert is_user_in_quiet_hours(user) is True


def test_prepare_push_payload_applies_silent_mode():
    from app.models.users import UserPreferences

    payload = {"title": "Test", "data": {"foo": "bar"}}
    user = User(
        preferences=UserPreferences(
            dnd_enabled=True, dnd_start=dt.time(21, 0), dnd_end=dt.time(6, 0)
        ),
        _allow_system_managed_assignment=True,
    )

    result = prepare_push_payload_for_user(payload, user, now_time=dt.time(22, 30))

    assert result is not payload
    assert result["silent"] is True
    assert result["vibrate"] == []
    assert result["renotify"] is False
    assert result["requireInteraction"] is False
    assert result["data"]["foo"] == "bar"
    assert result["data"]["dnd_suppressed"] is True
    assert "silent" not in payload


def test_prepare_push_payload_keeps_original_when_outside_interval():
    from app.models.users import UserPreferences

    payload = {"title": "Test outside", "data": {"foo": "bar"}}
    user = User(
        preferences=UserPreferences(
            dnd_enabled=True, dnd_start=dt.time(22, 0), dnd_end=dt.time(7, 0)
        ),
        _allow_system_managed_assignment=True,
    )

    result = prepare_push_payload_for_user(payload, user, now_time=dt.time(15, 0))

    assert "silent" not in result
    assert result["data"]["foo"] == "bar"
    assert "dnd_suppressed" not in result["data"]


@pytest.mark.asyncio
async def test_create_notifications_records_webpush_deliveries(
    db_session,
    user_factory,
    configured_push_settings,
    monkeypatch: pytest.MonkeyPatch,
):
    user = await user_factory()
    subscription = PushSubscription(
        user_id=user.id,
        endpoint="https://push.example.test/sub-1",
        p256dh="key-1",
        auth="auth-1",
        topics=["system"],
    )
    db_session.add(subscription)
    await db_session.commit()

    def _fake_send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "send_web_push", _fake_send)

    async def _fake_process_results(_results):
        pass

    monkeypatch.setattr(webpush_module, "process_push_results", _fake_process_results)

    created = await create_notifications_for_users(
        db_session,
        title="Hello",
        body="World",
        url="/hello",
        user_ids=[user.id],
        topic="system",
    )

    assert created == 1

    notifications = (
        (
            await db_session.execute(
                select(Notification).where(Notification.user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert len(notifications) == 1

    deliveries = (
        (await db_session.execute(select(NotificationDelivery))).scalars().all()
    )
    assert len(deliveries) == 1
    delivery = deliveries[0]
    assert delivery.notification_id == notifications[0].id
    assert delivery.channel == "webpush"
    assert delivery.status == "sent"
    assert delivery.status_code == 201
    assert delivery.delivered_at is not None
    assert delivery.attempted_at is not None


@pytest.mark.asyncio
async def test_outbox_only_creation_persists_push_metadata_without_sending(
    db_session, user_factory, configured_push_settings, monkeypatch
) -> None:
    user = await user_factory()
    db_session.add(
        PushSubscription(
            user_id=user.id,
            endpoint="https://push.example.test/deferred",
            p256dh="key",
            auth="auth",
            topics=["system.release"],
        )
    )
    await db_session.commit()
    send = unittest.mock.Mock(side_effect=AssertionError("push before commit"))
    monkeypatch.setattr(webpush_module, "send_web_push", send)

    created = await create_notifications_for_users(
        db_session,
        title="Platform version 9.0.0 is available",
        type="system.message",
        user_ids=[user.id],
        topic="system.release",
        payload_data={"category": "system", "version": "9.0.0", "groupId": user.id},
        push_via_outbox_only=True,
    )

    assert created == 1
    send.assert_not_called()
    assert (
        await db_session.execute(select(NotificationDelivery))
    ).scalars().all() == []
    notifications = (await db_session.execute(select(Notification))).scalars().all()
    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == "notification.delivery_requested"
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(notifications) == len(events) == 1
    assert events[0].payload["notification_ids"] == [str(notifications[0].id)]
    assert events[0].payload["payload_data"] == {
        "category": "system",
        "version": "9.0.0",
        "groupId": str(user.id),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("outbox_only", [True, False])
async def test_queued_reminder_push_keeps_its_button(
    db_session, user_factory, configured_push_settings, monkeypatch, outbox_only
) -> None:
    user = await user_factory()
    db_session.add(
        PushSubscription(
            user_id=user.id,
            endpoint="https://push.example.test/button",
            p256dh="key",
            auth="auth",
            topics=["schedule"],
        )
    )
    await db_session.commit()
    sent: list[dict[str, Any]] = []

    async def _send(sub, payload):
        sent.append(payload)
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    button = {"action": "open-schedule", "title": "Open schedule", "url": "/schedule"}

    await create_notifications_for_users(
        db_session,
        title="Lesson soon",
        type="schedule.reminder",
        url="/schedule",
        user_ids=[user.id],
        topic="schedule",
        actions=[{**button, "unknown": "left out"}, {"action": "no-title"}],
        push_via_outbox_only=outbox_only,
    )
    await db_session.commit()

    stored = (
        await db_session.execute(
            select(StoredEvent).where(
                StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
            )
        )
    ).scalar_one()
    assert stored.payload["actions"] == [button]

    if outbox_only:
        assert sent == []
        outcome = await notifications_delivery.redeliver_notifications(
            db_session,
            notification_ids=stored.payload["notification_ids"],
            actions=stored.payload["actions"],
        )
        assert outcome.sent == 1

    assert len(sent) == 1
    # What the service worker receives: the button and the address it opens.
    wire, _meta = webpush_module._normalize_payload(sent[0])
    assert wire["options"]["actions"] == [
        {"action": "open-schedule", "title": "Open schedule"}
    ]
    assert wire["data"]["actionUrls"] == {"open-schedule": "/schedule"}


@pytest.mark.asyncio
@pytest.mark.parametrize("outbox_only", [True, False])
async def test_reminder_push_localizes_action_titles_per_recipient(
    db_session, user_factory, configured_push_settings, monkeypatch, outbox_only
) -> None:
    ru_user = await user_factory(notification_language="ru")
    en_user = await user_factory(notification_language="en")
    unset_user = await user_factory()
    ru_endpoint = "https://push.example.test/action-ru"
    en_endpoint = "https://push.example.test/action-en"
    unset_endpoint = "https://push.example.test/action-unset"
    db_session.add_all(
        [
            PushSubscription(
                user_id=ru_user.id,
                endpoint=ru_endpoint,
                p256dh="key-ru",
                auth="auth-ru",
                topics=["schedule.changed"],
            ),
            PushSubscription(
                user_id=en_user.id,
                endpoint=en_endpoint,
                p256dh="key-en",
                auth="auth-en",
                topics=["schedule.changed"],
            ),
            PushSubscription(
                user_id=unset_user.id,
                endpoint=unset_endpoint,
                p256dh="key-unset",
                auth="auth-unset",
                topics=["schedule.changed"],
            ),
        ]
    )
    await db_session.commit()
    sent_by_endpoint: dict[str, dict[str, Any]] = {}

    async def _send(sub, payload):
        sent_by_endpoint[sub.endpoint] = payload
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    button = {
        "action": "open-schedule",
        "title": "Открыть расписание",
        "title_en": "Open schedule",
        "url": "/schedule",
    }
    # A button without an English title keeps its one title for everybody.
    plain = {"action": "details", "title": "Details", "url": "/details"}

    await create_notifications_for_users(
        db_session,
        title="Lesson soon",
        type="schedule.reminder",
        url="/schedule",
        user_ids=[ru_user.id, en_user.id, unset_user.id],
        topic="schedule.changed",
        actions=[button, plain],
        push_via_outbox_only=outbox_only,
    )
    await db_session.commit()

    stored = (
        await db_session.execute(
            select(StoredEvent).where(
                StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
            )
        )
    ).scalar_one()
    assert stored.payload["actions"] == [button, plain]

    if outbox_only:
        assert sent_by_endpoint == {}
        outcome = await notifications_delivery.redeliver_notifications(
            db_session,
            notification_ids=stored.payload["notification_ids"],
            actions=stored.payload["actions"],
        )
        assert outcome.sent == 3

    assert set(sent_by_endpoint) == {ru_endpoint, en_endpoint, unset_endpoint}
    for endpoint, expected_title in (
        (ru_endpoint, "Открыть расписание"),
        (en_endpoint, "Open schedule"),
        (unset_endpoint, "Открыть расписание"),
    ):
        sent_payload = sent_by_endpoint[endpoint]
        assert sent_payload["actions"][0]["title"] == expected_title
        assert "title_en" not in sent_payload["actions"][0]
        wire, _meta = webpush_module._normalize_payload(sent_payload)
        assert wire["options"]["actions"] == [
            {"action": "open-schedule", "title": expected_title},
            {"action": "details", "title": "Details"},
        ]
        assert wire["data"]["actionUrls"] == {
            "open-schedule": "/schedule",
            "details": "/details",
        }


@pytest.mark.asyncio
async def test_outbox_only_push_without_extra_metadata_stores_null_payload(
    db_session, user_factory, monkeypatch
) -> None:
    user = await user_factory()
    monkeypatch.setattr(notifications_delivery, "_is_push_configured", lambda: True)

    created = await create_notifications_for_users(
        db_session,
        title="Reminder",
        user_ids=[user.id],
        push_via_outbox_only=True,
    )

    assert created == 1
    events = (await db_session.execute(select(StoredEvent))).scalars().all()
    assert len(events) == 1
    assert events[0].payload["payload_data"] is None
    # A request without buttons keeps the shape the previous release stored.
    assert "actions" not in events[0].payload


@pytest.mark.asyncio
async def test_direct_push_producer_keeps_legacy_outbox_payload_shape(
    db_session, user_factory, monkeypatch
) -> None:
    user = await user_factory()
    monkeypatch.setattr(notifications_delivery, "_is_push_configured", lambda: True)

    created = await create_notifications_for_users(
        db_session,
        title="Reminder",
        user_ids=[user.id],
        payload_data={"groupId": user.id},
    )

    assert created == 1
    events = (await db_session.execute(select(StoredEvent))).scalars().all()
    assert len(events) == 1
    assert "payload_data" not in events[0].payload


@pytest.mark.asyncio
async def test_create_notifications_records_skip_without_credentials(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(settings, "vapid_public_key", "")
    monkeypatch.setattr(settings, "vapid_private_key", "")
    _reset_vapid_cache()

    user = await user_factory()

    created = await create_notifications_for_users(
        db_session,
        title="No Push",
        body="Missing credentials",
        user_ids=[user.id],
        topic="system",
    )

    assert created == 1

    deliveries = (
        (await db_session.execute(select(NotificationDelivery))).scalars().all()
    )
    # Audit (2026-03-15): Delivery rows are no longer created when push is unconfigured.
    assert len(deliveries) == 0
    _reset_vapid_cache()


@pytest.mark.asyncio
async def test_generate_schedule_reminders_query_count_constant(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
):
    group = Group(name="G1")
    db_session.add(group)
    await db_session.commit()
    await db_session.refresh(group)

    await user_factory(group_id=group.id)

    async def _fake_create(*_args, **_kwargs) -> int:
        return 0

    monkeypatch.setattr(
        notifications_schedule_reminders,
        "create_notifications_for_users",
        _fake_create,
    )

    async def _prepare_lessons(count: int) -> None:
        await db_session.execute(delete(Schedule))
        await db_session.commit()
        now = dt.datetime.now(dt.UTC)
        lessons = [
            Schedule(
                group_id=group.id,
                subject=f"Subject {idx}",
                teacher="Teacher",
                room="101",
                weekday="monday",
                start_time=now + dt.timedelta(minutes=idx + 1),
                end_time=now + dt.timedelta(minutes=idx + 2),
            )
            for idx in range(count)
        ]
        db_session.add_all(lessons)
        await db_session.commit()

    async def _run_with_count(count: int) -> int:
        await _prepare_lessons(count)
        with _count_queries(db_session) as get_count:
            await notifications_module.generate_schedule_reminders(
                db_session, window_minutes=15
            )
        return cast(int, get_count())

    single_count = await _run_with_count(1)
    many_count = await _run_with_count(5)

    assert single_count == many_count


@pytest.mark.asyncio
async def test_generate_schedule_reminders_handles_duplicate_titles(
    db_session, user_factory, schedule_reminder_now
):
    group = Group(name="G2")
    db_session.add(group)
    await db_session.commit()
    await db_session.refresh(group)

    user = await user_factory(group_id=group.id)

    now = schedule_reminder_now
    lesson_starts = [now + dt.timedelta(minutes=offset) for offset in (5, 10)]
    lessons = [
        Schedule(
            group_id=group.id,
            subject="Mathematics",
            teacher="Teacher",
            room="201",
            weekday=start.strftime("%A").lower(),
            start_time=start,
            end_time=start + dt.timedelta(minutes=50),
        )
        for start in lesson_starts
    ]
    db_session.add_all(lessons)
    await db_session.commit()

    created = await notifications_module.generate_schedule_reminders(
        db_session, window_minutes=30
    )

    assert created == 2

    notifications = (
        (
            await db_session.execute(
                select(Notification).where(Notification.user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert len(notifications) == 2
    dedupe_keys = {note.dedupe_key for note in notifications}
    assert len(dedupe_keys) == 2
    assert all(key and key.startswith("schedule-reminder") for key in dedupe_keys)

    repeat_created = await notifications_module.generate_schedule_reminders(
        db_session, window_minutes=30
    )

    assert repeat_created == 0


@pytest.mark.asyncio
async def test_generate_schedule_reminders_skips_inactive_users(
    db_session, user_factory, schedule_reminder_now
):
    group = Group(name="G3")
    db_session.add(group)
    await db_session.commit()
    await db_session.refresh(group)

    active_user = await user_factory(group_id=group.id, is_active=True)
    inactive_user = await user_factory(group_id=group.id, is_active=False)

    now = schedule_reminder_now
    lesson_start = now + dt.timedelta(minutes=10)
    lesson = Schedule(
        group_id=group.id,
        subject="History",
        teacher="Teacher",
        room="301",
        weekday=lesson_start.strftime("%A").lower(),
        start_time=lesson_start,
        end_time=lesson_start + dt.timedelta(minutes=50),
    )
    db_session.add(lesson)
    await db_session.commit()

    created = await notifications_module.generate_schedule_reminders(
        db_session, window_minutes=30
    )

    assert created == 1

    notifications = (
        (
            await db_session.execute(
                select(Notification).where(
                    Notification.user_id.in_([active_user.id, inactive_user.id])
                )
            )
        )
        .scalars()
        .all()
    )

    assert notifications
    assert {note.user_id for note in notifications} == {active_user.id}


@pytest.mark.asyncio
async def test_generate_schedule_reminders_localizes_action_titles_per_recipient(
    db_session,
    user_factory,
    configured_push_settings,
    schedule_reminder_now,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    group = Group(name="Bilingual Reminders")
    db_session.add(group)
    await db_session.commit()
    await db_session.refresh(group)

    ru_user = await user_factory(group_id=group.id, notification_language="ru")
    en_user = await user_factory(group_id=group.id, notification_language="en")
    ru_endpoint = "https://push.example.test/worker-ru"
    en_endpoint = "https://push.example.test/worker-en"
    lesson_start = schedule_reminder_now + dt.timedelta(minutes=10)
    db_session.add_all(
        [
            PushSubscription(
                user_id=ru_user.id,
                endpoint=ru_endpoint,
                p256dh="key-ru",
                auth="auth-ru",
                topics=["schedule.changed"],
            ),
            PushSubscription(
                user_id=en_user.id,
                endpoint=en_endpoint,
                p256dh="key-en",
                auth="auth-en",
                topics=["schedule.changed"],
            ),
            Schedule(
                group_id=group.id,
                subject="Physics",
                teacher="Teacher",
                room="101",
                weekday=lesson_start.strftime("%A").lower(),
                start_time=lesson_start,
                end_time=lesson_start + dt.timedelta(minutes=50),
            ),
        ]
    )
    await db_session.commit()

    sent_by_endpoint: dict[str, dict[str, Any]] = {}

    async def _send(sub, payload):
        sent_by_endpoint[sub.endpoint] = payload
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    created = await notifications_module.generate_schedule_reminders(
        db_session, window_minutes=30
    )
    assert created == 2

    stored = (
        await db_session.execute(
            select(StoredEvent).where(
                StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
            )
        )
    ).scalar_one()
    outcome = await notifications_delivery.redeliver_notifications(
        db_session,
        notification_ids=stored.payload["notification_ids"],
        payload_data=stored.payload.get("payload_data"),
        actions=stored.payload.get("actions"),
    )
    assert outcome.sent == 2
    assert set(sent_by_endpoint) == {ru_endpoint, en_endpoint}
    for endpoint, expected_title in (
        (ru_endpoint, "Открыть расписание"),
        (en_endpoint, "Open schedule"),
    ):
        sent_payload = sent_by_endpoint[endpoint]
        assert sent_payload["actions"][0]["title"] == expected_title
        assert "title_en" not in sent_payload["actions"][0]
        wire, _meta = webpush_module._normalize_payload(sent_payload)
        assert wire["options"]["actions"] == [
            {"action": "open-schedule", "title": expected_title}
        ]
        assert wire["data"]["actionUrls"] == {"open-schedule": "/schedule"}


@pytest.mark.asyncio
async def test_scheduler_loop_logs_failures(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from app.workers import notifications as worker_module

    class _DummySession:
        async def __aenter__(self):
            return object()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    account_id = "4d36db70-b8c3-4fa6-8b58-94fa41dd38c1"

    async def _failing_generate(*_args, **_kwargs):
        raise RuntimeError(f"Could not read schedule for {account_id}")

    async def _cancel_sleep(_seconds: float):
        raise asyncio.CancelledError()

    class _DummyMetrics:
        def __init__(self) -> None:
            self.failures = 0

        def record_failure(self) -> None:
            self.failures += 1

        def record_success(self, _created: int) -> None:
            raise AssertionError("success should not be recorded")

    metrics = _DummyMetrics()

    monkeypatch.setattr(worker_module, "async_session", lambda: _DummySession())
    monkeypatch.setattr(worker_module, "generate_schedule_reminders", _failing_generate)
    monkeypatch.setattr(worker_module.asyncio, "sleep", _cancel_sleep)

    scheduler = worker_module.NotificationsScheduler(
        poll_seconds=3,
        window_minutes=1,
        max_backoff_seconds=30,
        metrics=cast(Any, metrics),
    )

    with pytest.raises(asyncio.CancelledError):
        await scheduler.run_forever()

    assert metrics.failures == 1

    (failure,) = [
        record.getMessage()
        for record in caplog.records
        if "Failed to generate schedule reminders" in record.getMessage()
    ]
    assert account_id not in failure
    assert "Could not read schedule" not in failure
    assert "'error_type': 'RuntimeError'" in failure
    assert "'attempt': 1" in failure
    assert "'backoff_seconds': 6" in failure


@pytest.mark.asyncio
async def test_event_creation_persists_notification_source_event(
    async_client,
    db_session,
    user_factory,
):
    admin = await user_factory(role="admin")
    password = f"Aa9!{secrets.token_urlsafe(24)}"
    admin.hashed_password = await get_password_hash(password)
    await db_session.commit()

    headers = await _login(async_client, admin.email, password)

    starts_at = dt.datetime.now(dt.UTC) + dt.timedelta(hours=1)
    ends_at = starts_at + dt.timedelta(hours=2)

    payload = {
        "title": "Async Event",
        "description": "Test event",
        "starts_at": starts_at.isoformat(),
        "ends_at": ends_at.isoformat(),
    }

    response = await async_client.post("/events?lang=ru", json=payload, headers=headers)
    assert response.status_code == 200
    response_event = response.json()
    event_id = response_event["id"]
    assert response_event["title"] == payload["title"]

    stored_events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == EventCreated.EVENT_TYPE,
                    StoredEvent.aggregate_type == "Event",
                    StoredEvent.aggregate_id == event_id,
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(stored_events) == 1
    stored_event = stored_events[0]
    assert stored_event.payload["event_id_entity"] == event_id
    assert stored_event.payload["locale"] == "ru"
    assert stored_event.status == "pending"
    assert stored_event.processed_at is None


@pytest.mark.asyncio
async def test_news_creation_persists_notification_source_event(
    async_client,
    db_session,
    user_factory,
):
    admin = await user_factory(role="admin")
    password = f"Aa9!{secrets.token_urlsafe(24)}"
    admin.hashed_password = await get_password_hash(password)
    await db_session.commit()

    headers = await _login(async_client, admin.email, password)

    response = await async_client.post(
        "/news?lang=ru",
        json={"title": "Async News", "content": "Hello"},
        headers=headers,
    )
    assert response.status_code == 200
    response_news = response.json()
    news_id = response_news["id"]
    assert response_news["title"] == "Async News"

    stored_events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == NewsCreated.EVENT_TYPE,
                    StoredEvent.aggregate_type == "News",
                    StoredEvent.aggregate_id == news_id,
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(stored_events) == 1
    stored_event = stored_events[0]
    assert stored_event.payload["news_id"] == news_id
    assert stored_event.payload["locale"] == "ru"
    assert stored_event.status == "pending"
    assert stored_event.processed_at is None


@pytest.mark.asyncio
async def test_scheduler_commits_notification_and_outbox_atomically(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
):
    user = await user_factory()
    group = Group(name="Reminder persistence")
    db_session.add(group)
    await db_session.flush()

    user_id = user.id
    group_id = group.id
    user.group_id = group_id

    fixed_now = FIXED_MONDAY_UTC.replace(hour=12)
    lesson_start = fixed_now + dt.timedelta(minutes=4)
    schedule = Schedule(
        group_id=group_id,
        creator_id=user_id,
        subject="Persistence check",
        weekday=fixed_now.strftime("%A").lower(),
        start_time=lesson_start,
        end_time=lesson_start + dt.timedelta(hours=1),
        parity="both",
    )
    db_session.add(schedule)
    await db_session.commit()

    sessions = async_sessionmaker(db_session.bind, expire_on_commit=False)
    monkeypatch.setattr(notifications_worker, "async_session", sessions)
    monkeypatch.setattr(notifications_delivery, "_is_push_configured", lambda: True)

    class _FixedDatetime(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return fixed_now.replace(tzinfo=None)
            return fixed_now.astimezone(tz)

    clock = SimpleNamespace(**vars(dt))
    clock.datetime = _FixedDatetime
    monkeypatch.setattr(notifications_schedule_reminders, "dt", clock)
    monkeypatch.setattr(notifications_delivery, "dt", clock)
    if hasattr(settings, "campus_timezone"):
        monkeypatch.setattr(settings, "campus_timezone", "UTC")

    real_generate = notifications_worker.generate_schedule_reminders

    async def _generate_then_fail_after_flush(db, **kwargs: Any):
        created = await real_generate(db, **kwargs)
        assert created == 1
        await db.flush()
        raise RuntimeError("rollback after reminder and outbox flush")

    monkeypatch.setattr(
        notifications_worker,
        "generate_schedule_reminders",
        _generate_then_fail_after_flush,
    )
    scheduler = notifications_worker.NotificationsScheduler(
        poll_seconds=1,
        window_minutes=10,
        max_backoff_seconds=2,
    )

    with pytest.raises(RuntimeError, match="rollback after reminder and outbox flush"):
        await scheduler.run_once()

    async with sessions() as reader:
        notifications_after_failure = (
            (
                await reader.execute(
                    select(Notification.id).where(
                        Notification.user_id == user_id,
                        Notification.type == "schedule.reminder",
                        Notification.url == "/schedule",
                    )
                )
            )
            .scalars()
            .all()
        )
        outbox_after_failure = (
            (
                await reader.execute(
                    select(StoredEvent.id).where(
                        StoredEvent.event_type == NotificationsRequested.EVENT_TYPE,
                        StoredEvent.aggregate_type == "NotificationBatch",
                    )
                )
            )
            .scalars()
            .all()
        )
    assert notifications_after_failure == []
    assert outbox_after_failure == []

    monkeypatch.setattr(
        notifications_worker, "generate_schedule_reminders", real_generate
    )
    assert await scheduler.run_once() == 1

    async with sessions() as reader:
        persisted_notifications = (
            (
                await reader.execute(
                    select(Notification).where(
                        Notification.user_id == user_id,
                        Notification.type == "schedule.reminder",
                        Notification.url == "/schedule",
                    )
                )
            )
            .scalars()
            .all()
        )
        persisted_outbox = (
            (
                await reader.execute(
                    select(StoredEvent).where(
                        StoredEvent.event_type == NotificationsRequested.EVENT_TYPE,
                        StoredEvent.aggregate_type == "NotificationBatch",
                    )
                )
            )
            .scalars()
            .all()
        )
    assert len(persisted_notifications) == 1
    assert len(persisted_outbox) == 1
    assert persisted_outbox[0].payload["notification_ids"] == [
        str(persisted_notifications[0].id)
    ]

    assert await scheduler.run_once() == 0
    async with sessions() as reader:
        notification_ids = (
            (
                await reader.execute(
                    select(Notification.id).where(
                        Notification.user_id == user_id,
                        Notification.type == "schedule.reminder",
                        Notification.url == "/schedule",
                    )
                )
            )
            .scalars()
            .all()
        )
        outbox_ids = (
            (
                await reader.execute(
                    select(StoredEvent.id).where(
                        StoredEvent.event_type == NotificationsRequested.EVENT_TYPE,
                        StoredEvent.aggregate_type == "NotificationBatch",
                    )
                )
            )
            .scalars()
            .all()
        )
    assert len(notification_ids) == 1
    assert len(outbox_ids) == 1


@pytest.fixture(
    params=[(12, 0), (23, 53)],
    ids=["daytime", "cross-midnight"],
)
def schedule_reminder_now(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> dt.datetime:
    """Exercise weekly fixtures before and across the UTC date boundary.

    The date is a fixed Monday: no lesson can be stored on a Sunday.
    """
    hour, minute = cast(tuple[int, int], request.param)
    fixed_now = FIXED_MONDAY_UTC.replace(hour=hour, minute=minute)

    class _FixedDatetime(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return fixed_now.replace(tzinfo=None)
            return fixed_now.astimezone(tz)

    clock = SimpleNamespace(**vars(dt))
    clock.datetime = _FixedDatetime
    monkeypatch.setattr(notifications_schedule_reminders, "dt", clock)
    monkeypatch.setattr(notifications_delivery, "dt", clock)
    monkeypatch.setattr(settings, "campus_timezone", "UTC")
    return fixed_now
