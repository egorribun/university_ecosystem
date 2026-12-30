"""Behavioral tests for durable event handler forwarding and subscriptions."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest

from app import models
from app.core.events import (
    DomainEvent,
    EventBus,
    EventUpdated,
    MessageDeleted,
    MessageEdited,
    MessageSent,
    NewsUpdated,
    NotificationsRequested,
)
from app.services import event_handlers
from app.services.notifications.delivery import NotificationRedeliveryOutcome


def _session_cm(db: MagicMock) -> MagicMock:
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=db)
    context.__aexit__ = AsyncMock(return_value=False)
    return context


def _make_message_db(
    member_id: UUID,
    message: SimpleNamespace,
    *,
    sender: SimpleNamespace | None = None,
) -> MagicMock:
    async def fake_execute(
        statement: object, *_args: object, **_kwargs: object
    ) -> object:
        if "chat_participants" in str(statement):
            return SimpleNamespace(scalar_one_or_none=lambda: member_id)
        return SimpleNamespace()

    async def fake_get(
        model: object, _ident: object, **_kwargs: object
    ) -> SimpleNamespace | None:
        if model is models.Message:
            return message
        if model is models.User:
            return sender
        return None

    db = MagicMock()
    db.execute = AsyncMock(side_effect=fake_execute)
    db.get = AsyncMock(side_effect=fake_get)
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )
    db.commit = AsyncMock()
    return db


async def test_handle_message_sent_forwards_event_id_to_notifier() -> None:
    message_id = uuid4()
    chat_id = uuid4()
    sender_id = uuid4()
    event_id = "evt-msg-sent-1"
    message = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        sender_id=sender_id,
        sender=None,
        content="hello",
        reply_to_message_id=None,
        deleted_at=None,
    )
    sender = SimpleNamespace(id=sender_id, profile=None)
    events: list[str] = []
    frame = {
        "type": "new_message",
        "chat_id": str(chat_id),
        "message": {"id": str(message_id)},
    }

    async def _prepare(**_kwargs: object) -> dict[str, object]:
        events.append("prepare")
        return frame

    async def _commit() -> None:
        events.append("commit")

    async def _broadcast(*_args: object, **_kwargs: object) -> None:
        events.append("broadcast")

    db = _make_message_db(sender_id, message, sender=sender)
    db.commit = AsyncMock(side_effect=_commit)
    repo = MagicMock()
    repo.get_by_id = AsyncMock(
        return_value=SimpleNamespace(
            participants=[sender],
            chat_type="dm",
            name=None,
        )
    )
    service = MagicMock()
    service.prepare_new_message_notifications = AsyncMock(side_effect=_prepare)
    event = MessageSent(
        message_id=message_id,
        chat_id=chat_id,
        sender_id=sender_id,
        event_id=event_id,
    )

    with (
        patch.object(event_handlers, "async_session", return_value=_session_cm(db)),
        patch("app.repositories.chat_repository.ChatRepository", return_value=repo),
        patch(
            "app.services.chat.notification_service.ChatNotificationService",
            return_value=service,
        ),
        patch(
            "app.api.ws.connection_manager.manager.broadcast_to_chat",
            new=AsyncMock(side_effect=_broadcast),
        ) as broadcast,
    ):
        await event_handlers.handle_message_sent(event)

    service.prepare_new_message_notifications.assert_awaited_once_with(
        message=message,
        chat_participants=[sender],
        sender=sender,
        replied=None,
        chat_type="dm",
        chat_name=None,
    )
    db.commit.assert_awaited_once_with()
    broadcast.assert_awaited_once_with(
        chat_id,
        frame,
        propagate_nats_failure=True,
        event_id=event_id,
    )
    assert events == ["prepare", "commit", "broadcast"]


async def test_handle_message_edited_broadcasts_frame_with_event_id() -> None:
    message_id = uuid4()
    chat_id = uuid4()
    event_id = "evt-msg-edited-1"
    edited_at = datetime(2026, 12, 1, 10, 30, tzinfo=UTC)
    message = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        content="Updated text",
        edited_at=edited_at,
        deleted_at=None,
    )
    db = _make_message_db(uuid4(), message)
    broadcast = AsyncMock()
    event = MessageEdited(
        message_id=message_id,
        chat_id=chat_id,
        event_id=event_id,
    )

    with (
        patch.object(event_handlers, "async_session", return_value=_session_cm(db)),
        patch(
            "app.api.ws.connection_manager.manager.broadcast_to_chat",
            new=broadcast,
        ),
    ):
        await event_handlers.handle_message_edited(event)

    broadcast.assert_awaited_once_with(
        chat_id,
        {
            "type": "message_edited",
            "message_id": str(message_id),
            "chat_id": str(chat_id),
            "content": "Updated text",
            "edited_at": edited_at.isoformat(),
        },
        propagate_nats_failure=True,
        event_id=event_id,
    )


async def test_handle_message_deleted_broadcasts_tombstone_with_event_id() -> None:
    message_id = uuid4()
    chat_id = uuid4()
    event_id = "evt-msg-deleted-1"
    deleted_at = datetime(2026, 12, 1, 11, 0, tzinfo=UTC)
    message = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        deleted_at=deleted_at,
    )
    db = _make_message_db(uuid4(), message)
    broadcast = AsyncMock()
    event = MessageDeleted(
        message_id=message_id,
        chat_id=chat_id,
        event_id=event_id,
    )

    with (
        patch.object(event_handlers, "async_session", return_value=_session_cm(db)),
        patch(
            "app.api.ws.connection_manager.manager.broadcast_to_chat",
            new=broadcast,
        ),
    ):
        await event_handlers.handle_message_deleted(event)

    broadcast.assert_awaited_once_with(
        chat_id,
        {
            "type": "message_deleted",
            "message_id": str(message_id),
            "chat_id": str(chat_id),
            "deleted_at": deleted_at.isoformat(),
        },
        propagate_nats_failure=True,
        event_id=event_id,
    )


@pytest.mark.parametrize(
    "actions",
    [[{"action": "confirm", "title": "Confirm"}], None],
    ids=["with-actions", "without-actions"],
)
async def test_handle_notifications_requested_forwards_actions(
    actions: list[dict[str, str]] | None,
) -> None:
    notification_id = str(uuid4())
    payload_data = {"kind": "invite"}
    event = NotificationsRequested(
        notification_ids=[notification_id],
        channel="push",
        payload_data=payload_data,
        actions=actions,
    )
    db = MagicMock()
    db.commit = AsyncMock()
    redeliver = AsyncMock(return_value=NotificationRedeliveryOutcome())

    with (
        patch.object(event_handlers, "async_session", return_value=_session_cm(db)),
        patch(
            "app.services.notifications.delivery.redeliver_notifications",
            new=redeliver,
        ),
    ):
        await event_handlers.handle_notifications_requested(event)

    redeliver.assert_awaited_once_with(
        db,
        notification_ids=[notification_id],
        channel="push",
        payload_data=payload_data,
        actions=actions,
    )
    db.commit.assert_awaited_once_with()


@pytest.mark.parametrize(
    "event_type",
    ["event.updated", "news.updated"],
    ids=["event-updated", "news-updated"],
)
async def test_configure_event_handlers_acknowledges_updated_content_events(
    monkeypatch: pytest.MonkeyPatch,
    event_type: str,
) -> None:
    bus = EventBus()
    monkeypatch.setattr(event_handlers, "event_bus", bus)

    def fail_if_db_opened() -> None:
        raise AssertionError("Updated content events must not open a database session")

    monkeypatch.setattr(event_handlers, "async_session", fail_if_db_opened)
    event_handlers.configure_event_handlers()

    event: DomainEvent = (
        EventUpdated(event_id_entity=uuid4(), title="Revised event")
        if event_type == "event.updated"
        else NewsUpdated(news_id=uuid4(), title="Revised news")
    )

    assert bus.get_handler_count(event_type) == 2
    await bus.publish(event, durable=True)
