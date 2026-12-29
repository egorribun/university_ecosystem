from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch
from uuid import uuid4

import pytest

from app.core.events import (
    AttachmentCleanupRequested,
    ChatDeleted,
    ChatParticipantRemoved,
    EventCreated,
    MessageSent,
    NotificationsRequested,
)
from app.models import Event, Message, User
from app.services import event_handlers
from app.services.event_handlers import (
    configure_event_handlers,
    handle_attachment_cleanup_requested,
    handle_chat_deleted,
    handle_chat_participant_removed,
    handle_event_created,
    handle_event_created_notification,
    handle_message_sent,
    handle_notifications_requested,
    log_all_events,
)


def _configure_message_rls_mock(db: AsyncMock) -> None:
    member_id = uuid4()

    async def execute(statement, parameters=None):
        if "chat_participants" in str(statement):
            return SimpleNamespace(scalar_one_or_none=lambda: member_id)
        return SimpleNamespace()

    db.execute.side_effect = execute
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )


@pytest.mark.asyncio
async def test_simple_handlers():
    event_created = EventCreated(event_id_entity=1, organizer_id=1, title="Test")

    with (
        patch.object(event_handlers.logger, "info") as info,
        patch.object(event_handlers.logger, "debug") as debug,
    ):
        assert (await log_all_events(event_created)) is None
        assert (await handle_event_created(event_created)) is None

    assert info.call_args_list == [
        call(
            "Domain event: %s (id=%s)", event_created.event_type, event_created.event_id
        ),
        call(
            "Event created: event_id=%s, organizer=%s, title=%s",
            event_created.event_id_entity,
            event_created.organizer_id,
            event_created.title,
        ),
    ]
    debug.assert_not_called()


@pytest.mark.asyncio
async def test_handle_event_created_notification_ignores_inactive_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mock_db = AsyncMock()
    mock_session_ctx = MagicMock()
    mock_session_ctx.__aenter__.return_value = mock_db
    monkeypatch.setattr(
        "app.services.event_handlers.async_session", lambda: mock_session_ctx
    )
    mock_notify = AsyncMock()
    monkeypatch.setattr("app.services.event_handlers.notify_about_event", mock_notify)

    event_id = uuid4()
    mock_event = Event(id=event_id, title="Hidden Event", is_active=False)
    mock_db.get.return_value = mock_event

    await handle_event_created_notification(
        EventCreated(event_id_entity=event_id, title="Hidden Event", locale="en")
    )

    mock_db.get.assert_awaited_once_with(Event, event_id)
    mock_notify.assert_not_called()
    mock_db.commit.assert_not_called()


@pytest.mark.asyncio
async def test_handle_event_created_notification_notifies_active_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mock_db = AsyncMock()
    mock_session_ctx = MagicMock()
    mock_session_ctx.__aenter__.return_value = mock_db
    monkeypatch.setattr(
        "app.services.event_handlers.async_session", lambda: mock_session_ctx
    )
    mock_notify = AsyncMock()
    monkeypatch.setattr("app.services.event_handlers.notify_about_event", mock_notify)

    event_id = uuid4()
    mock_event = Event(id=event_id, title="Active Event", is_active=True)
    mock_db.get.return_value = mock_event

    await handle_event_created_notification(
        EventCreated(event_id_entity=event_id, title="Active Event", locale="en")
    )

    mock_db.get.assert_awaited_once_with(Event, event_id)
    mock_notify.assert_awaited_once_with(mock_db, mock_event, locale="en")
    mock_db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_handle_message_sent(monkeypatch):
    mock_db = AsyncMock()
    mock_session_ctx = MagicMock()
    mock_session_ctx.__aenter__.return_value = mock_db
    monkeypatch.setattr(
        "app.services.event_handlers.async_session", lambda: mock_session_ctx
    )

    mock_repo = AsyncMock()
    monkeypatch.setattr(
        "app.repositories.chat_repository.ChatRepository", lambda db: mock_repo
    )

    mock_service = AsyncMock()
    monkeypatch.setattr(
        "app.services.chat.notification_service.ChatNotificationService",
        lambda db: mock_service,
    )

    message_id = uuid4()
    chat_id = uuid4()
    sender_id = uuid4()
    mock_msg = Message(
        id=message_id,
        sender_id=sender_id,
        chat_id=chat_id,
        reply_to_message_id=None,
    )
    mock_sender = User(id=sender_id)
    mock_db.get.side_effect = [mock_msg, mock_sender]
    _configure_message_rls_mock(mock_db)

    mock_chat = MagicMock()
    mock_repo.get_by_id.return_value = mock_chat

    await handle_message_sent(
        MessageSent(message_id=message_id, chat_id=chat_id, sender_id=sender_id)
    )

    mock_service.notify_new_message.assert_called_once()
    mock_db.commit.assert_called_once()


@pytest.mark.asyncio
async def test_handle_chat_deleted(monkeypatch):
    mock_invalidate = AsyncMock()
    monkeypatch.setattr(
        "app.services.ws_hub_client.invalidate_ws_hub_cache", mock_invalidate
    )

    event = ChatDeleted(chat_id="chat1", participant_id="p1")
    await handle_chat_deleted(event)
    mock_invalidate.assert_called_once_with(
        "p1",
        "chat1",
        evict_room=True,
        event_id=event.event_id,
        raise_on_failure=True,
    )


@pytest.mark.asyncio
async def test_handle_chat_participant_removed_requests_signed_room_eviction(
    monkeypatch,
):
    mock_invalidate = AsyncMock()
    monkeypatch.setattr(
        "app.services.ws_hub_client.invalidate_ws_hub_cache", mock_invalidate
    )
    event = ChatParticipantRemoved(chat_id="chat1", user_id="user1")

    await handle_chat_participant_removed(event)

    mock_invalidate.assert_awaited_once_with(
        "user1",
        "chat1",
        evict_room=True,
        event_id=event.event_id,
        raise_on_failure=True,
    )


@pytest.mark.asyncio
async def test_handle_chat_participant_removed_propagates_publish_failure(monkeypatch):
    mock_invalidate = AsyncMock(side_effect=ConnectionError("NATS unavailable"))
    monkeypatch.setattr(
        "app.services.ws_hub_client.invalidate_ws_hub_cache", mock_invalidate
    )

    with pytest.raises(ConnectionError, match="NATS unavailable"):
        await handle_chat_participant_removed(
            ChatParticipantRemoved(chat_id="chat1", user_id="user1")
        )


@pytest.mark.asyncio
async def test_handle_notifications_requested():
    assert (
        await handle_notifications_requested(
            NotificationsRequested(notification_ids=[])
        )
    ) is None
    assert (
        await handle_notifications_requested(
            NotificationsRequested(notification_ids=["1"])
        )
    ) is None


@pytest.mark.asyncio
async def test_handle_attachment_cleanup_requested(monkeypatch):
    mock_service = AsyncMock()
    mock_service_cls = MagicMock(return_value=mock_service)
    monkeypatch.setattr(
        "app.services.chat.attachment_service.ChatAttachmentService", mock_service_cls
    )

    await handle_attachment_cleanup_requested(
        AttachmentCleanupRequested(chat_id="chat1", attachment_urls=["url1"])
    )
    mock_service.cleanup_files.assert_awaited_once_with(["url1"], durable=True)


def test_configure_event_handlers(monkeypatch):
    mock_bus = MagicMock()
    monkeypatch.setattr("app.services.event_handlers.event_bus", mock_bus)

    configure_event_handlers()
    assert mock_bus.subscribe_all.call_count == 1
    assert mock_bus.subscribe.call_count > 0
