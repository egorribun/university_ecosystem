"""Behavior tests for notification redelivery chunk processing."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Literal

import pytest
from sqlalchemy import insert, select
from sqlalchemy.ext.asyncio import AsyncSession

import app.services.notifications.delivery as delivery
from app.models import (
    Notification,
    NotificationDelivery,
    NotificationDeliveryOnce,
    PushSubscription,
    User,
)
from app.services import webpush as webpush_module
from app.services.webpush import WebPushResult


@pytest.fixture
def configure_push(monkeypatch: pytest.MonkeyPatch) -> None:
    """Enable push delivery with no-op provider post-processing."""

    async def _noop(_results: object) -> None:
        return None

    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(webpush_module, "process_push_results", _noop)


async def _add_subscription(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    topics: list[str] | None = None,
) -> PushSubscription:
    subscription = PushSubscription(
        user_id=user_id,
        endpoint=f"https://push.example/device-{uuid.uuid4().hex}",
        p256dh="a" * 87,
        auth="b" * 22,
        created_at=datetime.now(UTC),
        topics=list(topics) if topics is not None else [],
    )
    db.add(subscription)
    await db.flush()
    return subscription


async def _add_notification(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    notification_id: uuid.UUID | None = None,
) -> Notification:
    notification = Notification(
        id=notification_id or uuid.uuid4(),
        user_id=user_id,
        title="Published",
        title_en="Published EN",
        body="Body",
        body_en="Body EN",
        type="news",
        url="/news/42",
        created_at=datetime(2026, 8, 28, 12, 0, tzinfo=UTC),
        read=False,
    )
    db.add(notification)
    await db.flush()
    return notification


@pytest.mark.asyncio
async def test_newer_subscriptionless_delivery_does_not_hide_prior_sent_delivery(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)
    subscription_id = uuid.UUID(str(subscription.id))
    notification_id = uuid.UUID(str(notification.id))
    older_ts = datetime(2026, 8, 28, 11, 55, tzinfo=UTC)
    newer_ts = datetime(2026, 8, 28, 12, 0, tzinfo=UTC)
    db_session.add(
        NotificationDelivery(
            notification_id=notification_id,
            notification_created_at=notification.created_at,
            channel="webpush",
            subscription_id=subscription_id,
            status="sent",
            attempted_at=older_ts,
            delivered_at=older_ts,
            status_code=201,
        )
    )
    await db_session.flush()
    db_session.add(
        NotificationDelivery(
            notification_id=notification_id,
            notification_created_at=notification.created_at,
            channel="webpush",
            subscription_id=None,
            status="skipped_no_subscription",
            attempted_at=newer_ts,
            delivered_at=None,
        )
    )
    await db_session.commit()

    attempts: list[uuid.UUID] = []

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        attempts.append(uuid.UUID(str(sub.id)))
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    assert attempts == []
    assert outcome.already_delivered == 1
    assert outcome.sent == 0
    assert outcome.terminal_failures == 0
    assert outcome.retryable_failures == 0


@pytest.mark.asyncio
async def test_opted_out_subscriptions_accumulate_terminal_failures(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id, topics=["schedule.changed"])
    await _add_subscription(db_session, user.id, topics=["schedule.changed"])
    notification = await _add_notification(db_session, user.id)
    notification_id = uuid.UUID(str(notification.id))
    await db_session.commit()

    attempts: list[uuid.UUID] = []

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        attempts.append(uuid.UUID(str(sub.id)))
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    assert attempts == []
    assert outcome.terminal_failures == 2
    assert outcome.sent == 0
    assert outcome.already_delivered == 0
    assert outcome.retryable_failures == 0


@pytest.mark.asyncio
async def test_unclaimed_pairs_accumulate_already_delivered_count(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    first_sub = await _add_subscription(db_session, user.id)
    second_sub = await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)
    notification_id = uuid.UUID(str(notification.id))
    await db_session.execute(
        insert(NotificationDeliveryOnce),
        [
            {
                "id": uuid.uuid4(),
                "notification_id": notification_id,
                "subscription_id": uuid.UUID(str(first_sub.id)),
                "channel": "webpush",
            },
            {
                "id": uuid.uuid4(),
                "notification_id": notification_id,
                "subscription_id": uuid.UUID(str(second_sub.id)),
                "channel": "webpush",
            },
        ],
    )
    await db_session.commit()

    attempts: list[uuid.UUID] = []

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        attempts.append(uuid.UUID(str(sub.id)))
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    assert attempts == []
    assert outcome.already_delivered == 2
    assert outcome.sent == 0
    assert outcome.terminal_failures == 0
    assert outcome.retryable_failures == 0


@pytest.mark.asyncio
async def test_unclaimed_pair_does_not_skip_subsequent_claimed_pair(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)
    subscription_id = uuid.UUID(str(subscription.id))
    first_id, second_id = sorted([uuid.uuid4(), uuid.uuid4()])
    await _add_notification(db_session, user.id, notification_id=first_id)
    await _add_notification(db_session, user.id, notification_id=second_id)
    await db_session.execute(
        insert(NotificationDeliveryOnce).values(
            id=uuid.uuid4(),
            notification_id=first_id,
            subscription_id=subscription_id,
            channel="webpush",
        )
    )
    await db_session.commit()

    sent_notification_ids: list[uuid.UUID] = []

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        sent_notification_ids.append(uuid.UUID(str(payload["tag"])))
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=[first_id, second_id]
    )

    assert sent_notification_ids == [second_id]
    assert outcome.already_delivered == 1
    assert outcome.sent == 1
    assert outcome.terminal_failures == 0
    assert outcome.retryable_failures == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("retry_status", "status_code", "detail"),
    [
        ("error", 503, "provider unavailable"),
        ("gone", 410, "endpoint expired"),
    ],
)
async def test_non_sent_retry_clears_stale_delivered_timestamp(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
    retry_status: Literal["error", "gone"],
    status_code: int,
    detail: str,
) -> None:
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)
    subscription_id = uuid.UUID(str(subscription.id))
    notification_id = uuid.UUID(str(notification.id))
    stale_ts = datetime(2026, 8, 28, 11, 50, tzinfo=UTC)
    db_session.add(
        NotificationDelivery(
            notification_id=notification_id,
            notification_created_at=notification.created_at,
            channel="webpush",
            subscription_id=subscription_id,
            status="error",
            attempted_at=stale_ts,
            delivered_at=stale_ts,
            status_code=503,
            detail="stale attempt",
        )
    )
    await db_session.commit()

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status=retry_status,
            status_code=status_code,
            error=detail,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    rows = list(
        (
            await db_session.execute(
                select(NotificationDelivery)
                .where(NotificationDelivery.notification_id == notification_id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 1
    assert rows[0].status == retry_status
    assert rows[0].delivered_at is None
    assert rows[0].status_code == status_code
    assert rows[0].detail == detail
    assert outcome.sent == 0
    assert outcome.already_delivered == 0
    assert outcome.terminal_failures == (1 if retry_status == "gone" else 0)
    assert outcome.retryable_failures == (1 if retry_status == "error" else 0)


@pytest.mark.asyncio
async def test_gone_results_accumulate_terminal_failures(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    first_notification = await _add_notification(db_session, user.id)
    second_notification = await _add_notification(db_session, user.id)
    identifiers = [
        uuid.UUID(str(first_notification.id)),
        uuid.UUID(str(second_notification.id)),
    ]
    await db_session.commit()

    attempts: list[uuid.UUID] = []

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        attempts.append(uuid.UUID(str(payload["tag"])))
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="gone",
            status_code=410,
            error="endpoint expired",
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=identifiers
    )

    assert len(attempts) == 2
    assert set(attempts) == set(identifiers)
    assert outcome.terminal_failures == 2
    assert outcome.sent == 0
    assert outcome.retryable_failures == 0
    assert outcome.already_delivered == 0


@pytest.mark.asyncio
async def test_send_exceptions_accumulate_retryable_failures_without_endpoint(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)
    endpoint = subscription.endpoint
    first_notification = await _add_notification(db_session, user.id)
    second_notification = await _add_notification(db_session, user.id)
    identifiers = [
        uuid.UUID(str(first_notification.id)),
        uuid.UUID(str(second_notification.id)),
    ]
    await db_session.commit()

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        raise RuntimeError(f"transport failed for {sub.endpoint}")

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=identifiers
    )

    rows = list(
        (
            await db_session.execute(
                select(NotificationDelivery).where(
                    NotificationDelivery.notification_id.in_(identifiers)
                )
            )
        )
        .scalars()
        .all()
    )
    assert outcome.retryable_failures == 2
    assert outcome.sent == 0
    assert outcome.terminal_failures == 0
    assert outcome.already_delivered == 0
    assert len(rows) == 2
    assert all(row.status == "error" for row in rows)
    assert all(row.delivered_at is None for row in rows)
    assert all(row.detail == "exception:RuntimeError" for row in rows)
    assert all(endpoint not in (row.detail or "") for row in rows)


@pytest.mark.asyncio
@pytest.mark.parametrize("retry_outcome", ["sent", "raised"])
async def test_retry_rewrites_the_earlier_attempt_in_place(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
    retry_outcome: str,
) -> None:
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)
    notification_id = uuid.UUID(str(notification.id))
    stale_ts = datetime(2026, 8, 28, 11, 50, tzinfo=UTC)
    db_session.add(
        NotificationDelivery(
            notification_id=notification_id,
            notification_created_at=notification.created_at,
            channel="webpush",
            subscription_id=uuid.UUID(str(subscription.id)),
            status="error",
            attempted_at=stale_ts,
            delivered_at=stale_ts,
            status_code=503,
            detail="stale attempt",
        )
    )
    await db_session.commit()

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        if retry_outcome == "raised":
            raise ConnectionError("refused")
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    (row,) = (
        await db_session.execute(
            select(NotificationDelivery)
            .where(NotificationDelivery.notification_id == notification_id)
            .execution_options(populate_existing=True)
        )
    ).scalars()
    if retry_outcome == "sent":
        assert (row.status, row.status_code, row.detail) == ("sent", 201, None)
        assert row.delivered_at is not None
        assert row.delivered_at.replace(tzinfo=None) != stale_ts.replace(tzinfo=None)
    else:
        assert (row.status, row.status_code, row.detail) == (
            "error",
            None,
            "exception:ConnectionError",
        )
        assert row.delivered_at is None


@pytest.mark.asyncio
async def test_each_outcome_is_counted_under_its_reason_and_payload_is_complete(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    for _ in range(3):
        await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)
    notification.type = None
    notification.body = None
    notification.url = None
    notification_id = uuid.UUID(str(notification.id))
    await db_session.commit()

    delivered: list[str | None] = []
    failed: list[tuple[str, str]] = []
    monkeypatch.setattr(
        delivery.metrics,
        "record_notification_delivered",
        lambda *, notification_type: delivered.append(notification_type),
    )
    monkeypatch.setattr(
        delivery.metrics,
        "record_notification_failed",
        lambda *, notification_type, reason: failed.append((notification_type, reason)),
    )
    outcomes = iter(["sent", "gone", "error"])
    payloads: list[dict[str, object]] = []

    async def _send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        payloads.append(payload)
        status = next(outcomes)
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status=status,
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    assert delivered == ["unknown"]
    assert sorted(failed) == [("unknown", "error"), ("unknown", "gone")]
    assert {
        key: payloads[0][key] for key in ("title", "body", "url", "type", "tag")
    } == {
        "title": "Published",
        "body": "",
        "url": "/",
        "type": None,
        "tag": str(notification_id),
    }


def _unanswered_send(
    attempts: list[uuid.UUID],
) -> Callable[[PushSubscription, dict[str, object]], Awaitable[WebPushResult]]:
    """A sender whose request went out and was never answered in time."""

    async def send(sub: PushSubscription, payload: dict[str, object]) -> WebPushResult:
        attempts.append(uuid.UUID(str(sub.id)))
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="error",
            error="push delivery deadline exceeded",
            outcome_unknown=True,
        )

    return send


@pytest.mark.asyncio
async def test_a_send_that_may_have_arrived_is_not_repeated(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    notification = await _add_notification(db_session, user.id)
    notification_id = uuid.UUID(str(notification.id))
    await db_session.commit()
    attempts: list[uuid.UUID] = []
    monkeypatch.setattr(webpush_module, "_send_push_async", _unanswered_send(attempts))

    first = await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )
    second = await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    assert len(attempts) == 1
    assert (first.sent, first.terminal_failures, first.retryable_failures) == (0, 1, 0)
    assert (second.already_delivered, second.retryable_failures) == (1, 0)
    row = (
        await db_session.execute(
            select(NotificationDelivery).where(
                NotificationDelivery.notification_id == notification_id
            )
        )
    ).scalar_one()
    assert (row.status, row.delivered_at) == ("error", None)


@pytest.mark.asyncio
async def test_the_outbox_does_not_repeat_a_direct_send_that_may_have_arrived(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    configure_push: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    await db_session.commit()
    attempts: list[uuid.UUID] = []
    monkeypatch.setattr(webpush_module, "_send_push_async", _unanswered_send(attempts))

    await delivery.create_notifications_for_users(
        db_session, title="Once", user_ids=[user.id]
    )
    await db_session.commit()
    notification_id = (
        await db_session.execute(
            select(Notification.id).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    repeated = await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    assert len(attempts) == 1
    assert (repeated.already_delivered, repeated.retryable_failures) == (1, 0)
