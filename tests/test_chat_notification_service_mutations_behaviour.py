"""Behavioural unit tests for ChatNotificationService event IDs and translations."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.services.chat.notification_service import ChatNotificationService

_MODULE = "app.services.chat.notification_service"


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


def _replied(*, message_id: uuid.UUID, sender_id: uuid.UUID) -> SimpleNamespace:
    return SimpleNamespace(id=message_id, sender_id=sender_id)


def _notification_session() -> MagicMock:
    session = MagicMock()
    session.get_bind.return_value.dialect.name = "sqlite"
    session.execute = AsyncMock(return_value=MagicMock())
    session.execute.return_value.all.return_value = []
    return session


async def _notify(
    *,
    sender: Any,
    participants: list[Any],
    content: str,
    replied: Any = None,
    chat_type: str | None = None,
    chat_name: str | None = None,
    event_id: str | None = None,
) -> tuple[MagicMock, AsyncMock, AsyncMock]:
    message = _msg(chat_id=uuid.uuid4(), sender_id=sender.id, content=content)
    session = _notification_session()
    service = ChatNotificationService(session)

    with (
        patch(f"{_MODULE}.build_presence_map", new=AsyncMock(return_value={})),
        patch(
            f"{_MODULE}.serialize_message",
            return_value={"id": str(message.id), "content": content},
        ),
        patch(f"{_MODULE}.ws_manager.broadcast_to_chat", new=AsyncMock()) as broadcast,
        patch(
            f"{_MODULE}.create_notifications_for_users",
            new=AsyncMock(),
        ) as create,
    ):
        await service.notify_new_message(
            message,
            participants,
            sender,
            replied=replied,
            chat_type=chat_type,
            chat_name=chat_name,
            event_id=event_id,
        )

    return session, broadcast, create


@pytest.mark.asyncio
async def test_notify_new_message_forwards_event_id_to_broadcast() -> None:
    sender = _user(uuid.uuid4(), full_name="Alice")
    other = _user(uuid.uuid4())

    session, broadcast, _ = await _notify(
        sender=sender,
        participants=[sender, other],
        content="hello",
        event_id="event-42",
    )

    broadcast.assert_awaited_once()
    assert broadcast.await_args.kwargs == {
        "propagate_nats_failure": False,
        "db_session": session,
        "event_id": "event-42",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("chat_type", "chat_name", "expected_title", "expected_body"),
    [
        (None, None, "Alice", "hello"),
        ("dm", None, "Alice", "hello"),
        ("group", "Team", "Team", "Alice: hello"),
    ],
    ids=["default-dm", "explicit-dm", "named-group"],
)
async def test_notify_new_message_omits_translations_when_names_are_stored(
    chat_type: str | None,
    chat_name: str | None,
    expected_title: str,
    expected_body: str,
) -> None:
    sender = _user(uuid.uuid4(), full_name="Alice")
    other = _user(uuid.uuid4())

    _, _, create = await _notify(
        sender=sender,
        participants=[sender, other],
        content="hello",
        chat_type=chat_type,
        chat_name=chat_name,
    )

    create.assert_awaited_once()
    kwargs = create.await_args.kwargs
    assert kwargs["title"] == expected_title
    assert kwargs["body"] == expected_body
    assert "title_translations" not in kwargs
    assert "body_translations" not in kwargs


@pytest.mark.asyncio
@pytest.mark.parametrize("full_name", [None, ""], ids=["no-profile", "empty-name"])
async def test_notify_new_message_localizes_missing_sender_name_in_dm(
    full_name: str | None,
) -> None:
    sender = _user(uuid.uuid4(), full_name=full_name)
    other = _user(uuid.uuid4())

    _, _, create = await _notify(
        sender=sender,
        participants=[sender, other],
        content="hello",
        chat_type="dm",
    )

    create.assert_awaited_once()
    kwargs = create.await_args.kwargs
    assert kwargs["title"] == "User"
    assert kwargs["body"] == "hello"
    assert kwargs["title_translations"] == {"en": "User", "ru": "Пользователь"}
    assert kwargs["body_translations"] == {"en": "hello", "ru": "hello"}


@pytest.mark.asyncio
@pytest.mark.parametrize("chat_name", [None, ""], ids=["none-name", "empty-name"])
async def test_notify_new_message_localizes_missing_group_name_with_named_sender(
    chat_name: str | None,
) -> None:
    sender = _user(uuid.uuid4(), full_name="Alice")
    other = _user(uuid.uuid4())

    _, _, create = await _notify(
        sender=sender,
        participants=[sender, other],
        content="hello",
        chat_type="group",
        chat_name=chat_name,
    )

    create.assert_awaited_once()
    kwargs = create.await_args.kwargs
    assert kwargs["title"] == "Group"
    assert kwargs["body"] == "Alice: hello"
    assert kwargs["title_translations"] == {"en": "Group", "ru": "Групповой чат"}
    assert kwargs["body_translations"] == {"en": "Alice: hello", "ru": "Alice: hello"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    (
        "chat_name",
        "content",
        "expected_title",
        "expected_body",
        "expected_titles",
        "expected_bodies",
    ),
    [
        (
            "Team",
            "hello",
            "Team",
            "User: hello",
            {"en": "Team", "ru": "Team"},
            {"en": "User: hello", "ru": "Пользователь: hello"},
        ),
        (
            "Team",
            "",
            "Team",
            "User",
            {"en": "Team", "ru": "Team"},
            {"en": "User", "ru": "Пользователь"},
        ),
        (
            None,
            "hello",
            "Group",
            "User: hello",
            {"en": "Group", "ru": "Групповой чат"},
            {"en": "User: hello", "ru": "Пользователь: hello"},
        ),
        (
            None,
            "",
            "Group",
            "User",
            {"en": "Group", "ru": "Групповой чат"},
            {"en": "User", "ru": "Пользователь"},
        ),
    ],
    ids=[
        "named-group-text",
        "named-group-attachment-only",
        "unnamed-group-text",
        "unnamed-group-attachment-only",
    ],
)
async def test_notify_new_message_localizes_group_with_missing_sender(
    chat_name: str | None,
    content: str,
    expected_title: str,
    expected_body: str,
    expected_titles: dict[str, str],
    expected_bodies: dict[str, str],
) -> None:
    sender = _user(uuid.uuid4(), full_name=None)
    other = _user(uuid.uuid4())

    _, _, create = await _notify(
        sender=sender,
        participants=[sender, other],
        content=content,
        chat_type="group",
        chat_name=chat_name,
    )

    create.assert_awaited_once()
    kwargs = create.await_args.kwargs
    assert kwargs["title"] == expected_title
    assert kwargs["body"] == expected_body
    assert kwargs["title_translations"] == expected_titles
    assert kwargs["body_translations"] == expected_bodies


@pytest.mark.asyncio
async def test_notify_reply_and_generic_receive_translations_when_missing() -> None:
    sender = _user(uuid.uuid4(), full_name=None)
    quoted = _user(uuid.uuid4())
    third = _user(uuid.uuid4())
    replied = _replied(message_id=uuid.uuid4(), sender_id=quoted.id)

    _, _, create = await _notify(
        sender=sender,
        participants=[sender, quoted, third],
        content="re: hi",
        replied=replied,
        chat_type="group",
        chat_name=None,
    )

    assert create.await_count == 2
    by_type = {call.kwargs["type"]: call.kwargs for call in create.await_args_list}
    assert set(by_type) == {"chat.message", "chat.reply"}
    for kwargs in by_type.values():
        assert kwargs["title"] == "Group"
        assert kwargs["body"] == "User: re: hi"
        assert kwargs["title_translations"] == {"en": "Group", "ru": "Групповой чат"}
        assert kwargs["body_translations"] == {
            "en": "User: re: hi",
            "ru": "Пользователь: re: hi",
        }


@pytest.mark.asyncio
async def test_notify_reply_and_generic_omit_translations_when_stored() -> None:
    sender = _user(uuid.uuid4(), full_name="Alice")
    quoted = _user(uuid.uuid4())
    third = _user(uuid.uuid4())
    replied = _replied(message_id=uuid.uuid4(), sender_id=quoted.id)

    _, _, create = await _notify(
        sender=sender,
        participants=[sender, quoted, third],
        content="re: hi",
        replied=replied,
        chat_type="group",
        chat_name="Team",
    )

    assert create.await_count == 2
    by_type = {call.kwargs["type"]: call.kwargs for call in create.await_args_list}
    assert set(by_type) == {"chat.message", "chat.reply"}
    for kwargs in by_type.values():
        assert kwargs["title"] == "Team"
        assert kwargs["body"] == "Alice: re: hi"
        assert "title_translations" not in kwargs
        assert "body_translations" not in kwargs
