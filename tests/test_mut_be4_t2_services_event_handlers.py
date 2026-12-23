"""Which handler serves which domain event, and the text sent to be embedded."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest

from app.api.ws import presence
from app.core import events
from app.services import event_handlers


@pytest.mark.parametrize(
    ("description", "location", "expected_text"),
    [
        (None, "Hall A", "Campus Summit  Hall A"),
        ("Annual talk", None, "Campus Summit Annual talk "),
    ],
    ids=["no-description", "no-location"],
)
async def test_missing_event_fields_are_embedded_as_empty_text(
    monkeypatch: pytest.MonkeyPatch,
    description: str | None,
    location: str | None,
    expected_text: str,
) -> None:
    record = SimpleNamespace(
        title="Campus Summit",
        description=description,
        location=location,
        embedding=None,
    )
    db = AsyncMock()
    db.get.return_value = record
    session = MagicMock()
    session.__aenter__ = AsyncMock(return_value=db)
    session.__aexit__ = AsyncMock(return_value=False)
    service = MagicMock()
    service.get_embedding = AsyncMock(return_value=[0.25, 0.75])
    service.close = AsyncMock()
    monkeypatch.setattr(event_handlers, "async_session", lambda: session)
    monkeypatch.setattr(event_handlers, "VectorService", lambda **_kwargs: service)

    await event_handlers.generate_event_embedding(
        events.EventCreated(event_id_entity=uuid4())
    )

    service.get_embedding.assert_awaited_once_with(expected_text)


async def test_shared_cache_invalidation_is_not_reported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        presence,
        "invalidate_participant_caches_strict",
        AsyncMock(return_value="shared"),
    )
    log = MagicMock()
    monkeypatch.setattr(event_handlers, "logger", log)

    await event_handlers.handle_chat_participant_cache_invalidation(
        events.ChatParticipantCacheInvalidation(
            chat_id=uuid4(), participant_ids=[uuid4()], cache_key_version=1
        )
    )

    log.info.assert_not_called()


def test_every_event_type_is_subscribed_to_its_handlers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = events.EventBus()
    monkeypatch.setattr(event_handlers, "event_bus", bus)

    event_handlers.configure_event_handlers()

    handlers = event_handlers
    embed_event = [handlers.generate_event_embedding, handlers.index_event_for_search]
    embed_news = [handlers.generate_news_embedding, handlers.index_news_for_search]
    audit_only = [handlers.acknowledge_audit_only_event]
    assert bus._all_handlers == [handlers.log_all_events]
    assert dict(bus._handlers) == {
        "user.created": [handlers.handle_user_created],
        "auth.login": [handlers.handle_user_logged_in],
        "auth.mfa_enabled": [handlers.handle_mfa_enabled],
        "auth.mfa_email.requested": [handlers.handle_mfa_email_delivery_requested],
        "event.created": [
            handlers.handle_event_created,
            handlers.handle_event_created_notification,
            *embed_event,
        ],
        "event.updated": embed_event,
        "news.created": [handlers.handle_news_created_notification, *embed_news],
        "news.updated": embed_news,
        "news.comment_created": [handlers.handle_news_comment_created_notification],
        "event.registration": [handlers.handle_event_registration],
        "notification.sent": [handlers.handle_notification_sent],
        "chat.message_sent": [handlers.handle_message_sent],
        "chat.message_edited": [handlers.handle_message_edited],
        "chat.message_deleted": [handlers.handle_message_deleted],
        "SCHEDULE_UPDATED": [handlers.handle_schedule_changed],
        "SCHEDULE_DELETED": [handlers.handle_schedule_changed],
        "SCHEDULE_CREATED": audit_only,
        "GRADE_ASSIGNED": audit_only,
        "GRADE_MODIFIED": audit_only,
        "NOTIFICATION_DEAD_LETTER_RETRY": audit_only,
        "NOTIFICATION_DEAD_LETTER_PURGE": audit_only,
        "chat.deleted": [handlers.handle_chat_deleted],
        "chat.participant_removed": [handlers.handle_chat_participant_removed],
        "chat.participant_cache_invalidation": [
            handlers.handle_chat_participant_cache_invalidation
        ],
        "chat.attachment_cleanup_requested": [
            handlers.handle_attachment_cleanup_requested
        ],
        "notification.delivery_requested": [handlers.handle_notifications_requested],
    }
