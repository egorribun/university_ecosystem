"""Message text never reaches the permanent outbox rows."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import event as sa_event
from sqlalchemy import select

import app.deps.cache as cache_module
import app.services.chat.command_service as command_service
from app.core.events import (
    MessageSent,
    _persist_captured_events,
    capture_domain_events,
    capture_on_commit,
)
from app.models import Chat
from app.models.domain_events import StoredEvent
from app.repositories.unit_of_work import uow_from_session

_MESSAGE_TEXT = "meet me behind the library at midnight, bring the exam answers"


@pytest.fixture
def capture_outbox(db_session):
    listeners = (
        ("after_flush", capture_domain_events),
        ("after_flush_postexec", _persist_captured_events),
        ("before_commit", capture_on_commit),
    )
    for name, listener in listeners:
        sa_event.listen(db_session.sync_session, name, listener)
    yield
    for name, listener in listeners:
        sa_event.remove(db_session.sync_session, name, listener)


@pytest.mark.asyncio
async def test_sent_message_text_is_not_copied_into_the_outbox(
    db_session, user_factory, monkeypatch, capture_outbox
):
    user, peer = await user_factory(), await user_factory()
    chat = Chat(participants=[user, peer])
    db_session.add(chat)
    await db_session.commit()
    monkeypatch.setattr(
        cache_module, "get_cache_client", AsyncMock(return_value=MagicMock())
    )
    monkeypatch.setattr(
        command_service, "ws_manager", SimpleNamespace(is_online=lambda _: False)
    )
    dispatcher = command_service.ChatMessageDispatcher(
        uow_from_session(db_session), MagicMock(), MagicMock()
    )

    sent = await dispatcher.send_message(chat.id, user, _MESSAGE_TEXT, [], "en")

    stored = (
        await db_session.scalars(
            select(StoredEvent).where(
                StoredEvent.event_type == MessageSent.EVENT_TYPE,
                StoredEvent.aggregate_id == str(sent.id),
            )
        )
    ).one()
    assert stored.payload["message_id"] == str(sent.id)
    assert stored.payload["chat_id"] == str(chat.id)
    assert stored.payload["sender_id"] == str(user.id)
    assert stored.payload["content_preview"] == ""
    assert _MESSAGE_TEXT[:20] not in json.dumps(stored.payload)


def test_message_sent_event_keeps_the_payload_key_but_defaults_it_empty():
    """ws-hub's contract still lists the key; the value is never message text."""
    event = MessageSent()

    assert event.content_preview == ""
