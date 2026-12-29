"""Message forwarding snapshot-copy service and serializer tests.

Mirrors the reply (`test_chat_replies.py`) and reaction service-test
patterns: mock the UoW + repo, drive ChatMessageDispatcher.forward_messages, and
assert on the created Message object + the dual-chat authz order. The headline is
the cross-chat-leak guard — forwarding FROM a chat the actor isn't in must 403
BEFORE any source message is read.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException

from app.api.ws.serializers import _serialize_sender, serialize_message
from app.core.config import settings
from app.core.events import MessageSent
from app.core.localization import translate
from app.models.chat import Attachment
from app.schemas.dtos.chat import AttachmentDTO, ChatParticipantDTO, MessageDTO
from app.services.chat.attachment_service import (
    AttachmentCopyError,
    ChatAttachmentService,
)
from app.services.chat.command_service import ChatMessageDispatcher
from app.services.storage import StaticFSStorage

NOW = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)


def _participant(full_name: str | None = "Alice") -> ChatParticipantDTO:
    return ChatParticipantDTO(id=uuid.uuid4(), full_name=full_name, is_active=True)


def _attachment_dto(url: str = "https://cdn.example.com/a.png") -> AttachmentDTO:
    return AttachmentDTO(
        id=uuid.uuid4(),
        message_id=uuid.uuid4(),
        url=url,
        file_type="image",
        filename="a.png",
        size=1234,
        created_at=NOW,
    )


def _message_dto(**overrides: Any) -> MessageDTO:
    """A valid source MessageDTO with sensible defaults; override any field."""
    data: dict[str, Any] = {
        "id": uuid.uuid4(),
        "chat_id": uuid.uuid4(),
        "sender_id": uuid.uuid4(),
        "content": "hello",
        "created_at": NOW,
        "read_status": False,
    }
    data.update(overrides)
    return MessageDTO(**data)


def _fake_message(forwarded_from_name: str | None = None) -> SimpleNamespace:
    """A minimal duck-typed Message for serialize_message (only the read attrs)."""
    return SimpleNamespace(
        id=uuid.uuid4(),
        chat_id=uuid.uuid4(),
        sender_id=uuid.uuid4(),
        content="a forwarded body",
        created_at=NOW,
        read_status=False,
        read_at=None,
        edited_at=None,
        deleted_at=None,
        forwarded_from_name=forwarded_from_name,
        sender=None,
        attachments=[],
    )


def _attachment_reference_result(urls: list[str]) -> MagicMock:
    result = MagicMock()
    result.scalars.return_value.all.return_value = urls
    return result


def _mock_uow() -> MagicMock:
    uow = MagicMock()
    uow.chats = MagicMock()
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    return uow


def _mock_user() -> MagicMock:
    user = MagicMock()
    user.id = uuid.uuid4()
    user.email = "test@example.com"
    user.role = "student"
    return user


def _mock_chat() -> MagicMock:
    chat = MagicMock()
    chat.id = uuid.uuid4()
    return chat


def _dispatcher(uow: MagicMock) -> ChatMessageDispatcher:
    return ChatMessageDispatcher(uow, MagicMock(), AsyncMock())


async def _populate_id_on_create(msg: Any) -> None:
    # The real create_message does db.add + db.flush; the flush populates the
    # UUID7 PK. The mock skips the flush, so simulate it — forward_messages'
    # record_event + the reload by [m.id for m in created] both need a real id.
    if getattr(msg, "id", None) is None:
        msg.id = uuid.uuid4()


def _reload_side_effect(sources: dict[uuid.UUID, MessageDTO]):
    """get_last_messages is called twice: first with the SOURCE ids (return the
    source DTOs), then with the NEW created ids (return DTOs echoing the persisted
    forwarded_from_name so the response is accurate)."""

    async def _impl(
        ids: list[uuid.UUID], **_kwargs: object
    ) -> dict[uuid.UUID, MessageDTO]:
        return {
            i: (
                sources[i]
                if i in sources
                else _message_dto(id=i, content="orig", forwarded_from_name="Alice")
            )
            for i in ids
        }

    return _impl


# ---------------------------------------------------------------------------
# serialize_message — the forwarded_from_name scalar in the live frame
# ---------------------------------------------------------------------------


class TestSerializeMessageForward:
    def test_carries_forwarded_from_name(self) -> None:
        frame = serialize_message(_fake_message(forwarded_from_name="Alice"))
        assert frame["forwarded_from_name"] == "Alice"

    def test_none_when_not_a_forward(self) -> None:
        assert serialize_message(_fake_message())["forwarded_from_name"] is None


# ---------------------------------------------------------------------------
# ChatMessageDispatcher.forward_messages — dual-chat authz + snapshot copy
# ---------------------------------------------------------------------------


class TestForwardMessages:
    @pytest.mark.asyncio
    async def test_not_dest_participant_403_before_create(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=False)
        uow.chats.message_exists_in_chat = AsyncMock()
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)

        with pytest.raises(HTTPException) as exc:
            await _dispatcher(uow).forward_messages(
                dest.id, user, source_chat_id, [uuid.uuid4()], locale="en"
            )

        assert exc.value.status_code == 403
        uow.chats.message_exists_in_chat.assert_not_awaited()
        uow.chats.create_message.assert_not_awaited()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_not_source_participant_403_cross_chat_leak_guard(self) -> None:
        # Headline: forwarding FROM a chat the actor is NOT in must 403 BEFORE any
        # source message is read (no message_exists_in_chat, no create, no commit).
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        # True for the dest (send-side) check, False for the source (read-side) check.
        uow.chats.check_participant = AsyncMock(
            side_effect=lambda cid, uid: cid == dest.id
        )
        uow.chats.message_exists_in_chat = AsyncMock()
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)

        with pytest.raises(HTTPException) as exc:
            await _dispatcher(uow).forward_messages(
                dest.id, user, source_chat_id, [uuid.uuid4()], locale="en"
            )

        assert exc.value.status_code == 403
        uow.chats.message_exists_in_chat.assert_not_awaited()
        uow.chats.create_message.assert_not_awaited()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_source_message_not_in_source_chat_404_before_create(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=False)
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)

        with pytest.raises(HTTPException) as exc:
            await _dispatcher(uow).forward_messages(
                dest.id, user, source_chat_id, [uuid.uuid4()], locale="en"
            )

        assert exc.value.status_code == 404
        uow.chats.create_message.assert_not_awaited()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_deleted_source_message_is_rejected_before_copy_or_create(
        self,
    ) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        source = _message_dto(
            chat_id=source_chat_id,
            sender_id=user.id,
            content="",
            deleted_at=NOW,
            attachments=[_attachment_dto("https://cdn.example.com/private.pdf")],
        )
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.get_last_messages = AsyncMock(
            side_effect=_reload_side_effect({source.id: source})
        )
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.add = MagicMock()
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.update_timestamp_by_id = AsyncMock()
        attachment_service = MagicMock()
        attachment_service.copy_for_forward = AsyncMock(
            return_value={
                "url": "https://cdn.example.com/forward-copy.pdf",
                "file_type": "document",
                "filename": "private.pdf",
                "size": 14,
            }
        )

        with pytest.raises(HTTPException) as exc:
            await ChatMessageDispatcher(
                uow, attachment_service, AsyncMock()
            ).forward_messages(dest.id, user, source_chat_id, [source.id], locale="en")

        assert exc.value.status_code == 404
        uow.chats.get_last_messages.assert_awaited_once_with(
            [source.id], user_id=user.id, live_only=True
        )
        attachment_service.copy_for_forward.assert_not_awaited()
        uow.chats.create_message.assert_not_awaited()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_snapshot_copies_content_and_sets_attribution(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        src = _message_dto(
            content="orig",
            attachments=[_attachment_dto("https://cdn.example.com/pic.png")],
        )
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.add = MagicMock()
        uow.chats.update_timestamp_by_id = AsyncMock()
        # The "Forwarded from X" name is resolved via a profile-loaded batch lookup
        # (NOT MessageDTO.sender.full_name, which is None for a bare User —).
        uow.chats.get_user_display_names = AsyncMock(
            return_value={src.sender_id: "Alice"}
        )
        uow.chats.get_last_messages = AsyncMock(
            side_effect=_reload_side_effect({src.id: src})
        )

        attachment_service = MagicMock()
        attachment_service.copy_for_forward = AsyncMock(
            return_value={
                "url": "https://cdn.example.com/forward-copy.png",
                "file_type": "image",
                "filename": "a.png",
                "size": 1234,
            }
        )
        responses = await ChatMessageDispatcher(
            uow, attachment_service, AsyncMock()
        ).forward_messages(dest.id, user, source_chat_id, [src.id], locale="en")

        created = uow.chats.create_message.await_args.args[0]
        assert created.chat_id == dest.id
        assert created.sender_id == user.id
        assert created.content == "orig"
        assert created.forwarded_from_name == "Alice"
        assert created.forwarded_from_chat_id == source_chat_id
        assert created.forwarded_from_message_id == src.id
        # The source blob must outlive deletion of its source chat: a forward
        # has independent storage ownership, not just a fresh database row.
        uow.chats.add.assert_called_once()
        att = uow.chats.add.call_args.args[0]
        assert isinstance(att, Attachment)
        attachment_service.copy_for_forward.assert_awaited_once()
        assert att.url == "https://cdn.example.com/forward-copy.png"
        assert att.url != src.attachments[0].url
        uow.commit.assert_awaited_once()
        assert len(responses) == 1
        assert responses[0].forwarded_from_name == "Alice"

    @pytest.mark.asyncio
    async def test_a_sender_name_longer_than_the_column_is_cut(self) -> None:
        uow = _mock_uow()
        source_chat_id = uuid.uuid4()
        src = _message_dto(content="orig", attachments=[])
        uow.chats.get_by_id = AsyncMock(return_value=_mock_chat())
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.get_user_display_names = AsyncMock(
            return_value={src.sender_id: "N" * 200}
        )
        uow.chats.get_last_messages = AsyncMock(
            side_effect=_reload_side_effect({src.id: src})
        )

        await _dispatcher(uow).forward_messages(
            uuid.uuid4(), _mock_user(), source_chat_id, [src.id], locale="en"
        )

        created = uow.chats.create_message.await_args.args[0]
        assert created.forwarded_from_name == "N" * 128
        uow.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_forward_persists_copy_metadata_event_and_timestamp(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        src_attachment = _attachment_dto("https://cdn.example.com/source.png")
        src = _message_dto(content="c" * 60, attachments=[src_attachment])
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.add = MagicMock()
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.get_last_messages = AsyncMock(
            side_effect=_reload_side_effect({src.id: src})
        )
        attachment_service = MagicMock()
        attachment_service.copy_for_forward = AsyncMock(
            return_value={
                "url": "https://cdn.example.com/copy.pdf",
                "file_type": "document",
                "filename": "copy.pdf",
                "size": 4321,
            }
        )

        await ChatMessageDispatcher(
            uow, attachment_service, AsyncMock()
        ).forward_messages(dest.id, user, source_chat_id, [src.id], locale="ru")

        attachment_service.copy_for_forward.assert_awaited_once_with(
            src_attachment, dest.id, locale="ru"
        )
        created = uow.chats.create_message.await_args.args[0]
        stored = uow.chats.add.call_args.args[0]
        assert stored.message is created
        assert (stored.url, stored.file_type, stored.filename, stored.size) == (
            "https://cdn.example.com/copy.pdf",
            "document",
            "copy.pdf",
            4321,
        )
        (event,) = created._pending_domain_events
        assert isinstance(event, MessageSent)
        assert event.message_id == created.id
        assert event.chat_id == dest.id
        assert event.sender_id == user.id
        assert event.content_preview == ""
        uow.chats.update_timestamp_by_id.assert_awaited_once()
        (timestamp_chat_id, bumped_at) = (
            uow.chats.update_timestamp_by_id.await_args.args
        )
        assert timestamp_chat_id == dest.id
        assert isinstance(bumped_at, datetime)

    @pytest.mark.asyncio
    async def test_source_cleanup_does_not_delete_forwarded_blob(
        self, tmp_path: Path
    ) -> None:
        """Forwarding owns a new storage object, not just another database URL."""
        backend = StaticFSStorage(tmp_path, base_url="https://cdn.example.test/static")
        content = b"%PDF-1.4\n1 0 obj\n"
        source_url = await backend.save_file("chat_uploads/source.pdf", content)
        attachment = _attachment_dto(source_url)
        attachment.filename = "source.pdf"
        attachment.size = len(content)
        service = ChatAttachmentService()

        with (
            patch("app.utils.files._get_storage_backend", return_value=backend),
            patch("app.utils.files.scan_for_malware", new=AsyncMock()) as save_scan,
            patch("app.utils.files.detect_mime_type", return_value="application/pdf"),
        ):
            copied = await service.copy_for_forward(
                attachment, uuid.uuid4(), locale="en"
            )
            copied_url = str(copied["url"])
            assert copied_url != source_url
            assert await backend.read_file(copied_url) == content
            await service.cleanup_files([source_url], durable=True)
            assert not await backend.exists(source_url)
            assert await backend.read_file(copied_url) == content

        save_scan.assert_awaited_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("size", [-1, settings.chat_attachment_max_size_bytes + 1])
    async def test_forward_copy_rejects_invalid_declared_size_before_storage(
        self, size: int
    ) -> None:
        attachment = _attachment_dto()
        attachment.size = size
        with patch("app.utils.files._get_storage_backend") as backend:
            with pytest.raises(HTTPException) as error:
                await ChatAttachmentService().copy_for_forward(
                    attachment, uuid.uuid4(), locale="en"
                )
        assert error.value.status_code == 413
        backend.assert_not_called()

    @pytest.mark.asyncio
    async def test_forward_copy_rejects_foreign_storage_url(
        self, tmp_path: Path
    ) -> None:
        backend = StaticFSStorage(tmp_path, base_url="https://cdn.example.test/static")
        attachment = _attachment_dto("https://other.example.test/static/file.pdf")
        with patch("app.utils.files._get_storage_backend", return_value=backend):
            with pytest.raises(AttachmentCopyError, match="Attachment copy failed"):
                await ChatAttachmentService().copy_for_forward(
                    attachment, uuid.uuid4(), locale="en"
                )

    @pytest.mark.asyncio
    async def test_forward_copy_sanitizes_storage_read_failure(
        self, tmp_path: Path
    ) -> None:
        backend = StaticFSStorage(tmp_path, base_url="https://cdn.example.test/static")
        attachment = _attachment_dto(
            "https://cdn.example.test/static/private-user@example.edu/file.pdf"
        )
        with (
            patch("app.utils.files._get_storage_backend", return_value=backend),
            patch.object(
                backend, "read_file", side_effect=OSError("private-token")
            ) as read,
        ):
            with pytest.raises(AttachmentCopyError) as error:
                await ChatAttachmentService().copy_for_forward(
                    attachment, uuid.uuid4(), locale="en"
                )
        assert "private-token" not in str(error.value)
        assert "private-user@example.edu" not in str(error.value)
        read.assert_awaited_once_with(
            attachment.url, max_bytes=settings.chat_attachment_max_size_bytes
        )

    @pytest.mark.asyncio
    async def test_forward_copy_rejects_stale_size_metadata(
        self, tmp_path: Path
    ) -> None:
        backend = StaticFSStorage(tmp_path, base_url="https://cdn.example.test/static")
        url = await backend.save_file("file.pdf", b"123456")
        attachment = _attachment_dto(url)
        attachment.size = 5
        with patch("app.utils.files._get_storage_backend", return_value=backend):
            with pytest.raises(AttachmentCopyError, match="Attachment copy failed"):
                await ChatAttachmentService().copy_for_forward(
                    attachment, uuid.uuid4(), locale="en"
                )

    @pytest.mark.asyncio
    async def test_forward_copy_failure_cleans_prior_copy_before_database_write(
        self,
    ) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        src = _message_dto(
            attachments=[
                _attachment_dto("https://cdn.example.com/source-a.png"),
                _attachment_dto("https://cdn.example.com/source-b.png"),
            ]
        )
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.get_last_messages = AsyncMock(return_value={src.id: src})
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.session.execute = AsyncMock(return_value=_attachment_reference_result([]))

        attachment_service = MagicMock()
        attachment_service.copy_for_forward = AsyncMock(
            side_effect=[
                {
                    "url": "https://cdn.example.com/forward-a.png",
                    "file_type": "image",
                    "filename": "a.png",
                    "size": 1234,
                },
                RuntimeError("copy failed"),
            ]
        )
        attachment_service.cleanup_files = AsyncMock()
        dispatcher = ChatMessageDispatcher(uow, attachment_service, AsyncMock())

        with pytest.raises(RuntimeError, match="copy failed"):
            await dispatcher.forward_messages(
                dest.id, user, source_chat_id, [src.id], locale="en"
            )

        attachment_service.cleanup_files.assert_awaited_once_with(
            ["https://cdn.example.com/forward-a.png"]
        )
        uow.chats.create_message.assert_not_awaited()
        uow.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_forward_commit_failure_cleans_copied_object(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        src = _message_dto(attachments=[_attachment_dto()])
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.get_last_messages = AsyncMock(return_value={src.id: src})
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.commit = AsyncMock(side_effect=RuntimeError("commit failed"))
        uow.session.execute = AsyncMock(return_value=_attachment_reference_result([]))

        attachment_service = MagicMock()
        attachment_service.copy_for_forward = AsyncMock(
            return_value={
                "url": "https://cdn.example.com/forward-a.png",
                "file_type": "image",
                "filename": "a.png",
                "size": 1234,
            }
        )
        attachment_service.cleanup_files = AsyncMock()
        dispatcher = ChatMessageDispatcher(uow, attachment_service, AsyncMock())

        with pytest.raises(RuntimeError, match="commit failed"):
            await dispatcher.forward_messages(
                dest.id, user, source_chat_id, [src.id], locale="en"
            )

        attachment_service.cleanup_files.assert_awaited_once_with(
            ["https://cdn.example.com/forward-a.png"]
        )
        uow.rollback.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_forward_failure_without_copies_skips_storage_cleanup(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        src = _message_dto()
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.get_last_messages = AsyncMock(return_value={src.id: src})
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.commit = AsyncMock(side_effect=RuntimeError("commit failed"))
        attachment_service = MagicMock()
        attachment_service.cleanup_files = AsyncMock()
        dispatcher = ChatMessageDispatcher(uow, attachment_service, AsyncMock())

        with pytest.raises(RuntimeError, match="commit failed"):
            await dispatcher.forward_messages(
                dest.id, user, uuid.uuid4(), [src.id], locale="en"
            )

        uow.rollback.assert_awaited_once()
        attachment_service.cleanup_files.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_forward_rejects_aggregate_payload_before_copy(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        attachments = [_attachment_dto() for _ in range(3)]
        for attachment in attachments:
            attachment.size = settings.chat_attachment_max_size_bytes
        assert (
            sum(att.size for att in attachments)
            > settings.chat_attachment_max_total_bytes
        )
        src = _message_dto(attachments=attachments)
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.get_last_messages = AsyncMock(return_value={src.id: src})
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.create_message = AsyncMock()
        attachment_service = MagicMock()
        attachment_service.copy_for_forward = AsyncMock()

        with pytest.raises(HTTPException) as error:
            await ChatMessageDispatcher(
                uow, attachment_service, AsyncMock()
            ).forward_messages(dest.id, user, source_chat_id, [src.id], locale="en")

        assert error.value.status_code == 400
        attachment_service.copy_for_forward.assert_not_awaited()
        uow.chats.create_message.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("locale", ["en", "ru"])
    async def test_forward_aggregate_payload_error_is_localized(
        self, locale: str
    ) -> None:
        uow = _mock_uow()
        attachments = [_attachment_dto() for _ in range(3)]
        for attachment in attachments:
            attachment.size = settings.chat_attachment_max_size_bytes
        src = _message_dto(attachments=attachments)
        uow.chats.get_by_id = AsyncMock(return_value=_mock_chat())
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.get_last_messages = AsyncMock(return_value={src.id: src})
        uow.chats.get_user_display_names = AsyncMock(return_value={})

        with pytest.raises(HTTPException) as error:
            await _dispatcher(uow).forward_messages(
                uuid.uuid4(), _mock_user(), uuid.uuid4(), [src.id], locale=locale
            )

        assert error.value.detail == translate(
            "errors.files.total_size_exceeded", locale=locale
        )
        assert error.value.detail != "errors.files.total_size_exceeded"

    @pytest.mark.asyncio
    async def test_forward_accepts_payload_exactly_at_the_aggregate_limit(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        uow = _mock_uow()
        dest = _mock_chat()
        attachments = [_attachment_dto() for _ in range(2)]
        for attachment in attachments:
            attachment.size = 100
        src = _message_dto(attachments=attachments)
        monkeypatch.setattr(settings, "chat_attachment_max_total_bytes", 200)
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.add = MagicMock()
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.get_last_messages = AsyncMock(
            side_effect=_reload_side_effect({src.id: src})
        )
        attachment_service = MagicMock()
        attachment_service.copy_for_forward = AsyncMock(
            return_value={
                "url": "https://cdn.example.com/copy.png",
                "file_type": "image",
                "filename": "a.png",
                "size": 100,
            }
        )

        responses = await ChatMessageDispatcher(
            uow, attachment_service, AsyncMock()
        ).forward_messages(dest.id, _mock_user(), uuid.uuid4(), [src.id], locale="en")

        assert len(responses) == 1
        assert attachment_service.copy_for_forward.await_count == 2

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("failing_step", "logged_event"),
        [
            ("rollback", "chat_forward_rollback_failed"),
            ("cleanup", "chat_forward_copy_cleanup_failed"),
        ],
    )
    async def test_forward_preserves_original_failure_during_best_effort_cleanup(
        self,
        failing_step: str,
        logged_event: str,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        src = _message_dto(attachments=[_attachment_dto()])
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.get_last_messages = AsyncMock(return_value={src.id: src})
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.create_message = AsyncMock(side_effect=RuntimeError("write failed"))
        uow.session.execute = AsyncMock(return_value=_attachment_reference_result([]))
        attachment_service = MagicMock()
        attachment_service.copy_for_forward = AsyncMock(
            return_value={
                "url": "https://cdn.example.com/copied.png",
                "file_type": "image",
                "filename": "a.png",
                "size": 1234,
            }
        )
        attachment_service.cleanup_files = AsyncMock()
        if failing_step == "rollback":
            uow.rollback.side_effect = RuntimeError("rollback secret")
        else:
            attachment_service.cleanup_files.side_effect = RuntimeError(
                "cleanup secret"
            )

        with (
            patch("app.services.chat.command_service.logger") as log,
            pytest.raises(RuntimeError, match="write failed"),
        ):
            await ChatMessageDispatcher(
                uow, attachment_service, AsyncMock()
            ).forward_messages(dest.id, user, source_chat_id, [src.id], locale="en")

        log.warning.assert_called_once_with(logged_event)
        uow.rollback.assert_awaited_once()
        if failing_step == "rollback":
            uow.session.execute.assert_not_awaited()
            attachment_service.cleanup_files.assert_not_awaited()
        else:
            uow.session.execute.assert_awaited_once()
            attachment_service.cleanup_files.assert_awaited_once_with(
                ["https://cdn.example.com/copied.png"]
            )
        assert "rollback secret" not in caplog.text
        assert "cleanup secret" not in caplog.text

    @pytest.mark.asyncio
    async def test_reactions_not_copied(self) -> None:
        # The source had reactions on the original message; a forward never copies
        # them (they belong to the source context). The snapshot copies only
        # attachments — so `add` is called for the attachment, never a reaction row.
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        src = _message_dto(content="orig", sender=_participant("Alice"), attachments=[])
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.add = MagicMock()
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.get_last_messages = AsyncMock(
            side_effect=_reload_side_effect({src.id: src})
        )

        await _dispatcher(uow).forward_messages(
            dest.id, user, source_chat_id, [src.id], locale="en"
        )

        # No attachments on the source → nothing added; no reaction rows ever.
        uow.chats.add.assert_not_called()

    @pytest.mark.asyncio
    async def test_multi_forward_creates_n_messages_one_commit(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        srcs = {d.id: d for d in (_message_dto(content=f"m{i}") for i in range(3))}
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.add = MagicMock()
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.get_last_messages = AsyncMock(side_effect=_reload_side_effect(srcs))

        responses = await _dispatcher(uow).forward_messages(
            dest.id, user, source_chat_id, list(srcs.keys()), locale="en"
        )

        assert uow.chats.create_message.await_count == 3
        uow.chats.update_timestamp_by_id.assert_awaited_once()
        uow.commit.assert_awaited_once()
        assert len(responses) == 3

    @pytest.mark.asyncio
    async def test_duplicate_source_ids_deduped(self) -> None:
        uow = _mock_uow()
        user = _mock_user()
        dest = _mock_chat()
        source_chat_id = uuid.uuid4()
        src = _message_dto(content="orig")
        uow.chats.get_by_id = AsyncMock(return_value=dest)
        uow.chats.check_participant = AsyncMock(return_value=True)
        uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
        uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
        uow.chats.add = MagicMock()
        uow.chats.update_timestamp_by_id = AsyncMock()
        uow.chats.get_user_display_names = AsyncMock(return_value={})
        uow.chats.get_last_messages = AsyncMock(
            side_effect=_reload_side_effect({src.id: src})
        )

        responses = await _dispatcher(uow).forward_messages(
            dest.id, user, source_chat_id, [src.id, src.id], locale="en"
        )

        # Deduped → one message created, not two.
        assert uow.chats.create_message.await_count == 1
        assert len(responses) == 1


@pytest.mark.asyncio
async def test_forward_commit_failure_cleans_only_unreferenced_copies() -> None:
    uow = _mock_uow()
    user = _mock_user()
    dest = _mock_chat()
    source_chat_id = uuid.uuid4()
    shared_url = "https://cdn.example.com/copied-shared.png"
    orphan_url = "https://cdn.example.com/copied-orphan.png"
    src = _message_dto(
        attachments=[
            _attachment_dto("https://cdn.example.com/source-a.png"),
            _attachment_dto("https://cdn.example.com/source-b.png"),
        ]
    )
    uow.chats.get_by_id = AsyncMock(return_value=dest)
    uow.chats.check_participant = AsyncMock(return_value=True)
    uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
    uow.chats.get_last_messages = AsyncMock(return_value={src.id: src})
    uow.chats.get_user_display_names = AsyncMock(return_value={})
    uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
    uow.chats.update_timestamp_by_id = AsyncMock()
    uow.commit = AsyncMock(side_effect=ConnectionError("commit outcome unknown"))
    order: list[str] = []

    async def rollback() -> None:
        order.append("rollback")

    async def lookup(_statement: object) -> MagicMock:
        order.append("reference_lookup")
        return _attachment_reference_result([shared_url])

    uow.rollback.side_effect = rollback
    uow.session.execute = AsyncMock(side_effect=lookup)
    attachment_service = MagicMock()
    attachment_service.copy_for_forward = AsyncMock(
        side_effect=[
            {
                "url": shared_url,
                "file_type": "image",
                "filename": "shared.png",
                "size": 1234,
            },
            {
                "url": orphan_url,
                "file_type": "image",
                "filename": "orphan.png",
                "size": 1234,
            },
        ]
    )
    attachment_service.cleanup_files = AsyncMock()

    with pytest.raises(ConnectionError, match="commit outcome unknown"):
        await ChatMessageDispatcher(
            uow, attachment_service, AsyncMock()
        ).forward_messages(dest.id, user, source_chat_id, [src.id], locale="en")

    assert order == ["rollback", "reference_lookup"]
    attachment_service.cleanup_files.assert_awaited_once_with([orphan_url])


@pytest.mark.asyncio
async def test_forward_reference_lookup_failure_retains_copied_object() -> None:
    uow = _mock_uow()
    user = _mock_user()
    dest = _mock_chat()
    source_chat_id = uuid.uuid4()
    src = _message_dto(attachments=[_attachment_dto()])
    uow.chats.get_by_id = AsyncMock(return_value=dest)
    uow.chats.check_participant = AsyncMock(return_value=True)
    uow.chats.message_exists_in_chat = AsyncMock(return_value=True)
    uow.chats.get_last_messages = AsyncMock(return_value={src.id: src})
    uow.chats.get_user_display_names = AsyncMock(return_value={})
    uow.chats.create_message = AsyncMock(side_effect=_populate_id_on_create)
    uow.chats.update_timestamp_by_id = AsyncMock()
    uow.commit = AsyncMock(side_effect=ConnectionError("commit outcome unknown"))
    order: list[str] = []

    async def rollback() -> None:
        order.append("rollback")

    async def lookup(_statement: object) -> object:
        order.append("reference_lookup")
        raise OSError("reference query unavailable")

    uow.rollback.side_effect = rollback
    uow.session.execute = AsyncMock(side_effect=lookup)
    attachment_service = MagicMock()
    attachment_service.copy_for_forward = AsyncMock(
        return_value={
            "url": "https://cdn.example.com/copied.png",
            "file_type": "image",
            "filename": "a.png",
            "size": 1234,
        }
    )
    attachment_service.cleanup_files = AsyncMock()

    with pytest.raises(ConnectionError, match="commit outcome unknown"):
        await ChatMessageDispatcher(
            uow, attachment_service, AsyncMock()
        ).forward_messages(dest.id, user, source_chat_id, [src.id], locale="en")

    assert order == ["rollback", "reference_lookup"]
    attachment_service.cleanup_files.assert_not_awaited()


@pytest.mark.parametrize("with_profile", [True, False], ids=["profile", "dto"])
def test_message_sender_takes_the_name_from_the_profile(with_profile) -> None:
    identity = uuid.uuid4()
    sender = SimpleNamespace(
        id=identity,
        full_name="Row Name",
        avatar_url="row.png",
        is_active=True,
        profile=SimpleNamespace(full_name="Profile Name", avatar_url="face.png")
        if with_profile
        else None,
    )

    result = _serialize_sender(sender)

    expected = ("Profile Name", "face.png") if with_profile else ("Row Name", "row.png")
    assert result is not None
    assert (result["id"], result["is_active"]) == (identity, True)
    assert (result["full_name"], result["avatar_url"]) == expected
    assert _serialize_sender(None) is None
