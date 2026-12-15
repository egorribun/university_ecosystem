"""Web Push does not depend on whether the bell entry is read.

A chat entry becomes read when the recipient's open chat marks it read. That
must not change what is pushed to the recipient's devices: delivery is driven by
the stored notification and the recipient's subscriptions, never by ``read``.
"""

from __future__ import annotations

import typing
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.models import Notification, PushSubscription
from app.services import webpush as webpush_module
from app.services.notifications import delivery as notifications_delivery
from app.services.webpush import WebPushResult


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
def no_process_results(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _noop(_results: object) -> None:
        return None

    monkeypatch.setattr(webpush_module, "process_push_results", _noop)


def _chat_entry(
    user_id: uuid.UUID, notification_type: str, chat_id: uuid.UUID, *, read: bool
) -> Notification:
    return Notification(
        user_id=user_id,
        title="Study group",
        body="Alice: see you at 10",
        type=notification_type,
        url=f"/messenger/{chat_id}",
        created_at=datetime.now(UTC),
        read=read,
        read_at=datetime.now(UTC) if read else None,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("notification_type", ["chat.message", "chat.reply"])
async def test_a_chat_entry_already_read_is_pushed_like_an_unread_one(
    db_session,
    user_factory,
    push_configured,
    no_process_results,
    monkeypatch,
    notification_type,
):
    user = await user_factory()
    chat_id = uuid.uuid4()
    subscription = PushSubscription(
        user_id=user.id,
        endpoint=f"https://push.example.com/{uuid.uuid4().hex}",
        p256dh=uuid.uuid4().hex,
        auth=uuid.uuid4().hex,
        created_at=datetime.now(UTC),
        topics=[],
    )
    unread = _chat_entry(user.id, notification_type, chat_id, read=False)
    read = _chat_entry(user.id, notification_type, chat_id, read=True)
    db_session.add_all([subscription, unread, read])
    await db_session.commit()

    sent: dict[uuid.UUID, dict[str, typing.Any]] = {}

    async def _send(sub: PushSubscription, payload: dict[str, typing.Any]):
        sent[uuid.UUID(str(payload["tag"]))] = payload
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await notifications_delivery.redeliver_notifications(
        db_session, notification_ids=[unread.id, read.id]
    )

    assert outcome.sent == 2
    assert set(sent) == {uuid.UUID(str(unread.id)), uuid.UUID(str(read.id))}

    def _without_identity(payload: dict[str, typing.Any]) -> dict[str, typing.Any]:
        comparable = {key: value for key, value in payload.items() if key != "tag"}
        comparable["data"] = {
            key: value
            for key, value in payload["data"].items()
            if key != "notificationId"
        }
        return comparable

    assert _without_identity(sent[uuid.UUID(str(read.id))]) == _without_identity(
        sent[uuid.UUID(str(unread.id))]
    )
    assert sent[uuid.UUID(str(read.id))]["type"] == notification_type
    assert sent[uuid.UUID(str(read.id))]["url"] == f"/messenger/{chat_id}"

    # Pushing leaves the stored read state exactly as it was.
    states = {
        row.id: row.read
        for row in (
            await db_session.execute(
                select(Notification).where(Notification.id.in_([unread.id, read.id]))
            )
        )
        .scalars()
        .all()
    }
    assert states == {unread.id: False, read.id: True}
