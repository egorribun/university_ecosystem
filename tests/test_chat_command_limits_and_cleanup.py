"""Send limits, maintenance refusals and cleanup ownership of chat commands."""

from __future__ import annotations

import asyncio
import json
import re
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from redis.exceptions import ConnectionError as RedisConnectionError

import app.services.chat.command_service as cs_module
from app.models.chat import Attachment, Chat, Message
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.command_service import (
    ChatMaintenanceService,
    ChatMessageDispatcher,
)
from tests.helpers.log_events import captured_log_events
from tests.test_chat_command_failure_paths import (
    _attachment_reference_result,
    _capture_create_message,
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


NOT_PARTICIPANT_RU = "Вы не участник этого чата"


@pytest.mark.parametrize(
    ("sizes", "content", "detail"),
    [
        pytest.param(
            (50, 50), "too long", "Сообщение слишком длинное", id="total-at-the-limit"
        ),
        pytest.param(
            (50, 51),
            "files",
            "Суммарный размер вложений превышает допустимый предел",
            id="total-over-the-limit",
        ),
        pytest.param(
            (1, 1, 1),
            "files",
            "Слишком много вложений в сообщении",
            id="too-many-files",
        ),
    ],
)
async def test_send_message_refusals_use_the_request_locale(
    monkeypatch, sizes, content, detail
):
    monkeypatch.setattr(cs_module.settings, "chat_attachment_max_files", 2)
    monkeypatch.setattr(cs_module.settings, "chat_attachment_max_total_bytes", 100)
    monkeypatch.setattr(cs_module.settings, "chat_max_message_length", 5)
    dispatcher, user, chat = _dispatcher_for_member()
    files = [MagicMock(size=size, filename="file.pdf") for size in sizes]

    with pytest.raises(HTTPException) as refused:
        await dispatcher.send_message(chat.id, user, content, files, "ru")

    assert refused.value.detail == detail


@pytest.mark.parametrize("action", ["send", "mark_read", "remove_reaction", "rename"])
async def test_an_outsider_is_refused_in_the_request_locale(action):
    uow = _mock_uow()
    user = _mock_user()
    chat = _mock_chat(uuid.uuid4(), chat_type="group")
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.check_participant = AsyncMock(return_value=False)
    dispatcher = ChatMessageDispatcher(uow, _mock_attachment_service(), MagicMock())
    service = ChatMaintenanceService(uow, _mock_attachment_service())
    calls = {
        "send": lambda: dispatcher.send_message(chat.id, user, "text", [], "ru"),
        "mark_read": lambda: service.mark_read(chat.id, user, "ru"),
        "remove_reaction": lambda: service.remove_reaction(
            chat.id, uuid.uuid4(), user, "+", "ru"
        ),
        "rename": lambda: service.rename_chat(chat.id, user, "name", "ru"),
    }

    with pytest.raises(HTTPException) as refused:
        await calls[action]()

    assert refused.value.status_code == 403
    assert refused.value.detail == NOT_PARTICIPANT_RU


@pytest.mark.parametrize("action", ["mark_read", "remove_reaction"])
async def test_a_missing_chat_is_named_in_the_request_locale(action):
    uow = _mock_uow()
    uow.chats.get_by_id = AsyncMock(return_value=None)
    service = ChatMaintenanceService(uow, _mock_attachment_service())
    calls = {
        "mark_read": lambda: service.mark_read(uuid.uuid4(), _mock_user(), "ru"),
        "remove_reaction": lambda: service.remove_reaction(
            uuid.uuid4(), uuid.uuid4(), _mock_user(), "+", "ru"
        ),
    }

    with pytest.raises(HTTPException) as refused:
        await calls[action]()

    assert refused.value.status_code == 404
    assert refused.value.detail == "Чат не найден"


@pytest.mark.parametrize(("affected", "frames"), [(0, 0), (1, 1)])
async def test_a_read_receipt_is_announced_from_the_first_newly_read_message(
    monkeypatch, affected, frames
):
    uow = _mock_uow()
    user = _mock_user()
    chat = _mock_chat(user.id)
    uow.chats.get_by_id = AsyncMock(return_value=chat)
    uow.chats.mark_messages_read = AsyncMock(
        return_value=(datetime(2030, 1, 1, tzinfo=UTC), affected)
    )
    uow.chats.mark_chat_notifications_read = AsyncMock()
    broadcast = AsyncMock()
    monkeypatch.setattr(cs_module.ws_manager, "broadcast_to_chat", broadcast)

    await ChatMaintenanceService(uow, _mock_attachment_service()).mark_read(
        chat.id, user, "en"
    )

    assert broadcast.await_count == frames


async def test_an_upload_still_running_after_its_deadline_is_refused(monkeypatch):
    dispatcher, user, chat = _dispatcher_for_member()
    uploading = asyncio.Event()

    async def hang(*_args, **_kwargs):
        uploading.set()
        await asyncio.Event().wait()

    dispatcher.attachment_service.process_upload = hang
    files = [MagicMock(size=1, filename="file.pdf")]
    send = asyncio.create_task(
        dispatcher.send_message(chat.id, user, "file", files, "ru")
    )
    await uploading.wait()

    # Move the loop clock past the upload deadline instead of waiting for it.
    loop = asyncio.get_running_loop()
    clock = loop.time
    monkeypatch.setattr(loop, "time", lambda: clock() + 31)
    finished, _ = await asyncio.wait({send}, timeout=5)
    if not finished:
        send.cancel()

    assert finished == {send}
    with pytest.raises(HTTPException) as refused:
        await send
    assert refused.value.detail == "Время загрузки файла истекло"


async def test_a_cancelled_send_does_not_wait_for_a_stuck_cleanup(monkeypatch):
    monkeypatch.setattr(cs_module, "_CANCELLED_UPLOAD_CLEANUP_TIMEOUT_SECONDS", 0.01)
    dispatcher, user, chat = _dispatcher_for_member()
    uploading = asyncio.Event()
    release = asyncio.Event()

    async def upload_one(upload, *_args, **_kwargs):
        if upload.filename == "done.pdf":
            return {"url": "/stored/done.pdf"}
        uploading.set()
        await asyncio.Event().wait()

    async def stuck_cleanup(_urls):
        await release.wait()

    dispatcher.attachment_service.process_upload = upload_one
    dispatcher.attachment_service.cleanup_files = stuck_cleanup
    files = [MagicMock(size=1, filename=name) for name in ("done.pdf", "pending.pdf")]
    send = asyncio.create_task(
        dispatcher.send_message(chat.id, user, "files", files, "en")
    )
    await uploading.wait()

    with captured_log_events(cs_module) as events:
        send.cancel()
        finished, _ = await asyncio.wait({send}, timeout=5)
    release.set()

    assert finished == {send}
    assert send.cancelled()
    assert {
        "event": "chat_message_attachment_cleanup_failed",
        "log_level": "warning",
    } in events


@pytest.mark.parametrize(
    ("memberships", "found", "detail"),
    [
        pytest.param([False], True, NOT_PARTICIPANT_RU, id="destination"),
        pytest.param([True, False], True, NOT_PARTICIPANT_RU, id="source"),
        pytest.param([True, True], False, "Сообщение не найдено", id="message"),
    ],
)
async def test_forwarding_refusals_use_the_request_locale(memberships, found, detail):
    uow = _mock_uow()
    user = _mock_user()
    destination = _mock_chat(user.id)
    source_chat_id, message_id = uuid.uuid4(), uuid.uuid4()
    uow.chats.get_by_id = AsyncMock(return_value=destination)
    uow.chats.check_participant = AsyncMock(side_effect=memberships)
    uow.chats.message_exists_in_chat = AsyncMock(return_value=found)
    dispatcher = ChatMessageDispatcher(uow, _mock_attachment_service(), MagicMock())

    with pytest.raises(HTTPException) as refused:
        await dispatcher.forward_messages(
            destination.id, user, source_chat_id, [message_id], "ru"
        )

    assert refused.value.detail == detail
    if not found:
        uow.chats.message_exists_in_chat.assert_awaited_once_with(
            message_id, source_chat_id, user_id=user.id
        )


async def test_a_full_group_refuses_a_new_member_in_the_request_locale(monkeypatch):
    monkeypatch.setattr(cs_module.settings, "chat_group_max_members", 1)
    uow = _mock_uow()
    user = _mock_user()
    uow.chats.lock_membership_snapshot = AsyncMock(
        return_value=MagicMock(participant_ids=[user.id], chat_type="group")
    )

    with pytest.raises(HTTPException) as refused:
        await ChatMaintenanceService(uow, _mock_attachment_service()).add_participant(
            uuid.uuid4(), user, uuid.uuid4(), "ru"
        )

    assert refused.value.detail == "Участников в группе не может быть более 1"


async def test_adding_a_member_refreshes_the_audience_of_old_and_new_members(
    monkeypatch,
):
    uow = _mock_uow()
    user = _mock_user()
    newcomer = uuid.uuid4()
    uow.chats.lock_membership_snapshot = AsyncMock(
        return_value=MagicMock(participant_ids=[user.id], chat_type="group")
    )
    uow.chats.get_user_not_erased = AsyncMock(return_value=MagicMock())
    uow.chats.add_participant = AsyncMock(return_value=True)
    uow.chats.seed_read_receipt = AsyncMock()
    audience = AsyncMock()
    monkeypatch.setattr(cs_module, "invalidate_chat_participants_cache", AsyncMock())
    monkeypatch.setattr(cs_module, "invalidate_presence_audience_cache", audience)

    await ChatMaintenanceService(uow, _mock_attachment_service()).add_participant(
        uuid.uuid4(), user, newcomer, "en"
    )

    assert set(audience.await_args.args) == {newcomer, user.id}


def test_the_idempotency_cache_key_keeps_its_published_shape():
    key = cs_module._make_idempotency_key(uuid.uuid4(), uuid.uuid4(), "client-key")

    assert re.fullmatch("idm:msg:[0-9a-f]{32}", key)


@pytest.mark.parametrize(
    ("broken", "stop", "event"),
    [
        pytest.param(
            "set",
            "upload",
            "chat_message_idempotency_cache_unavailable",
            id="reservation",
        ),
        pytest.param(
            "pipeline",
            "upload",
            "chat_message_idempotency_cleanup_failed",
            id="release-after-a-refused-upload",
        ),
        pytest.param(
            "pipeline",
            "write",
            "chat_message_idempotency_cache_unavailable",
            id="renewal",
        ),
        pytest.param(
            "pipeline",
            "cancel",
            "chat_message_idempotency_cleanup_failed",
            id="release-after-a-cancelled-send",
        ),
    ],
)
async def test_a_send_survives_an_unreachable_cache(monkeypatch, broken, stop, event):
    cache = await _patch_cache(monkeypatch)
    unreachable = RedisConnectionError("cache is down")
    failing = AsyncMock if broken == "set" else MagicMock
    monkeypatch.setattr(cache, broken, failing(side_effect=unreachable))
    dispatcher, user, chat = _dispatcher_for_member()
    uploading = asyncio.Event()
    refusal = HTTPException(status_code=415, detail="refused")

    async def process_upload(*_args, **_kwargs):
        if stop == "upload":
            raise refusal
        if stop == "cancel":
            uploading.set()
            await asyncio.Event().wait()
        return {"url": "/static/chat_uploads/file.pdf", "file_type": "file"}

    dispatcher.attachment_service.process_upload = process_upload
    dispatcher.repository.create_message = AsyncMock(
        side_effect=LookupError("write stopped")
    )
    dispatcher.session.execute = AsyncMock(return_value=MagicMock())
    expected = {
        "upload": HTTPException,
        "write": LookupError,
        "cancel": asyncio.CancelledError,
    }[stop]

    with captured_log_events(cs_module) as events:
        send = asyncio.create_task(
            dispatcher.send_message(
                chat.id,
                user,
                "file",
                [MagicMock(size=1, filename="file.pdf")],
                "en",
                idempotency_key="cache-down",
            )
        )
        if stop == "cancel":
            await uploading.wait()
            send.cancel()
        with pytest.raises(expected):
            await send

    assert {"event": event, "log_level": "warning"} in events
    await cache.aclose()


@pytest.mark.parametrize(
    ("answer", "event"),
    [
        pytest.param(
            "error",
            "chat_message_idempotency_reservation_ack_failed",
            id="lost-acknowledgement",
        ),
        pytest.param(
            "never", "chat_message_idempotency_cleanup_failed", id="no-answer-in-time"
        ),
        pytest.param(
            "release-stuck",
            "chat_message_idempotency_cleanup_failed",
            id="release-never-ends",
        ),
    ],
)
async def test_a_send_cancelled_during_its_reservation_stays_cancelled(
    monkeypatch, answer, event
):
    # Only the unanswered cases are meant to run out of the cleanup budget.
    budget = 30 if answer == "error" else 0.01
    monkeypatch.setattr(cs_module, "_CANCELLED_UPLOAD_CLEANUP_TIMEOUT_SECONDS", budget)
    cache = await _patch_cache(monkeypatch)
    reserving = asyncio.Event()
    respond = asyncio.Event()

    async def slow_set(*_args, **_kwargs):
        reserving.set()
        await respond.wait()
        if answer == "release-stuck":
            return True
        raise RuntimeError("acknowledgement lost")

    async def stuck_release(*_args):
        await asyncio.Event().wait()

    if answer == "release-stuck":
        pipeline = MagicMock()
        pipeline.return_value.__aenter__ = stuck_release
        monkeypatch.setattr(cache, "pipeline", pipeline)

    monkeypatch.setattr(cache, "set", slow_set)
    dispatcher, user, chat = _dispatcher_for_member()

    with captured_log_events(cs_module) as events:
        send = asyncio.create_task(
            dispatcher.send_message(
                chat.id, user, "text", [], "en", idempotency_key="slow-reservation"
            )
        )
        await reserving.wait()
        send.cancel()
        if answer != "never":
            asyncio.get_running_loop().call_soon(respond.set)
        finished, _ = await asyncio.wait({send}, timeout=5)
        if not finished:
            respond.set()
        assert finished == {send}
        with pytest.raises(asyncio.CancelledError):
            await send

    assert {"event": event, "log_level": "warning"} in events
    await cache.aclose()


@pytest.mark.parametrize("broken", ["lookup", "stale-entry-removal"])
async def test_a_send_goes_on_without_a_cache_it_cannot_reach(monkeypatch, broken):
    cache = await _patch_cache(monkeypatch)
    dispatcher, user, chat = _dispatcher_for_member()
    unreachable = RedisConnectionError("cache is down")
    if broken == "lookup":
        monkeypatch.setattr(cache, "get", AsyncMock(side_effect=unreachable))
    else:
        key = cs_module._make_idempotency_key(chat.id, user.id, "cache-down")
        entry = {"receipt_version": 1, "message_id": str(uuid.uuid4())}
        await cache.set(key, json.dumps(entry))
        monkeypatch.setattr(cache, "pipeline", MagicMock(side_effect=unreachable))
    dispatcher.repository.create_message = AsyncMock(
        side_effect=LookupError("write reached")
    )

    with captured_log_events(cs_module) as events, pytest.raises(LookupError):
        await dispatcher.send_message(
            chat.id, user, "text", [], "en", idempotency_key="cache-down"
        )

    assert events[0] == {
        "event": "chat_message_idempotency_cache_unavailable",
        "log_level": "warning",
    }
    await cache.aclose()


@pytest.mark.parametrize(
    ("locale", "detail"),
    [
        ("en", "Total size of attachments exceeds the allowed limit"),
        ("ru", "Суммарный размер вложений превышает допустимый предел"),
    ],
)
@pytest.mark.parametrize("initial_sizes", [(None, None), (40, 40)])
async def test_send_message_rejects_total_size_exceeded_after_upload_processing(
    monkeypatch, locale, detail, initial_sizes
):
    monkeypatch.setattr(cs_module.settings, "chat_attachment_max_files", 2)
    monkeypatch.setattr(cs_module.settings, "chat_attachment_max_total_bytes", 100)
    dispatcher, user, chat = _dispatcher_for_member()
    dispatcher.repository.create_message = AsyncMock()
    saved_urls = ["/static/chat_uploads/a.webp", "/static/chat_uploads/b.webp"]
    dispatcher.attachment_service.process_upload = AsyncMock(
        side_effect=[
            {
                "url": saved_urls[0],
                "file_type": "image",
                "filename": "a.webp",
                "size": 60,
            },
            {
                "url": saved_urls[1],
                "file_type": "image",
                "filename": "b.webp",
                "size": 60,
            },
        ]
    )
    uploads = [
        MagicMock(size=size, filename=name)
        for size, name in zip(initial_sizes, ("a.webp", "b.webp"), strict=True)
    ]

    with pytest.raises(HTTPException) as refused:
        await dispatcher.send_message(chat.id, user, "files", uploads, locale)

    assert refused.value.status_code == 400
    assert refused.value.detail == detail
    dispatcher.attachment_service.cleanup_files.assert_awaited_once()
    cleaned_urls = dispatcher.attachment_service.cleanup_files.await_args.args[0]
    assert set(cleaned_urls) == set(saved_urls)
    dispatcher.repository.create_message.assert_not_awaited()


async def test_send_message_accepts_post_upload_total_size_at_exact_limit(monkeypatch):
    monkeypatch.setattr(cs_module.settings, "chat_attachment_max_files", 2)
    monkeypatch.setattr(cs_module.settings, "chat_attachment_max_total_bytes", 100)
    monkeypatch.setattr(
        cs_module.presence_service, "is_online", AsyncMock(return_value=False)
    )
    dispatcher, user, chat = _dispatcher_for_member()
    _capture_create_message(dispatcher.uow)

    def _stamp_attachment_id(obj: object) -> None:
        if isinstance(obj, Attachment) and obj.id is None:
            obj.id = uuid.uuid4()

    dispatcher.repository.add = MagicMock(side_effect=_stamp_attachment_id)
    dispatcher.repository.update_timestamp_by_id = AsyncMock()
    dispatcher.repository.get_last_messages = AsyncMock(return_value={})
    dispatcher.attachment_service.process_upload = AsyncMock(
        side_effect=[
            {
                "url": "/static/chat_uploads/a.webp",
                "file_type": "image",
                "filename": "a.webp",
                "size": 50,
            },
            {
                "url": "/static/chat_uploads/b.webp",
                "file_type": "image",
                "filename": "b.webp",
                "size": 50,
            },
        ]
    )
    uploads = [
        MagicMock(size=40, filename="a.webp"),
        MagicMock(size=40, filename="b.webp"),
    ]

    response = await dispatcher.send_message(chat.id, user, "files", uploads, "en")

    assert response.content == "files"
    dispatcher.attachment_service.cleanup_files.assert_not_awaited()
    dispatcher.repository.create_message.assert_awaited_once()
    dispatcher.uow.commit.assert_awaited_once()


@pytest.mark.parametrize(
    ("locale", "detail"),
    [
        ("en", "Total size of attachments exceeds the allowed limit"),
        ("ru", "Суммарный размер вложений превышает допустимый предел"),
    ],
)
async def test_forward_messages_rejects_total_size_exceeded_after_copy(
    monkeypatch, locale, detail
):
    monkeypatch.setattr(cs_module.settings, "chat_attachment_max_total_bytes", 100)
    dispatcher, user, dest_chat = _dispatcher_for_member()
    dispatcher.repository.create_message = AsyncMock()
    source_chat_id, message_id = uuid.uuid4(), uuid.uuid4()
    source = SimpleNamespace(
        id=message_id,
        sender_id=user.id,
        content="photos",
        deleted_at=None,
        attachments=[
            SimpleNamespace(size=40, filename="a.webp"),
            SimpleNamespace(size=40, filename="b.webp"),
        ],
    )
    copied_urls = [
        "/static/chat_uploads/copy-a.webp",
        "/static/chat_uploads/copy-b.webp",
    ]
    dispatcher.repository.message_exists_in_chat = AsyncMock(return_value=True)
    dispatcher.repository.get_last_messages = AsyncMock(
        return_value={message_id: source}
    )
    dispatcher.repository.get_user_display_names = AsyncMock(
        return_value={user.id: "Sender"}
    )
    dispatcher.session.execute = AsyncMock(
        return_value=_attachment_reference_result([])
    )
    dispatcher.attachment_service.copy_for_forward = AsyncMock(
        side_effect=[
            {
                "url": copied_urls[0],
                "file_type": "image",
                "filename": "a.webp",
                "size": 60,
            },
            {
                "url": copied_urls[1],
                "file_type": "image",
                "filename": "b.webp",
                "size": 60,
            },
        ]
    )

    with pytest.raises(HTTPException) as refused:
        await dispatcher.forward_messages(
            dest_chat.id, user, source_chat_id, [message_id], locale
        )

    assert refused.value.status_code == 400
    assert refused.value.detail == detail
    dispatcher.uow.rollback.assert_awaited_once()
    dispatcher.attachment_service.cleanup_files.assert_awaited_once_with(copied_urls)
    dispatcher.repository.create_message.assert_not_awaited()
