"""Send limits, maintenance refusals and cleanup ownership of chat commands."""

from __future__ import annotations

import asyncio
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException

import app.services.chat.command_service as cs_module
from app.models.chat import Attachment, Chat, Message
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.command_service import (
    ChatMaintenanceService,
    ChatMessageDispatcher,
)
from tests.test_chat_command_failure_paths import (
    _mock_attachment_service,
    _mock_chat,
    _mock_uow,
    _mock_user,
    _patch_cache,
)


def _dispatcher_for_member():
    uow = _mock_uow()
    user = _mock_user()
    chat = _mock_chat(user.id)
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.check_participant = AsyncMock(return_value=True)
    dispatcher = ChatMessageDispatcher(uow, _mock_attachment_service(), MagicMock())
    return dispatcher, user, chat


@pytest.mark.parametrize(
    ("sizes", "max_bytes", "content", "detail"),
    [
        pytest.param(
            (80, 80),
            100,
            "files",
            "Total size of attachments exceeds the allowed limit",
            id="count-at-the-limit",
        ),
        pytest.param(
            (None, None), 1, "too long", "The message is too long", id="unknown-sizes"
        ),
    ],
)
async def test_send_message_limits_are_inclusive(
    monkeypatch, sizes, max_bytes, content, detail
):
    monkeypatch.setattr(cs_module.settings, "chat_attachment_max_files", 2)
    monkeypatch.setattr(
        cs_module.settings, "chat_attachment_max_total_bytes", max_bytes
    )
    monkeypatch.setattr(cs_module.settings, "chat_max_message_length", 5)
    dispatcher, user, chat = _dispatcher_for_member()
    files = [MagicMock(size=size, filename="file.pdf") for size in sizes]

    with pytest.raises(HTTPException) as refused:
        await dispatcher.send_message(chat.id, user, content, files, "en")

    assert refused.value.detail == detail


async def test_history_pages_without_rows_but_more_to_read_are_an_error():
    uow = _mock_uow()
    uow.chats.get_messages = AsyncMock(return_value=([], True, None))
    service = ChatMaintenanceService(uow, _mock_attachment_service())

    with pytest.raises(
        RuntimeError, match=r"^chat maintenance page returned no cursor rows$"
    ):
        async for _page in service._message_pages(uuid.uuid4(), uuid.uuid4()):
            pass


async def test_removal_by_a_non_owner_is_refused_in_the_request_locale():
    from app.repositories.chat_repository import LockedChatMembership

    uow = _mock_uow()
    owner, member = _mock_user(), _mock_user()
    uow.chats.lock_membership_snapshot = AsyncMock(
        return_value=LockedChatMembership(
            chat_type="group",
            created_by=owner.id,
            participant_ids=(owner.id, member.id),
        )
    )
    service = ChatMaintenanceService(uow, _mock_attachment_service())

    with pytest.raises(HTTPException) as refused:
        await service.remove_participant(uuid.uuid4(), member, owner.id, "ru")

    assert refused.value.status_code == 403
    assert refused.value.detail == (
        "Удалять других участников может только владелец группы"
    )


async def test_failed_send_keeps_files_that_a_stored_attachment_references(
    db_session, user_factory
):
    user = await user_factory()
    chat = Chat(chat_type="dm")
    db_session.add(chat)
    await db_session.flush()
    message = Message(chat_id=chat.id, sender_id=user.id, content="stored")
    db_session.add(message)
    await db_session.flush()
    kept = "https://files.example.com/kept.bin"
    orphan = "https://files.example.com/orphan.bin"
    db_session.add(
        Attachment(
            message_id=message.id,
            url=kept,
            file_type="file",
            filename="kept.bin",
            size=1,
        )
    )
    await db_session.flush()
    attachment_service = _mock_attachment_service()
    dispatcher = ChatMessageDispatcher(
        uow_from_session(db_session), attachment_service, MagicMock()
    )

    await dispatcher._cleanup_unreferenced_uploaded_files([kept, orphan])

    attachment_service.cleanup_files.assert_awaited_once_with([orphan])


async def test_lease_release_is_not_started_once_the_cleanup_budget_is_spent(
    monkeypatch,
):
    cache = await _patch_cache(monkeypatch)
    loop = asyncio.get_running_loop()
    clock = [loop.time()]
    monkeypatch.setattr(loop, "time", lambda: clock[0])
    pipeline = MagicMock(wraps=cache.pipeline)
    monkeypatch.setattr(cache, "pipeline", pipeline)
    dispatcher, user, chat = _dispatcher_for_member()
    second_upload_started = asyncio.Event()

    async def process_upload(upload, _chat_id, *, locale):
        if upload.filename == "first.bin":
            return {"url": "/static/chat_uploads/first.bin"}
        second_upload_started.set()
        await asyncio.Future()

    async def use_up_the_budget(_urls):
        clock[0] += cs_module._CANCELLED_UPLOAD_CLEANUP_TIMEOUT_SECONDS

    dispatcher.attachment_service.process_upload = process_upload
    dispatcher.attachment_service.cleanup_files = use_up_the_budget
    files = [MagicMock(size=1, filename=name) for name in ("first.bin", "second.bin")]
    send_task = asyncio.create_task(
        dispatcher.send_message(
            chat.id, user, "files", files, "en", idempotency_key="spent-budget"
        )
    )
    try:
        await second_upload_started.wait()
        send_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await send_task

        pipeline.assert_not_called()
        assert len(await cache.keys("idm:msg:*")) == 1
    finally:
        await cache.aclose()
