"""Behavioural tests for chat command presence, broadcast, and last-member rules."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException

import app.services.chat.command_service as command_service
from app.core.events import (
    AttachmentCleanupRequested,
    ChatDeleted,
    ChatParticipantCacheInvalidation,
    ChatParticipantRemoved,
)
from app.repositories.chat_repository import LockedChatMembership, SendReceiptState
from app.schemas.chat import PresenceStatus
from app.schemas.dtos.chat import MessageDTO
from app.services.chat.command_service import (
    ChatMaintenanceService,
    ChatMessageDispatcher,
)
from app.services.chat.group_deletion import MESSAGE_PAGE_SIZE

_NOW = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)


def _make_uow() -> MagicMock:
    uow = MagicMock()
    uow.chats = MagicMock()
    uow.chats.get_send_receipt = AsyncMock(return_value=None)
    uow.chats.update_timestamp_by_id = AsyncMock()
    uow.chats.mark_chat_notifications_read = AsyncMock(return_value=0)
    uow.chats.delete_message_notifications = AsyncMock(return_value=0)
    uow.chats.delete_chat_notifications_for_user = AsyncMock(return_value=0)
    uow.chats.delete_chat = AsyncMock()
    uow.chats.remove_participant = AsyncMock(return_value=1)
    uow.chats.select_group_heir = AsyncMock(return_value=None)
    uow.chats.set_group_owner = AsyncMock(return_value=1)
    uow.chats.any_account_not_erased = AsyncMock(return_value=True)
    uow.chats.add = MagicMock()
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.flush = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    return uow


def _make_user(
    *, role: str = "student", profile: object | None = None
) -> SimpleNamespace:
    return SimpleNamespace(id=uuid.uuid4(), role=role, profile=profile)


def _make_chat(
    *participant_ids: uuid.UUID, chat_type: str = "group"
) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        chat_type=chat_type,
        participants=[SimpleNamespace(id=pid) for pid in participant_ids],
    )


def _capture_created_messages(uow: MagicMock) -> list[Any]:
    created: list[Any] = []

    async def capture(message: Any) -> None:
        if getattr(message, "id", None) is None:
            message.id = uuid.uuid4()
        message.created_at = _NOW
        message.read_status = False
        message.edited_at = None
        message.deleted_at = None
        message.sender = None
        message.attachments = []
        created.append(message)

    uow.chats.create_message = AsyncMock(side_effect=capture)
    return created


def _message_dto(
    *,
    message_id: uuid.UUID | None = None,
    chat_id: uuid.UUID,
    sender_id: uuid.UUID,
    content: str = "hello",
) -> MessageDTO:
    return MessageDTO(
        id=message_id or uuid.uuid4(),
        chat_id=chat_id,
        sender_id=sender_id,
        content=content,
        created_at=_NOW,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("online", [True, False])
async def test_send_receipt_replay_reports_message_sender_presence(
    online: bool,
) -> None:
    uow = _make_uow()
    caller = _make_user()
    message_sender_id = uuid.uuid4()
    message_id = uuid.uuid4()
    chat = _make_chat(caller.id, message_sender_id, chat_type="dm")
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.check_participant = AsyncMock(return_value=True)
    uow.chats.get_send_receipt = AsyncMock(
        return_value=SendReceiptState(
            message_id=message_id,
            expires_at=_NOW + timedelta(hours=1),
            observed_at=_NOW,
        )
    )
    uow.chats.get_message_by_id = AsyncMock(
        return_value=_message_dto(
            message_id=message_id,
            chat_id=chat.id,
            sender_id=message_sender_id,
            content="replayed",
        )
    )
    is_online = AsyncMock(return_value=online)
    dispatcher = ChatMessageDispatcher(uow, MagicMock(), MagicMock())

    with patch.object(command_service.presence_service, "is_online", is_online):
        result = await dispatcher.send_message(
            chat.id, caller, "retry", [], "en", idempotency_key="receipt-presence"
        )

    assert result.sender_presence == PresenceStatus(active=online)
    is_online.assert_awaited_once_with(message_sender_id)
    uow.chats.create_message.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("online", [True, False])
async def test_legacy_idempotency_hit_reports_message_sender_presence(
    online: bool,
) -> None:
    uow = _make_uow()
    caller = _make_user()
    message_sender_id = uuid.uuid4()
    message_id = uuid.uuid4()
    chat = _make_chat(caller.id, message_sender_id, chat_type="dm")
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.check_participant = AsyncMock(return_value=True)
    uow.chats.get_message_by_id = AsyncMock(
        return_value=_message_dto(
            message_id=message_id,
            chat_id=chat.id,
            sender_id=message_sender_id,
            content="legacy",
        )
    )
    cache = AsyncMock()
    cache.get = AsyncMock(
        return_value=json.dumps({"status": "completed", "message_id": str(message_id)})
    )
    is_online = AsyncMock(return_value=online)
    dispatcher = ChatMessageDispatcher(uow, MagicMock(), MagicMock())

    with (
        patch("app.deps.cache.get_cache_client", AsyncMock(return_value=cache)),
        patch.object(command_service.presence_service, "is_online", is_online),
    ):
        result = await dispatcher.send_message(
            chat.id, caller, "retry", [], "en", idempotency_key="legacy-presence"
        )

    assert result.sender_presence == PresenceStatus(active=online)
    is_online.assert_awaited_once_with(message_sender_id)
    uow.chats.create_message.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("online", [True, False])
async def test_send_message_reload_fallback_reports_sender_presence(
    online: bool,
) -> None:
    uow = _make_uow()
    sender = _make_user()
    chat = _make_chat(sender.id, chat_type="dm")
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.check_participant = AsyncMock(return_value=True)
    created = _capture_created_messages(uow)
    uow.chats.get_last_messages = AsyncMock(return_value={})
    is_online = AsyncMock(return_value=online)
    dispatcher = ChatMessageDispatcher(uow, MagicMock(), MagicMock())

    with patch.object(command_service.presence_service, "is_online", is_online):
        result = await dispatcher.send_message(chat.id, sender, "fallback", [], "en")

    assert result.sender_presence == PresenceStatus(active=online)
    is_online.assert_awaited_once_with(sender.id)
    uow.session.refresh.assert_awaited_once_with(created[0])


@pytest.mark.asyncio
@pytest.mark.parametrize("online", [True, False])
async def test_send_message_reloaded_response_reports_sender_presence(
    online: bool,
) -> None:
    uow = _make_uow()
    sender = _make_user()
    chat = _make_chat(sender.id, chat_type="dm")
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.check_participant = AsyncMock(return_value=True)
    created = _capture_created_messages(uow)

    async def reload_created(
        ids: list[uuid.UUID], **_kwargs: object
    ) -> dict[uuid.UUID, MessageDTO]:
        return {
            message_id: _message_dto(
                message_id=message_id,
                chat_id=chat.id,
                sender_id=sender.id,
                content="normal",
            )
            for message_id in ids
        }

    uow.chats.get_last_messages = AsyncMock(side_effect=reload_created)
    is_online = AsyncMock(return_value=online)
    dispatcher = ChatMessageDispatcher(uow, MagicMock(), MagicMock())

    with patch.object(command_service.presence_service, "is_online", is_online):
        result = await dispatcher.send_message(chat.id, sender, "normal", [], "en")

    assert len(created) == 1
    assert result.sender_presence == PresenceStatus(active=online)
    is_online.assert_awaited_once_with(sender.id)
    uow.commit.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("online", [True, False])
async def test_forward_messages_queries_forwarder_presence_once(
    online: bool,
) -> None:
    uow = _make_uow()
    forwarder = _make_user()
    dest = _make_chat(forwarder.id, chat_type="dm")
    source_chat_id = uuid.uuid4()
    first = _message_dto(
        chat_id=source_chat_id, sender_id=uuid.uuid4(), content="first"
    )
    second = _message_dto(
        chat_id=source_chat_id, sender_id=uuid.uuid4(), content="second"
    )
    sources = {first.id: first, second.id: second}

    async def load_messages(
        ids: list[uuid.UUID], **_kwargs: object
    ) -> dict[uuid.UUID, MessageDTO]:
        return {
            message_id: (
                sources[message_id]
                if message_id in sources
                else _message_dto(
                    message_id=message_id,
                    chat_id=dest.id,
                    sender_id=forwarder.id,
                    content="forwarded",
                )
            )
            for message_id in ids
        }

    uow.chats.get_by_id = AsyncMock(return_value=dest)
    uow.chats.check_participant = AsyncMock(return_value=True)
    uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
    uow.chats.get_last_messages = AsyncMock(side_effect=load_messages)
    uow.chats.get_user_display_names = AsyncMock(return_value={})
    _capture_created_messages(uow)
    is_online = AsyncMock(return_value=online)
    dispatcher = ChatMessageDispatcher(uow, MagicMock(), MagicMock())

    with patch.object(command_service.presence_service, "is_online", is_online):
        responses = await dispatcher.forward_messages(
            dest.id, forwarder, source_chat_id, [first.id, second.id], "en"
        )

    assert [response.sender_presence for response in responses] == [
        PresenceStatus(active=online),
        PresenceStatus(active=online),
    ]
    is_online.assert_awaited_once_with(forwarder.id)


@pytest.mark.asyncio
async def test_forward_messages_preserves_empty_sender_name() -> None:
    uow = _make_uow()
    forwarder = _make_user()
    dest = _make_chat(forwarder.id, chat_type="dm")
    source_chat_id = uuid.uuid4()
    source = _message_dto(
        chat_id=source_chat_id, sender_id=uuid.uuid4(), content="orig"
    )

    async def load_messages(
        ids: list[uuid.UUID], **_kwargs: object
    ) -> dict[uuid.UUID, MessageDTO]:
        return {
            message_id: (
                source
                if message_id == source.id
                else _message_dto(
                    message_id=message_id,
                    chat_id=dest.id,
                    sender_id=forwarder.id,
                    content="orig",
                )
            )
            for message_id in ids
        }

    uow.chats.get_by_id = AsyncMock(return_value=dest)
    uow.chats.check_participant = AsyncMock(return_value=True)
    uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
    uow.chats.get_last_messages = AsyncMock(side_effect=load_messages)
    uow.chats.get_user_display_names = AsyncMock(return_value={source.sender_id: ""})
    _capture_created_messages(uow)
    dispatcher = ChatMessageDispatcher(uow, MagicMock(), MagicMock())

    with patch.object(
        command_service.presence_service, "is_online", AsyncMock(return_value=False)
    ):
        await dispatcher.forward_messages(
            dest.id, forwarder, source_chat_id, [source.id], "en"
        )

    created = uow.chats.create_message.await_args.args[0]
    assert created.forwarded_from_name == ""


@pytest.mark.asyncio
async def test_mark_read_broadcasts_without_excluding_actor() -> None:
    uow = _make_uow()
    user = _make_user()
    chat = _make_chat(user.id, chat_type="dm")
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.mark_messages_read = AsyncMock(return_value=(_NOW, 1))
    broadcast = AsyncMock()
    service = ChatMaintenanceService(uow, MagicMock())

    with patch.object(command_service.ws_manager, "broadcast_to_chat", broadcast):
        await service.mark_read(chat.id, user, "en")

    broadcast.assert_awaited_once_with(
        chat.id,
        {
            "type": "read",
            "chat_id": str(chat.id),
            "user_id": str(user.id),
            "read_at": _NOW.isoformat(),
        },
    )


@pytest.mark.asyncio
async def test_broadcast_typing_does_not_exclude_actor() -> None:
    uow = _make_uow()
    user = _make_user(profile=SimpleNamespace(full_name="Alice"))
    chat_id = uuid.uuid4()
    uow.chats.check_participant = AsyncMock(return_value=True)
    broadcast = AsyncMock()
    service = ChatMaintenanceService(uow, MagicMock())

    with patch.object(command_service.ws_manager, "broadcast_to_chat", broadcast):
        await service.broadcast_typing(chat_id, user, "en")

    broadcast.assert_awaited_once_with(
        chat_id,
        {
            "type": "typing",
            "chat_id": str(chat_id),
            "user_id": str(user.id),
            "user_name": "Alice",
        },
        db_session=uow.session,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "A group cannot exceed 2 members"),
        ("ru", "Участников в группе не может быть более 2"),
    ],
)
async def test_add_participant_reports_configured_member_limit_not_current_size(
    monkeypatch: pytest.MonkeyPatch, locale: str, expected_detail: str
) -> None:
    monkeypatch.setattr(command_service.settings, "chat_group_max_members", 2)
    uow = _make_uow()
    user = _make_user()
    chat_id = uuid.uuid4()
    uow.chats.lock_membership_snapshot = AsyncMock(
        return_value=LockedChatMembership(
            chat_type="group",
            created_by=user.id,
            participant_ids=(user.id, uuid.uuid4(), uuid.uuid4()),
        )
    )
    uow.chats.get_user_not_erased = AsyncMock()
    uow.chats.add_participant = AsyncMock()
    service = ChatMaintenanceService(uow, MagicMock())

    with pytest.raises(HTTPException) as refused:
        await service.add_participant(chat_id, user, uuid.uuid4(), locale)

    assert (refused.value.status_code, refused.value.detail) == (400, expected_detail)
    uow.chats.get_user_not_erased.assert_not_awaited()
    uow.chats.add_participant.assert_not_awaited()
    uow.rollback.assert_awaited_once()
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_remove_participant_deletes_when_others_erased() -> None:
    uow = _make_uow()
    leaving_user = _make_user()
    erased_id = uuid.uuid4()
    chat_id = uuid.uuid4()
    message_id = uuid.uuid4()
    attachment_url = "https://files.example.test/doc.pdf"
    uow.chats.lock_membership_snapshot = AsyncMock(
        return_value=LockedChatMembership(
            chat_type="group",
            created_by=leaving_user.id,
            participant_ids=(leaving_user.id, erased_id),
        )
    )
    uow.chats.any_account_not_erased = AsyncMock(return_value=False)
    uow.chats.get_messages = AsyncMock(
        return_value=(
            [
                SimpleNamespace(
                    id=message_id, attachments=[SimpleNamespace(url=attachment_url)]
                )
            ],
            False,
            None,
        )
    )
    invalidate_hub = AsyncMock()
    service = ChatMaintenanceService(uow, MagicMock())

    with (
        patch.object(
            command_service, "invalidate_participant_caches_strict", AsyncMock()
        ),
        patch("app.services.ws_hub_client.invalidate_ws_hub_cache", invalidate_hub),
    ):
        await service.remove_participant(chat_id, leaving_user, leaving_user.id, "en")

    uow.chats.any_account_not_erased.assert_awaited_once_with([erased_id])
    uow.chats.remove_participant.assert_not_awaited()
    uow.chats.get_messages.assert_awaited_once_with(
        chat_id,
        None,
        MESSAGE_PAGE_SIZE,
        user_id=leaving_user.id,
        for_update=True,
    )
    uow.chats.delete_message_notifications.assert_awaited_once_with(
        chat_id, [message_id]
    )
    uow.flush.assert_awaited_once()
    uow.chats.delete_chat.assert_awaited_once_with(chat_id)
    uow.chats.select_group_heir.assert_not_awaited()
    uow.chats.set_group_owner.assert_not_awaited()
    uow.commit.assert_awaited_once()
    uow.rollback.assert_not_awaited()

    stored = [item.args[0] for item in uow.chats.add.call_args_list]
    deleted_events = [
        event for event in stored if event.event_type == ChatDeleted.EVENT_TYPE
    ]
    assert {event.payload["participant_id"] for event in deleted_events} == {
        str(leaving_user.id),
        str(erased_id),
    }
    assert all(
        event.aggregate_type == "Chat"
        and event.aggregate_id == str(chat_id)
        and event.payload["chat_id"] == str(chat_id)
        for event in deleted_events
    )
    cleanup_events = [
        event
        for event in stored
        if event.event_type == AttachmentCleanupRequested.EVENT_TYPE
    ]
    assert [event.payload for event in cleanup_events] == [
        {"chat_id": str(chat_id), "attachment_urls": [attachment_url]}
    ]
    (removal_event,) = [
        event
        for event in stored
        if event.event_type == ChatParticipantRemoved.EVENT_TYPE
    ]
    assert removal_event.payload == {
        "chat_id": str(chat_id),
        "user_id": str(leaving_user.id),
    }
    (cache_event,) = [
        event
        for event in stored
        if event.event_type == ChatParticipantCacheInvalidation.EVENT_TYPE
    ]
    assert cache_event.payload["chat_id"] == str(chat_id)
    assert cache_event.payload["participant_ids"] == [
        str(pid) for pid in sorted([leaving_user.id, erased_id])
    ]
    invalidate_hub.assert_awaited_once_with(
        str(leaving_user.id),
        str(chat_id),
        evict_room=True,
        event_id=str(removal_event.id),
    )


@pytest.mark.asyncio
async def test_remove_participant_solo_member_deletes_group() -> None:
    uow = _make_uow()
    owner = _make_user()
    chat_id = uuid.uuid4()
    uow.chats.lock_membership_snapshot = AsyncMock(
        return_value=LockedChatMembership(
            chat_type="group",
            created_by=owner.id,
            participant_ids=(owner.id,),
        )
    )
    uow.chats.any_account_not_erased = AsyncMock(return_value=True)
    uow.chats.get_messages = AsyncMock(return_value=([], False, None))
    invalidate_hub = AsyncMock()
    service = ChatMaintenanceService(uow, MagicMock())

    with (
        patch.object(
            command_service, "invalidate_participant_caches_strict", AsyncMock()
        ),
        patch("app.services.ws_hub_client.invalidate_ws_hub_cache", invalidate_hub),
    ):
        await service.remove_participant(chat_id, owner, owner.id, "en")

    uow.chats.any_account_not_erased.assert_not_awaited()
    uow.chats.remove_participant.assert_not_awaited()
    uow.chats.delete_chat.assert_awaited_once_with(chat_id)
    stored = [item.args[0] for item in uow.chats.add.call_args_list]
    deleted_events = [
        event for event in stored if event.event_type == ChatDeleted.EVENT_TYPE
    ]
    assert [event.payload for event in deleted_events] == [
        {"chat_id": str(chat_id), "participant_id": str(owner.id)}
    ]
    (removal_event,) = [
        event
        for event in stored
        if event.event_type == ChatParticipantRemoved.EVENT_TYPE
    ]
    invalidate_hub.assert_awaited_once_with(
        str(owner.id),
        str(chat_id),
        evict_room=True,
        event_id=str(removal_event.id),
    )


@pytest.mark.asyncio
async def test_remove_participant_keeps_group_with_live_peer() -> None:
    uow = _make_uow()
    owner = _make_user()
    other_id = uuid.uuid4()
    chat_id = uuid.uuid4()
    uow.chats.lock_membership_snapshot = AsyncMock(
        return_value=LockedChatMembership(
            chat_type="group",
            created_by=owner.id,
            participant_ids=(owner.id, other_id),
        )
    )
    uow.chats.any_account_not_erased = AsyncMock(return_value=True)
    service = ChatMaintenanceService(uow, MagicMock())

    with (
        patch.object(
            command_service, "invalidate_participant_caches_strict", AsyncMock()
        ),
        patch("app.services.ws_hub_client.invalidate_ws_hub_cache", AsyncMock()),
    ):
        await service.remove_participant(chat_id, owner, owner.id, "en")

    uow.chats.any_account_not_erased.assert_awaited_once_with([other_id])
    uow.chats.delete_chat.assert_not_awaited()
    uow.chats.remove_participant.assert_awaited_once_with(chat_id, owner.id)


@pytest.mark.asyncio
async def test_remove_participant_absent_target_keeps_group() -> None:
    uow = _make_uow()
    owner = _make_user()
    absent_id = uuid.uuid4()
    chat_id = uuid.uuid4()
    uow.chats.lock_membership_snapshot = AsyncMock(
        return_value=LockedChatMembership(
            chat_type="group",
            created_by=owner.id,
            participant_ids=(owner.id,),
        )
    )
    uow.chats.any_account_not_erased = AsyncMock(return_value=False)
    uow.chats.remove_participant = AsyncMock(return_value=0)
    invalidate_hub = AsyncMock()
    service = ChatMaintenanceService(uow, MagicMock())

    with (
        patch.object(
            command_service, "invalidate_participant_caches_strict", AsyncMock()
        ),
        patch("app.services.ws_hub_client.invalidate_ws_hub_cache", invalidate_hub),
    ):
        await service.remove_participant(chat_id, owner, absent_id, "en")

    uow.chats.delete_chat.assert_not_awaited()
    uow.chats.remove_participant.assert_awaited_once_with(chat_id, absent_id)
    uow.chats.add.assert_not_called()
    invalidate_hub.assert_not_awaited()
    uow.commit.assert_awaited_once()
