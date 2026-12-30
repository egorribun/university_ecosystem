"""Unit tests for the smaller chat-service modules.

The full chat services (``query_service``, ``command_service``,
``creation_service``) are heavy orchestrators that pull in repositories,
WebSocket managers, push delivery, file scanners, etc. We focus here on
the deterministic helpers + the notification fan-out:

* ``ChatAttachmentService.cleanup_files`` — best-effort batch delete via
  ``asyncio.gather(..., return_exceptions=True)`` (one failure does not
  block the rest);
* ``ChatNotificationService.prepare_new_message_notifications`` — builds
  the live WS frame, creates push notifications for the *other*
  participants, truncates body preview at 100 chars, composes the right
  URL/tag/payload_data with stringified UUIDs.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from botocore.exceptions import ClientError
from sqlalchemy import select
from sqlalchemy.orm import selectinload

from app.api.ws.serializers import serialize_message
from app.models import Notification
from app.schemas.chat import PresenceStatus
from app.services.chat.attachment_service import ChatAttachmentService
from app.services.chat.notification_service import ChatNotificationService
from app.services.storage import S3Storage, StaticFSStorage

# ── 1. ChatAttachmentService.cleanup_files ───────────────────────────────────


@pytest.mark.asyncio
async def test_cleanup_files_skips_empty_input() -> None:
    """An empty list of URLs is a no-op."""
    svc = ChatAttachmentService()
    with patch("app.services.chat.attachment_service.delete_static_file") as deleter:
        await svc.cleanup_files([])
    deleter.assert_not_called()


@pytest.mark.asyncio
async def test_cleanup_files_skips_falsy_urls() -> None:
    """Empty strings and None values are filtered out before deletion."""
    svc = ChatAttachmentService()
    with patch(
        "app.services.chat.attachment_service.delete_static_file",
        new=AsyncMock(),
    ) as deleter:
        await svc.cleanup_files(["", "/static/a", "/static/b", ""])
    # Two real URLs, two filtered out.
    assert deleter.call_count == 2
    deleter.assert_any_call("/static/a")
    deleter.assert_any_call("/static/b")


@pytest.mark.asyncio
async def test_cleanup_files_continues_after_individual_failure() -> None:
    """One delete raising must not abort the rest (return_exceptions=True)."""
    calls: list[str] = []

    async def fake_delete(url: str) -> None:
        calls.append(url)
        if url == "/static/bad":
            raise OSError("permission denied")

    svc = ChatAttachmentService()
    with patch(
        "app.services.chat.attachment_service.delete_static_file",
        new=fake_delete,
    ):
        # Should not raise — failures are swallowed by gather(return_exceptions).
        await svc.cleanup_files(["/static/good", "/static/bad", "/static/also-good"])

    assert calls == ["/static/good", "/static/bad", "/static/also-good"]


@pytest.mark.asyncio
async def test_durable_cleanup_retries_partial_s3_delete_without_acknowledging_it(
    caplog: pytest.LogCaptureFixture,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """A swallowed S3 delete failure must keep the outbox event retryable."""
    remaining = {"chat/a", "chat/b", "chat/c"}
    attempts: list[str] = []
    client = AsyncMock()

    async def delete_object(*, Bucket: str, Key: str) -> None:
        assert Bucket == "attachments"
        attempts.append(Key)
        if Key == "chat/b" and attempts.count(Key) == 1:
            raise ConnectionError("private-user@example.edu")
        remaining.discard(Key)

    async def head_object(*, Bucket: str, Key: str) -> dict[str, str]:
        assert Bucket == "attachments"
        if Key not in remaining:
            raise ClientError({"Error": {"Code": "404"}}, "HeadObject")
        return {}

    client.delete_object.side_effect = delete_object
    client.head_object.side_effect = head_object
    backend = S3Storage(
        bucket="attachments", client=client, base_url="https://objects.example.test"
    )
    urls = [f"https://objects.example.test/{key}" for key in sorted(remaining)]
    service = ChatAttachmentService()

    with (
        patch("app.utils.files._get_storage_backend", return_value=backend),
        patch("app.services.storage.logger.warning") as warning,
    ):
        with pytest.raises(RuntimeError) as exc_info:
            await service.cleanup_files(urls, durable=True)
        assert "private-user@example.edu" not in str(exc_info.value)
        assert remaining == {"chat/b"}
        assert set(attempts) == {"chat/a", "chat/b", "chat/c"}

        await service.cleanup_files(urls, durable=True)

    assert not remaining
    assert attempts.count("chat/b") == 2
    assert "private-user@example.edu" not in caplog.text
    output = capsys.readouterr()
    assert "private-user@example.edu" not in output.out + output.err
    assert warning.call_count == 1
    assert all(
        "chat/b" not in str(call) and "private-user@example.edu" not in str(call)
        for call in warning.call_args_list
    )


@pytest.mark.asyncio
async def test_durable_cleanup_rejects_unmanaged_s3_url() -> None:
    """An old/foreign endpoint cannot be silently mistaken for deleted data."""
    client = AsyncMock()
    backend = S3Storage(
        bucket="attachments", client=client, base_url="https://objects.example.test"
    )
    with patch(
        "app.utils.files._get_storage_backend",
        return_value=backend,
    ):
        with pytest.raises(RuntimeError, match="Attachment cleanup failed"):
            await ChatAttachmentService().cleanup_files(
                ["https://old-private.example.test/chat/a"], durable=True
            )
    client.delete_object.assert_not_awaited()


@pytest.mark.asyncio
async def test_durable_cleanup_rejects_noncanonical_static_url(tmp_path: Path) -> None:
    backend = StaticFSStorage(tmp_path, base_url="/static")
    await backend.save_file("wrong/path.txt", b"keep")
    with patch("app.utils.files._get_storage_backend", return_value=backend):
        with pytest.raises(RuntimeError, match="Attachment cleanup failed"):
            await ChatAttachmentService().cleanup_files(
                ["/wrong/path.txt"], durable=True
            )
    assert await backend.exists("/static/wrong/path.txt")


@pytest.mark.asyncio
async def test_durable_cleanup_rejects_static_base_without_file(tmp_path: Path) -> None:
    backend = StaticFSStorage(tmp_path, base_url="/static")
    with patch("app.utils.files._get_storage_backend", return_value=backend):
        with pytest.raises(RuntimeError, match="Attachment cleanup failed"):
            await ChatAttachmentService().cleanup_files(["/static"], durable=True)


@pytest.mark.asyncio
async def test_durable_cleanup_accepts_canonical_static_url_without_base_prefix(
    tmp_path: Path,
) -> None:
    backend = StaticFSStorage(tmp_path, base_url="")
    url = await backend.save_file("chat/a.txt", b"delete me")
    assert url == "/chat/a.txt"
    with patch("app.utils.files._get_storage_backend", return_value=backend):
        await ChatAttachmentService().cleanup_files([url], durable=True)
    assert not await backend.exists(url)


@pytest.mark.asyncio
async def test_durable_static_delete_failure_does_not_log_private_path(
    tmp_path: Path,
) -> None:
    backend = StaticFSStorage(tmp_path, base_url="/static")
    await backend.save_file("chat/private-user@example.edu.txt", b"keep")
    with (
        patch("app.utils.files._get_storage_backend", return_value=backend),
        patch.object(Path, "unlink", side_effect=PermissionError("private-token")),
        patch("app.services.storage.logger.warning") as warning,
    ):
        with pytest.raises(RuntimeError, match="Attachment cleanup failed"):
            await ChatAttachmentService().cleanup_files(
                ["/static/chat/private-user@example.edu.txt"], durable=True
            )
    assert warning.call_count == 1
    assert "private-user@example.edu" not in str(warning.call_args)
    assert "private-token" not in str(warning.call_args)


@pytest.mark.asyncio
async def test_durable_cleanup_sanitizes_verification_failure() -> None:
    backend = SimpleNamespace(
        delete_file=AsyncMock(),
        exists=AsyncMock(side_effect=OSError("private-user@example.edu")),
    )
    with patch("app.utils.files._get_storage_backend", return_value=backend):
        with pytest.raises(RuntimeError, match="Attachment cleanup failed") as exc_info:
            await ChatAttachmentService().cleanup_files(
                ["/static/chat/a"], durable=True
            )
    assert "private-user@example.edu" not in str(exc_info.value)
    assert exc_info.value.__cause__ is None


@pytest.mark.asyncio
async def test_durable_cleanup_preserves_cancellation() -> None:
    backend = SimpleNamespace(
        delete_file=AsyncMock(side_effect=asyncio.CancelledError()),
        exists=AsyncMock(),
    )
    with patch("app.utils.files._get_storage_backend", return_value=backend):
        with pytest.raises(asyncio.CancelledError):
            await ChatAttachmentService().cleanup_files(
                ["/static/chat/a"], durable=True
            )
    backend.exists.assert_not_awaited()


# ── 3. ChatNotificationService.prepare_new_message_notifications ───────────────


def _user(user_id: uuid.UUID, *, full_name: str | None = None) -> SimpleNamespace:
    profile = SimpleNamespace(full_name=full_name) if full_name is not None else None
    return SimpleNamespace(id=user_id, profile=profile)


def _msg(*, chat_id: uuid.UUID, sender_id: uuid.UUID, content: str) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        chat_id=chat_id,
        sender_id=sender_id,
        content=content,
        attachments=[],
    )


def _notification_session() -> MagicMock:
    """Model an empty persisted notification set for isolated fan-out tests."""
    session = MagicMock()
    session.get_bind.return_value.dialect.name = "sqlite"
    session.execute = AsyncMock(return_value=MagicMock())
    session.execute.return_value.all.return_value = []
    return session


@pytest.mark.asyncio
async def test_notify_new_message_broadcasts_via_ws_excluding_sender() -> None:
    sender = _user(uuid.uuid4(), full_name="Alice")
    other = _user(uuid.uuid4())
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="hi")

    session = _notification_session()
    svc = ChatNotificationService(session)

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ) as get_presence,
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={"id": str(message.id), "content": "hi"},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ),
    ):
        frame = await svc.prepare_new_message_notifications(
            message, [sender, other], sender
        )

    assert frame == {
        "type": "new_message",
        "chat_id": str(chat_id),
        "message": {"id": str(message.id), "content": "hi"},
    }
    get_presence.assert_awaited_once_with([message.sender_id], db=session)


@pytest.mark.asyncio
async def test_strict_message_broadcast_failure_propagates_after_notification_writes() -> (
    None
):
    import app.services.event_handlers as eh
    from app import models as app_models
    from app.core.events import MessageSent

    sender = _user(uuid.uuid4(), full_name="Alice")
    other = _user(uuid.uuid4())
    message = SimpleNamespace(
        id=uuid.uuid4(),
        chat_id=uuid.uuid4(),
        sender_id=sender.id,
        content="hi",
        attachments=[],
        sender=None,
        reply_to_message_id=None,
        deleted_at=None,
    )
    frame = {"id": str(message.id), "content": "hi"}
    events: list[str] = []

    async def _execute(statement: object, *_args: object, **_kwargs: object) -> object:
        if "chat_participants" in str(statement):
            return SimpleNamespace(scalar_one_or_none=lambda: sender.id)
        result = MagicMock()
        result.all.return_value = []
        return result

    async def fake_get(
        model: object, _ident: object, **_kwargs: object
    ) -> object | None:
        if model is app_models.Message:
            return message
        if model is app_models.User:
            return sender
        return None

    async def _record_create(*_args: object, **_kwargs: object) -> None:
        events.append("create")

    async def _commit() -> None:
        events.append("commit")

    async def _fail_broadcast(*_args: object, **_kwargs: object) -> None:
        events.append("broadcast")
        raise ConnectionError("broker unavailable")

    db = _notification_session()
    db.execute = AsyncMock(side_effect=_execute)
    db.get = AsyncMock(side_effect=fake_get)
    db.commit = AsyncMock(side_effect=_commit)

    session_cm = MagicMock()
    session_cm.__aenter__ = AsyncMock(return_value=db)
    session_cm.__aexit__ = AsyncMock(return_value=False)

    repo = MagicMock()
    repo.get_by_id = AsyncMock(
        return_value=SimpleNamespace(
            participants=[sender, other], chat_type="dm", name=None
        )
    )
    event = MessageSent(
        message_id=message.id,
        chat_id=message.chat_id,
        sender_id=sender.id,
    )

    with (
        patch("app.services.event_handlers.async_session", return_value=session_cm),
        patch("app.repositories.chat_repository.ChatRepository", return_value=repo),
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value=frame,
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(side_effect=_record_create),
        ) as create_notifications,
        patch(
            "app.api.ws.connection_manager.manager.broadcast_to_chat",
            new=AsyncMock(side_effect=_fail_broadcast),
        ) as broadcast,
    ):
        with pytest.raises(ConnectionError, match="broker unavailable"):
            await eh.handle_message_sent(event)

    assert events == ["create", "commit", "broadcast"]
    create_notifications.assert_awaited_once()
    db.commit.assert_awaited_once()
    broadcast.assert_awaited_once_with(
        message.chat_id,
        {
            "type": "new_message",
            "chat_id": str(message.chat_id),
            "message": frame,
        },
        propagate_nats_failure=True,
        event_id=event.event_id,
    )


@pytest.mark.asyncio
async def test_notify_new_message_creates_push_for_other_participants() -> None:
    """``create_notifications_for_users`` is called with the non-sender list."""
    sender = _user(uuid.uuid4(), full_name="Alice")
    other_a = _user(uuid.uuid4())
    other_b = _user(uuid.uuid4())
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="hello")

    session = _notification_session()
    svc = ChatNotificationService(session)

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(
            message, [sender, other_a, other_b], sender
        )

    assert frame == {"type": "new_message", "chat_id": str(chat_id), "message": {}}
    create.assert_awaited_once()
    kwargs = create.await_args.kwargs
    assert kwargs["title"] == "Alice"
    assert kwargs["body"] == "hello"
    assert kwargs["type"] == "chat.message"
    assert kwargs["topic"] == "chat.message.created"
    assert kwargs["dedupe_key"] == f"chat-message:{message.id}"
    assert kwargs["push_via_outbox_only"] is True
    assert kwargs["url"] == f"/messenger/{chat_id}"
    assert set(kwargs["user_ids"]) == {other_a.id, other_b.id}
    # All UUIDs in payload_data are stringified for JSON safety.
    payload = kwargs["payload_data"]
    assert payload["chatId"] == str(chat_id)
    assert payload["senderId"] == str(sender.id)
    assert payload["messageId"] == str(message.id)
    assert isinstance(payload["chatId"], str)


@pytest.mark.asyncio
async def test_replayed_message_creates_one_persistent_notification_per_recipient(
    db_session, user_factory
) -> None:
    """Outbox redelivery must reuse the message identity, not insert another bell row."""
    sender = await user_factory()
    recipient = await user_factory()
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="hello")
    service = ChatNotificationService(db_session)

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
    ):
        first_frame = await service.prepare_new_message_notifications(
            message, [sender, recipient], sender
        )
        await db_session.commit()
        replay_frame = await service.prepare_new_message_notifications(
            message, [sender, recipient], sender
        )
        await db_session.commit()

    assert first_frame["type"] == "new_message"
    assert first_frame["chat_id"] == str(message.chat_id)
    assert replay_frame["type"] == "new_message"
    assert replay_frame["chat_id"] == str(message.chat_id)

    rows = (
        (
            await db_session.execute(
                select(Notification).where(Notification.user_id == recipient.id)
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 1
    assert rows[0].dedupe_key == f"chat-message:{message.id}"


@pytest.mark.asyncio
async def test_replayed_message_only_notifies_a_new_recipient(
    db_session, user_factory
) -> None:
    sender = await user_factory()
    first = await user_factory()
    later = await user_factory()
    message = _msg(chat_id=uuid.uuid4(), sender_id=sender.id, content="hello")
    service = ChatNotificationService(db_session)

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
    ):
        first_frame = await service.prepare_new_message_notifications(
            message, [sender, first], sender
        )
        await db_session.commit()
        replay_frame = await service.prepare_new_message_notifications(
            message, [sender, first, later, first], sender
        )
        await db_session.commit()

    assert first_frame["type"] == "new_message"
    assert first_frame["chat_id"] == str(message.chat_id)
    assert replay_frame["type"] == "new_message"
    assert replay_frame["chat_id"] == str(message.chat_id)

    rows = (await db_session.execute(select(Notification))).scalars().all()
    assert {(row.user_id, row.dedupe_key) for row in rows} == {
        (first.id, f"chat-message:{message.id}"),
        (later.id, f"chat-message:{message.id}"),
    }
    assert len(rows) == 2


@pytest.mark.asyncio
async def test_replayed_reply_preserves_one_notification_of_each_kind(
    db_session, user_factory
) -> None:
    sender = await user_factory()
    quoted = await user_factory()
    third = await user_factory()
    message = _msg(chat_id=uuid.uuid4(), sender_id=sender.id, content="reply")
    replied = _replied(message_id=uuid.uuid4(), sender_id=quoted.id)
    service = ChatNotificationService(db_session)

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
    ):
        for _ in range(2):
            frame = await service.prepare_new_message_notifications(
                message, [sender, quoted, third], sender, replied=replied
            )
            assert frame["type"] == "new_message"
            assert frame["chat_id"] == str(message.chat_id)
            await db_session.commit()

    rows = (await db_session.execute(select(Notification))).scalars().all()
    assert {(row.user_id, row.type, row.dedupe_key) for row in rows} == {
        (quoted.id, "chat.reply", f"chat-reply:{message.id}"),
        (third.id, "chat.message", f"chat-message:{message.id}"),
    }


@pytest.mark.asyncio
async def test_reply_to_departed_member_never_leaks_current_chat_to_them(
    db_session, user_factory
) -> None:
    sender = await user_factory()
    current_member = await user_factory()
    departed_member = await user_factory()
    message = _msg(chat_id=uuid.uuid4(), sender_id=sender.id, content="private update")
    replied = _replied(message_id=uuid.uuid4(), sender_id=departed_member.id)
    service = ChatNotificationService(db_session)

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
    ):
        frame = await service.prepare_new_message_notifications(
            message, [sender, current_member], sender, replied=replied
        )
        await db_session.commit()

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)

    rows = (await db_session.execute(select(Notification))).scalars().all()
    assert [(row.user_id, row.type) for row in rows] == [
        (current_member.id, "chat.message")
    ]


@pytest.mark.asyncio
async def test_replay_fills_only_missing_reply_notification(
    db_session, user_factory
) -> None:
    sender = await user_factory()
    quoted = await user_factory()
    third = await user_factory()
    message = _msg(chat_id=uuid.uuid4(), sender_id=sender.id, content="reply")
    replied = _replied(message_id=uuid.uuid4(), sender_id=quoted.id)
    service = ChatNotificationService(db_session)

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
    ):
        first_frame = await service.prepare_new_message_notifications(
            message, [sender, third], sender
        )
        await db_session.commit()
        replay_frame = await service.prepare_new_message_notifications(
            message, [sender, quoted, third], sender, replied=replied
        )
        await db_session.commit()

    assert first_frame["type"] == "new_message"
    assert first_frame["chat_id"] == str(message.chat_id)
    assert replay_frame["type"] == "new_message"
    assert replay_frame["chat_id"] == str(message.chat_id)

    rows = (await db_session.execute(select(Notification))).scalars().all()
    assert {(row.user_id, row.type, row.dedupe_key) for row in rows} == {
        (quoted.id, "chat.reply", f"chat-reply:{message.id}"),
        (third.id, "chat.message", f"chat-message:{message.id}"),
    }


@pytest.mark.asyncio
async def test_notify_new_message_truncates_long_body() -> None:
    """Bodies over 100 chars are clipped + '...' appended."""
    sender = _user(uuid.uuid4(), full_name="Alice")
    chat_id = uuid.uuid4()
    long_body = "x" * 250
    message = _msg(chat_id=chat_id, sender_id=sender.id, content=long_body)

    svc = ChatNotificationService(_notification_session())

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(
            message, [sender, _user(uuid.uuid4())], sender
        )

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    body = create.await_args.kwargs["body"]
    # First 100 chars + '...'
    assert body == "x" * 100 + "..."
    assert len(body) == 103


@pytest.mark.asyncio
async def test_notify_new_message_skips_push_when_only_sender() -> None:
    """If the sender is the only participant, no push is created."""
    sender = _user(uuid.uuid4(), full_name="Alice")
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="hi")

    svc = ChatNotificationService(_notification_session())

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(message, [sender], sender)

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    create.assert_not_called()


@pytest.mark.asyncio
async def test_notify_new_message_falls_back_to_user_when_no_profile() -> None:
    """If sender has no profile, the push title falls back to 'User'."""
    sender = _user(uuid.uuid4(), full_name=None)  # profile is None
    other = _user(uuid.uuid4())
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="hi")

    svc = ChatNotificationService(_notification_session())

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(
            message, [sender, other], sender
        )

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    assert create.await_args.kwargs["title"] == "User"


# ── 4. serialize_message read_at ──────────────────────────────


def _serializable_message(read_at: datetime | None) -> SimpleNamespace:
    """A minimal Message ORM stand-in (sender=None so model_validate is skipped)."""
    return SimpleNamespace(
        id=uuid.uuid4(),
        chat_id=uuid.uuid4(),
        sender_id=uuid.uuid4(),
        content="hi",
        created_at=datetime(2026, 5, 30, 14, 32, tzinfo=UTC),
        read_status=read_at is not None,
        read_at=read_at,
        # serialize_message now reads edited_at/deleted_at; the
        # stand-in must carry them (None) or .isoformat()-access AttributeErrors.
        edited_at=None,
        deleted_at=None,
        # serialize_message reads forwarded_from_name (a plain scalar).
        forwarded_from_name=None,
        sender=None,
        attachments=[],
    )


def test_serialize_message_includes_read_at_iso() -> None:
    """A read message serializes read_at as an ISO 8601 string."""
    ts = datetime(2026, 5, 30, 14, 32, tzinfo=UTC)
    result = serialize_message(_serializable_message(ts))
    assert result["read_at"] == ts.isoformat()


def test_serialize_message_read_at_none_when_unread() -> None:
    """An unread message serializes read_at as None (key present)."""
    result = serialize_message(_serializable_message(None))
    assert "read_at" in result
    assert result["read_at"] is None


# ── 5. handle_message_sent fetches the sender explicitly ───────────


def _configure_message_handler_membership(db: MagicMock, member_id: uuid.UUID) -> None:
    async def execute(statement: object, *_args: object, **_kwargs: object):
        if "chat_participants" in str(statement):
            return SimpleNamespace(scalar_one_or_none=lambda: member_id)
        return SimpleNamespace()

    db.execute = AsyncMock(side_effect=execute)
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )


@pytest.mark.asyncio
async def test_handle_message_sent_refreshes_preloaded_sender_profile(
    db_session, user_factory
) -> None:
    """The outbox sender may already be in the identity map with noload profile."""
    import app.services.event_handlers as eh
    from app import models as app_models
    from app.core.events import MessageSent

    sender = await user_factory(full_name="Alice Sender")
    recipient = await user_factory(full_name="Bob Recipient")
    chat = app_models.Chat(
        chat_type="group",
        name="Regression group",
        participants=[sender, recipient],
    )
    db_session.add(chat)
    await db_session.flush()

    message = app_models.Message(
        chat_id=chat.id,
        sender_id=sender.id,
        content="A group reply",
    )
    db_session.add(message)
    await db_session.commit()

    message_id = message.id
    chat_id = chat.id
    sender_id = sender.id
    db_session.expunge_all()

    # This is the path that exposes the identity-map pitfall: Chat.participants
    # loads the User row, but User.profile remains lazy="noload" (None).
    loaded_chat = await db_session.get(
        app_models.Chat,
        chat_id,
        options=[selectinload(app_models.Chat.participants)],
    )
    assert loaded_chat is not None
    preloaded_sender = next(
        participant
        for participant in loaded_chat.participants
        if participant.id == sender_id
    )
    assert preloaded_sender.profile is None

    session_cm = MagicMock()
    session_cm.__aenter__ = AsyncMock(return_value=db_session)
    session_cm.__aexit__ = AsyncMock(return_value=False)
    event = MessageSent(
        message_id=message_id,
        chat_id=chat_id,
        sender_id=sender_id,
    )

    with (
        patch("app.services.event_handlers.async_session", return_value=session_cm),
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.api.ws.connection_manager.manager.broadcast_to_chat",
            new=AsyncMock(),
        ) as broadcast,
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        await eh.handle_message_sent(event)

    broadcast.assert_awaited_once_with(
        chat_id,
        {"type": "new_message", "chat_id": str(chat_id), "message": {}},
        propagate_nats_failure=True,
        event_id=event.event_id,
    )
    create.assert_awaited_once()
    assert create.await_args.kwargs["title"] == "Regression group"
    assert create.await_args.kwargs["body"] == "Alice Sender: A group reply"
    assert preloaded_sender.profile is not None
    assert create.await_args.kwargs["body"].startswith(
        f"{preloaded_sender.profile.full_name}: "
    )


# ── 6. Reply-notification SUPERSEDE ───────────────────────────────


def _replied(*, message_id: uuid.UUID, sender_id: uuid.UUID) -> SimpleNamespace:
    """A replied-to MessageDTO stand-in.

    prepare_new_message_notifications reads ONLY ``.id`` + ``.sender_id`` off ``replied`` for the
    supersede push path (serialize_message is patched in these tests, so its other
    fields are irrelevant). The real object is a ``MessageDTO`` which carries both
    (app/schemas/dtos/chat.py).
    """
    return SimpleNamespace(id=message_id, sender_id=sender_id)


@pytest.mark.asyncio
async def test_notify_reply_supersedes_quoted_author_off_generic() -> None:
    """X replies to Y in a 3-person chat → Y is dropped from the generic
    chat.message (only Z keeps it) and Y gets a specific chat.reply entry."""
    sender = _user(uuid.uuid4(), full_name="Alice")  # X — replier
    quoted = _user(uuid.uuid4())  # Y — author of the replied-to message
    third = _user(uuid.uuid4())  # Z — unrelated participant
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="re: hi")
    replied = _replied(message_id=uuid.uuid4(), sender_id=quoted.id)

    session = _notification_session()
    svc = ChatNotificationService(session)

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(
            message, [sender, quoted, third], sender, replied=replied
        )

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    assert create.await_count == 2
    by_type = {call.kwargs["type"]: call.kwargs for call in create.await_args_list}
    assert set(by_type) == {"chat.message", "chat.reply"}

    # Generic chat.message excludes the quoted author (supersede).
    generic = by_type["chat.message"]
    assert set(generic["user_ids"]) == {third.id}
    assert quoted.id not in generic["user_ids"]

    # Specific chat.reply goes ONLY to the quoted author.
    reply = by_type["chat.reply"]
    assert reply["user_ids"] == [quoted.id]
    assert reply["title"] == "Alice"
    assert reply["body"] == "re: hi"
    assert reply["url"] == f"/messenger/{chat_id}"
    assert reply["dedupe_key"] == f"chat-reply:{message.id}"
    assert reply["push_via_outbox_only"] is True
    assert reply["topic"] == "chat.message.created"
    payload = reply["payload_data"]
    assert payload["chatId"] == str(chat_id)
    assert payload["repliedToMessageId"] == str(replied.id)
    assert payload["replyingMessageId"] == str(message.id)
    assert payload["senderId"] == str(sender.id)
    # All payload UUIDs stringified for JSON safety.
    assert all(isinstance(v, str) for v in payload.values())
    assert all(call.args and call.args[0] is session for call in create.await_args_list)


@pytest.mark.asyncio
async def test_notify_reply_in_dm_sends_only_chat_reply() -> None:
    """In a 1-on-1 DM the quoted author is the ONLY other participant, so after
    supersede the generic list is empty → exactly one chat.reply, no chat.message."""
    sender = _user(uuid.uuid4(), full_name="Alice")
    quoted = _user(uuid.uuid4())
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="re: hi")
    replied = _replied(message_id=uuid.uuid4(), sender_id=quoted.id)

    svc = ChatNotificationService(_notification_session())

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(
            message, [sender, quoted], sender, replied=replied
        )

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    create.assert_awaited_once()
    kwargs = create.await_args.kwargs
    assert kwargs["type"] == "chat.reply"
    assert kwargs["user_ids"] == [quoted.id]
    assert kwargs["dedupe_key"] == f"chat-reply:{message.id}"


@pytest.mark.asyncio
async def test_notify_self_reply_keeps_generic_no_chat_reply() -> None:
    """Replying to your OWN message is NOT a reply-to-other → no supersede, no
    chat.reply; the generic chat.message is sent unchanged."""
    sender = _user(uuid.uuid4(), full_name="Alice")
    other = _user(uuid.uuid4())
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="re: my own")
    replied = _replied(message_id=uuid.uuid4(), sender_id=sender.id)  # self-reply

    svc = ChatNotificationService(_notification_session())

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(
            message, [sender, other], sender, replied=replied
        )

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    create.assert_awaited_once()
    kwargs = create.await_args.kwargs
    assert kwargs["type"] == "chat.message"
    assert set(kwargs["user_ids"]) == {other.id}


@pytest.mark.asyncio
async def test_handle_message_sent_loads_replied_for_reply() -> None:
    """When the stored message is a reply, the outbox handler loads the
    replied-to message via repo.get_message_by_id and threads it into
    prepare_new_message_notifications as ``replied`` (which then drives the supersede)."""
    import app.services.event_handlers as eh
    from app import models as app_models
    from app.core.events import MessageSent

    message_id = uuid.uuid4()
    chat_id = uuid.uuid4()
    sender_id = uuid.uuid4()
    reply_target_id = uuid.uuid4()
    quoted_sender_id = uuid.uuid4()

    message = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        sender_id=sender_id,
        sender=None,
        content="re: hi",
        reply_to_message_id=reply_target_id,  # this message IS a reply
        deleted_at=None,
    )
    fetched_sender = SimpleNamespace(id=sender_id, profile=None)
    replied_dto = SimpleNamespace(id=reply_target_id, sender_id=quoted_sender_id)

    async def fake_get(
        model: object, _ident: object, **_kwargs: object
    ) -> object | None:
        if model is app_models.Message:
            return message
        if model is app_models.User:
            return fetched_sender
        return None

    events: list[str] = []
    frame = {"type": "new_message", "chat_id": str(chat_id), "message": {}}

    async def _prepare(**_kwargs: object) -> dict[str, object]:
        events.append("prepare")
        return frame

    async def _commit() -> None:
        events.append("commit")

    async def _broadcast(*_args: object, **_kwargs: object) -> None:
        events.append("broadcast")

    db = MagicMock()
    db.get = AsyncMock(side_effect=fake_get)
    _configure_message_handler_membership(db, sender_id)
    db.commit = AsyncMock(side_effect=_commit)

    session_cm = MagicMock()
    session_cm.__aenter__ = AsyncMock(return_value=db)
    session_cm.__aexit__ = AsyncMock(return_value=False)

    repo = MagicMock()
    repo.get_by_id = AsyncMock(
        return_value=SimpleNamespace(
            participants=[
                fetched_sender,
                SimpleNamespace(id=quoted_sender_id, profile=None),
            ],
            chat_type="dm",
            name=None,
        )
    )
    repo.get_message_by_id = AsyncMock(return_value=replied_dto)

    service = MagicMock()
    service.prepare_new_message_notifications = AsyncMock(side_effect=_prepare)

    event = MessageSent(message_id=message_id, chat_id=chat_id, sender_id=sender_id)

    with (
        patch("app.services.event_handlers.async_session", return_value=session_cm),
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
        await eh.handle_message_sent(event)

    # The handler resolved the replied-to message and passed it through.
    repo.get_message_by_id.assert_awaited_once_with(
        reply_target_id, user_id=sender_id, chat_id=chat_id
    )
    service.prepare_new_message_notifications.assert_awaited_once()
    assert (
        service.prepare_new_message_notifications.await_args.kwargs["replied"]
        is replied_dto
    )
    db.commit.assert_awaited_once_with()
    broadcast.assert_awaited_once_with(
        chat_id,
        frame,
        propagate_nats_failure=True,
        event_id=event.event_id,
    )
    assert events == ["prepare", "commit", "broadcast"]


# ── 7. Group notification re-tiering ───────────────────────────


@pytest.mark.asyncio
async def test_notify_group_message_titles_by_group_name_and_fans_out() -> None:
    """A GROUP push titles by the group name + prefixes the body with the sender,
    and fans the generic chat.message out to ALL non-sender members."""
    sender = _user(uuid.uuid4(), full_name="Alice")
    b = _user(uuid.uuid4())
    c = _user(uuid.uuid4())
    d = _user(uuid.uuid4())
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="hello")

    svc = ChatNotificationService(_notification_session())

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(
            message,
            [sender, b, c, d],
            sender,
            chat_type="group",
            chat_name="Team",
        )

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    create.assert_awaited_once()
    kwargs = create.await_args.kwargs
    assert kwargs["type"] == "chat.message"
    # Group identity: title is the group name, body is sender-prefixed.
    assert kwargs["title"] == "Team"
    assert kwargs["body"] == "Alice: hello"
    # Fans out to every non-sender member.
    assert set(kwargs["user_ids"]) == {b.id, c.id, d.id}


@pytest.mark.asyncio
async def test_notify_group_reply_supersede_carries_group_name() -> None:
    """Reply-supersede still works inside a group AND both the generic + reply
    entries carry the group's identity (title=name, sender-prefixed body)."""
    sender = _user(uuid.uuid4(), full_name="Alice")  # replier
    quoted = _user(uuid.uuid4())  # author of the replied-to message
    third = _user(uuid.uuid4())  # unrelated member
    chat_id = uuid.uuid4()
    message = _msg(chat_id=chat_id, sender_id=sender.id, content="re: hi")
    replied = _replied(message_id=uuid.uuid4(), sender_id=quoted.id)

    svc = ChatNotificationService(_notification_session())

    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        patch(
            "app.services.chat.notification_service.serialize_message",
            return_value={},
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await svc.prepare_new_message_notifications(
            message,
            [sender, quoted, third],
            sender,
            replied=replied,
            chat_type="group",
            chat_name="Team",
        )

    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    assert create.await_count == 2
    by_type = {call.kwargs["type"]: call.kwargs for call in create.await_args_list}
    assert set(by_type) == {"chat.message", "chat.reply"}

    # Supersede preserved: generic excludes the quoted author.
    assert set(by_type["chat.message"]["user_ids"]) == {third.id}
    # Both entries carry the group identity.
    for kwargs in by_type.values():
        assert kwargs["title"] == "Team"
        assert kwargs["body"] == "Alice: re: hi"
    # The reply entry still goes only to the quoted author.
    assert by_type["chat.reply"]["user_ids"] == [quoted.id]


@pytest.mark.asyncio
async def test_handle_message_sent_threads_group_identity() -> None:
    """The outbox handler threads chat_type/chat_name from the chat
    DTO into prepare_new_message_notifications so a group push is re-tiered."""
    import app.services.event_handlers as eh
    from app import models as app_models
    from app.core.events import MessageSent

    message_id = uuid.uuid4()
    chat_id = uuid.uuid4()
    sender_id = uuid.uuid4()

    message = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        sender_id=sender_id,
        sender=None,
        content="hi",
        reply_to_message_id=None,
        deleted_at=None,
    )
    fetched_sender = SimpleNamespace(id=sender_id, profile=None)

    async def fake_get(
        model: object, _ident: object, **_kwargs: object
    ) -> object | None:
        if model is app_models.Message:
            return message
        if model is app_models.User:
            return fetched_sender
        return None

    events: list[str] = []
    frame = {"type": "new_message", "chat_id": str(chat_id), "message": {}}

    async def _prepare(**_kwargs: object) -> dict[str, object]:
        events.append("prepare")
        return frame

    async def _commit() -> None:
        events.append("commit")

    async def _broadcast(*_args: object, **_kwargs: object) -> None:
        events.append("broadcast")

    db = MagicMock()
    db.get = AsyncMock(side_effect=fake_get)
    _configure_message_handler_membership(db, sender_id)
    db.commit = AsyncMock(side_effect=_commit)

    session_cm = MagicMock()
    session_cm.__aenter__ = AsyncMock(return_value=db)
    session_cm.__aexit__ = AsyncMock(return_value=False)

    repo = MagicMock()
    repo.get_by_id = AsyncMock(
        return_value=SimpleNamespace(
            participants=[fetched_sender], chat_type="group", name="Team"
        )
    )

    service = MagicMock()
    service.prepare_new_message_notifications = AsyncMock(side_effect=_prepare)

    event = MessageSent(message_id=message_id, chat_id=chat_id, sender_id=sender_id)

    with (
        patch("app.services.event_handlers.async_session", return_value=session_cm),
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
        await eh.handle_message_sent(event)

    service.prepare_new_message_notifications.assert_awaited_once()
    kwargs = service.prepare_new_message_notifications.await_args.kwargs
    assert kwargs["chat_type"] == "group"
    assert kwargs["chat_name"] == "Team"
    db.commit.assert_awaited_once_with()
    broadcast.assert_awaited_once_with(
        chat_id,
        frame,
        propagate_nats_failure=True,
        event_id=event.event_id,
    )
    assert events == ["prepare", "commit", "broadcast"]


async def _deliver(
    content: str, *, replied: object = None, **chat: str
) -> tuple[dict, dict, object, object]:
    """Send one message from Alice and return the live frame and the bell entry."""
    sender = _user(uuid.uuid4(), full_name="Alice")
    other = _user(uuid.uuid4())
    message = SimpleNamespace(
        id=uuid.uuid4(),
        chat_id=uuid.uuid4(),
        sender_id=sender.id,
        content=content,
        attachments=[],
        created_at=None,
        read_status=False,
        read_at=None,
        edited_at=None,
        deleted_at=None,
        forwarded_from_name=None,
        sender=None,
    )
    with (
        patch(
            "app.services.chat.notification_service.build_presence_map",
            new=AsyncMock(return_value={sender.id: PresenceStatus(active=True)}),
        ),
        patch(
            "app.services.chat.notification_service.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        frame = await ChatNotificationService(
            _notification_session()
        ).prepare_new_message_notifications(
            message, [sender, other], sender, replied=replied, **chat
        )
    assert frame["type"] == "new_message"
    assert frame["chat_id"] == str(message.chat_id)
    create.assert_awaited_once()
    return (
        frame["message"],
        create.await_args.kwargs,
        sender,
        other,
    )


@pytest.mark.asyncio
async def test_live_frame_carries_the_senders_presence_and_the_quote() -> None:
    quoted = SimpleNamespace(
        id=uuid.uuid4(),
        sender_id=uuid.uuid4(),
        sender=None,
        content="earlier words",
        deleted_at=None,
    )

    frame, _, _, _ = await _deliver("answer", replied=quoted)

    assert frame["sender_presence"] == {"active": True, "last_seen_at": None}
    assert frame["reply_to"]["id"] == quoted.id
    assert frame["reply_to"]["content"] == "earlier words"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "preview"),
    [
        ("", ""),
        (None, ""),
        ("x" * 100, "x" * 100),
        ("x" * 101, "x" * 100 + "..."),
    ],
    ids=["empty", "absent", "at-limit", "over-limit"],
)
async def test_direct_message_body_is_cut_after_a_hundred_characters(
    content, preview
) -> None:
    _, entry, _, _ = await _deliver(content)

    assert (entry["title"], entry["body"]) == ("Alice", preview)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "name", "expected"),
    [
        ("hi", "Cohort", ("Cohort", "Alice: hi")),
        ("", "Cohort", ("Cohort", "Alice")),
        ("hi", "", ("Group", "Alice: hi")),
    ],
    ids=["text", "attachment-only", "unnamed"],
)
async def test_group_entry_names_the_group_and_the_author(
    content, name, expected
) -> None:
    _, entry, _, _ = await _deliver(content, chat_type="group", chat_name=name)

    assert (entry["title"], entry["body"]) == expected
