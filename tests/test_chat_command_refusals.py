"""Who a chat command refuses, what it says, and what a deletion leaves behind."""

from __future__ import annotations

import re
import uuid
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException

import app.services.chat.command_service as cs_module
from app.core.events import ChatDeleted
from app.models.enums import UserRole
from app.services import ws_hub_client
from app.services.chat.command_service import (
    ChatMaintenanceService,
    ChatMessageDispatcher,
)
from tests.helpers.log_events import captured_log_events

NOT_PARTICIPANT = (403, "Вы не участник этого чата")
NO_CHAT = (404, "Чат не найден")
NO_MESSAGE = (404, "Сообщение не найдено")
NOT_A_GROUP = (400, "Это действие доступно только в групповых чатах")


def _person(role: Any = "student") -> MagicMock:
    user = MagicMock()
    user.id = uuid.uuid4()
    user.role = role
    return user


def _room(*members: Any, kind: str = "group") -> MagicMock:
    chat = MagicMock()
    chat.chat_type = kind
    chat.created_by = members[0].id if members else None
    chat.participants = [MagicMock(id=member.id) for member in members]
    return chat


def _unit_of_work() -> MagicMock:
    uow = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.flush = AsyncMock()
    uow.chats = AsyncMock()
    uow.chats.add = MagicMock()
    return uow


def _maintenance(uow: MagicMock) -> ChatMaintenanceService:
    attachments = MagicMock()
    attachments.collect_urls = AsyncMock(return_value=[])
    return ChatMaintenanceService(uow, attachments)


async def _refusal(call: Any) -> tuple[int, str]:
    with pytest.raises(HTTPException) as refused:
        await call
    return refused.value.status_code, refused.value.detail


def _operation(
    name: str, service: ChatMaintenanceService, chat_id: uuid.UUID, user: Any
) -> Any:
    message_id = uuid.uuid4()
    calls = {
        "add_reaction": lambda: service.add_reaction(
            chat_id, message_id, user, "+", "ru"
        ),
        "edit": lambda: service.edit_message(chat_id, message_id, user, "new", "ru"),
        "delete_message": lambda: service.soft_delete_message(
            chat_id, message_id, user, "ru"
        ),
        "typing": lambda: service.broadcast_typing(chat_id, user, "ru"),
        "clear": lambda: service.clear_history(chat_id, user, "ru"),
        "delete_chat": lambda: service.delete_chat(chat_id, user, "ru"),
        "rename": lambda: service.rename_chat(chat_id, user, "name", "ru"),
    }
    return calls[name]()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name",
    ["add_reaction", "edit", "delete_message", "typing", "clear", "delete_chat"],
)
async def test_an_outsider_cannot_touch_the_chat(name):
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(_person())
    uow.chats.check_participant.return_value = False

    call = _operation(name, _maintenance(uow), uuid.uuid4(), _person())

    assert await _refusal(call) == NOT_PARTICIPANT


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name",
    ["add_reaction", "edit", "delete_message", "clear", "delete_chat", "rename"],
)
async def test_a_command_on_a_missing_chat_says_so(name):
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = None
    chat_id = uuid.uuid4()

    call = _operation(name, _maintenance(uow), chat_id, _person())

    assert await _refusal(call) == NO_CHAT
    uow.chats.get_by_id.assert_awaited_once_with(chat_id)


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["add_reaction", "edit", "delete_message"])
async def test_a_command_on_a_missing_message_says_so(name):
    me = _person()
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(me)
    uow.chats.message_exists_in_chat.return_value = False
    uow.chats.edit_message.return_value = (None, 0)
    uow.chats.soft_delete_message.return_value = (None, 0)

    call = _operation(name, _maintenance(uow), uuid.uuid4(), me)

    assert await _refusal(call) == NO_MESSAGE
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "detail"),
    [
        ("clear", "Очищать историю личных чатов может только администратор"),
        ("delete_chat", "Удалять личные чаты может только администратор"),
    ],
)
async def test_a_member_is_told_that_destruction_needs_an_administrator(name, detail):
    me = _person()
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(me)

    call = _operation(name, _maintenance(uow), uuid.uuid4(), me)

    assert await _refusal(call) == (403, detail)


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["clear", "delete_chat"])
async def test_a_chat_that_vanishes_before_the_lock_is_reported(name):
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(_person())
    uow.chats.get_orm_for_update.return_value = None

    call = _operation(name, _maintenance(uow), uuid.uuid4(), _person(UserRole.ADMIN))

    assert await _refusal(call) == NO_CHAT
    uow.rollback.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "event"),
    [
        ("clear", "chat_clear_history_rollback_failed"),
        ("delete_chat", "chat_delete_rollback_failed"),
    ],
)
async def test_a_failed_rollback_is_reported_and_keeps_the_first_error(name, event):
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(_person())
    uow.chats.get_orm_for_update.side_effect = RuntimeError("primary")
    uow.rollback.side_effect = RuntimeError("secondary")
    call = _operation(name, _maintenance(uow), uuid.uuid4(), _person(UserRole.ADMIN))

    with captured_log_events(cs_module) as events:
        with pytest.raises(RuntimeError, match=r"^primary$"):
            await call

    assert [(item["event"], item["log_level"]) for item in events] == [
        (event, "warning")
    ]


def _message() -> MagicMock:
    message = MagicMock()
    message.id = uuid.uuid4()
    message.attachments = []
    return message


@pytest.mark.asyncio
@pytest.mark.parametrize("administrator_is_member", [True, False])
async def test_deleting_a_chat_reads_as_a_member_and_tells_every_member(
    monkeypatch, administrator_is_member
):
    admin = _person(UserRole.ADMIN)
    others = [uuid.uuid4(), uuid.uuid4()]
    roster = [others[0], admin.id] if administrator_is_member else others
    chat_id = uuid.uuid4()
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(admin)
    uow.chats.lock_participant_ids_for_maintenance.return_value = roster
    pages = [[_message(), _message()], [_message()]]
    uow.chats.get_messages.side_effect = [
        (pages[0], True, "cursor-1"),
        (pages[1], False, None),
    ]
    service = _maintenance(uow)
    monkeypatch.setattr(
        service, "_page_attachment_urls", lambda page: ["u"] * len(page)
    )
    monkeypatch.setattr(service, "_stage_attachment_cleanup_events", MagicMock())
    participants_cache, presence_cache, hub = AsyncMock(), AsyncMock(), AsyncMock()
    monkeypatch.setattr(
        cs_module, "invalidate_chat_participants_cache", participants_cache
    )
    monkeypatch.setattr(cs_module, "invalidate_presence_audience_cache", presence_cache)
    monkeypatch.setattr(ws_hub_client, "invalidate_ws_hub_cache", hub)

    result = await service.delete_chat(chat_id, admin, "en")

    reader = admin.id if administrator_is_member else roster[0]
    assert {
        call.kwargs["user_id"] for call in uow.chats.get_messages.await_args_list
    } == {reader}
    assert (result.deleted_messages, result.deleted_attachments) == (3, 3)
    stored = [call.args[0] for call in uow.chats.add.call_args_list]
    assert [
        (event.event_type, event.aggregate_type, event.aggregate_id, event.payload)
        for event in stored
    ] == [
        (
            ChatDeleted.EVENT_TYPE,
            "Chat",
            str(chat_id),
            {"chat_id": str(chat_id), "participant_id": str(member)},
        )
        for member in roster
    ]
    participants_cache.assert_awaited_once_with(chat_id)
    assert [call.args for call in hub.await_args_list] == [
        (str(member), str(chat_id)) for member in roster
    ]


@pytest.mark.asyncio
async def test_a_removed_reaction_is_announced_with_its_chat(monkeypatch):
    me = _person()
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(me)
    uow.chats.message_exists_in_chat.return_value = True
    uow.chats.remove_reaction.return_value = 1
    ws = MagicMock()
    ws.broadcast_to_chat = AsyncMock()
    monkeypatch.setattr(cs_module, "ws_manager", ws)
    chat_id = uuid.uuid4()

    await _maintenance(uow).remove_reaction(chat_id, uuid.uuid4(), me, "+", "en")

    assert ws.broadcast_to_chat.await_args.args[1]["chat_id"] == str(chat_id)


def _group(uow: MagicMock, *members: uuid.UUID, kind: str = "group") -> None:
    uow.chats.lock_membership_snapshot.return_value = MagicMock(
        participant_ids=list(members), chat_type=kind, created_by=members[0]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["add", "remove"])
@pytest.mark.parametrize(
    ("case", "expected"),
    [("missing", NO_CHAT), ("outsider", NOT_PARTICIPANT), ("direct", NOT_A_GROUP)],
)
async def test_membership_changes_need_a_member_of_an_existing_group(
    name, case, expected
):
    me = _person()
    uow = _unit_of_work()
    if case == "missing":
        uow.chats.lock_membership_snapshot.return_value = None
    else:
        member = uuid.uuid4() if case == "outsider" else me.id
        _group(uow, member, kind="dm" if case == "direct" else "group")
    service = _maintenance(uow)
    method = service.add_participant if name == "add" else service.remove_participant

    call = method(uuid.uuid4(), me, uuid.uuid4(), "ru")

    assert await _refusal(call) == expected


@pytest.mark.asyncio
async def test_an_unknown_person_cannot_be_added():
    me = _person()
    uow = _unit_of_work()
    _group(uow, me.id)
    uow.chats.get_user.return_value = None

    call = _maintenance(uow).add_participant(uuid.uuid4(), me, uuid.uuid4(), "ru")

    assert await _refusal(call) == (404, "Пользователь не найден")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "kind", "title", "expected"),
    [
        ("rename", "dm", "name", NOT_A_GROUP),
        ("rename", "group", "  ", (400, "Требуется название группы")),
    ],
)
async def test_renaming_needs_a_group_and_a_name(name, kind, title, expected):
    me = _person()
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(me, kind=kind)

    call = _maintenance(uow).rename_chat(uuid.uuid4(), me, title, "ru")

    assert await _refusal(call) == expected


def _dispatcher(uow: MagicMock) -> ChatMessageDispatcher:
    return ChatMessageDispatcher(uow, MagicMock(), MagicMock())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "filename", "expected"),
    [
        ("   ", None, (400, "Сообщение должно содержать текст или вложения")),
        ("too long", None, (400, "Сообщение слишком длинное")),
        ("text", "x" * 300, (422, "Имя файла вложения длиннее 255 символов")),
    ],
)
async def test_an_unusable_message_is_refused(monkeypatch, content, filename, expected):
    monkeypatch.setattr(cs_module.settings, "chat_max_message_length", 5)
    me = _person()
    uow = _unit_of_work()
    uow.chats.get_by_id.return_value = _room(me, kind="dm")
    files = [MagicMock(filename=filename, size=1)] if filename else []

    call = _dispatcher(uow).send_message(uuid.uuid4(), me, content, files, "ru")

    assert await _refusal(call) == expected


@pytest.mark.parametrize(("secret", "length"), [("", 32), ("key-for-tests", 128)])
def test_idempotency_keys_are_stable_and_tell_requests_apart(
    monkeypatch, secret, length
):
    monkeypatch.setattr(cs_module.settings, "idempotency_hmac_secret", secret)
    chat_id, user_id = uuid.UUID(int=1), uuid.UUID(int=2)

    first = cs_module._make_idempotency_key(chat_id, user_id, "client-key")
    again = cs_module._make_idempotency_key(chat_id, user_id, "client-key")
    other = cs_module._make_idempotency_key(chat_id, user_id, "another-key")

    assert first == again
    assert first != other
    assert re.fullmatch(f"idm:msg:[0-9a-f]{{{length}}}", first)
