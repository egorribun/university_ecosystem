"""Comprehensive tests for app/services/chat/command_service.py.

Covers: ChatMessageDispatcher (send_message — idempotency, validation,
Phase 1/2, error recovery), ChatMaintenanceService (mark_read,
clear_history, delete_chat), and _make_idempotency_key.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select, update

import app.services.chat.command_service as cs_module
from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    CHAT_REPLY_NOTIFICATION_TYPE,
    chat_message_dedupe_key,
    chat_notification_url,
    chat_reply_dedupe_key,
)
from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.events import AttachmentCleanupRequested
from app.core.localization import translate
from app.models import Notification, User
from app.models.chat import Attachment, Chat, Message, chat_participants
from app.models.domain_events import StoredEvent
from app.repositories.chat_repository import LockedChatMembership
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.command_service import (
    ChatMaintenanceService,
    ChatMessageDispatcher,
    _make_idempotency_key,
)
from tests.helpers.log_events import captured_log_events

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _mock_uow():
    uow = MagicMock()
    uow.chats = MagicMock()
    uow.chats.get_send_receipt = AsyncMock(return_value=None)
    uow.chats.create_send_receipt = AsyncMock(
        return_value=datetime.now(UTC) + timedelta(hours=24)
    )
    uow.chats.prune_expired_send_receipts = AsyncMock(return_value=0)
    uow.chats.send_receipt_remaining_seconds = AsyncMock(return_value=86400)
    uow.chats.mark_chat_notifications_read = AsyncMock(return_value=0)
    uow.chats.seed_read_receipt = AsyncMock()
    uow.chats.set_group_owner = AsyncMock(return_value=1)
    uow.chats.delete_message_notifications = AsyncMock(return_value=0)
    uow.chats.delete_chat_notifications_for_user = AsyncMock(return_value=0)
    uow.chats.select_group_heir = AsyncMock(return_value=None)
    # Whoever stays behind a leaving member can still sign in.
    uow.chats.any_account_not_erased = AsyncMock(return_value=True)

    async def lock_snapshot(chat_id):
        chat = await uow.chats.get_by_id(chat_id)
        if chat is None:
            return None
        return LockedChatMembership(
            chat_type=chat.chat_type,
            created_by=chat.created_by,
            participant_ids=tuple(participant.id for participant in chat.participants),
        )

    uow.chats.lock_membership_snapshot = AsyncMock(side_effect=lock_snapshot)
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.flush = AsyncMock()
    # context manager support
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    return uow


def _mock_attachment_service():
    svc = MagicMock()
    svc.process_upload = AsyncMock(
        return_value={
            "url": "https://s3.example.com/file.pdf",
            "file_type": "application/pdf",
            "filename": "file.pdf",
            "size": 1024,
        }
    )
    svc.cleanup_files = AsyncMock()
    return svc


def _mock_notification_service():
    svc = MagicMock()
    svc.notify_new_message = AsyncMock()
    return svc


def _mock_user(role: str = "student") -> MagicMock:
    user = MagicMock()
    user.id = uuid.uuid4()
    user.email = "test@example.com"
    user.role = role
    return user


def _mock_chat(
    owner_id: uuid.UUID,
    *participant_ids: uuid.UUID,
    chat_type: str = "dm",
    created_by: uuid.UUID | None = None,
    name: str | None = None,
):
    chat = MagicMock()
    chat.id = uuid.uuid4()
    chat.created_at = datetime.now(UTC)
    chat.updated_at = datetime.now(UTC)
    chat.messages = []
    # Explicit so MagicMock auto-attrs don't break the group authz
    # gate (chat.chat_type) or the owner check (chat.created_by).
    chat.chat_type = chat_type
    chat.name = name
    chat.created_by = created_by
    participants = []
    for pid in [owner_id, *participant_ids]:
        p = MagicMock()
        p.id = pid
        participants.append(p)
    chat.participants = participants
    return chat


def _mock_maintenance_repository(uow, chat) -> None:
    uow.chats.get_orm_for_update = AsyncMock(return_value=object())
    uow.chats.lock_participant_ids_for_maintenance = AsyncMock(
        return_value=[participant.id for participant in chat.participants]
    )
    uow.chats.get_messages = AsyncMock(return_value=(list(chat.messages), False, None))


# ---------------------------------------------------------------------------
# _make_idempotency_key
# ---------------------------------------------------------------------------


class TestMakeIdempotencyKey:
    def test_basic(self):
        key = _make_idempotency_key(uuid.uuid4(), uuid.uuid4(), "client-key-1")
        assert key.startswith("idm:msg:")
        assert len(key) > 10

    def test_deterministic(self):
        cid = uuid.uuid4()
        uid = uuid.uuid4()
        k1 = _make_idempotency_key(cid, uid, "same-key")
        k2 = _make_idempotency_key(cid, uid, "same-key")
        assert k1 == k2

    def test_different_keys(self):
        cid = uuid.uuid4()
        uid = uuid.uuid4()
        k1 = _make_idempotency_key(cid, uid, "key-a")
        k2 = _make_idempotency_key(cid, uid, "key-b")
        assert k1 != k2

    def test_different_chat_or_user_different_key(self):
        cid, other_cid, uid, other_uid = (uuid.uuid4() for _ in range(4))
        keys = {
            _make_idempotency_key(chat_id, user_id, "same-key")
            for chat_id, user_id in ((cid, uid), (other_cid, uid), (cid, other_uid))
        }
        assert len(keys) == 3

    def test_with_hmac_secret(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "idempotency_hmac_secret", "test-secret-key")

        key = _make_idempotency_key(uuid.uuid4(), uuid.uuid4(), "test")
        assert key.startswith("idm:msg:")

    def test_without_hmac_secret(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "idempotency_hmac_secret", "")

        key = _make_idempotency_key(uuid.uuid4(), uuid.uuid4(), "test")
        assert key.startswith("idm:msg:")


# ---------------------------------------------------------------------------
# ChatMessageDispatcher.send_message — validation
# ---------------------------------------------------------------------------


class TestSendMessageValidation:
    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("locale", "expected_detail"),
        [("en", "Chat not found"), ("ru", "Чат не найден")],
    )
    async def test_chat_not_found(self, locale: str, expected_detail: str) -> None:
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=None)
        chat_id = uuid.uuid4()

        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )
        user = _mock_user()

        with pytest.raises(HTTPException) as exc_info:
            await dispatcher.send_message(chat_id, user, "Hello", [], locale)

        if exc_info.value.status_code != 404:
            raise AssertionError("chat_not_found_status_contract")
        if exc_info.value.detail != expected_detail:
            raise AssertionError("chat_not_found_localized_detail_contract")
        uow.chats.get_by_id.assert_awaited_once_with(chat_id)
        uow.chats.check_participant.assert_not_called()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_not_participant(self):
        uow = _mock_uow()
        chat = _mock_chat(uuid.uuid4())
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=False)

        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )
        user = _mock_user()

        with pytest.raises(Exception):  # noqa: B017  # noqa: B017
            await dispatcher.send_message(chat.id, user, "Hello", [], "en")

    @pytest.mark.asyncio
    async def test_empty_message_no_files(self):
        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=True)

        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )

        with pytest.raises(HTTPException) as refusal:
            await dispatcher.send_message(chat.id, user, "   ", [], "ru")

        assert (refusal.value.status_code, refusal.value.detail) == (
            400,
            "Сообщение должно содержать текст или вложения",
        )

    @pytest.mark.asyncio
    async def test_message_too_long(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "chat_max_message_length", 100)

        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=True)

        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )

        with pytest.raises(HTTPException) as refusal:
            await dispatcher.send_message(chat.id, user, "A" * 200, [], "ru")

        assert (refusal.value.status_code, refusal.value.detail) == (
            400,
            "Сообщение слишком длинное",
        )

    @pytest.mark.asyncio
    async def test_too_many_attachments(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "chat_attachment_max_files", 2)

        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=True)

        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )

        files = [MagicMock() for _ in range(5)]

        with pytest.raises(Exception):  # noqa: B017  # noqa: B017
            await dispatcher.send_message(chat.id, user, "With files", files, "en")

    @pytest.mark.asyncio
    async def test_attachment_file_name_over_255_characters_is_unprocessable(self):
        from app.core.localization import translate

        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=True)
        attachments = _mock_attachment_service()
        dispatcher = ChatMessageDispatcher(
            uow, attachments, _mock_notification_service()
        )
        upload = MagicMock()
        upload.filename = "f" * 256

        with pytest.raises(HTTPException) as refusal:
            await dispatcher.send_message(chat.id, user, "Hi", [upload], "ru")

        assert refusal.value.status_code == 422
        assert refusal.value.detail == translate(
            "errors.files.filename_too_long", locale="ru"
        )
        attachments.process_upload.assert_not_called()

    @pytest.mark.asyncio
    async def test_attachment_file_name_of_255_characters_passes_the_name_check(
        self, monkeypatch
    ):
        from app.core.config import settings
        from app.core.localization import translate

        # The next guard after the name check refuses the upload instead, which
        # shows that 255 characters were accepted without sending a real file.
        monkeypatch.setattr(settings, "chat_attachment_max_total_bytes", -1)
        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=True)
        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )
        upload = MagicMock()
        upload.filename = "f" * 255
        upload.size = 0

        with pytest.raises(HTTPException) as refusal:
            await dispatcher.send_message(chat.id, user, "Hi", [upload], "en")

        assert refusal.value.detail == translate(
            "errors.files.total_size_exceeded", locale="en"
        )

    @pytest.mark.asyncio
    async def test_attachment_without_a_file_name_passes_the_name_check(
        self, monkeypatch
    ):
        from app.core.config import settings
        from app.core.localization import translate

        monkeypatch.setattr(settings, "chat_attachment_max_total_bytes", -1)
        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=True)
        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )
        upload = MagicMock()
        upload.filename = None
        upload.size = 0

        with pytest.raises(HTTPException) as refusal:
            await dispatcher.send_message(chat.id, user, "Hi", [upload], "en")

        assert refusal.value.detail == translate(
            "errors.files.total_size_exceeded", locale="en"
        )


# ---------------------------------------------------------------------------
# ChatMessageDispatcher.send_message — success paths
# ---------------------------------------------------------------------------


class TestSendMessageSuccess:
    @pytest.mark.asyncio
    async def test_simple_text_message(self):
        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.add = MagicMock()

        # create_message captures the Message object so we can get its id
        created_msgs = []

        async def _capture_message(msg):
            msg.id = uuid.uuid4()
            msg.created_at = datetime.now(UTC)
            msg.read_status = False
            msg.sender = None
            msg.attachments = []
            created_msgs.append(msg)

        uow.chats.create_message = AsyncMock(side_effect=_capture_message)

        # get_last_messages returns by message id — we need to match dynamically
        async def _get_last(ids, **_kwargs):
            if not created_msgs:
                return {}
            m = created_msgs[0]
            mock_resp = MagicMock()
            mock_resp.model_dump.return_value = {
                "id": m.id,
                "chat_id": m.chat_id,
                "sender_id": m.sender_id,
                "content": m.content,
                "created_at": m.created_at,
                "read_status": False,
                "sender": None,
                "attachments": [],
            }
            mock_resp.replied_to = None  # Avoid truthy auto-mock in from_message
            return {m.id: mock_resp}

        uow.chats.get_last_messages = AsyncMock(side_effect=_get_last)

        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )

        with patch(
            "app.services.chat.command_service.presence_service.is_online",
            AsyncMock(return_value=True),
        ):
            # Patch Message to capture record_event
            with patch("app.services.chat.command_service.cast") as mock_cast:
                mock_emitter = MagicMock()
                mock_cast.return_value = mock_emitter

                result = await dispatcher.send_message(chat.id, user, "Hello", [], "en")

        assert result is not None
        uow.chats.create_message.assert_called_once()
        uow.commit.assert_called_once()

    @pytest.mark.asyncio
    async def test_idempotency_cache_hit(self):
        """Idempotent send returns cached response."""
        import json as _json

        uow = _mock_uow()
        user = _mock_user()
        msg_id = uuid.uuid4()
        chat_id = uuid.uuid4()
        uow.chats.get_by_id = AsyncMock(return_value=_mock_chat(user.id))
        uow.chats.check_participant = AsyncMock(return_value=True)

        mock_redis = AsyncMock()
        mock_redis.get = AsyncMock(
            return_value=_json.dumps({"status": "completed", "message_id": str(msg_id)})
        )

        cached_msg = MagicMock()
        cached_msg.model_dump.return_value = {
            "id": msg_id,
            "chat_id": chat_id,
            "sender_id": user.id,
            "content": "Cached",
            "created_at": datetime.now(UTC),
            "read_status": False,
            "sender": None,
            "attachments": [],
        }
        cached_msg.sender_id = user.id
        cached_msg.replied_to = None  # Avoid truthy auto-mock in from_message
        uow.chats.get_message_by_id = AsyncMock(return_value=cached_msg)

        dispatcher = ChatMessageDispatcher(
            uow, _mock_attachment_service(), _mock_notification_service()
        )

        with (
            patch(
                "app.deps.cache.get_cache_client",
                new_callable=AsyncMock,
                return_value=mock_redis,
            ),
            patch(
                "app.services.chat.command_service.presence_service.is_online",
                AsyncMock(return_value=False),
            ),
        ):
            result = await dispatcher.send_message(
                chat_id, user, "Hello", [], "en", idempotency_key="idem-123"
            )

        assert result is not None
        uow.chats.create_message.assert_not_called()
        uow.chats.get_message_by_id.assert_awaited_once_with(
            msg_id, user_id=user.id, chat_id=chat_id
        )

    @pytest.mark.asyncio
    async def test_with_file_upload(self, monkeypatch):
        from app.core.config import settings

        monkeypatch.setattr(settings, "chat_attachment_max_files", 5)
        monkeypatch.setattr(settings, "chat_max_message_length", 10000)

        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.add = MagicMock()

        created_msgs = []

        async def _capture(msg):
            msg.id = uuid.uuid4()
            msg.created_at = datetime.now(UTC)
            msg.read_status = False
            msg.sender = None
            msg.attachments = []
            created_msgs.append(msg)

        uow.chats.create_message = AsyncMock(side_effect=_capture)

        async def _get_last(ids, **_kwargs):
            if not created_msgs:
                return {}
            m = created_msgs[0]
            mr = MagicMock()
            mr.model_dump.return_value = {
                "id": m.id,
                "chat_id": m.chat_id,
                "sender_id": m.sender_id,
                "content": m.content,
                "created_at": m.created_at,
                "read_status": False,
                "sender": None,
                "attachments": [],
            }
            mr.replied_to = None  # Avoid truthy auto-mock in from_message
            return {m.id: mr}

        uow.chats.get_last_messages = AsyncMock(side_effect=_get_last)

        mock_file = MagicMock()
        mock_file.size = 1024
        attachment_svc = _mock_attachment_service()

        dispatcher = ChatMessageDispatcher(
            uow, attachment_svc, _mock_notification_service()
        )

        with patch(
            "app.services.chat.command_service.presence_service.is_online",
            AsyncMock(return_value=True),
        ):
            with patch("app.services.chat.command_service.cast") as mc:
                mc.return_value = MagicMock()
                result = await dispatcher.send_message(
                    chat.id, user, "With file", [mock_file], "en"
                )

        assert result is not None
        attachment_svc.process_upload.assert_called_once()


# ---------------------------------------------------------------------------
# ChatMaintenanceService.mark_read
# ---------------------------------------------------------------------------


class TestMarkRead:
    @pytest.mark.asyncio
    async def test_mark_read_success(self):
        # mark_messages_read returns (read_at, affected); when
        # affected > 0 a chat-level read receipt is broadcast to the other
        # participant after commit.
        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        read_at = datetime.now(UTC)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.mark_messages_read = AsyncMock(return_value=(read_at, 2))

        svc = ChatMaintenanceService(uow, _mock_attachment_service())
        with patch(
            "app.services.chat.command_service.ws_manager.broadcast_to_chat",
            new=AsyncMock(),
        ) as broadcast:
            await svc.mark_read(chat.id, user, "en")

        # Chat_type is now threaded so groups mark-read via the
        # per-recipient high-water-mark; a DM (_mock_chat default) passes "dm".
        uow.chats.mark_messages_read.assert_called_once_with(chat.id, user.id, "dm")
        # The bell's alerts for this chat are read in the same transaction.
        uow.chats.mark_chat_notifications_read.assert_awaited_once_with(
            chat.id, user.id
        )
        uow.commit.assert_called_once()
        broadcast.assert_awaited_once()
        call = broadcast.await_args
        assert call.args[0] == chat.id
        frame = call.args[1]
        assert frame["type"] == "read"
        assert frame["chat_id"] == str(chat.id)
        assert frame["user_id"] == str(user.id)
        assert frame["read_at"] == read_at.isoformat()

    @pytest.mark.asyncio
    async def test_mark_read_no_unread_skips_broadcast(self):
        # affected == 0 (nothing new to mark) → no broadcast, no "Seen" churn.
        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.mark_messages_read = AsyncMock(return_value=(datetime.now(UTC), 0))

        svc = ChatMaintenanceService(uow, _mock_attachment_service())
        with patch(
            "app.services.chat.command_service.ws_manager.broadcast_to_chat",
            new=AsyncMock(),
        ) as broadcast:
            await svc.mark_read(chat.id, user, "en")

        uow.chats.mark_messages_read.assert_called_once_with(chat.id, user.id, "dm")
        uow.commit.assert_called_once()
        broadcast.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_mark_read_group_passes_chat_type(self):
        # A group chat threads chat_type="group" so the repo
        # marks-read via the ChatReadReceipt high-water-mark, not read_status.
        uow = _mock_uow()
        user = _mock_user()
        chat = _mock_chat(user.id, uuid.uuid4(), chat_type="group")
        read_at = datetime.now(UTC)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.mark_messages_read = AsyncMock(return_value=(read_at, 1))

        svc = ChatMaintenanceService(uow, _mock_attachment_service())
        with patch(
            "app.services.chat.command_service.ws_manager.broadcast_to_chat",
            new=AsyncMock(),
        ):
            await svc.mark_read(chat.id, user, "en")

        uow.chats.mark_messages_read.assert_called_once_with(chat.id, user.id, "group")

    @pytest.mark.asyncio
    async def test_mark_read_not_participant(self):
        uow = _mock_uow()
        user = _mock_user()
        other = _mock_user()
        chat = _mock_chat(other.id)  # user is NOT a participant
        uow.chats.get_by_id = AsyncMock(return_value=chat)

        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(Exception):  # noqa: B017  # noqa: B017
            await svc.mark_read(chat.id, user, "en")

    @pytest.mark.asyncio
    async def test_mark_read_chat_not_found(self):
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=None)
        user = _mock_user()

        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(Exception):  # noqa: B017  # ensure_exists
            await svc.mark_read(uuid.uuid4(), user, "en")


# ---------------------------------------------------------------------------
# ChatMaintenanceService.clear_history
# ---------------------------------------------------------------------------


class TestClearHistory:
    @pytest.mark.asyncio
    async def test_admin_clears_history(self):
        uow = _mock_uow()
        admin = _mock_user(role="admin")
        chat = _mock_chat(admin.id)
        chat.messages = [
            MagicMock(id=uuid.uuid4(), attachments=[]),
            MagicMock(id=uuid.uuid4(), attachments=[]),
        ]

        uow.chats.get_by_id = AsyncMock(return_value=chat)
        _mock_maintenance_repository(uow, chat)
        uow.chats.delete_messages = AsyncMock(side_effect=[1, 1])
        uow.chats.get_messages.side_effect = [
            ([chat.messages[0]], True, "cursor-page-2"),
            ([chat.messages[1]], False, None),
        ]
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.add = MagicMock()

        attachment_svc = _mock_attachment_service()

        svc = ChatMaintenanceService(uow, attachment_svc)
        result = await svc.clear_history(chat.id, admin, "en")

        assert result.status == "cleared"
        assert result.deleted_messages == 2
        uow.chats.get_orm_for_update.assert_awaited_once_with(chat.id)
        uow.chats.lock_participant_ids_for_maintenance.assert_awaited_once_with(chat.id)
        assert uow.chats.get_messages.await_args_list == [
            call(chat.id, None, 512, user_id=admin.id, for_update=True),
            call(chat.id, "cursor-page-2", 512, user_id=admin.id, for_update=True),
        ]
        assert uow.chats.delete_messages.await_args_list == [
            call([chat.messages[0].id], chat_id=chat.id, user_id=admin.id),
            call([chat.messages[1].id], chat_id=chat.id, user_id=admin.id),
        ]
        # Each page's bell entries go with its messages, before the one commit.
        assert uow.chats.delete_message_notifications.await_args_list == [
            call(chat.id, [chat.messages[0].id]),
            call(chat.id, [chat.messages[1].id]),
        ]
        assert uow.flush.await_count == 2
        uow.chats.add.assert_not_called()
        uow.commit.assert_awaited_once()
        uow.rollback.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("locale", "expected_detail"),
        (("ru", "Чат не найден"), ("en", "Chat not found")),
    )
    async def test_scoped_reload_race_returns_localized_not_found(
        self, locale: str, expected_detail: str
    ) -> None:
        from fastapi import HTTPException

        uow = _mock_uow()
        admin = _mock_user(role="admin")
        chat = _mock_chat(admin.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        _mock_maintenance_repository(uow, chat)
        uow.chats.get_orm_for_update.return_value = None
        uow.chats.delete_messages = AsyncMock()
        attachment_svc = _mock_attachment_service()
        service = ChatMaintenanceService(uow, attachment_svc)

        with pytest.raises(HTTPException) as raised:
            await service.clear_history(chat.id, admin, locale)

        assert raised.value.status_code == 404
        assert raised.value.detail == expected_detail
        uow.chats.get_by_id.assert_awaited_once_with(chat.id)
        uow.chats.get_orm_for_update.assert_awaited_once_with(chat.id)
        uow.chats.lock_participant_ids_for_maintenance.assert_not_awaited()
        uow.chats.get_messages.assert_not_awaited()
        uow.flush.assert_not_awaited()
        uow.rollback.assert_awaited_once()
        uow.chats.delete_messages.assert_not_awaited()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("locale", "expected_detail"),
        (
            ("en", "You are not a participant of this chat"),
            ("ru", "Вы не участник этого чата"),
        ),
    )
    async def test_empty_chat_admin_is_forbidden_without_mutation(
        self, locale: str, expected_detail: str
    ) -> None:
        uow = _mock_uow()
        admin = _mock_user(role="admin")
        chat = _mock_chat(admin.id)
        chat.participants = []
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        _mock_maintenance_repository(uow, chat)
        uow.chats.delete_messages = AsyncMock()
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.add = MagicMock()

        attachment_svc = _mock_attachment_service()
        service = ChatMaintenanceService(uow, attachment_svc)

        with pytest.raises(HTTPException) as raised:
            await service.clear_history(chat.id, admin, locale)

        assert raised.value.status_code == 403
        assert raised.value.detail == expected_detail
        assert uow.chats.get_by_id.await_count == 1
        uow.chats.delete_messages.assert_not_awaited()
        uow.chats.update_timestamp_by_id.assert_not_awaited()
        uow.chats.add.assert_not_called()
        uow.chats.get_orm_for_update.assert_awaited_once_with(chat.id)
        uow.chats.lock_participant_ids_for_maintenance.assert_awaited_once_with(chat.id)
        uow.chats.get_messages.assert_not_awaited()
        uow.flush.assert_not_awaited()
        uow.rollback.assert_awaited_once()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_participant_admin_uses_own_identity_for_history_clear(self) -> None:
        uow = _mock_uow()
        first_participant = _mock_user()
        admin = _mock_user(role="admin")
        chat = _mock_chat(first_participant.id, admin.id)
        message = MagicMock(id=uuid.uuid4(), attachments=[])
        chat.messages = [message]
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        _mock_maintenance_repository(uow, chat)
        uow.chats.delete_messages = AsyncMock(return_value=1)
        uow.chats.update_timestamp_by_id = AsyncMock()

        service = ChatMaintenanceService(uow, _mock_attachment_service())
        result = await service.clear_history(chat.id, admin, "en")

        assert result.status == "cleared"
        assert result.deleted_messages == 1
        uow.chats.get_by_id.assert_awaited_once_with(chat.id)
        uow.chats.get_orm_for_update.assert_awaited_once_with(chat.id)
        uow.chats.lock_participant_ids_for_maintenance.assert_awaited_once_with(chat.id)
        uow.chats.get_messages.assert_awaited_once_with(
            chat.id, None, 512, user_id=admin.id, for_update=True
        )
        uow.chats.delete_messages.assert_awaited_once_with(
            [message.id], chat_id=chat.id, user_id=admin.id
        )
        uow.chats.update_timestamp_by_id.assert_awaited_once()
        uow.flush.assert_awaited_once()
        uow.commit.assert_awaited_once()
        uow.rollback.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_non_admin_forbidden(self):
        uow = _mock_uow()
        user = _mock_user(role="student")
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)

        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(Exception):  # noqa: B017  # noqa: B017 (RACE-02)
            await svc.clear_history(chat.id, user, "en")

    @pytest.mark.asyncio
    async def test_clear_with_attachments(self):
        uow = _mock_uow()
        admin = _mock_user(role="admin")
        chat = _mock_chat(admin.id)
        attachment_url = "https://s3.example.com/file1.pdf"
        chat.messages = [
            MagicMock(id=uuid.uuid4(), attachments=[MagicMock(url=attachment_url)])
        ]

        uow.chats.get_by_id = AsyncMock(return_value=chat)
        _mock_maintenance_repository(uow, chat)
        uow.chats.delete_messages = AsyncMock(return_value=1)
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.add = MagicMock()

        attachment_svc = _mock_attachment_service()

        svc = ChatMaintenanceService(uow, attachment_svc)
        result = await svc.clear_history(chat.id, admin, "en")

        assert result.deleted_attachments == 1
        # StoredEvent should be added for attachment cleanup
        uow.chats.get_orm_for_update.assert_awaited_once_with(chat.id)
        uow.chats.lock_participant_ids_for_maintenance.assert_awaited_once_with(chat.id)
        uow.chats.get_messages.assert_awaited_once_with(
            chat.id, None, 512, user_id=admin.id, for_update=True
        )
        assert result.deleted_messages == 1
        uow.flush.assert_awaited_once()
        uow.chats.add.assert_called_once()
        assert uow.chats.add.call_args.args[0].payload == {
            "chat_id": str(chat.id),
            "attachment_urls": [attachment_url],
        }
        uow.commit.assert_awaited_once()
        uow.rollback.assert_not_awaited()


# ---------------------------------------------------------------------------
# ChatMaintenanceService.delete_chat
# ---------------------------------------------------------------------------


class TestDeleteChat:
    @pytest.mark.asyncio
    async def test_admin_deletes_chat(self):
        uow = _mock_uow()
        admin = _mock_user(role="admin")
        other = _mock_user()
        chat = _mock_chat(admin.id, other.id)
        chat.messages = []

        uow.chats.get_by_id = AsyncMock(return_value=chat)
        _mock_maintenance_repository(uow, chat)
        uow.chats.delete_chat = AsyncMock()
        uow.chats.add = MagicMock()

        attachment_svc = _mock_attachment_service()

        svc = ChatMaintenanceService(uow, attachment_svc)

        with (
            patch(
                "app.services.chat.command_service.invalidate_chat_participants_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.chat.command_service.invalidate_presence_audience_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new_callable=AsyncMock,
            ),
        ):
            result = await svc.delete_chat(chat.id, admin, "en")

        assert result.status == "deleted"
        uow.chats.get_orm_for_update.assert_awaited_once_with(chat.id)
        uow.chats.lock_participant_ids_for_maintenance.assert_awaited_once_with(chat.id)
        uow.chats.get_messages.assert_awaited_once_with(
            chat.id, None, 512, user_id=admin.id, for_update=True
        )
        assert result.deleted_messages == 0
        uow.chats.delete_chat.assert_awaited_once_with(chat.id)
        uow.flush.assert_not_awaited()
        events = [item.args[0] for item in uow.chats.add.call_args_list]
        assert len(events) == 2
        assert {event.payload["participant_id"] for event in events} == {
            str(admin.id),
            str(other.id),
        }
        assert all(event.payload["chat_id"] == str(chat.id) for event in events)
        uow.commit.assert_awaited_once()
        uow.rollback.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_non_admin_forbidden(self):
        uow = _mock_uow()
        user = _mock_user(role="student")
        chat = _mock_chat(user.id)
        uow.chats.get_by_id = AsyncMock(return_value=chat)

        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(Exception):  # noqa: B017
            await svc.delete_chat(chat.id, user, "en")

    @pytest.mark.asyncio
    async def test_delete_with_attachments(self):
        uow = _mock_uow()
        admin = _mock_user(role="admin")
        chat = _mock_chat(admin.id)
        urls = ["https://s3.example.com/a.pdf", "https://s3.example.com/b.png"]
        chat.messages = [
            MagicMock(id=uuid.uuid4(), attachments=[MagicMock(url=url) for url in urls])
        ]

        uow.chats.get_by_id = AsyncMock(return_value=chat)
        _mock_maintenance_repository(uow, chat)
        uow.chats.delete_chat = AsyncMock()
        uow.chats.add = MagicMock()

        attachment_svc = _mock_attachment_service()

        svc = ChatMaintenanceService(uow, attachment_svc)

        with (
            patch(
                "app.services.chat.command_service.invalidate_chat_participants_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.chat.command_service.invalidate_presence_audience_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new_callable=AsyncMock,
            ),
        ):
            result = await svc.delete_chat(chat.id, admin, "en")

        assert result.deleted_attachments == 2
        # Both ChatDeleted + AttachmentCleanupRequested StoredEvents
        uow.chats.get_orm_for_update.assert_awaited_once_with(chat.id)
        uow.chats.lock_participant_ids_for_maintenance.assert_awaited_once_with(chat.id)
        uow.chats.get_messages.assert_awaited_once_with(
            chat.id, None, 512, user_id=admin.id, for_update=True
        )
        assert result.deleted_messages == 1
        # The chat has no foreign key to its bell entries, so they are removed
        # with the messages they quote, ahead of the chat row.
        uow.chats.delete_message_notifications.assert_awaited_once_with(
            chat.id, [chat.messages[0].id]
        )
        uow.chats.delete_chat.assert_awaited_once_with(chat.id)
        uow.flush.assert_awaited_once()
        events = [item.args[0] for item in uow.chats.add.call_args_list]
        assert len(events) == 2
        cleanup_events = [
            event for event in events if "attachment_urls" in event.payload
        ]
        assert len(cleanup_events) == 1
        assert cleanup_events[0].payload["attachment_urls"] == urls
        uow.commit.assert_awaited_once()
        uow.rollback.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_delete_chat_not_found(self):
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=None)
        admin = _mock_user(role="admin")

        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(Exception):  # noqa: B017
            await svc.delete_chat(uuid.uuid4(), admin, "en")

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("locale", "expected_detail"),
        [
            ("en", "You are not a participant of this chat"),
            ("ru", "Вы не участник этого чата"),
        ],
    )
    async def test_admin_deleting_empty_chat_returns_localized_forbidden_detail(
        self, locale: str, expected_detail: str
    ) -> None:
        uow = _mock_uow()
        admin = _mock_user(role="admin")
        chat = _mock_chat(admin.id)
        chat.participants = []
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        _mock_maintenance_repository(uow, chat)

        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(HTTPException) as exc_info:
            await svc.delete_chat(chat.id, admin, locale)

        assert exc_info.value.status_code == 403
        uow.chats.get_by_id.assert_awaited_once_with(chat.id)
        uow.chats.delete_chat.assert_not_called()
        uow.chats.add.assert_not_called()
        uow.chats.get_orm_for_update.assert_awaited_once_with(chat.id)
        uow.chats.lock_participant_ids_for_maintenance.assert_awaited_once_with(chat.id)
        uow.chats.get_messages.assert_not_awaited()
        uow.flush.assert_not_awaited()
        uow.rollback.assert_awaited_once()
        uow.commit.assert_not_awaited()
        if exc_info.value.detail == "errors.chat.not_participant":
            raise AssertionError("raw_forbidden_key_not_translated")
        if exc_info.value.detail != expected_detail:
            raise AssertionError("localized_forbidden_detail_mismatch")

    @pytest.mark.asyncio
    async def test_non_participant_non_admin(self):
        uow = _mock_uow()
        user = _mock_user(role="student")
        other = _mock_user()
        chat = _mock_chat(other.id)  # user is NOT a participant
        uow.chats.get_by_id = AsyncMock(return_value=chat)

        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(Exception):  # noqa: B017
            await svc.delete_chat(chat.id, user, "en")


# ---------------------------------------------------------------------------
# Group member management
# ---------------------------------------------------------------------------


_CACHE_MOD = "app.services.chat.command_service"


def _patch_member_caches():
    return (
        patch(
            f"{_CACHE_MOD}.invalidate_chat_participants_cache", new_callable=AsyncMock
        ),
        patch(
            f"{_CACHE_MOD}.invalidate_presence_audience_cache", new_callable=AsyncMock
        ),
        patch(
            "app.services.ws_hub_client.invalidate_ws_hub_cache",
            new_callable=AsyncMock,
        ),
        patch(
            f"{_CACHE_MOD}.invalidate_participant_caches_strict", new_callable=AsyncMock
        ),
    )


class TestGroupMemberManagement:
    @pytest.mark.asyncio
    async def test_add_participant_by_member_ok(self):
        owner = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_active_user = AsyncMock(return_value=_mock_user())
        uow.chats.add_participant = AsyncMock(return_value=True)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.add_participant(chat.id, owner, uuid.uuid4(), "en")

        uow.chats.add_participant.assert_awaited_once()
        uow.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_add_participant_starts_the_new_members_read_mark_at_join_time(self):
        owner = _mock_user()
        newcomer = uuid.uuid4()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_active_user = AsyncMock(return_value=_mock_user())
        uow.chats.add_participant = AsyncMock(return_value=True)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())
        before = datetime.now(UTC)

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.add_participant(chat.id, owner, newcomer, "en")

        uow.chats.seed_read_receipt.assert_awaited_once()
        chat_id, user_id, joined_at = uow.chats.seed_read_receipt.await_args.args
        assert (chat_id, user_id) == (chat.id, newcomer)
        assert before <= joined_at <= datetime.now(UTC)

    @pytest.mark.asyncio
    async def test_add_participant_already_a_member_keeps_their_read_mark(self):
        owner = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_active_user = AsyncMock(return_value=_mock_user())
        uow.chats.add_participant = AsyncMock(return_value=False)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.add_participant(chat.id, owner, uuid.uuid4(), "en")

        uow.chats.seed_read_receipt.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_add_participant_invalidates_ws_hub_cache_after_commit(self):
        owner = _mock_user()
        newcomer = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_active_user = AsyncMock(return_value=newcomer)
        uow.chats.add_participant = AsyncMock(return_value=True)
        operations: list[str] = []
        uow.commit.side_effect = lambda: operations.append("commit")
        invalidate_ws = AsyncMock(
            side_effect=lambda *_args, **_kwargs: operations.append("ws-hub")
        )
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with (
            patch(
                f"{_CACHE_MOD}.invalidate_chat_participants_cache",
                new_callable=AsyncMock,
            ),
            patch(
                f"{_CACHE_MOD}.invalidate_presence_audience_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new=invalidate_ws,
            ),
        ):
            await svc.add_participant(chat.id, owner, newcomer.id, "en")

        invalidate_ws.assert_awaited_once_with(
            str(newcomer.id), str(chat.id), evict_room=False
        )
        assert operations == ["commit", "ws-hub"]

    @pytest.mark.asyncio
    async def test_add_participant_duplicate_does_not_invalidate_ws_hub_cache(self):
        owner = _mock_user()
        existing = _mock_user()
        chat = _mock_chat(owner.id, existing.id, chat_type="group", created_by=owner.id)
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_active_user = AsyncMock(return_value=existing)
        uow.chats.add_participant = AsyncMock(return_value=False)
        invalidate_ws = AsyncMock()
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with (
            patch(
                f"{_CACHE_MOD}.invalidate_chat_participants_cache",
                new_callable=AsyncMock,
            ),
            patch(
                f"{_CACHE_MOD}.invalidate_presence_audience_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new=invalidate_ws,
            ),
        ):
            await svc.add_participant(chat.id, owner, existing.id, "en")

        uow.commit.assert_awaited_once()
        invalidate_ws.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_add_participant_succeeds_and_logs_when_ws_hub_invalidation_fails(
        self,
    ):
        owner = _mock_user()
        newcomer = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_active_user = AsyncMock(return_value=newcomer)
        uow.chats.add_participant = AsyncMock(return_value=True)
        invalidate_ws = AsyncMock(side_effect=ConnectionError("ws-hub unavailable"))
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with (
            captured_log_events(cs_module) as events,
            patch(
                f"{_CACHE_MOD}.invalidate_chat_participants_cache",
                new_callable=AsyncMock,
            ),
            patch(
                f"{_CACHE_MOD}.invalidate_presence_audience_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new=invalidate_ws,
            ),
        ):
            await svc.add_participant(chat.id, owner, newcomer.id, "en")

        uow.commit.assert_awaited_once()
        invalidate_ws.assert_awaited_once_with(
            str(newcomer.id), str(chat.id), evict_room=False
        )
        assert {
            "event": "chat_add_participant_hub_invalidation_deferred",
            "log_level": "warning",
        } in events

    @pytest.mark.asyncio
    async def test_add_participant_defers_hub_invalidation_when_jetstream_unavailable(
        self,
    ):
        owner = _mock_user()
        newcomer = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_active_user = AsyncMock(return_value=newcomer)
        uow.chats.add_participant = AsyncMock(return_value=True)
        invalidate_ws = AsyncMock(
            side_effect=RuntimeError("NATS JetStream not available")
        )
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with (
            captured_log_events(cs_module) as events,
            patch(
                f"{_CACHE_MOD}.invalidate_chat_participants_cache",
                new_callable=AsyncMock,
            ),
            patch(
                f"{_CACHE_MOD}.invalidate_presence_audience_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new=invalidate_ws,
            ),
        ):
            await svc.add_participant(chat.id, owner, newcomer.id, "en")

        uow.commit.assert_awaited_once()
        assert {
            "event": "chat_add_participant_hub_invalidation_deferred",
            "log_level": "warning",
        } in events

    @pytest.mark.asyncio
    async def test_add_participant_reraises_unexpected_hub_invalidation_runtime_error(
        self,
    ):
        owner = _mock_user()
        newcomer = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_active_user = AsyncMock(return_value=newcomer)
        uow.chats.add_participant = AsyncMock(return_value=True)
        invalidate_ws = AsyncMock(side_effect=RuntimeError("boom"))
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with (
            captured_log_events(cs_module) as events,
            patch(
                f"{_CACHE_MOD}.invalidate_chat_participants_cache",
                new_callable=AsyncMock,
            ),
            patch(
                f"{_CACHE_MOD}.invalidate_presence_audience_cache",
                new_callable=AsyncMock,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new=invalidate_ws,
            ),
            pytest.raises(RuntimeError, match="boom"),
        ):
            await svc.add_participant(chat.id, owner, newcomer.id, "en")

        uow.commit.assert_awaited_once()
        assert events == []

    @pytest.mark.asyncio
    async def test_add_participant_non_participant_forbidden(self):
        owner = _mock_user()
        outsider = _mock_user()
        chat = _mock_chat(owner.id, chat_type="group", created_by=owner.id)
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.add_participant = AsyncMock()
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(HTTPException) as denied:
            await svc.add_participant(chat.id, outsider, uuid.uuid4(), "en")
        assert denied.value.status_code == 403
        uow.chats.add_participant.assert_not_called()

    @pytest.mark.asyncio
    async def test_add_participant_on_dm_rejected(self):
        owner = _mock_user()
        chat = _mock_chat(owner.id, uuid.uuid4(), chat_type="dm")
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.add_participant = AsyncMock()
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(HTTPException) as denied:
            await svc.add_participant(chat.id, owner, uuid.uuid4(), "en")
        assert denied.value.status_code == 400
        uow.chats.add_participant.assert_not_called()

    @pytest.mark.asyncio
    async def test_remove_participant_self_leave_ok(self):
        owner = _mock_user()
        member = _mock_user()
        chat = _mock_chat(owner.id, member.id, chat_type="group", created_by=owner.id)
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock(return_value=1)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat.id, member, member.id, "en")

        uow.chats.remove_participant.assert_awaited_once()
        uow.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_owner_leaving_hands_the_group_to_the_selected_heir(self):
        owner = _mock_user()
        heir = uuid.uuid4()
        chat = _mock_chat(
            owner.id, heir, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock(return_value=1)
        uow.chats.select_group_heir = AsyncMock(return_value=heir)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat.id, owner, owner.id, "en")

        # The heir is chosen after the owner's row is gone, excluding the owner.
        uow.chats.select_group_heir.assert_awaited_once_with(chat.id, owner.id)
        uow.chats.set_group_owner.assert_awaited_once_with(chat.id, heir)
        uow.commit.assert_awaited_once()
        calls = [call[0] for call in uow.chats.mock_calls]
        assert calls.index("remove_participant") < calls.index("select_group_heir")
        assert calls.index("select_group_heir") < calls.index("set_group_owner")

    @pytest.mark.asyncio
    async def test_an_owner_still_leaves_when_no_heir_is_found(self):
        # The roster is locked, so a remaining member normally guarantees an
        # heir. Without one no owner is written and the removal still commits.
        owner = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock(return_value=1)
        uow.chats.select_group_heir = AsyncMock(return_value=None)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat.id, owner, owner.id, "en")

        uow.chats.select_group_heir.assert_awaited_once_with(chat.id, owner.id)
        uow.chats.set_group_owner.assert_not_awaited()
        uow.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_a_member_leaving_or_removed_keeps_the_owner(self):
        owner = _mock_user()
        member = _mock_user()
        chat = _mock_chat(owner.id, member.id, chat_type="group", created_by=owner.id)
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock(return_value=1)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat.id, member, member.id, "en")
            await svc.remove_participant(chat.id, owner, member.id, "en")

        uow.chats.select_group_heir.assert_not_awaited()
        uow.chats.set_group_owner.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_the_last_member_leaving_has_no_heir(self):
        owner = _mock_user()
        chat = _mock_chat(owner.id, chat_type="group", created_by=owner.id)
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.get_messages = AsyncMock(return_value=([], False, None))
        uow.chats.delete_chat = AsyncMock()
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat.id, owner, owner.id, "en")

        # Nobody else is in the group: it goes, so there is nothing to inherit.
        uow.chats.delete_chat.assert_awaited_once_with(chat.id)
        uow.chats.select_group_heir.assert_not_awaited()
        uow.chats.set_group_owner.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_leaving_when_already_gone_does_not_reassign_the_group(self):
        owner = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock(return_value=0)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat.id, owner, owner.id, "en")

        uow.chats.select_group_heir.assert_not_awaited()
        uow.chats.set_group_owner.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_remove_participant_stages_outbox_and_best_effort_eviction_after_commit(
        self,
    ):
        from app.models.domain_events import StoredEvent

        owner = _mock_user()
        member = _mock_user()
        chat = _mock_chat(owner.id, member.id, chat_type="group", created_by=owner.id)
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock(return_value=1)
        operations = []
        uow.chats.add.side_effect = lambda item: operations.append(("add", item))
        uow.commit.side_effect = lambda: operations.append(("commit", None))
        invalidate_caches = AsyncMock(
            side_effect=lambda *args: operations.append(("cache", args))
        )

        def record_immediate_eviction(*args, **kwargs):
            operations.append(("ws-hub", args, kwargs))
            raise ConnectionError("ws-hub unavailable")

        invalidate_ws = AsyncMock(side_effect=record_immediate_eviction)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with (
            captured_log_events(cs_module) as events,
            patch(
                "app.services.chat.command_service.invalidate_participant_caches_strict",
                new=invalidate_caches,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new=invalidate_ws,
            ),
        ):
            await svc.remove_participant(chat.id, owner, member.id, "en")

        assert {
            "event": "chat_membership_hub_eviction_deferred",
            "log_level": "warning",
        } in events

        assert [operation[0] for operation in operations] == [
            "add",
            "add",
            "commit",
            "cache",
            "ws-hub",
        ]
        stored_event = operations[0][1]
        assert isinstance(stored_event, StoredEvent)
        assert stored_event.event_type == "chat.participant_removed"
        assert stored_event.aggregate_type == "Chat"
        assert stored_event.aggregate_id == str(chat.id)
        assert stored_event.payload == {
            "chat_id": str(chat.id),
            "user_id": str(member.id),
        }
        cache_event = operations[1][1]
        assert cache_event.event_type == "chat.participant_cache_invalidation"
        assert set(cache_event.payload["participant_ids"]) == {
            str(owner.id),
            str(member.id),
        }
        assert operations[-1][1:] == (
            (str(member.id), str(chat.id)),
            {"evict_room": True, "event_id": str(stored_event.id)},
        )

        # The outbox retries the same eviction with the same JetStream message ID.
        # That makes a fast-path publish followed by durable delivery safe to repeat.
        from app.core.events import ChatParticipantRemoved
        from app.services.event_handlers import handle_chat_participant_removed

        invalidate_ws.side_effect = None
        with patch(
            "app.services.ws_hub_client.invalidate_ws_hub_cache", new=invalidate_ws
        ):
            await handle_chat_participant_removed(
                ChatParticipantRemoved(
                    chat_id=chat.id,
                    user_id=member.id,
                    event_id=str(stored_event.id),
                )
            )

        assert invalidate_ws.await_args_list == [
            call(
                str(member.id),
                str(chat.id),
                evict_room=True,
                event_id=str(stored_event.id),
            ),
            call(
                str(member.id),
                str(chat.id),
                evict_room=True,
                event_id=str(stored_event.id),
                raise_on_failure=True,
            ),
        ]

    @pytest.mark.asyncio
    async def test_remove_participant_attempts_eviction_when_cache_invalidation_fails(
        self,
    ):
        owner = _mock_user()
        member = _mock_user()
        chat = _mock_chat(owner.id, member.id, chat_type="group", created_by=owner.id)
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock(return_value=1)
        invalidate_caches = AsyncMock(side_effect=ConnectionError("cache unavailable"))
        invalidate_ws = AsyncMock()
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with (
            patch(
                "app.services.chat.command_service.invalidate_participant_caches_strict",
                new=invalidate_caches,
            ),
            patch(
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                new=invalidate_ws,
            ),
        ):
            await svc.remove_participant(chat.id, owner, member.id, "en")

        invalidate_caches.assert_awaited_once()
        invalidate_ws.assert_awaited_once_with(
            str(member.id),
            str(chat.id),
            evict_room=True,
            event_id=str(uow.chats.add.call_args_list[0].args[0].id),
        )

    @pytest.mark.asyncio
    async def test_remove_other_by_non_owner_forbidden(self):
        owner = _mock_user()
        member1 = _mock_user()
        member2_id = uuid.uuid4()
        chat = _mock_chat(
            owner.id, member1.id, member2_id, chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock()
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        with pytest.raises(HTTPException) as denied:
            await svc.remove_participant(chat.id, member1, member2_id, "en")
        assert denied.value.status_code == 403
        uow.chats.remove_participant.assert_not_called()

    @pytest.mark.asyncio
    async def test_remove_member_by_owner_ok(self):
        owner = _mock_user()
        member_id = uuid.uuid4()
        chat = _mock_chat(owner.id, member_id, chat_type="group", created_by=owner.id)
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.remove_participant = AsyncMock(return_value=1)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat.id, owner, member_id, "en")

        uow.chats.remove_participant.assert_awaited_once()
        uow.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_rename_by_member_ok(self):
        owner = _mock_user()
        chat = _mock_chat(
            owner.id, uuid.uuid4(), chat_type="group", created_by=owner.id
        )
        uow = _mock_uow()
        uow.chats.get_by_id = AsyncMock(return_value=chat)
        uow.chats.rename_chat = AsyncMock(return_value=1)
        svc = ChatMaintenanceService(uow, _mock_attachment_service())

        await svc.rename_chat(chat.id, owner, "Renamed Group", "en")

        uow.chats.rename_chat.assert_awaited_once_with(chat.id, "Renamed Group")
        uow.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_remove_participant_deletes_removed_members_chat_notifications(
        self, db_session, user_factory
    ):
        owner = await user_factory()
        kept = await user_factory()
        removed = await user_factory()
        chat = Chat(
            chat_type="group",
            name="Team",
            created_by=owner.id,
            participants=[owner, kept, removed],
        )
        other_chat = Chat(
            chat_type="group",
            name="Other",
            created_by=owner.id,
            participants=[owner, removed],
        )
        db_session.add_all([chat, other_chat])
        await db_session.commit()

        here = chat_notification_url(chat.id)
        elsewhere = chat_notification_url(other_chat.id)

        def entry(user_id, kind, url, dedupe_key):
            return Notification(
                user_id=user_id,
                title="Alice",
                body="preview",
                type=kind,
                url=url,
                dedupe_key=dedupe_key,
                _allow_system_managed_assignment=True,
            )

        doomed = [
            entry(
                removed.id,
                CHAT_MESSAGE_NOTIFICATION_TYPE,
                here,
                chat_message_dedupe_key(uuid.uuid4()),
            ),
            entry(
                removed.id,
                CHAT_REPLY_NOTIFICATION_TYPE,
                here,
                chat_reply_dedupe_key(uuid.uuid4()),
            ),
        ]
        untouched = [
            entry(
                kept.id,
                CHAT_MESSAGE_NOTIFICATION_TYPE,
                here,
                chat_message_dedupe_key(uuid.uuid4()),
            ),
            entry(
                kept.id,
                CHAT_REPLY_NOTIFICATION_TYPE,
                here,
                chat_reply_dedupe_key(uuid.uuid4()),
            ),
            entry(removed.id, "news", here, "news:1"),
            entry(
                removed.id,
                CHAT_MESSAGE_NOTIFICATION_TYPE,
                elsewhere,
                chat_message_dedupe_key(uuid.uuid4()),
            ),
        ]
        db_session.add_all([*doomed, *untouched])
        await db_session.commit()
        untouched_ids = {item.id for item in untouched}

        svc = ChatMaintenanceService(
            uow_from_session(db_session), _mock_attachment_service()
        )
        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat.id, owner, removed.id, "en")

        remaining = set(
            (await db_session.execute(select(Notification.id))).scalars().all()
        )
        assert remaining == untouched_ids
        assert (
            await db_session.scalar(
                select(func.count())
                .select_from(chat_participants)
                .where(
                    chat_participants.c.chat_id == chat.id,
                    chat_participants.c.user_id == removed.id,
                )
            )
            == 0
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize("account_state", ["deactivated", "erased"])
    async def test_add_participant_rejects_inactive_or_erased_user(
        self, db_session, user_factory, account_state
    ):
        owner = await user_factory()
        member = await user_factory()
        target = await user_factory()
        chat = Chat(
            chat_type="group",
            name="Team",
            created_by=owner.id,
            participants=[owner, member],
        )
        db_session.add(chat)
        values: dict[str, object] = {"is_active": False}
        if account_state == "erased":
            values["hashed_password"] = ANONYMIZED_USER_CREDENTIAL
        await db_session.execute(
            update(User).where(User.id == target.id).values(**values)
        )
        await db_session.commit()
        await db_session.refresh(owner)
        chat_id = chat.id
        target_id = target.id

        svc = ChatMaintenanceService(
            uow_from_session(db_session), _mock_attachment_service()
        )
        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4, pytest.raises(HTTPException) as exc:
            await svc.add_participant(chat_id, owner, target_id, "en")

        assert exc.value.status_code == 404
        assert (
            await db_session.scalar(
                select(func.count())
                .select_from(chat_participants)
                .where(
                    chat_participants.c.chat_id == chat_id,
                    chat_participants.c.user_id == target_id,
                )
            )
            == 0
        )

    @pytest.mark.asyncio
    async def test_remove_owner_excludes_older_erased_member_from_handover(
        self, db_session, user_factory
    ) -> None:
        owner = await user_factory()
        old_erased = await user_factory(
            is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
        )
        living_early = await user_factory()
        living_late = await user_factory()
        chat = Chat(
            chat_type="group",
            name="Team",
            created_by=owner.id,
            participants=[owner, old_erased, living_early, living_late],
        )
        db_session.add(chat)
        await db_session.flush()
        base = datetime(2026, 1, 1, 0, 0, tzinfo=UTC)
        for offset, member in enumerate((owner, old_erased, living_early, living_late)):
            await db_session.execute(
                update(chat_participants)
                .where(
                    chat_participants.c.chat_id == chat.id,
                    chat_participants.c.user_id == member.id,
                )
                .values(joined_at=base + timedelta(minutes=offset))
            )
        await db_session.commit()
        await db_session.refresh(owner)
        chat_id = chat.id
        owner_id = owner.id
        expected_heir_id = living_early.id

        svc = ChatMaintenanceService(
            uow_from_session(db_session), _mock_attachment_service()
        )
        p1, p2, p3, p4 = _patch_member_caches()
        with p1, p2, p3, p4:
            await svc.remove_participant(chat_id, owner, owner_id, "en")

        created_by = await db_session.scalar(
            select(Chat.created_by).where(Chat.id == chat_id)
        )
        assert created_by == expected_heir_id


# ---------------------------------------------------------------------------
# ChatMaintenanceService — refusal contract and live frames
# ---------------------------------------------------------------------------

_CHAT_NOT_FOUND = (404, "Чат не найден")
_NOT_PARTICIPANT = (403, "Вы не участник этого чата")
_MESSAGE_NOT_FOUND = (404, "Сообщение не найдено")


_ADMIN_ONLY_KEYS = {
    "clear_history": "errors.chat.history_clear_forbidden_non_admin",
    "delete_chat": "errors.chat.deletion_forbidden_non_admin",
}


def _invoke_maintenance(service, operation: str, chat_id, message_id, user):
    arguments = {
        "mark_read": (chat_id, user),
        "edit_message": (chat_id, message_id, user, "text"),
        "soft_delete_message": (chat_id, message_id, user),
        "add_reaction": (chat_id, message_id, user, "👍"),
        "remove_reaction": (chat_id, message_id, user, "👍"),
        "broadcast_typing": (chat_id, user),
        "rename_chat": (chat_id, user, "New name"),
        "clear_history": (chat_id, user),
        "delete_chat": (chat_id, user),
    }[operation]
    return getattr(service, operation)(*arguments, "ru")


def _maintenance_setup(*, member: bool = True, role: str = "student"):
    uow = _mock_uow()
    user = _mock_user(role)
    other = uuid.uuid4()
    chat = _mock_chat(user.id if member else uuid.uuid4(), other, chat_type="group")
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.check_participant = AsyncMock(return_value=member)
    uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
    uow.chats.edit_message = AsyncMock(return_value=(None, 1))
    uow.chats.soft_delete_message = AsyncMock(return_value=(None, 1))
    uow.chats.add_reaction = AsyncMock(return_value=True)
    uow.chats.remove_reaction = AsyncMock(return_value=1)
    uow.chats.rename_chat = AsyncMock()
    uow.chats.update_timestamp_by_id = AsyncMock()
    uow.chats.delete_chat = AsyncMock()
    _mock_maintenance_repository(uow, chat)
    service = ChatMaintenanceService(uow, _mock_attachment_service())
    return uow, user, chat, service


async def _assert_refused(call, expected: tuple[int, str], uow) -> None:
    with pytest.raises(HTTPException) as refused:
        await call
    assert (refused.value.status_code, refused.value.detail) == expected
    uow.commit.assert_not_awaited()


@pytest.mark.parametrize(
    "operation",
    [
        "mark_read",
        "edit_message",
        "soft_delete_message",
        "add_reaction",
        "remove_reaction",
        "rename_chat",
        "clear_history",
        "delete_chat",
    ],
)
async def test_maintenance_reports_a_missing_chat(operation: str) -> None:
    uow, user, _, service = _maintenance_setup(role="admin")
    uow.chats.get_by_id = AsyncMock(return_value=None)
    chat_id = uuid.uuid4()

    await _assert_refused(
        _invoke_maintenance(service, operation, chat_id, uuid.uuid4(), user),
        _CHAT_NOT_FOUND,
        uow,
    )

    uow.chats.get_by_id.assert_awaited_once_with(chat_id)


@pytest.mark.parametrize(
    "operation",
    [
        "mark_read",
        "edit_message",
        "soft_delete_message",
        "add_reaction",
        "remove_reaction",
        "broadcast_typing",
        "rename_chat",
        "clear_history",
        "delete_chat",
    ],
)
async def test_maintenance_refuses_a_non_participant(operation: str) -> None:
    uow, user, chat, service = _maintenance_setup(member=False)

    await _assert_refused(
        _invoke_maintenance(service, operation, chat.id, uuid.uuid4(), user),
        _NOT_PARTICIPANT,
        uow,
    )


@pytest.mark.parametrize(
    ("operation", "repository_method", "result"),
    [
        ("edit_message", "edit_message", (None, 0)),
        ("soft_delete_message", "soft_delete_message", (None, 0)),
        ("add_reaction", "message_exists_in_chat", False),
    ],
)
async def test_maintenance_reports_a_missing_message(
    operation: str, repository_method: str, result: object
) -> None:
    uow, user, chat, service = _maintenance_setup()
    setattr(uow.chats, repository_method, AsyncMock(return_value=result))

    await _assert_refused(
        _invoke_maintenance(service, operation, chat.id, uuid.uuid4(), user),
        _MESSAGE_NOT_FOUND,
        uow,
    )


@pytest.mark.parametrize("operation", ["clear_history", "delete_chat"])
async def test_destructive_maintenance_is_admin_only(operation: str) -> None:
    uow, user, chat, service = _maintenance_setup()

    await _assert_refused(
        _invoke_maintenance(service, operation, chat.id, uuid.uuid4(), user),
        (403, translate(_ADMIN_ONLY_KEYS[operation], locale="ru")),
        uow,
    )
    uow.chats.get_orm_for_update.assert_not_awaited()


@pytest.mark.parametrize("operation", ["clear_history", "delete_chat"])
async def test_destructive_maintenance_rechecks_the_locked_chat(
    operation: str,
) -> None:
    uow, user, chat, service = _maintenance_setup(member=False, role="admin")
    uow.chats.get_orm_for_update = AsyncMock(return_value=None)

    await _assert_refused(
        _invoke_maintenance(service, operation, chat.id, uuid.uuid4(), user),
        _CHAT_NOT_FOUND,
        uow,
    )
    uow.rollback.assert_awaited_once_with()


@pytest.mark.parametrize("operation", ["clear_history", "delete_chat"])
async def test_destructive_maintenance_refuses_a_chat_without_members(
    operation: str,
) -> None:
    uow, user, chat, service = _maintenance_setup(member=False, role="admin")
    uow.chats.lock_participant_ids_for_maintenance = AsyncMock(return_value=[])

    await _assert_refused(
        _invoke_maintenance(service, operation, chat.id, uuid.uuid4(), user),
        _NOT_PARTICIPANT,
        uow,
    )
    uow.rollback.assert_awaited_once_with()


@pytest.mark.parametrize(
    ("operation", "member", "role"),
    [
        ("clear_history", True, "admin"),
        ("clear_history", False, "admin"),
        ("delete_chat", True, "admin"),
        ("delete_chat", False, "admin"),
    ],
)
async def test_admin_maintenance_reads_as_a_current_participant(
    operation: str, member: bool, role: str
) -> None:
    uow, user, chat, service = _maintenance_setup(member=member, role=role)
    expected_reader = user.id if member else chat.participants[0].id

    with (
        patch(
            "app.services.chat.command_service.invalidate_chat_participants_cache",
            AsyncMock(),
        ),
        patch(
            "app.services.chat.command_service.invalidate_presence_audience_cache",
            AsyncMock(),
        ),
        patch("app.services.ws_hub_client.invalidate_ws_hub_cache", AsyncMock()),
    ):
        await _invoke_maintenance(service, operation, chat.id, uuid.uuid4(), user)

    assert uow.chats.get_messages.await_args.kwargs["user_id"] == expected_reader
    uow.commit.assert_awaited_once_with()


async def test_clear_history_moves_the_chat_to_the_current_time() -> None:
    uow, user, chat, service = _maintenance_setup(role="admin")
    started = datetime.now(UTC)

    await service.clear_history(chat.id, user, "ru")

    chat_id, stamp = uow.chats.update_timestamp_by_id.await_args.args
    assert chat_id == chat.id
    assert started <= stamp <= datetime.now(UTC)


@pytest.mark.parametrize(
    ("operation", "event"),
    [
        ("clear_history", "chat_clear_history_rollback_failed"),
        ("delete_chat", "chat_delete_rollback_failed"),
    ],
)
async def test_failed_maintenance_rollback_is_reported(
    operation: str, event: str
) -> None:
    uow, user, chat, service = _maintenance_setup(role="admin")
    uow.commit = AsyncMock(side_effect=OSError("commit lost"))
    uow.rollback = AsyncMock(side_effect=OSError("rollback lost"))

    with (
        patch("app.services.chat.command_service.logger") as log,
        pytest.raises(OSError, match="commit lost"),
    ):
        await _invoke_maintenance(service, operation, chat.id, uuid.uuid4(), user)

    log.warning.assert_called_once_with(event)


@pytest.mark.parametrize(
    ("operation", "frame"),
    [
        (
            "add_reaction",
            {"type": "reaction_changed", "emoji": "👍", "action": "added"},
        ),
        (
            "remove_reaction",
            {"type": "reaction_changed", "emoji": "👍", "action": "removed"},
        ),
    ],
)
async def test_reaction_changes_are_pushed_to_the_other_members(
    operation: str, frame: dict[str, str]
) -> None:
    uow, user, chat, service = _maintenance_setup()
    message_id = uuid.uuid4()
    broadcast = AsyncMock()

    with patch(
        "app.services.chat.command_service.ws_manager.broadcast_to_chat", broadcast
    ):
        await _invoke_maintenance(service, operation, chat.id, message_id, user)

    broadcast.assert_awaited_once_with(
        chat.id,
        {
            **frame,
            "chat_id": str(chat.id),
            "message_id": str(message_id),
            "user_id": str(user.id),
        },
    )
    getattr(uow.chats, operation).assert_awaited_once_with(message_id, user.id, "👍")
    uow.chats.message_exists_in_chat.assert_awaited_once_with(
        message_id, chat.id, user_id=user.id
    )


@pytest.mark.parametrize("operation", ["add_participant", "remove_participant"])
@pytest.mark.parametrize(
    ("case", "expected"),
    [
        ("missing", _CHAT_NOT_FOUND),
        ("outsider", _NOT_PARTICIPANT),
        ("direct", (400, "Это действие доступно только в групповых чатах")),
    ],
)
async def test_membership_changes_need_a_member_of_an_existing_group(
    operation: str, case: str, expected: tuple[int, str]
) -> None:
    uow, user, chat, service = _maintenance_setup(member=case != "outsider")
    if case == "missing":
        uow.chats.get_by_id = AsyncMock(return_value=None)
    if case == "direct":
        chat.chat_type = "dm"

    await _assert_refused(
        getattr(service, operation)(chat.id, user, uuid.uuid4(), "ru"), expected, uow
    )


async def test_an_unknown_person_cannot_be_added() -> None:
    uow, user, chat, service = _maintenance_setup()
    uow.chats.get_active_user = AsyncMock(return_value=None)

    await _assert_refused(
        service.add_participant(chat.id, user, uuid.uuid4(), "ru"),
        (404, "Пользователь не найден"),
        uow,
    )


@pytest.mark.parametrize(
    ("kind", "title", "detail"),
    [
        ("dm", "New name", "Это действие доступно только в групповых чатах"),
        ("group", "  ", "Требуется название группы"),
    ],
)
async def test_renaming_needs_a_group_and_a_name(
    kind: str, title: str, detail: str
) -> None:
    uow, user, chat, service = _maintenance_setup()
    chat.chat_type = kind

    await _assert_refused(
        service.rename_chat(chat.id, user, title, "ru"), (400, detail), uow
    )


async def test_deleting_a_chat_counts_every_page_and_tells_every_member() -> None:
    uow, admin, chat, service = _maintenance_setup(role="admin")
    roster = [admin.id, chat.participants[1].id]
    uow.chats.add = MagicMock()

    def page(*urls: str) -> list[MagicMock]:
        return [
            MagicMock(id=uuid.uuid4(), attachments=[MagicMock(url=url)]) for url in urls
        ]

    uow.chats.get_messages = AsyncMock(
        side_effect=[
            (page("https://f.test/a", "https://f.test/b"), True, "cursor-1"),
            (page("https://f.test/c"), False, None),
        ]
    )
    participants_cache, hub = AsyncMock(), AsyncMock()

    with (
        patch(
            "app.services.chat.command_service.invalidate_chat_participants_cache",
            participants_cache,
        ),
        patch(
            "app.services.chat.command_service.invalidate_presence_audience_cache",
            new_callable=AsyncMock,
        ),
        patch("app.services.ws_hub_client.invalidate_ws_hub_cache", hub),
    ):
        result = await service.delete_chat(chat.id, admin, "en")

    assert (result.deleted_messages, result.deleted_attachments) == (3, 3)
    stored = [item.args[0] for item in uow.chats.add.call_args_list]
    deletions = [event for event in stored if "participant_id" in event.payload]
    assert [
        (event.aggregate_type, event.aggregate_id, event.payload) for event in deletions
    ] == [
        (
            "Chat",
            str(chat.id),
            {"chat_id": str(chat.id), "participant_id": str(member)},
        )
        for member in roster
    ]
    assert sorted(
        url
        for event in stored
        if event not in deletions
        for url in event.payload["attachment_urls"]
    ) == ["https://f.test/a", "https://f.test/b", "https://f.test/c"]
    participants_cache.assert_awaited_once_with(chat.id)
    assert [item.args for item in hub.await_args_list] == [
        (str(member), str(chat.id)) for member in roster
    ]


class TestSoftDeleteMessageAttachments:
    @pytest.mark.asyncio
    async def test_soft_delete_message_deletes_attachments_and_stages_cleanup_event(
        self, db_session, user_factory
    ):
        author = await user_factory()
        peer = await user_factory()
        chat = Chat(chat_type="dm", participants=[author, peer])
        db_session.add(chat)
        await db_session.flush()

        message = Message(
            chat_id=chat.id,
            sender_id=author.id,
            content="see attached",
        )
        db_session.add(message)
        await db_session.flush()

        attachment_url = f"https://objects.example/chat_uploads/chat_{chat.id}/file.pdf"
        db_session.add(
            Attachment(
                message_id=message.id,
                url=attachment_url,
                file_type="file",
                filename="file.pdf",
                size=128,
            )
        )
        await db_session.commit()

        svc = ChatMaintenanceService(
            uow_from_session(db_session), _mock_attachment_service()
        )
        await svc.soft_delete_message(chat.id, message.id, author, "en")

        remaining_attachments = list(
            (
                await db_session.execute(
                    select(Attachment).where(Attachment.message_id == message.id)
                )
            )
            .scalars()
            .all()
        )
        cleanup_events = list(
            (
                await db_session.execute(
                    select(StoredEvent).where(
                        StoredEvent.event_type == AttachmentCleanupRequested.EVENT_TYPE
                    )
                )
            )
            .scalars()
            .all()
        )
        stored_message = await db_session.get(Message, message.id)

        assert stored_message is not None
        assert stored_message.deleted_at is not None
        assert stored_message.content == ""
        assert remaining_attachments == []
        assert len(cleanup_events) == 1
        assert cleanup_events[0].payload["attachment_urls"] == [attachment_url]
        assert cleanup_events[0].payload["chat_id"] == str(chat.id)

    @pytest.mark.asyncio
    async def test_soft_delete_message_without_attachments_stages_no_cleanup_event(
        self, db_session, user_factory
    ):
        author = await user_factory()
        peer = await user_factory()
        chat = Chat(chat_type="dm", participants=[author, peer])
        db_session.add(chat)
        await db_session.flush()

        message = Message(
            chat_id=chat.id,
            sender_id=author.id,
            content="plain text",
        )
        db_session.add(message)
        await db_session.commit()

        svc = ChatMaintenanceService(
            uow_from_session(db_session), _mock_attachment_service()
        )
        await svc.soft_delete_message(chat.id, message.id, author, "en")

        cleanup_events = list(
            (
                await db_session.execute(
                    select(StoredEvent).where(
                        StoredEvent.event_type == AttachmentCleanupRequested.EVENT_TYPE
                    )
                )
            )
            .scalars()
            .all()
        )
        stored_message = await db_session.get(Message, message.id)

        assert stored_message is not None
        assert stored_message.deleted_at is not None
        assert stored_message.content == ""
        assert cleanup_events == []

    @pytest.mark.asyncio
    async def test_repeat_soft_delete_raises_not_found_without_duplicate_event(
        self, db_session, user_factory
    ) -> None:
        author = await user_factory()
        peer = await user_factory()
        chat = Chat(chat_type="dm", participants=[author, peer])
        db_session.add(chat)
        await db_session.flush()

        message = Message(
            chat_id=chat.id,
            sender_id=author.id,
            content="see attached",
        )
        db_session.add(message)
        await db_session.flush()

        attachment_url = f"https://objects.example/chat_uploads/chat_{chat.id}/file.pdf"
        db_session.add(
            Attachment(
                message_id=message.id,
                url=attachment_url,
                file_type="file",
                filename="file.pdf",
                size=128,
            )
        )
        await db_session.commit()
        chat_id = chat.id
        message_id = message.id

        svc = ChatMaintenanceService(
            uow_from_session(db_session), _mock_attachment_service()
        )
        await svc.soft_delete_message(chat_id, message_id, author, "ru")

        with pytest.raises(HTTPException) as exc_info:
            await svc.soft_delete_message(chat_id, message_id, author, "ru")

        assert (exc_info.value.status_code, exc_info.value.detail) == _MESSAGE_NOT_FOUND
        cleanup_events = list(
            (
                await db_session.execute(
                    select(StoredEvent).where(
                        StoredEvent.event_type == AttachmentCleanupRequested.EVENT_TYPE
                    )
                )
            )
            .scalars()
            .all()
        )
        assert len(cleanup_events) == 1

    @pytest.mark.asyncio
    async def test_soft_delete_rolls_back_when_attachment_delete_fails(self) -> None:
        uow, user, chat, service = _maintenance_setup()
        message_id = uuid.uuid4()
        uow.chats.delete_message_attachments = AsyncMock(
            side_effect=RuntimeError("attachment delete failed")
        )

        with pytest.raises(RuntimeError, match="attachment delete failed"):
            await service.soft_delete_message(chat.id, message_id, user, "en")

        uow.rollback.assert_awaited_once()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_soft_delete_scopes_attachment_delete_to_chat(self) -> None:
        uow, user, chat, service = _maintenance_setup()
        message_id = uuid.uuid4()
        uow.chats.delete_message_attachments = AsyncMock(return_value=[])

        await service.soft_delete_message(chat.id, message_id, user, "en")

        uow.chats.delete_message_attachments.assert_awaited_once_with(
            message_id, chat_id=chat.id
        )
        uow.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_soft_delete_logs_rollback_failure_and_preserves_error(
        self,
    ) -> None:
        uow, user, chat, service = _maintenance_setup()
        message_id = uuid.uuid4()
        uow.chats.delete_message_attachments = AsyncMock(
            side_effect=OSError("delete lost")
        )
        uow.rollback = AsyncMock(side_effect=OSError("rollback lost"))

        with (
            patch("app.services.chat.command_service.logger") as log,
            pytest.raises(OSError, match="delete lost"),
        ):
            await service.soft_delete_message(chat.id, message_id, user, "en")

        log.warning.assert_called_once_with("chat_soft_delete_rollback_failed")
