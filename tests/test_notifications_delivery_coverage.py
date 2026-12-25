"""Behavior and failure-path tests for notification delivery services.

Targets the previously-uncovered branches of ``create_notifications_for_users``:
user_filter exclusion, push-disabled early return, skipped_no_subscription,
payload badge/tag/actions normalization, skipped_topic, sent/error/exception
delivery rows and the grade-cache invalidation hook.

Harness mirrors tests/test_notifications_service.py (``configured_push_settings``
vapid fixture + ``send_web_push`` monkeypatch via the module-level override the
production code explicitly supports at delivery.py L264-277).
"""

from __future__ import annotations

import asyncio
import typing
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call

import pytest
from sqlalchemy import insert, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models import Notification, NotificationDelivery, PushSubscription
from app.models.users import UserPreferences
from app.services import stats_cache
from app.services import webpush as webpush_module
from app.services.notifications import delivery as notifications_delivery
from app.services.notifications.core import _build_delivery_row
from app.services.notifications.delivery import create_notifications_for_users
from app.services.webpush import WebPushResult
from tests.helpers.log_events import captured_log_events


def _reset_vapid_cache() -> None:
    for cached in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
        settings.__dict__.pop(cached, None)


@pytest.fixture
def push_configured(monkeypatch: pytest.MonkeyPatch) -> typing.Generator[None]:
    _reset_vapid_cache()
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    monkeypatch.setattr(settings, "vapid_subject", "mailto:test@example.com")
    yield
    _reset_vapid_cache()


@pytest.fixture
def push_disabled(monkeypatch: pytest.MonkeyPatch) -> typing.Generator[None]:
    _reset_vapid_cache()
    monkeypatch.setattr(settings, "vapid_public_key", "")
    monkeypatch.setattr(settings, "vapid_private_key", "")
    yield
    _reset_vapid_cache()


async def _add_subscription(db: AsyncSession, user_id: uuid.UUID) -> PushSubscription:
    sub = PushSubscription(
        user_id=user_id,
        endpoint=f"https://push.example.com/{uuid.uuid4().hex}",
        p256dh="p256dh-key",  # pragma: allowlist secret
        auth="auth-key",  # pragma: allowlist secret
        created_at=datetime.now(UTC),
        topics=[],
    )
    db.add(sub)
    await db.flush()
    return sub


async def _add_notification(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    title: str = "Published",
) -> Notification:
    notification = Notification(
        user_id=user_id,
        title=title,
        title_en=f"{title} EN",
        body="Body",
        body_en="Body EN",
        type="news",
        url="/news/42",
        created_at=datetime.now(UTC),
        read=False,
    )
    db.add(notification)
    await db.flush()
    return notification


async def _delivery_rows_for_user(
    db: AsyncSession, user_id: uuid.UUID
) -> list[NotificationDelivery]:
    notif_ids = (
        (
            await db.execute(
                select(Notification.id).where(Notification.user_id == user_id)
            )
        )
        .scalars()
        .all()
    )
    if not notif_ids:
        return []
    rows = await db.execute(
        select(NotificationDelivery).where(
            NotificationDelivery.notification_id.in_(notif_ids)
        )
    )
    return list(rows.scalars().all())


def test_delivery_rows_have_a_uniform_postgresql_insert_shape() -> None:
    """Mixed delivery outcomes must compile as one PostgreSQL multi-row insert.

    SQLAlchemy's PostgreSQL compiler rejects heterogeneous ``values`` mappings
    when one row omits a nullable column that another row supplies.  Broadcast
    fan-out legitimately mixes successful (status code only) and failed
    (detail only) deliveries, so the row builder must include both optional
    columns consistently.
    """

    notification_id = uuid.uuid4()
    created_at = datetime.now(UTC)
    rows = [
        _build_delivery_row(
            notification_id,
            created_at,
            status="sent",
            status_code=201,
        ),
        _build_delivery_row(
            notification_id,
            created_at,
            status="error",
            detail="provider unavailable",
        ),
    ]

    compiled = (
        insert(NotificationDelivery).values(rows).compile(dialect=postgresql.dialect())
    )
    assert "status_code" in compiled.string
    assert "detail" in compiled.string


@pytest.fixture
def no_process_results(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _noop(_results):
        return None

    monkeypatch.setattr(webpush_module, "process_push_results", _noop)


# ---------------------------------------------------------------------------
# Early returns
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_empty_user_ids_returns_zero(db_session):
    created = await create_notifications_for_users(db_session, title="T", user_ids=[])
    assert created == 0


@pytest.mark.asyncio
async def test_user_filter_retaining_user_continues_to_notification_insert(monkeypatch):
    user_id = uuid.uuid4()
    filtered_rows = MagicMock()
    filtered_rows.scalars.return_value.all.return_value = [user_id]
    db = MagicMock()
    db.execute = AsyncMock(side_effect=[filtered_rows, MagicMock()])
    db.flush = AsyncMock()
    db.add = MagicMock()
    monkeypatch.setattr(notifications_delivery, "_is_push_configured", lambda: False)

    def _retain_user(stmt):
        return stmt

    assert (
        await create_notifications_for_users(
            db,
            title="Filtered",
            user_ids=[user_id],
            user_filter=_retain_user,
        )
        == 1
    )
    assert db.execute.await_count == 2


@pytest.mark.asyncio
async def test_user_filter_excluding_all_returns_zero(db_session, user_factory):
    user = await user_factory()

    def _exclude_all(stmt):
        return stmt.where(False)

    created = await create_notifications_for_users(
        db_session,
        title="Filtered",
        user_ids=[user.id],
        user_filter=_exclude_all,
    )
    assert created == 0
    notifs = await _delivery_rows_for_user(db_session, user.id)
    assert notifs == []


@pytest.mark.asyncio
async def test_push_disabled_creates_notifications_without_deliveries(
    db_session, user_factory, push_disabled
):
    user = await user_factory()
    created = await create_notifications_for_users(
        db_session, title="In-app only", user_ids=[user.id]
    )
    assert created == 1
    notif = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    assert notif.title == "In-app only"
    assert await _delivery_rows_for_user(db_session, user.id) == []


# ---------------------------------------------------------------------------
# Push-enabled paths
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_no_subscription_records_skipped_row(
    db_session, user_factory, push_configured
):
    user = await user_factory()
    created = await create_notifications_for_users(
        db_session, title="No subs", user_ids=[user.id]
    )
    assert created == 1
    rows = await _delivery_rows_for_user(db_session, user.id)
    assert [r.status for r in rows] == ["skipped_no_subscription"]


@pytest.mark.asyncio
async def test_sent_path_normalizes_payload(
    db_session, user_factory, push_configured, no_process_results, monkeypatch
):
    user = await user_factory()
    sub = await _add_subscription(db_session, user.id)
    payloads: list[dict] = []

    def _fake_send(s: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        payloads.append(dict(payload))
        return WebPushResult(
            subscription_id=s.id,
            endpoint=s.endpoint,
            user_id=s.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(notifications_delivery, "send_web_push", _fake_send)

    created = await create_notifications_for_users(
        db_session,
        title="Rich",
        body="Body",
        url="/rich",
        badge="/badge.png",
        tag="rich-tag",
        payload_data={"extra": "value", "recipientUserId": "spoofed-recipient"},
        actions=[
            {"action": "open", "title": "Open", "icon": "/i.png", "junk": "drop"},
            {"action": "no-title"},  # filtered: missing title
        ],
        user_ids=[user.id],
        topic="system.release",
    )
    assert created == 1

    rows = await _delivery_rows_for_user(db_session, user.id)
    assert len(rows) == 1
    assert rows[0].status == "sent"
    assert rows[0].delivered_at is not None
    assert rows[0].subscription_id == sub.id

    assert len(payloads) == 1
    sent_payload = payloads[0]
    assert sent_payload["badge"] == "/badge.png"
    assert sent_payload["tag"] == str(sent_payload["data"]["notificationId"])
    assert sent_payload["data"] == {
        "extra": "value",
        "notificationId": str(sent_payload["data"]["notificationId"]),
        "recipientUserId": str(user.id),
        "topic": "system.release",
        "type": None,
        "url": "/rich",
    }
    assert sent_payload["actions"] == [
        {"action": "open", "title": "Open", "icon": "/i.png"}
    ]
    assert sent_payload["topic"] == "system.release"


@pytest.mark.asyncio
async def test_push_delivery_loads_user_preferences_for_quiet_hours(
    db_session: AsyncSession,
    user_factory,
    push_configured,
    no_process_results,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    # `lazy="noload"` caches this as None in the identity map.  Create the
    # preference row independently so the subscription query must refresh the
    # already-loaded relationship to honor quiet hours.
    assert user.preferences is None
    db_session.add(UserPreferences(user_id=user.id, dnd_enabled=True))
    await _add_subscription(db_session, user.id)
    await db_session.flush()
    user_id = user.id
    payloads: list[dict[str, object]] = []

    def _fake_send(s: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        payloads.append(dict(payload))
        return WebPushResult(
            subscription_id=s.id,
            endpoint=s.endpoint,
            user_id=s.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(notifications_delivery, "send_web_push", _fake_send)

    created = await create_notifications_for_users(
        db_session,
        title="Quiet hours delivery",
        user_ids=[user_id],
        type="news",
    )

    assert created == 1
    assert len(payloads) == 1
    assert payloads[0]["silent"] is True
    assert payloads[0]["data"]["dnd_suppressed"] is True


@pytest.mark.asyncio
async def test_error_result_records_error_row(
    db_session, user_factory, push_configured, no_process_results, monkeypatch
):
    user = await user_factory()
    await _add_subscription(db_session, user.id)

    def _fake_send(s: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        return WebPushResult(
            subscription_id=s.id,
            endpoint=s.endpoint,
            user_id=s.user_id,
            status="error",
            status_code=500,
            error="boom",
        )

    monkeypatch.setattr(notifications_delivery, "send_web_push", _fake_send)

    await create_notifications_for_users(db_session, title="Err", user_ids=[user.id])
    rows = await _delivery_rows_for_user(db_session, user.id)
    assert [r.status for r in rows] == ["error"]
    assert rows[0].delivered_at is None
    assert rows[0].detail == "boom"


@pytest.mark.asyncio
async def test_send_exception_records_exception_row(
    db_session, user_factory, push_configured, no_process_results, monkeypatch
):
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)

    def _raise_send(s: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        raise RuntimeError(f"push failed for {s.endpoint}")

    monkeypatch.setattr(notifications_delivery, "send_web_push", _raise_send)

    await create_notifications_for_users(db_session, title="Boom", user_ids=[user.id])
    rows = await _delivery_rows_for_user(db_session, user.id)
    assert [r.status for r in rows] == ["error"]
    assert rows[0].detail is not None
    assert rows[0].detail.startswith("exception:")
    assert subscription.endpoint not in rows[0].detail
    if rows[0].subscription_id != subscription.id:
        raise AssertionError(
            "notification_exception_row_subscription_identity_contract"
        )


@pytest.mark.asyncio
async def test_outbox_exception_does_not_persist_subscription_endpoint(
    db_session,
    user_factory,
    push_configured,
    no_process_results,
    monkeypatch,
):
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)

    async def _raise_send(_sub: PushSubscription, _payload: dict[str, object]):
        raise RuntimeError(f"adapter failed for {subscription.endpoint}")

    monkeypatch.setattr(webpush_module, "_send_push_async", _raise_send)

    await notifications_delivery.redeliver_notifications(
        db_session, notification_ids=[notification.id]
    )

    rows = await _delivery_rows_for_user(db_session, user.id)
    assert len(rows) == 1
    assert rows[0].detail is not None
    assert rows[0].detail.startswith("exception:")
    assert subscription.endpoint not in rows[0].detail


@pytest.mark.asyncio
async def test_unsupported_topic_records_skipped_topic_row(
    db_session, user_factory, push_configured, no_process_results, monkeypatch
):
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    monkeypatch.setattr(
        notifications_delivery,
        "subscription_supports_topic",
        lambda _sub, _topic: False,
    )

    sent_calls: list = []

    def _fake_send(s, payload):
        sent_calls.append(payload)
        return WebPushResult(
            subscription_id=s.id,
            endpoint=s.endpoint,
            user_id=s.user_id,
            status="sent",
        )

    monkeypatch.setattr(notifications_delivery, "send_web_push", _fake_send)

    await create_notifications_for_users(
        db_session, title="Topic", user_ids=[user.id], topic="news"
    )
    rows = await _delivery_rows_for_user(db_session, user.id)
    assert [r.status for r in rows] == ["skipped_topic"]
    assert sent_calls == []


@pytest.mark.asyncio
async def test_grade_type_invalidates_stats_cache(
    db_session, user_factory, push_disabled, monkeypatch
):
    user = await user_factory()
    invalidate = AsyncMock()
    monkeypatch.setattr(stats_cache, "invalidate_user_stats_cache", invalidate)

    await create_notifications_for_users(
        db_session, title="Grade!", type="grade", user_ids=[user.id]
    )
    invalidate.assert_awaited_once()
    kwargs = invalidate.await_args.kwargs
    assert kwargs["user_ids"] == [user.id]
    assert kwargs["kinds"] == ("grades",)


@pytest.mark.asyncio
async def test_translations_populate_localized_columns(
    db_session, user_factory, push_disabled
):
    user = await user_factory()
    await create_notifications_for_users(
        db_session,
        title="Fallback title",
        body="Fallback body",
        title_translations={"ru": "Заголовок", "en": "Title-EN", "xx": "skip"},
        body_translations={"ru": "Тело", "en": "Body-EN"},
        user_ids=[user.id],
    )
    notif = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    assert notif.title == "Заголовок"
    assert notif.title_en == "Title-EN"
    assert notif.body == "Тело"
    assert notif.body_en == "Body-EN"


@pytest.mark.asyncio
async def test_outbox_event_created_on_delivery(
    db_session, user_factory, push_configured, no_process_results, monkeypatch
):
    from sqlalchemy import delete

    from app.models.domain_events import StoredEvent

    user = await user_factory()
    await _add_subscription(db_session, user.id)

    def _fake_send(s, payload):
        return WebPushResult(
            subscription_id=s.id,
            endpoint=s.endpoint,
            user_id=s.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(notifications_delivery, "send_web_push", _fake_send)

    # Clean out any old stored events
    await db_session.execute(delete(StoredEvent))

    created = await create_notifications_for_users(
        db_session,
        title="Outbox Test",
        user_ids=[user.id],
    )
    assert created == 1

    # Check outbox events in DB
    events = (await db_session.execute(select(StoredEvent))).scalars().all()
    assert len(events) == 1
    assert events[0].event_type == "notification.delivery_requested"
    notification = (await db_session.execute(select(Notification))).scalar_one()
    assert events[0].payload == {
        "_schema_version": 1,
        "notification_ids": [str(notification.id)],
        "channel": "push",
    }


@pytest.mark.asyncio
async def test_webpush_timeout_records_error(
    db_session, user_factory, push_configured, no_process_results, monkeypatch
):
    user = await user_factory()
    await _add_subscription(db_session, user.id)

    def _timeout_send(s, payload):
        raise TimeoutError("simulate timeout")

    monkeypatch.setattr(notifications_delivery, "send_web_push", _timeout_send)

    await create_notifications_for_users(
        db_session,
        title="Timeout Test",
        user_ids=[user.id],
    )

    rows = await _delivery_rows_for_user(db_session, user.id)
    assert len(rows) == 1
    assert rows[0].status == "error"
    assert "push delivery timed out" in rows[0].detail


@pytest.mark.asyncio
async def test_delivery_ignores_subscriptions_without_matching_notification(
    monkeypatch,
):
    user_id = uuid.uuid4()
    orphan_subscription = SimpleNamespace(user_id=None, id=uuid.uuid4())
    unrelated_subscription = SimpleNamespace(user_id=uuid.uuid4(), id=uuid.uuid4())
    subscriptions = MagicMock()
    subscriptions.scalars.return_value = [orphan_subscription, unrelated_subscription]
    db = MagicMock()
    db.execute = AsyncMock(side_effect=[MagicMock(), subscriptions])
    db.flush = AsyncMock()
    db.add = MagicMock()
    monkeypatch.setattr(notifications_delivery, "_is_push_configured", lambda: True)

    assert (
        await create_notifications_for_users(db, title="No match", user_ids=[user_id])
        == 1
    )
    assert db.execute.await_count == 2


@pytest.mark.asyncio
async def test_default_webpush_path_handles_empty_normalized_actions(monkeypatch):
    user_id = uuid.uuid4()
    subscription = SimpleNamespace(
        user_id=user_id,
        id=uuid.uuid4(),
        endpoint="https://push.example.test/subscription",
        user=None,
    )
    subscriptions = MagicMock()
    subscriptions.scalars.return_value = [subscription]
    db = MagicMock()
    db.execute = AsyncMock(side_effect=[MagicMock(), subscriptions, MagicMock()])
    db.flush = AsyncMock()
    db.add = MagicMock()
    result = WebPushResult(
        subscription_id=subscription.id,
        endpoint=subscription.endpoint,
        user_id=user_id,
        status="sent",
    )
    send_async = AsyncMock(return_value=result)
    process_results = AsyncMock()
    monkeypatch.setattr(notifications_delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(
        notifications_delivery,
        "subscription_supports_topic",
        lambda _sub, _topic: True,
    )
    monkeypatch.setattr(
        notifications_delivery,
        "prepare_push_payload_for_user",
        lambda payload, _user: payload,
    )
    monkeypatch.setattr(webpush_module, "_send_push_async", send_async)
    monkeypatch.setattr(webpush_module, "process_push_results", process_results)

    created = await create_notifications_for_users(
        db,
        title="Default path",
        actions=[{"action": "missing-title"}],
        user_ids=[user_id],
    )

    assert created == 1
    send_async.assert_awaited_once()
    process_results.assert_awaited_once()


@pytest.mark.asyncio
async def test_outbox_redelivery_is_idempotent_by_notification_and_subscription(
    db_session,
    user_factory,
    push_configured,
    no_process_results,
    monkeypatch,
):
    user = await user_factory()
    user.preferences = UserPreferences(user_id=user.id, dnd_enabled=True)
    subscription = await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)
    notification_id = notification.id
    await db_session.commit()
    db_session.expunge_all()
    payloads: list[dict[str, object]] = []

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        payloads.append(payload)
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    first = await notifications_delivery.redeliver_notifications(
        db_session,
        notification_ids=[notification_id, notification_id],
        channel="push",
        payload_data={
            "category": "news",
            "articleId": "42",
            "recipientUserId": "spoofed-recipient",
        },
    )
    second = await notifications_delivery.redeliver_notifications(
        db_session,
        notification_ids=[notification_id],
        channel="push",
    )

    assert first.sent == 1
    assert first.retryable_failures == 0
    assert second.sent == 0
    assert second.already_delivered == 1
    assert len(payloads) == 1
    assert payloads[0]["tag"] == str(notification_id)
    assert payloads[0]["silent"] is True
    assert payloads[0]["data"] == {
        "category": "news",
        "articleId": "42",
        "notificationId": str(notification_id),
        "recipientUserId": str(user.id),
        "topic": "news.published",
        "type": "news",
        "url": "/news/42",
        "dnd_suppressed": True,
    }
    rows = await _delivery_rows_for_user(db_session, user.id)
    assert [(row.status, row.subscription_id) for row in rows] == [
        ("sent", subscription.id)
    ]
    assert rows[0].status_code == 201
    assert rows[0].attempted_at is not None

    await db_session.commit()
    db_session.expunge_all()
    unread = await db_session.execute(
        select(Notification.read).where(Notification.id == notification_id)
    )
    assert unread.scalar_one() is False


@pytest.mark.asyncio
async def test_outbox_redelivery_skips_inactive_user_subscriptions(
    db_session,
    user_factory,
    push_configured,
    no_process_results,
    monkeypatch,
):
    inactive_user = await user_factory(is_active=False)
    await _add_subscription(db_session, inactive_user.id)
    notification = await _add_notification(db_session, inactive_user.id)
    send = AsyncMock()
    monkeypatch.setattr(webpush_module, "_send_push_async", send)

    outcome = await notifications_delivery.redeliver_notifications(
        db_session,
        notification_ids=[notification.id],
    )

    assert outcome.sent == 0
    send.assert_not_awaited()


@pytest.mark.asyncio
async def test_outbox_redelivery_retries_only_failed_recipients(
    db_session,
    user_factory,
    push_configured,
    no_process_results,
    monkeypatch,
):
    first_user = await user_factory()
    second_user = await user_factory()
    first_sub = await _add_subscription(db_session, first_user.id)
    second_sub = await _add_subscription(db_session, second_user.id)
    first_notification = await _add_notification(db_session, first_user.id)
    second_notification = await _add_notification(db_session, second_user.id)
    calls: list[uuid.UUID] = []

    async def _partially_failing_send(
        sub: PushSubscription, _payload: dict[str, object]
    ) -> WebPushResult:
        calls.append(sub.id)
        status = "sent" if sub.id == first_sub.id else "error"
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status=status,
            status_code=201 if status == "sent" else 503,
            error=None if status == "sent" else "provider unavailable",
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _partially_failing_send)
    first = await notifications_delivery.redeliver_notifications(
        db_session,
        notification_ids=[first_notification.id, second_notification.id],
    )
    await db_session.flush()
    initial_second_rows = await _delivery_rows_for_user(db_session, second_user.id)
    assert len(initial_second_rows) == 1
    assert initial_second_rows[0].detail == "provider unavailable"

    async def _successful_retry(
        sub: PushSubscription, _payload: dict[str, object]
    ) -> WebPushResult:
        calls.append(sub.id)
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _successful_retry)
    second = await notifications_delivery.redeliver_notifications(
        db_session,
        notification_ids=[first_notification.id, second_notification.id],
    )

    assert first.sent == 1
    assert first.retryable_failures == 1
    assert second.sent == 1
    assert second.already_delivered == 1
    assert calls.count(first_sub.id) == 1
    assert calls.count(second_sub.id) == 2
    second_rows = await _delivery_rows_for_user(db_session, second_user.id)
    assert len(second_rows) == 1
    assert second_rows[0].delivered_at is not None
    assert second_rows[0].status_code == 201


@pytest.mark.asyncio
async def test_outbox_redelivery_treats_stale_subscription_as_terminal(
    db_session,
    user_factory,
    push_configured,
    monkeypatch,
):
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)
    processed = AsyncMock()

    async def _gone(
        sub: PushSubscription, _payload: dict[str, object]
    ) -> WebPushResult:
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="gone",
            status_code=410,
            error="expired endpoint",
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _gone)
    monkeypatch.setattr(webpush_module, "process_push_results", processed)

    outcome = await notifications_delivery.redeliver_notifications(
        db_session,
        notification_ids=[notification.id],
    )

    assert outcome.sent == 0
    assert outcome.retryable_failures == 0
    assert outcome.terminal_failures == 1
    processed.assert_awaited_once()
    assert processed.await_args.args[0][0].status == "gone"


# ---------------------------------------------------------------------------
# The complete record of one direct broadcast
# ---------------------------------------------------------------------------


_BROADCAST_AT = datetime(2031, 3, 4, 5, 6, 7, tzinfo=UTC)


@pytest.fixture
def frozen_clock(monkeypatch: pytest.MonkeyPatch) -> datetime:
    """Stop the delivery module's clock; a naive reading stays naive."""

    class _Stopped(datetime):
        @classmethod
        def now(cls, tz=None):
            return _BROADCAST_AT.replace(tzinfo=tz)

    monkeypatch.setattr(
        notifications_delivery, "dt", SimpleNamespace(datetime=_Stopped)
    )
    return _BROADCAST_AT


def _spy_inserted_rows(
    monkeypatch: pytest.MonkeyPatch,
) -> dict[type, list[dict[str, typing.Any]]]:
    """Keep the rows handed to the database, with their time zones intact."""

    inserted: dict[type, list[dict[str, typing.Any]]] = {}
    real_insert = notifications_delivery._insert_rows

    async def _spy(db, model, rows):
        inserted.setdefault(model, []).extend(dict(row) for row in rows)
        await real_insert(db, model, rows)

    monkeypatch.setattr(notifications_delivery, "_insert_rows", _spy)
    return inserted


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("request_fields", "payload_fields", "metric_type"),
    [
        ({}, {"body": "", "url": "/", "type": None}, "unknown"),
        (
            {
                "body": "Text",
                "url": "/rich",
                "type": "news",
                "topic": " System.Release ",
                "badge": "/badge.png",
                "tag": "caller-tag",
                "actions": [
                    {"action": "no-title"},
                    {"title": "No action"},
                    {
                        "action": "open",
                        "title": "Open",
                        "icon": "/i.png",
                        "url": "/go",
                        "junk": "drop",
                    },
                ],
            },
            {
                "body": "Text",
                "url": "/rich",
                "type": "news",
                "topic": "system.release",
                "badge": "/badge.png",
                "actions": [
                    {"action": "open", "title": "Open", "icon": "/i.png", "url": "/go"}
                ],
            },
            "news",
        ),
    ],
    ids=["bare", "full"],
)
async def test_direct_broadcast_records_every_outcome(
    db_session,
    user_factory,
    push_configured,
    frozen_clock,
    monkeypatch,
    request_fields,
    payload_fields,
    metric_type,
):
    users = [await user_factory() for _ in range(3)]
    sent_user, refused_user, broken_user = users
    subs = {user.id: await _add_subscription(db_session, user.id) for user in users}
    payloads: dict[uuid.UUID, dict[str, typing.Any]] = {}
    processed: list[WebPushResult] = []

    def _fake_send(sub, payload):
        payloads[sub.user_id] = payload
        if sub.user_id == broken_user.id:
            raise RuntimeError("adapter failed")
        refused = sub.user_id == refused_user.id
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="error" if refused else "sent",
            status_code=500 if refused else 201,
            error="boom" if refused else None,
        )

    async def _keep_results(results):
        processed.extend(results)

    delivered_metric = MagicMock()
    failed_metric = MagicMock()
    monkeypatch.setattr(notifications_delivery, "send_web_push", _fake_send)
    monkeypatch.setattr(webpush_module, "process_push_results", _keep_results)
    monkeypatch.setattr(
        notifications_delivery.metrics,
        "record_notification_delivered",
        delivered_metric,
    )
    monkeypatch.setattr(
        notifications_delivery.metrics, "record_notification_failed", failed_metric
    )
    invalidate = AsyncMock()
    monkeypatch.setattr(stats_cache, "invalidate_user_stats_cache", invalidate)
    inserted = _spy_inserted_rows(monkeypatch)
    dedupe_key = f"release:{uuid.uuid4().hex}"

    created = await create_notifications_for_users(
        db_session,
        title="Release",
        user_ids=[user.id for user in users],
        dedupe_key=dedupe_key,
        **request_fields,
    )

    assert created == 3
    invalidate.assert_not_awaited()
    notification_rows = {row["user_id"]: row for row in inserted[Notification]}
    assert set(notification_rows) == {user.id for user in users}
    for user in users:
        row = notification_rows[user.id]
        assert row == {
            "id": row["id"],
            "user_id": user.id,
            "title": "Release",
            "title_en": None,
            "body": request_fields.get("body"),
            "body_en": None,
            "type": request_fields.get("type"),
            "url": request_fields.get("url"),
            "dedupe_key": dedupe_key,
            "created_at": frozen_clock,
            "read": False,
        }

    for user in (sent_user, refused_user, broken_user):
        notification_id = str(notification_rows[user.id]["id"])
        assert payloads[user.id] == {
            "title": "Release",
            "tag": notification_id,
            "data": {
                "notificationId": notification_id,
                "recipientUserId": str(user.id),
                "topic": payload_fields.get("topic"),
                "type": payload_fields["type"],
                "url": payload_fields["url"],
            },
            **payload_fields,
        }

    assert {result.user_id for result in processed} == {sent_user.id, refused_user.id}

    deliveries = {row["subscription_id"]: row for row in inserted[NotificationDelivery]}
    assert len(deliveries) == 3
    for user, status, status_code, detail in (
        (sent_user, "sent", 201, None),
        (refused_user, "error", 500, "boom"),
        (broken_user, "error", None, "exception:RuntimeError"),
    ):
        row = deliveries[subs[user.id].id]
        assert row["notification_id"] == notification_rows[user.id]["id"]
        assert row["notification_created_at"] == frozen_clock
        assert (row["status"], row["status_code"], row["detail"]) == (
            status,
            status_code,
            detail,
        )
        assert row["attempted_at"] == frozen_clock
        assert row["delivered_at"] == (frozen_clock if status == "sent" else None)

    delivered_metric.assert_called_once_with(notification_type=metric_type)
    assert sorted(
        failed_metric.call_args_list, key=lambda call: call.kwargs["reason"]
    ) == [
        call(notification_type=metric_type, reason="error"),
        call(notification_type=metric_type, reason="exception"),
    ]


@pytest.mark.asyncio
async def test_missing_subscription_row_is_stamped_with_the_attempt(
    db_session, user_factory, push_configured, frozen_clock, monkeypatch
):
    user = await user_factory()
    inserted = _spy_inserted_rows(monkeypatch)

    await create_notifications_for_users(db_session, title="Quiet", user_ids=[user.id])

    [notification] = inserted[Notification]
    [delivery] = inserted[NotificationDelivery]
    assert delivery["notification_id"] == notification["id"]
    assert delivery["status"] == "skipped_no_subscription"
    assert notification["created_at"] == frozen_clock
    assert delivery["notification_created_at"] == frozen_clock
    assert delivery["attempted_at"] == frozen_clock


@pytest.mark.asyncio
async def test_skipped_and_foreign_subscriptions_do_not_stop_the_others(monkeypatch):
    user_id = uuid.uuid4()
    foreign, muted, wanted = (
        SimpleNamespace(
            user_id=owner,
            id=uuid.uuid4(),
            endpoint=f"https://push.example.test/{uuid.uuid4().hex}",
            user=None,
        )
        for owner in (uuid.uuid4(), user_id, user_id)
    )
    found = MagicMock()
    found.scalars.return_value = [foreign, muted, wanted]
    db = MagicMock()
    db.execute = AsyncMock(side_effect=[MagicMock(), found, MagicMock()])
    db.flush = AsyncMock()
    topics: list[str | None] = []

    def _supports(sub, topic):
        topics.append(topic)
        return sub.id != muted.id

    send = AsyncMock(
        return_value=WebPushResult(
            subscription_id=wanted.id,
            endpoint=wanted.endpoint,
            user_id=user_id,
            status="sent",
        )
    )
    monkeypatch.setattr(notifications_delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(
        notifications_delivery,
        "filter_user_ids_by_topic",
        AsyncMock(return_value=[user_id]),
    )
    monkeypatch.setattr(
        notifications_delivery, "subscription_supports_topic", _supports
    )
    monkeypatch.setattr(webpush_module, "_send_push_async", send)
    monkeypatch.setattr(webpush_module, "process_push_results", AsyncMock())
    inserted = _spy_inserted_rows(monkeypatch)

    await create_notifications_for_users(
        db, title="Topic", user_ids=[user_id], topic="system.release"
    )

    assert topics == ["system.release", "system.release"]
    send.assert_awaited_once()
    assert send.await_args.args[0] is wanted
    assert send.await_args.args[1]["title"] == "Topic"
    assert [
        (row["status"], row["subscription_id"])
        for row in inserted[NotificationDelivery]
    ] == [("skipped_topic", muted.id), ("sent", wanted.id)]


@pytest.mark.asyncio
async def test_send_timeout_keeps_the_owner_and_is_reported(
    db_session, user_factory, push_configured, monkeypatch
):
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)
    processed: list[WebPushResult] = []
    deadlines: list[float | None] = []

    def _timeout_send(_sub, _payload):
        raise TimeoutError

    async def _keep_results(results):
        processed.extend(results)

    def _record_deadline(delay):
        deadlines.append(delay)
        return asyncio.timeout(delay)

    monkeypatch.setattr(notifications_delivery, "send_web_push", _timeout_send)
    monkeypatch.setattr(webpush_module, "process_push_results", _keep_results)
    monkeypatch.setattr(
        notifications_delivery,
        "asyncio",
        SimpleNamespace(
            Semaphore=asyncio.Semaphore,
            gather=asyncio.gather,
            to_thread=asyncio.to_thread,
            timeout=_record_deadline,
        ),
    )

    with captured_log_events(notifications_delivery) as events:
        await create_notifications_for_users(
            db_session, title="Slow", user_ids=[user.id]
        )

    assert deadlines == [15.0]
    assert processed == [
        WebPushResult(
            subscription_id=subscription.id,
            endpoint=subscription.endpoint,
            user_id=user.id,
            status="error",
            error="push delivery timed out",
        )
    ]
    [warning] = [entry for entry in events if entry["log_level"] == "warning"]
    assert warning["event"] == "WebPush timeout (test path) for subscription %s"
    assert warning["positional_args"] == (subscription.id,)


@pytest.mark.asyncio
async def test_default_sender_receives_at_most_fifty_sends_at_once(
    db_session, user_factory, push_configured, monkeypatch
):
    user = await user_factory()
    for _ in range(51):
        await _add_subscription(db_session, user.id)
    running = 0
    peak = 0
    titles: list[str] = []

    async def _send(sub, payload):
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        titles.append(payload["title"])
        await asyncio.sleep(0)
        running -= 1
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=user.id,
            status="sent",
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    monkeypatch.setattr(webpush_module, "process_push_results", AsyncMock())

    await create_notifications_for_users(db_session, title="Many", user_ids=[user.id])

    assert titles == ["Many"] * 51
    assert peak == 50


@pytest.mark.asyncio
async def test_unconfigured_push_says_why_nothing_was_sent(
    db_session, user_factory, push_disabled
):
    user = await user_factory()

    with captured_log_events(notifications_delivery) as events:
        assert (
            await create_notifications_for_users(
                db_session, title="In app", user_ids=[user.id]
            )
            == 1
        )

    assert [(entry["log_level"], entry["event"]) for entry in events] == [
        (
            "debug",
            "Push delivery skipped: VAPID credentials not configured "
            "(notifications created in DB for in-app display only)",
        )
    ]
    assert await _delivery_rows_for_user(db_session, user.id) == []
