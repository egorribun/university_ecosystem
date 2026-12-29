"""With push switched off, queued push requests finish and nothing is parked."""

from __future__ import annotations

import contextlib
import uuid
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import func, insert, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import events
from app.core.config import settings
from app.models import (
    Notification,
    NotificationDelivery,
    NotificationDeliveryOnce,
    PushSubscription,
    User,
)
from app.models.domain_events import StoredEvent
from app.models.failed_outbox_events import FailedOutboxEvent
from app.services import event_handlers
from app.services import webpush as webpush_module
from app.services.notifications import delivery as notifications_delivery
from app.workers.outbox import OutboxWorker


async def _in_app_rows(db: AsyncSession) -> list[tuple[object, ...]]:
    rows = await db.execute(
        select(
            Notification.id,
            Notification.user_id,
            Notification.title,
            Notification.body,
            Notification.read,
            Notification.dedupe_key,
        ).order_by(Notification.id)
    )
    return [tuple(row) for row in rows.all()]


async def _count(db: AsyncSession, model: type) -> int:
    return int((await db.execute(select(func.count()).select_from(model))).scalar_one())


@pytest.mark.asyncio
async def test_reminder_batch_with_push_off_is_finished_and_not_parked(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A retried batch ends in the dead letters; a finished one does not."""

    for name in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"):
        monkeypatch.delitem(settings.__dict__, name, raising=False)
    # Push is still on while the request is queued: without keys none is queued.
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    assert notifications_delivery._is_push_configured()
    send = AsyncMock()
    monkeypatch.setattr(webpush_module, "_send_push_async", send)

    user_id = uuid.uuid4()
    await db_session.execute(
        insert(User).values(
            id=user_id,
            email="push-off@example.com",
            hashed_password=uuid.uuid4().hex,
            role="student",
            is_active=True,
        )
    )
    # A browser registered while push was still on.
    await db_session.execute(
        insert(PushSubscription).values(
            id=uuid.uuid4(),
            user_id=user_id,
            endpoint=f"https://push.example.com/{uuid.uuid4().hex}",
            p256dh="p256dh",
            auth="auth",
            created_at=datetime.now(UTC),
            topics=[],
        )
    )
    await notifications_delivery.create_notifications_for_users(
        db_session,
        title="Lesson starts soon",
        dedupe_key="push-off-reminder",
        user_ids=[user_id],
        push_via_outbox_only=True,
    )
    await db_session.commit()
    before = await _in_app_rows(db_session)
    assert len(before) == 1
    # Push is switched off before a worker takes the queued request.
    monkeypatch.setattr(settings, "vapid_public_key", "")
    monkeypatch.setattr(settings, "vapid_private_key", "")
    for name in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"):
        monkeypatch.delitem(settings.__dict__, name, raising=False)
    assert not notifications_delivery._is_push_configured()

    @contextlib.asynccontextmanager
    async def session():
        yield db_session

    bus = events.EventBus()
    bus.subscribe(
        events.NotificationsRequested.EVENT_TYPE,
        event_handlers.handle_notifications_requested,
    )
    monkeypatch.setattr("app.workers.outbox.async_session", session)
    monkeypatch.setattr(event_handlers, "async_session", session)
    monkeypatch.setattr("app.workers.outbox.event_bus", bus)
    # One attempt: whatever a retry would end in happens at once.
    worker = OutboxWorker(max_retries=1)

    assert await worker.process_batch() == 1

    queued = list((await db_session.scalars(select(StoredEvent))).all())
    assert [event.event_type for event in queued] == [
        events.NotificationsRequested.EVENT_TYPE
    ]
    await db_session.refresh(queued[0])
    assert queued[0].processed_at is not None
    assert queued[0].error_count == 0
    assert queued[0].last_error is None
    assert await _count(db_session, FailedOutboxEvent) == 0
    assert await _count(db_session, NotificationDelivery) == 0
    assert await _count(db_session, NotificationDeliveryOnce) == 0
    send.assert_not_awaited()
    assert await _in_app_rows(db_session) == before
    assert await worker.process_batch() == 0
