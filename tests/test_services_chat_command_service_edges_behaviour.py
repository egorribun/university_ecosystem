"""What a member or an operator sees when chat commands run against real rows.

The repository and the database are real; only the neighbours that the service
calls out to (websocket fan-out, ws-hub, object storage, Redis) are stood in.
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Awaitable, Callable, Iterator
from datetime import UTC, datetime, timedelta, timezone
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import fakeredis.aioredis
import pytest
from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from structlog.typing import EventDict

import app.services.chat.command_service as command_service
from app.api.ws import presence
from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    chat_message_dedupe_key,
    chat_notification_url,
)
from app.core.localization import translate
from app.deps.cache import MemoryCache, versioned_key
from app.models.chat import Attachment, Chat, Message
from app.models.notifications import Notification
from app.models.users import User
from app.repositories.chat_repository import ChatRepository
from app.repositories.unit_of_work import UnitOfWork, uow_from_session
from app.services.chat.command_service import (
    ChatMaintenanceService,
    ChatMessageDispatcher,
)
from tests.helpers.log_events import captured_log_events

UserFactory = Callable[..., Awaitable[User]]


class _Storage:
    """Object storage seen from the chat: every copy gets an object of its own."""

    def __init__(self) -> None:
        self.cleaned: list[str] = []

    async def process_upload(
        self, upload: Any, chat_id: uuid.UUID, *, locale: str | None
    ) -> dict[str, str | int]:
        raise AssertionError("no test here uploads a file")

    async def cleanup_files(self, urls: list[str]) -> None:
        self.cleaned.extend(urls)

    async def copy_for_forward(
        self, attachment: Any, chat_id: uuid.UUID, *, locale: str | None
    ) -> dict[str, str | int]:
        return {
            "url": f"https://files.example.test/{chat_id}/{uuid.uuid4().hex}.txt",
            "file_type": attachment.file_type,
            "filename": attachment.filename,
            "size": attachment.size,
        }

    async def collect_urls(self, chat: Any) -> list[str]:
        return []


@pytest.fixture(autouse=True)
def frames(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    """Keep live frames inside the test process."""
    broadcast = AsyncMock(return_value=0)
    monkeypatch.setattr(command_service.ws_manager, "broadcast_to_chat", broadcast)
    return broadcast


@pytest.fixture
def log() -> Iterator[list[EventDict]]:
    """The operator's log of the chat commands."""
    with captured_log_events(command_service) as events:
        yield events


@pytest.fixture
def cache(monkeypatch: pytest.MonkeyPatch) -> MemoryCache:
    memory = MemoryCache(default_ttl=3600)
    monkeypatch.setattr(presence, "get_cache", lambda: memory)
    return memory


def _warnings(log: list[EventDict]) -> list[str]:
    return [entry["event"] for entry in log if entry["log_level"] == "warning"]


def _maintenance(uow: UnitOfWork) -> ChatMaintenanceService:
    return ChatMaintenanceService(uow, _Storage())


def _dispatcher(uow: UnitOfWork) -> ChatMessageDispatcher:
    return ChatMessageDispatcher(uow, _Storage(), MagicMock())


async def _group(
    session: AsyncSession, owner: User, *members: User, name: str = "study group"
) -> Any:
    chat = await ChatRepository(session).create_group(owner, name, list(members))
    await session.commit()
    return chat


async def _message(
    session: AsyncSession, chat_id: uuid.UUID, sender: User, content: str, **more: Any
) -> Message:
    message = Message(chat_id=chat_id, sender_id=sender.id, content=content, **more)
    session.add(message)
    await session.commit()
    return message


async def _stored(session: AsyncSession, message_id: uuid.UUID) -> Message:
    session.expire_all()
    return (
        await session.execute(select(Message).where(Message.id == message_id))
    ).scalar_one()


# ── adding and removing members ──────────────────────────────────────────────


@pytest.mark.asyncio
async def test_add_participant_admits_the_member_and_drops_the_cached_rosters(
    db_session: AsyncSession, user_factory: UserFactory, cache: MemoryCache
) -> None:
    owner, newcomer = await user_factory(), await user_factory()
    chat = await _group(db_session, owner)
    stale = [
        versioned_key(f"chat:{chat.id}:participants"),
        versioned_key(f"user:{newcomer.id}:presence_audience"),
        versioned_key(f"user:{owner.id}:presence_audience"),
    ]
    for key in stale:
        await cache.set(key, ["stale"])

    await _maintenance(uow_from_session(db_session)).add_participant(
        chat.id, owner, newcomer.id, "en"
    )

    assert await ChatRepository(db_session).check_participant(chat.id, newcomer.id)
    assert [await cache.get(key) for key in stale] == [None, None, None]


@pytest.mark.asyncio
async def test_adding_an_unknown_account_is_refused_in_the_callers_language(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    owner = await user_factory()
    chat = await _group(db_session, owner)

    with pytest.raises(HTTPException) as refused:
        await _maintenance(uow_from_session(db_session)).add_participant(
            chat.id, owner, uuid.uuid4(), "ru"
        )

    assert refused.value.status_code == 404
    assert refused.value.detail == translate("errors.users.not_found", locale="ru")


@pytest.mark.parametrize(
    ("command", "event"),
    [
        ("add_participant", "chat_add_participant_rollback_failed"),
        ("remove_participant", "chat_remove_participant_rollback_failed"),
    ],
)
@pytest.mark.asyncio
async def test_a_failed_rollback_is_logged_and_keeps_the_first_failure(
    command: str,
    event: str,
    db_session: AsyncSession,
    user_factory: UserFactory,
    log: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, other = await user_factory(), await user_factory()
    members = (other,) if command == "remove_participant" else ()
    chat = await _group(db_session, owner, *members)
    uow = uow_from_session(db_session)
    monkeypatch.setattr(uow, "commit", AsyncMock(side_effect=OSError("commit lost")))
    monkeypatch.setattr(uow, "rollback", AsyncMock(side_effect=OSError("no rollback")))

    with pytest.raises(OSError, match="commit lost"):
        await getattr(_maintenance(uow), command)(chat.id, owner, other.id, "en")

    assert _warnings(log) == [event]


@pytest.mark.asyncio
async def test_removal_does_not_hang_on_a_stuck_cache_or_hub(
    db_session: AsyncSession,
    user_factory: UserFactory,
    log: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    chat = await _group(db_session, owner, member)
    never = asyncio.Event()

    async def stuck(*_args: object, **_kwargs: object) -> None:
        await never.wait()

    # A zero budget ends at the first pause, so nothing here waits for a clock.
    monkeypatch.setattr(command_service, "_MEMBERSHIP_FAST_PATH_SECONDS", 0)
    monkeypatch.setattr(command_service, "invalidate_participant_caches_strict", stuck)
    monkeypatch.setattr("app.services.ws_hub_client.invalidate_ws_hub_cache", stuck)

    # The outer limit only turns a hang into a failure.
    await asyncio.wait_for(
        _maintenance(uow_from_session(db_session)).remove_participant(
            chat.id, owner, member.id, "en"
        ),
        timeout=20,
    )

    assert not await ChatRepository(db_session).check_participant(chat.id, member.id)
    assert sorted(_warnings(log)) == [
        "chat_membership_cache_invalidation_deferred",
        "chat_membership_hub_eviction_deferred",
    ]


@pytest.mark.asyncio
async def test_removal_finishes_the_cache_repair_before_it_reports_a_broken_hub(
    db_session: AsyncSession,
    user_factory: UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    chat = await _group(db_session, owner, member)
    repaired: list[uuid.UUID] = []

    async def slower_repair(chat_id: uuid.UUID, *_args: object) -> str:
        for _turn in range(50):
            await asyncio.sleep(0)
        repaired.append(chat_id)
        return "shared"

    monkeypatch.setattr(
        command_service, "invalidate_participant_caches_strict", slower_repair
    )
    monkeypatch.setattr(
        "app.services.ws_hub_client.invalidate_ws_hub_cache",
        AsyncMock(side_effect=RuntimeError("hub client is broken")),
    )

    with pytest.raises(RuntimeError, match="hub client is broken"):
        await _maintenance(uow_from_session(db_session)).remove_participant(
            chat.id, owner, member.id, "en"
        )

    assert repaired == [chat.id]


@pytest.mark.asyncio
async def test_removal_succeeds_and_warns_while_jetstream_is_unavailable(
    db_session: AsyncSession,
    user_factory: UserFactory,
    log: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    chat = await _group(db_session, owner, member)
    monkeypatch.setattr(
        command_service,
        "invalidate_participant_caches_strict",
        AsyncMock(return_value="shared"),
    )
    monkeypatch.setattr(
        "app.services.ws_hub_client.invalidate_ws_hub_cache",
        AsyncMock(side_effect=RuntimeError("NATS JetStream not available")),
    )

    await _maintenance(uow_from_session(db_session)).remove_participant(
        chat.id, owner, member.id, "en"
    )

    assert not await ChatRepository(db_session).check_participant(chat.id, member.id)
    assert _warnings(log) == ["chat_membership_hub_eviction_deferred"]


# ── editing, deleting, clearing ──────────────────────────────────────────────


@pytest.mark.asyncio
async def test_the_author_edits_their_own_message(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    author, reader = await user_factory(), await user_factory()
    chat = await _group(db_session, author, reader)
    message = await _message(db_session, chat.id, author, "typo")

    await _maintenance(uow_from_session(db_session)).edit_message(
        chat.id, message.id, author, "fixed", "en"
    )

    stored = await _stored(db_session, message.id)
    assert stored.content == "fixed"
    assert stored.edited_at is not None


@pytest.mark.asyncio
async def test_deleting_a_message_also_removes_the_bell_entries_quoting_it(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    author, reader = await user_factory(), await user_factory()
    chat = await _group(db_session, author, reader)
    gone = await _message(db_session, chat.id, author, "the secret")
    kept = await _message(db_session, chat.id, author, "ordinary")
    for message in (gone, kept):
        db_session.add(
            Notification(
                user_id=reader.id,
                title="New message",
                body=message.content,
                type=CHAT_MESSAGE_NOTIFICATION_TYPE,
                url=chat_notification_url(chat.id),
                dedupe_key=chat_message_dedupe_key(message.id),
            )
        )
    await db_session.commit()
    reader_id, gone_id = reader.id, gone.id

    await _maintenance(uow_from_session(db_session)).soft_delete_message(
        chat.id, gone_id, author, "en"
    )

    stored = await _stored(db_session, gone_id)
    assert (stored.content, stored.deleted_at is None) == ("", False)
    bell = await db_session.scalars(
        select(Notification.body).where(Notification.user_id == reader_id)
    )
    assert list(bell) == ["ordinary"]


class _PageWithoutCursor(ChatRepository):
    """A store that promises a further page and forgets to say where it starts."""

    async def get_messages(self, *args: Any, **kwargs: Any) -> Any:
        messages, _, _ = await super().get_messages(*args, **kwargs)
        return messages, True, None


@pytest.mark.asyncio
async def test_clearing_stops_and_keeps_history_when_a_page_has_no_cursor(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    admin, member = await user_factory(role="admin"), await user_factory()
    chat = await _group(db_session, admin, member)
    message = await _message(db_session, chat.id, member, "kept")
    message_id = message.id
    uow = uow_from_session(db_session)
    uow.chats = _PageWithoutCursor(db_session)

    with pytest.raises(RuntimeError) as stopped:
        await _maintenance(uow).clear_history(chat.id, admin, "en")

    assert str(stopped.value) == "chat maintenance page omitted its next cursor"
    assert (await _stored(db_session, message_id)).content == "kept"


# ── replaying a send ─────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_a_repeated_send_answers_with_the_quote_and_the_sender_state(
    db_session: AsyncSession,
    user_factory: UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asker = await user_factory(full_name="Asker Name")
    answerer = await user_factory()
    chat = await _group(db_session, asker, answerer)
    question = await _message(db_session, chat.id, asker, "when is the exam?")
    question_id, asker_id, chat_id = question.id, asker.id, chat.id
    redis = fakeredis.aioredis.FakeRedis()
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client", AsyncMock(return_value=redis)
    )
    dispatcher = _dispatcher(uow_from_session(db_session))

    async def send() -> Any:
        return await dispatcher.send_message(
            chat_id,
            answerer,
            "on Friday",
            [],
            "en",
            idempotency_key="retry-me",
            reply_to_message_id=question_id,
        )

    first = await send()
    await db_session.refresh(answerer)
    again = await send()

    assert again.id == first.id
    assert again.reply_to is not None
    assert (again.reply_to.id, again.reply_to.sender_id) == (question_id, asker_id)
    assert again.reply_to.content == "when is the exam?"
    assert again.sender_presence is not None
    assert again.sender_presence.active is False


# ── forwarding ───────────────────────────────────────────────────────────────


class _RowSecurity(ChatRepository):
    """PostgreSQL row security: message rows are readable only for a named reader."""

    async def get_last_messages(
        self,
        message_ids: list[uuid.UUID],
        *,
        user_id: uuid.UUID | None = None,
        live_only: bool = False,
    ) -> Any:
        if user_id is None:
            raise ValueError("user_id is required for PostgreSQL message access")
        return await super().get_last_messages(
            message_ids, user_id=user_id, live_only=live_only
        )


class _ServerThreeHoursAheadOfUtc(datetime):
    INSTANT = datetime(2031, 5, 4, 12, 0, tzinfo=UTC)

    @classmethod
    def now(cls, tz: Any = None) -> datetime:
        if tz is None:
            return cls.INSTANT.astimezone(timezone(timedelta(hours=3))).replace(
                tzinfo=None
            )
        return cls.INSTANT.astimezone(tz)


class _Rooms:
    """A teacher's chat with a student, and the student's own group."""

    def __init__(
        self,
        teacher: User,
        student: User,
        source_id: uuid.UUID,
        destination_id: uuid.UUID,
    ) -> None:
        self.teacher = teacher
        self.student = student
        self.source_id = source_id
        self.destination_id = destination_id


async def _rooms(session: AsyncSession, user_factory: UserFactory) -> _Rooms:
    teacher = await user_factory(full_name="Teacher Name")
    student = await user_factory(full_name="Student Name")
    friend = await user_factory()
    source = await _group(session, teacher, student, name="lectures")
    destination = await _group(session, student, friend, name="friends")
    return _Rooms(teacher, student, source.id, destination.id)


@pytest.mark.asyncio
async def test_forwarding_copies_messages_in_order_under_the_forwarders_name(
    db_session: AsyncSession,
    user_factory: UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rooms = await _rooms(db_session, user_factory)
    first = await _message(db_session, rooms.source_id, rooms.teacher, "read this")
    db_session.add(
        Attachment(
            message_id=first.id,
            url="https://files.example.test/original.txt",
            file_type="text/plain",
            filename="notes.txt",
            size=5,
        )
    )
    await db_session.commit()
    second = await _message(db_session, rooms.source_id, rooms.teacher, "and this")
    first_id, second_id = first.id, second.id
    student_id, teacher_source = rooms.student.id, rooms.source_id
    monkeypatch.setattr(command_service, "datetime", _ServerThreeHoursAheadOfUtc)
    uow = uow_from_session(db_session)
    uow.chats = _RowSecurity(db_session)

    sent = await _dispatcher(uow).forward_messages(
        rooms.destination_id,
        rooms.student,
        teacher_source,
        [first_id, second_id, first_id],
        "en",
    )

    assert [item.content for item in sent] == ["read this", "and this"]
    for item in sent:
        assert (item.chat_id, item.sender_id) == (rooms.destination_id, student_id)
        assert item.forwarded_from_name == "Teacher Name"
        assert (item.reply_to, item.edited_at, item.deleted_at) == (None, None, None)
        assert item.sender_presence is not None
        assert item.sender_presence.active is False
    assert [file.filename for file in sent[0].attachments] == ["notes.txt"]
    copy = await _stored(db_session, sent[0].id)
    assert (copy.forwarded_from_chat_id, copy.forwarded_from_message_id) == (
        teacher_source,
        first_id,
    )
    touched = await db_session.scalar(
        select(Chat.updated_at).where(Chat.id == sent[0].chat_id)
    )
    # The column is UTC whatever the time zone of the server is.
    assert touched.replace(tzinfo=None) == datetime(2031, 5, 4, 12, 0)


class _ReloadFindsNothing(ChatRepository):
    """The copies are changed by somebody else and then missing from the reload."""

    CHANGED_AT = datetime(2031, 5, 4, 12, 30)

    async def get_last_messages(
        self,
        message_ids: list[uuid.UUID],
        *,
        user_id: uuid.UUID | None = None,
        live_only: bool = False,
    ) -> Any:
        if live_only:
            return await super().get_last_messages(
                message_ids, user_id=user_id, live_only=True
            )
        await self.db.execute(
            update(Message)
            .where(Message.id.in_(message_ids))
            .values(edited_at=self.CHANGED_AT, deleted_at=self.CHANGED_AT)
        )
        await self.db.commit()
        return {}


@pytest.mark.asyncio
async def test_a_copy_missing_from_the_reload_is_answered_from_its_current_row(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    rooms = await _rooms(db_session, user_factory)
    original = await _message(db_session, rooms.source_id, rooms.teacher, "moved")
    student_id = rooms.student.id
    uow = uow_from_session(db_session)
    uow.chats = _ReloadFindsNothing(db_session)

    (item,) = await _dispatcher(uow).forward_messages(
        rooms.destination_id, rooms.student, rooms.source_id, [original.id], "en"
    )

    assert (item.content, item.sender_id) == ("moved", student_id)
    assert item.forwarded_from_name == "Teacher Name"
    assert item.edited_at is not None
    assert item.deleted_at is not None
    assert item.reply_to is None
    assert item.sender_presence is not None
    assert item.sender_presence.active is False


@pytest.mark.asyncio
async def test_forwarding_into_a_missing_chat_is_refused_in_the_callers_language(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    rooms = await _rooms(db_session, user_factory)

    with pytest.raises(HTTPException) as refused:
        await _dispatcher(uow_from_session(db_session)).forward_messages(
            uuid.uuid4(), rooms.student, rooms.source_id, [uuid.uuid4()], "ru"
        )

    assert refused.value.status_code == 404
    assert refused.value.detail == translate("errors.chat.not_found", locale="ru")


class _DeletedMeanwhile(ChatRepository):
    """The source message is deleted between the check and the read."""

    async def message_exists_in_chat(
        self,
        message_id: uuid.UUID,
        chat_id: uuid.UUID,
        *,
        user_id: uuid.UUID | None = None,
    ) -> bool:
        found = await super().message_exists_in_chat(
            message_id, chat_id, user_id=user_id
        )
        await self.db.execute(
            update(Message)
            .where(Message.id == message_id)
            .values(content="", deleted_at=datetime(2031, 5, 4, 12, 30))
        )
        return found


@pytest.mark.asyncio
async def test_a_source_deleted_while_forwarding_is_refused_and_nothing_is_sent(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    rooms = await _rooms(db_session, user_factory)
    original = await _message(db_session, rooms.source_id, rooms.teacher, "brief")
    destination_id = rooms.destination_id
    uow = uow_from_session(db_session)
    uow.chats = _DeletedMeanwhile(db_session)

    with pytest.raises(HTTPException) as refused:
        await _dispatcher(uow).forward_messages(
            destination_id, rooms.student, rooms.source_id, [original.id], "ru"
        )

    assert refused.value.status_code == 404
    assert refused.value.detail == translate("errors.message.not_found", locale="ru")
    sent = await db_session.scalars(
        select(Message).where(Message.chat_id == destination_id)
    )
    assert list(sent) == []
