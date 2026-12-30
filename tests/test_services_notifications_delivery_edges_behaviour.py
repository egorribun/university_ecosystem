"""What a delivery counts, filters and hands to the outbox."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models import Notification, PushSubscription
from app.services import webpush as webpush_module
from app.services.notifications import delivery
from app.services.webpush import WebPushResult

_VAPID_CACHE = ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT")


@pytest.fixture
def push_configured(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    for name in _VAPID_CACHE:
        settings.__dict__.pop(name, None)
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    monkeypatch.setattr(settings, "vapid_subject", "mailto:test@example.com")

    async def _ignore(_results: object) -> None:
        return None

    monkeypatch.setattr(webpush_module, "process_push_results", _ignore)
    yield
    for name in _VAPID_CACHE:
        settings.__dict__.pop(name, None)


async def _add_subscription(db: AsyncSession, user_id: uuid.UUID) -> PushSubscription:
    subscription = PushSubscription(
        user_id=user_id,
        endpoint=f"https://push.example.com/{uuid.uuid4().hex}",
        p256dh=uuid.uuid4().hex,
        auth=uuid.uuid4().hex,
        created_at=datetime.now(UTC),
        topics=[],
    )
    db.add(subscription)
    await db.flush()
    return subscription


async def _add_notification(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    number: int,
) -> uuid.UUID:
    """Add a notification whose id sorts by ``number``, the order of delivery."""

    identifier = uuid.UUID(f"00000000-0000-7000-8000-{number:012d}")
    db.add(
        Notification(
            id=identifier,
            user_id=user_id,
            title="Published",
            body="Body",
            type="news",
            url="/news/42",
            created_at=datetime.now(UTC),
            read=False,
        )
    )
    await db.flush()
    return identifier


def _answer(
    monkeypatch: pytest.MonkeyPatch,
    answers: dict[uuid.UUID, str],
) -> None:
    """Replace the network send; answer by notification id, ``sent`` by default."""

    async def _send(
        subscription: PushSubscription, payload: dict[str, Any]
    ) -> WebPushResult:
        answer = answers.get(uuid.UUID(payload["tag"]), "sent")
        if answer == "raise":
            raise ConnectionError("https://push.example.com/secret")
        status = "error" if answer == "unknown" else answer
        return WebPushResult(
            subscription_id=subscription.id,
            endpoint=str(subscription.endpoint),
            user_id=subscription.user_id,
            status=status,  # "sent", "gone" or "error"
            status_code={"sent": 201, "gone": 410, "error": 503}[status],
            outcome_unknown=answer == "unknown",
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)


@pytest.mark.asyncio
async def test_redelivery_counts_every_send_of_each_outcome(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    script = ["sent", "sent", "gone", "gone", "unknown", "unknown"]
    script += ["raise", "raise", "error"]
    answers = {
        await _add_notification(db_session, user.id, number=number): answer
        for number, answer in enumerate(script, start=1)
    }
    await db_session.commit()
    _answer(monkeypatch, answers)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=list(answers)
    )

    assert outcome == delivery.NotificationRedeliveryOutcome(
        sent=2, already_delivered=0, terminal_failures=4, retryable_failures=3
    )


@pytest.mark.asyncio
async def test_only_users_the_filter_allows_are_notified(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
) -> None:
    active = await user_factory()
    inactive = await user_factory(is_active=False)

    created = await delivery.create_notifications_for_users(
        db_session,
        title="Published",
        user_ids=[active.id, inactive.id],
        user_filter=delivery.only_active_users,
        push_via_outbox_only=True,
    )

    assert created == 1
    rows = await db_session.execute(select(Notification.user_id))
    assert rows.scalars().all() == [active.id]


@pytest.mark.asyncio
async def test_outbox_event_metadata_records_active_tenant_only(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
) -> None:
    from app.core.tenant import tenant_id_ctx
    from app.models.domain_events import StoredEvent

    user = await user_factory()
    tenant_id = str(uuid.uuid4())

    token = tenant_id_ctx.set(tenant_id)
    try:
        await delivery.create_notifications_for_users(
            db_session,
            title="With tenant",
            user_ids=[user.id],
            push_via_outbox_only=True,
        )
    finally:
        tenant_id_ctx.reset(token)

    token = tenant_id_ctx.set("")
    try:
        await delivery.create_notifications_for_users(
            db_session,
            title="Without tenant",
            user_ids=[user.id],
            push_via_outbox_only=True,
        )
    finally:
        tenant_id_ctx.reset(token)

    events = list((await db_session.scalars(select(StoredEvent))).all())
    assert len(events) == 2
    assert sorted(event.metadata_ is not None for event in events) == [False, True]
    with_tenant = next(event for event in events if event.metadata_ is not None)
    assert with_tenant.metadata_ == {"tenant_id": tenant_id}
