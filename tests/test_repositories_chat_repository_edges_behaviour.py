"""Behavioural tests for chat repository edge cases."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import (
    UUID,
    Column,
    DateTime,
    Index,
    MetaData,
    Table,
    delete,
    event,
    insert,
    select,
    update,
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import selectinload
from sqlalchemy.pool import StaticPool
from sqlalchemy.sql import Executable

import app.repositories.chat_repository as chat_module
from app.models import User, UserProfile
from app.models.chat import (
    Attachment,
    Chat,
    ChatReadReceipt,
    Message,
    MessageReaction,
    chat_participants,
)
from app.models.chat_send_receipt import ChatSendReceipt
from app.repositories.chat_repository import (
    ChatRepository,
    _message_dto_without_senders,
)
from app.schemas.dtos.chat import ChatDTO, ChatParticipantDTO, MessageDTO
from app.utils.pagination import decode_datetime_cursor, encode_datetime_cursor

_CHANGED_BASE_TIME = datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC)


def _changed_as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _changed_ordered_uuids(count: int) -> list[uuid.UUID]:
    prefix = uuid.uuid4().hex[:30]
    return [uuid.UUID(f"{prefix}{index:02x}") for index in range(1, count + 1)]


async def _changed_seed_chat(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    participant_ids: Sequence[uuid.UUID],
    *,
    created_at: datetime,
    chat_type: str = "dm",
    name: str | None = None,
    created_by: uuid.UUID | None = None,
) -> Chat:
    chat = Chat(
        id=chat_id,
        chat_type=chat_type,
        name=name,
        created_by=created_by,
        created_at=created_at,
        updated_at=created_at,
    )
    db_session.add(chat)
    await db_session.flush()
    for user_id in participant_ids:
        await db_session.execute(
            insert(chat_participants).values(
                chat_id=chat_id,
                user_id=user_id,
                joined_at=created_at,
            )
        )
    await db_session.flush()
    return chat


async def _changed_seed_message(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    sender_id: uuid.UUID,
    content: str,
    *,
    created_at: datetime,
    message_id: uuid.UUID | None = None,
    read_status: bool = False,
    read_at: datetime | None = None,
    deleted_at: datetime | None = None,
) -> Message:
    if message_id is None:
        message = Message(
            chat_id=chat_id,
            sender_id=sender_id,
            content=content,
            created_at=created_at,
            read_status=read_status,
            read_at=read_at,
            deleted_at=deleted_at,
        )
    else:
        message = Message(
            id=message_id,
            chat_id=chat_id,
            sender_id=sender_id,
            content=content,
            created_at=created_at,
            read_status=read_status,
            read_at=read_at,
            deleted_at=deleted_at,
        )
    db_session.add(message)
    await db_session.flush()
    return message


async def _changed_seed_receipt(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
    last_read_at: datetime,
) -> None:
    db_session.add(
        ChatReadReceipt(
            chat_id=chat_id,
            user_id=user_id,
            last_read_at=last_read_at,
        )
    )
    await db_session.flush()


async def _changed_seed_reaction(
    db_session: AsyncSession,
    message_id: uuid.UUID,
    user_id: uuid.UUID,
    emoji: str,
) -> None:
    db_session.add(
        MessageReaction(
            message_id=message_id,
            user_id=user_id,
            emoji=emoji,
        )
    )
    await db_session.flush()


async def _changed_read_receipts(
    db_session: AsyncSession, chat_ids: Sequence[uuid.UUID]
) -> dict[tuple[uuid.UUID, uuid.UUID], datetime]:
    rows = (
        await db_session.execute(
            select(
                ChatReadReceipt.chat_id,
                ChatReadReceipt.user_id,
                ChatReadReceipt.last_read_at,
            ).where(ChatReadReceipt.chat_id.in_(chat_ids))
        )
    ).all()
    return {
        (row.chat_id, row.user_id): _changed_as_utc(row.last_read_at) for row in rows
    }


async def _changed_participant_pairs(
    db_session: AsyncSession, chat_ids: Sequence[uuid.UUID]
) -> set[tuple[uuid.UUID, uuid.UUID]]:
    rows = (
        await db_session.execute(
            select(chat_participants.c.chat_id, chat_participants.c.user_id).where(
                chat_participants.c.chat_id.in_(chat_ids)
            )
        )
    ).all()
    return {(row.chat_id, row.user_id) for row in rows}


async def _changed_reaction_rows(
    db_session: AsyncSession, message_ids: Sequence[uuid.UUID]
) -> set[tuple[uuid.UUID, uuid.UUID, str]]:
    rows = (
        await db_session.execute(
            select(
                MessageReaction.message_id,
                MessageReaction.user_id,
                MessageReaction.emoji,
            ).where(MessageReaction.message_id.in_(message_ids))
        )
    ).all()
    return {(row.message_id, row.user_id, row.emoji) for row in rows}


class _ChangedPostgresSession:
    """Delegate queries to a real session while recording PostgreSQL RLS identities."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self.identities: list[str] = []

    def get_bind(self) -> SimpleNamespace:
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    def in_transaction(self) -> bool:
        return self._session.in_transaction()

    async def begin(self) -> None:
        await self._session.begin()

    async def execute(
        self,
        statement: Executable,
        params: Mapping[str, str] | None = None,
    ) -> object:
        if params is not None and "uid" in params:
            self.identities.append(params["uid"])
            return SimpleNamespace(rowcount=0)
        return await self._session.execute(statement)


class _ChangedRowcountSession:
    """Minimal database boundary returning a driver-supplied rowcount."""

    def __init__(self, rowcount: int | None) -> None:
        self._rowcount = rowcount
        self.execute_calls = 0

    def get_bind(self) -> SimpleNamespace:
        return SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))

    def in_transaction(self) -> bool:
        return True

    async def execute(
        self,
        _statement: Executable,
        _params: Mapping[str, str] | None = None,
    ) -> SimpleNamespace:
        self.execute_calls += 1
        return SimpleNamespace(rowcount=self._rowcount)


@pytest.mark.asyncio
async def test_find_existing_dm_matches_pair_despite_other_chats(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Only the exact two-member direct chat matches even with many other chats."""
    u1 = await user_factory()
    u2 = await user_factory()
    u3 = await user_factory()
    u4 = await user_factory()
    ids = _changed_ordered_uuids(6)

    await _changed_seed_chat(
        db_session,
        ids[0],
        (u1.id, u2.id),
        created_at=_CHANGED_BASE_TIME - timedelta(seconds=50),
        chat_type="group",
        name="Pair Group",
        created_by=u1.id,
    )
    await _changed_seed_chat(
        db_session,
        ids[1],
        (u1.id, u2.id, u3.id),
        created_at=_CHANGED_BASE_TIME - timedelta(seconds=40),
        chat_type="group",
        name="Triple Group",
        created_by=u1.id,
    )
    await _changed_seed_chat(
        db_session,
        ids[2],
        (u1.id,),
        created_at=_CHANGED_BASE_TIME - timedelta(seconds=30),
        chat_type="dm",
    )
    await _changed_seed_chat(
        db_session,
        ids[3],
        (u1.id, u2.id, u3.id),
        created_at=_CHANGED_BASE_TIME - timedelta(seconds=20),
        chat_type="dm",
    )
    await _changed_seed_chat(
        db_session,
        ids[4],
        (u3.id, u4.id),
        created_at=_CHANGED_BASE_TIME - timedelta(seconds=10),
        chat_type="dm",
    )
    target = await _changed_seed_chat(
        db_session,
        ids[5],
        (u1.id, u2.id),
        created_at=_CHANGED_BASE_TIME,
        chat_type="dm",
    )

    repo = ChatRepository(db_session)
    forward = await repo.find_existing_dm(u1.id, u2.id)
    reverse = await repo.find_existing_dm(u2.id, u1.id)

    assert forward is not None
    assert forward.id == target.id
    assert forward.chat_type == "dm"
    assert {participant.id for participant in forward.participants} == {u1.id, u2.id}
    assert reverse is not None
    assert reverse.id == target.id
    assert {participant.id for participant in reverse.participants} == {u1.id, u2.id}


@pytest.mark.asyncio
async def test_find_existing_dm_returns_none_for_non_matching_chats(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Missing shared chats, groups, and wrong-size direct chats do not match."""
    u1 = await user_factory()
    u2 = await user_factory()
    u3 = await user_factory()
    u4 = await user_factory()
    u5 = await user_factory()
    u6 = await user_factory()
    u7 = await user_factory()
    u8 = await user_factory()
    ids = _changed_ordered_uuids(3)

    await _changed_seed_chat(
        db_session,
        ids[0],
        (u3.id, u4.id),
        created_at=_CHANGED_BASE_TIME,
        chat_type="group",
        name="Two Member Group",
        created_by=u3.id,
    )
    await _changed_seed_chat(
        db_session,
        ids[1],
        (u5.id, u6.id, u7.id),
        created_at=_CHANGED_BASE_TIME,
        chat_type="dm",
    )
    await _changed_seed_chat(
        db_session,
        ids[2],
        (u8.id,),
        created_at=_CHANGED_BASE_TIME,
        chat_type="dm",
    )

    repo = ChatRepository(db_session)
    assert await repo.find_existing_dm(u1.id, u2.id) is None
    assert await repo.find_existing_dm(u3.id, u4.id) is None
    assert await repo.find_existing_dm(u5.id, u6.id) is None
    assert await repo.find_existing_dm(u7.id, u8.id) is None


@pytest.mark.asyncio
async def test_find_existing_dm_picks_earliest_and_loads_single_row(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Duplicate direct chats return the oldest one and load only one chat row."""
    u1 = await user_factory()
    u2 = await user_factory()
    low_id, mid_id, high_id = _changed_ordered_uuids(3)
    u1_id, u2_id = u1.id, u2.id

    await _changed_seed_chat(
        db_session,
        low_id,
        (u1_id, u2_id),
        created_at=_CHANGED_BASE_TIME + timedelta(seconds=10),
    )
    await _changed_seed_chat(
        db_session,
        mid_id,
        (u1_id, u2_id),
        created_at=_CHANGED_BASE_TIME + timedelta(seconds=20),
    )
    await _changed_seed_chat(
        db_session,
        high_id,
        (u1_id, u2_id),
        created_at=_CHANGED_BASE_TIME,
    )
    db_session.expunge_all()

    loaded_chat_ids: list[uuid.UUID] = []

    def _record_load(target: Chat, _context: object) -> None:
        loaded_chat_ids.append(target.id)

    repo = ChatRepository(db_session)
    event.listen(Chat, "load", _record_load)
    try:
        found = await repo.find_existing_dm(u1_id, u2_id)
    finally:
        event.remove(Chat, "load", _record_load)

    assert found is not None
    assert found.id == high_id
    assert found.chat_type == "dm"
    assert {participant.id for participant in found.participants} == {u1_id, u2_id}
    assert loaded_chat_ids == [high_id]


@pytest.mark.asyncio
async def test_find_existing_dm_breaks_created_at_ties_by_lowest_id(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Equal creation timestamps select the lowest chat ID in either insert order."""
    u1 = await user_factory()
    u2 = await user_factory()
    u3 = await user_factory()
    u4 = await user_factory()
    low_a, high_a = _changed_ordered_uuids(2)
    low_b, high_b = _changed_ordered_uuids(2)

    await _changed_seed_chat(
        db_session, high_a, (u1.id, u2.id), created_at=_CHANGED_BASE_TIME
    )
    await _changed_seed_chat(
        db_session, low_a, (u1.id, u2.id), created_at=_CHANGED_BASE_TIME
    )
    await _changed_seed_chat(
        db_session, low_b, (u3.id, u4.id), created_at=_CHANGED_BASE_TIME
    )
    await _changed_seed_chat(
        db_session, high_b, (u3.id, u4.id), created_at=_CHANGED_BASE_TIME
    )

    repo = ChatRepository(db_session)
    found_a = await repo.find_existing_dm(u1.id, u2.id)
    found_b = await repo.find_existing_dm(u3.id, u4.id)

    assert found_a is not None
    assert found_a.id == low_a
    assert found_b is not None
    assert found_b.id == low_b


@pytest.mark.asyncio
async def test_find_existing_dm_breaks_created_at_ties_with_secondary_index() -> None:
    """With a (chat_type, created_at) index, ties still pick the lowest chat ID."""
    meta = MetaData()
    users_tbl = Table(
        "users",
        meta,
        *(
            Column(col.name, col.type, primary_key=col.primary_key, nullable=True)
            for col in User.__table__.columns
        ),
    )
    chats_tbl = Table(
        "chats",
        meta,
        *(
            Column(col.name, col.type, primary_key=col.primary_key, nullable=True)
            for col in Chat.__table__.columns
        ),
        Index("ix_changed_chats_type_created", "chat_type", "created_at"),
    )
    participants_tbl = Table(
        "chat_participants",
        meta,
        *(
            Column(col.name, col.type, primary_key=col.primary_key, nullable=True)
            for col in chat_participants.columns
        ),
    )
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(meta.create_all)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)
        async with session_factory() as session:
            u1_id, u2_id, low_id, high_id = _changed_ordered_uuids(4)
            await session.execute(
                insert(users_tbl),
                [
                    {"id": u1_id, "is_active": True},
                    {"id": u2_id, "is_active": True},
                ],
            )
            await session.execute(
                insert(chats_tbl),
                [
                    {
                        "id": high_id,
                        "chat_type": "dm",
                        "created_at": _CHANGED_BASE_TIME,
                        "updated_at": _CHANGED_BASE_TIME,
                    },
                    {
                        "id": low_id,
                        "chat_type": "dm",
                        "created_at": _CHANGED_BASE_TIME,
                        "updated_at": _CHANGED_BASE_TIME,
                    },
                ],
            )
            await session.execute(
                insert(participants_tbl),
                [
                    {
                        "chat_id": high_id,
                        "user_id": u1_id,
                        "joined_at": _CHANGED_BASE_TIME,
                    },
                    {
                        "chat_id": high_id,
                        "user_id": u2_id,
                        "joined_at": _CHANGED_BASE_TIME,
                    },
                    {
                        "chat_id": low_id,
                        "user_id": u1_id,
                        "joined_at": _CHANGED_BASE_TIME,
                    },
                    {
                        "chat_id": low_id,
                        "user_id": u2_id,
                        "joined_at": _CHANGED_BASE_TIME,
                    },
                ],
            )
            await session.commit()

            found = await ChatRepository(session).find_existing_dm(u1_id, u2_id)
            assert found is not None
            assert found.id == low_id
            assert {participant.id for participant in found.participants} == {
                u1_id,
                u2_id,
            }
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_get_last_message_empty_chat_and_latest_by_timestamp(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Latest message ignores other chats, loads attachments, and keeps tombstones."""
    author = await user_factory(full_name="Ada Lovelace")
    peer = await user_factory()
    empty_id, target_id, other_id = _changed_ordered_uuids(3)
    early_id, later_id = _changed_ordered_uuids(2)
    # Reverse IDs relative to timestamps so timestamp order must win over ID.
    older_msg_id, newer_msg_id = later_id, early_id
    author_id, peer_id = author.id, peer.id

    await _changed_seed_chat(
        db_session, empty_id, (author_id, peer_id), created_at=_CHANGED_BASE_TIME
    )
    await _changed_seed_chat(
        db_session, target_id, (author_id, peer_id), created_at=_CHANGED_BASE_TIME
    )
    await _changed_seed_chat(
        db_session, other_id, (author_id, peer_id), created_at=_CHANGED_BASE_TIME
    )
    await _changed_seed_message(
        db_session,
        target_id,
        peer_id,
        "older",
        created_at=_CHANGED_BASE_TIME,
        message_id=older_msg_id,
    )
    latest = await _changed_seed_message(
        db_session,
        target_id,
        author_id,
        "newer",
        created_at=_CHANGED_BASE_TIME + timedelta(seconds=10),
        message_id=newer_msg_id,
    )
    db_session.add(
        Attachment(
            message_id=latest.id,
            url="https://files.example.test/chat/notes.png",
            file_type="image",
            filename="notes.png",
            size=42,
            created_at=_CHANGED_BASE_TIME + timedelta(seconds=10),
        )
    )
    await _changed_seed_message(
        db_session,
        other_id,
        peer_id,
        "elsewhere",
        created_at=_CHANGED_BASE_TIME + timedelta(seconds=60),
    )
    await db_session.flush()
    db_session.expunge_all()

    repo = ChatRepository(db_session)
    assert await repo.get_last_message(empty_id, user_id=peer_id) is None

    found = await repo.get_last_message(target_id, user_id=peer_id)
    assert found is not None
    assert found.id == newer_msg_id
    assert found.content == "newer"
    assert found.sender is not None
    assert found.sender.id == author_id
    assert found.sender.full_name == "Ada Lovelace"
    assert found.sender.is_active is True
    assert len(found.attachments) == 1
    assert found.attachments[0].filename == "notes.png"
    assert found.attachments[0].file_type == "image"
    assert found.attachments[0].size == 42

    deleted = await _changed_seed_message(
        db_session,
        target_id,
        peer_id,
        "",
        created_at=_CHANGED_BASE_TIME + timedelta(seconds=20),
        deleted_at=_CHANGED_BASE_TIME + timedelta(seconds=25),
    )
    deleted_id = deleted.id
    db_session.expunge_all()

    tombstone = await repo.get_last_message(target_id, user_id=author_id)
    assert tombstone is not None
    assert tombstone.id == deleted_id
    assert tombstone.content == ""
    assert tombstone.deleted_at is not None
    assert tombstone.attachments == []
    assert tombstone.sender is not None
    assert tombstone.sender.id == peer_id


@pytest.mark.asyncio
async def test_get_last_message_breaks_created_at_ties_by_highest_id(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Equal message timestamps select the highest message ID in either insert order."""
    u1 = await user_factory()
    u2 = await user_factory()
    chat_a_id, chat_b_id = _changed_ordered_uuids(2)
    low_a, high_a = _changed_ordered_uuids(2)
    low_b, high_b = _changed_ordered_uuids(2)

    await _changed_seed_chat(
        db_session, chat_a_id, (u1.id, u2.id), created_at=_CHANGED_BASE_TIME
    )
    await _changed_seed_chat(
        db_session, chat_b_id, (u1.id, u2.id), created_at=_CHANGED_BASE_TIME
    )

    await _changed_seed_message(
        db_session,
        chat_a_id,
        u1.id,
        "low-a",
        created_at=_CHANGED_BASE_TIME,
        message_id=low_a,
    )
    await _changed_seed_message(
        db_session,
        chat_a_id,
        u2.id,
        "high-a",
        created_at=_CHANGED_BASE_TIME,
        message_id=high_a,
    )
    await _changed_seed_message(
        db_session,
        chat_b_id,
        u1.id,
        "high-b",
        created_at=_CHANGED_BASE_TIME,
        message_id=high_b,
    )
    await _changed_seed_message(
        db_session,
        chat_b_id,
        u2.id,
        "low-b",
        created_at=_CHANGED_BASE_TIME,
        message_id=low_b,
    )

    repo = ChatRepository(db_session)
    last_a = await repo.get_last_message(chat_a_id, user_id=u1.id)
    last_b = await repo.get_last_message(chat_b_id, user_id=u1.id)

    assert last_a is not None
    assert last_a.id == high_a
    assert last_a.content == "high-a"
    assert last_b is not None
    assert last_b.id == high_b
    assert last_b.content == "high-b"


@pytest.mark.asyncio
async def test_get_last_message_postgres_rls_identity_and_missing_user(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """PostgreSQL reads require an explicit caller ID and bind it before querying."""
    u1 = await user_factory()
    u2 = await user_factory()
    chat_id = _changed_ordered_uuids(1)[0]
    await _changed_seed_chat(
        db_session, chat_id, (u1.id, u2.id), created_at=_CHANGED_BASE_TIME
    )
    msg = await _changed_seed_message(
        db_session, chat_id, u1.id, "visible", created_at=_CHANGED_BASE_TIME
    )

    session = _ChangedPostgresSession(db_session)
    repo = ChatRepository(session)
    with pytest.raises(ValueError, match="user_id is required"):
        await repo.get_last_message(chat_id)
    assert session.identities == []

    found = await repo.get_last_message(chat_id, user_id=u2.id)
    assert session.identities == [str(u2.id)]
    assert found is not None
    assert found.id == msg.id
    assert found.content == "visible"


@pytest.mark.asyncio
async def test_mark_messages_read_group_creates_advances_and_keeps_high_water_mark(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Group read marks count strictly newer peer messages and never move backwards."""
    reader = await user_factory()
    sender = await user_factory()
    other = await user_factory()
    group_id, other_group_id = _changed_ordered_uuids(2)
    t0 = _CHANGED_BASE_TIME - timedelta(seconds=60)
    t1 = _CHANGED_BASE_TIME
    t2 = _CHANGED_BASE_TIME + timedelta(seconds=30)

    await _changed_seed_chat(
        db_session,
        group_id,
        (reader.id, sender.id, other.id),
        created_at=t0,
        chat_type="group",
        name="Study Group",
        created_by=sender.id,
    )
    await _changed_seed_chat(
        db_session,
        other_group_id,
        (reader.id, sender.id),
        created_at=t0,
        chat_type="group",
        name="Other Group",
        created_by=sender.id,
    )
    await _changed_seed_message(
        db_session, group_id, sender.id, "peer-1", created_at=t1 - timedelta(seconds=20)
    )
    await _changed_seed_message(
        db_session, group_id, reader.id, "own-1", created_at=t1 - timedelta(seconds=10)
    )
    await _changed_seed_message(
        db_session, group_id, sender.id, "peer-2", created_at=t1 - timedelta(seconds=5)
    )
    await _changed_seed_message(
        db_session,
        other_group_id,
        sender.id,
        "other-group-msg",
        created_at=t1 - timedelta(seconds=5),
    )
    await _changed_seed_receipt(db_session, group_id, other.id, t0)
    await _changed_seed_receipt(db_session, other_group_id, reader.id, t0)

    current_time = t1
    monkeypatch.setattr(chat_module, "utc_now", lambda: current_time)
    repo = ChatRepository(db_session)

    first_read_at, first_affected = await repo.mark_messages_read(
        group_id, reader.id, "group"
    )
    assert first_read_at == t1
    assert first_affected == 2
    assert await _changed_read_receipts(db_session, (group_id, other_group_id)) == {
        (group_id, reader.id): t1,
        (group_id, other.id): t0,
        (other_group_id, reader.id): t0,
    }
    group_flags = (
        await db_session.execute(
            select(Message.read_status, Message.read_at).where(
                Message.chat_id == group_id
            )
        )
    ).all()
    assert all(row.read_status is False and row.read_at is None for row in group_flags)

    same_read_at, same_affected = await repo.mark_messages_read(
        group_id, reader.id, "group"
    )
    assert same_read_at == t1
    assert same_affected == 0
    assert await _changed_read_receipts(db_session, (group_id, other_group_id)) == {
        (group_id, reader.id): t1,
        (group_id, other.id): t0,
        (other_group_id, reader.id): t0,
    }

    await _changed_seed_message(
        db_session, group_id, sender.id, "at-boundary", created_at=t1
    )
    await _changed_seed_message(
        db_session,
        group_id,
        sender.id,
        "after-mark",
        created_at=t1 + timedelta(seconds=5),
    )
    await _changed_seed_message(
        db_session,
        group_id,
        reader.id,
        "own-after",
        created_at=t1 + timedelta(seconds=10),
    )
    current_time = t2
    next_read_at, next_affected = await repo.mark_messages_read(
        group_id, reader.id, "group"
    )
    assert next_read_at == t2
    assert next_affected == 1
    assert await _changed_read_receipts(db_session, (group_id, other_group_id)) == {
        (group_id, reader.id): t2,
        (group_id, other.id): t0,
        (other_group_id, reader.id): t0,
    }

    await _changed_seed_message(
        db_session,
        group_id,
        sender.id,
        "between-t1-and-t2",
        created_at=t1 + timedelta(seconds=15),
    )
    current_time = t1
    stale_read_at, stale_affected = await repo.mark_messages_read(
        group_id, reader.id, "group"
    )
    assert stale_read_at == t1
    assert stale_affected == 0
    assert await _changed_read_receipts(db_session, (group_id, other_group_id)) == {
        (group_id, reader.id): t2,
        (group_id, other.id): t0,
        (other_group_id, reader.id): t0,
    }


@pytest.mark.asyncio
async def test_mark_messages_read_dm_updates_only_other_users_unread_messages(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Direct chat reads update only unread peer messages inside that chat."""
    reader = await user_factory()
    peer = await user_factory()
    dm_id, other_dm_id = _changed_ordered_uuids(2)
    prior_read_at = _CHANGED_BASE_TIME - timedelta(seconds=90)
    mark_time = _CHANGED_BASE_TIME

    await _changed_seed_chat(
        db_session, dm_id, (reader.id, peer.id), created_at=prior_read_at
    )
    await _changed_seed_chat(
        db_session, other_dm_id, (reader.id, peer.id), created_at=prior_read_at
    )
    unread_1 = await _changed_seed_message(
        db_session, dm_id, peer.id, "u1", created_at=prior_read_at
    )
    unread_2 = await _changed_seed_message(
        db_session,
        dm_id,
        peer.id,
        "u2",
        created_at=prior_read_at + timedelta(seconds=5),
    )
    own = await _changed_seed_message(
        db_session,
        dm_id,
        reader.id,
        "own",
        created_at=prior_read_at + timedelta(seconds=10),
    )
    already_read = await _changed_seed_message(
        db_session,
        dm_id,
        peer.id,
        "already",
        created_at=prior_read_at + timedelta(seconds=15),
        read_status=True,
        read_at=prior_read_at,
    )
    other_dm_msg = await _changed_seed_message(
        db_session, other_dm_id, peer.id, "elsewhere", created_at=prior_read_at
    )

    monkeypatch.setattr(chat_module, "utc_now", lambda: mark_time)
    repo = ChatRepository(db_session)

    read_at, affected = await repo.mark_messages_read(dm_id, reader.id)
    assert read_at == mark_time
    assert affected == 2

    rows = (
        await db_session.execute(
            select(Message.id, Message.read_status, Message.read_at).where(
                Message.chat_id.in_((dm_id, other_dm_id))
            )
        )
    ).all()
    state = {
        row.id: (
            row.read_status,
            _changed_as_utc(row.read_at) if row.read_at is not None else None,
        )
        for row in rows
    }
    assert state == {
        unread_1.id: (True, mark_time),
        unread_2.id: (True, mark_time),
        own.id: (False, None),
        already_read.id: (True, prior_read_at),
        other_dm_msg.id: (False, None),
    }
    assert await _changed_read_receipts(db_session, (dm_id, other_dm_id)) == {}

    repeat_read_at, repeat_affected = await repo.mark_messages_read(dm_id, reader.id)
    assert repeat_read_at == mark_time
    assert repeat_affected == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("rowcount", "expected"),
    [(-1, 0), (None, 0), (0, 0), (3, 3)],
)
async def test_mark_messages_read_dm_clamps_driver_rowcount(
    monkeypatch: pytest.MonkeyPatch,
    rowcount: int | None,
    expected: int,
) -> None:
    """Negative or missing driver rowcounts report zero newly read messages."""
    mark_time = _CHANGED_BASE_TIME
    monkeypatch.setattr(chat_module, "utc_now", lambda: mark_time)
    chat_id, user_id = _changed_ordered_uuids(2)
    repo = ChatRepository(_ChangedRowcountSession(rowcount))

    read_at, affected = await repo.mark_messages_read(chat_id, user_id, "dm")

    assert read_at == mark_time
    assert affected == expected


@pytest.mark.asyncio
async def test_mark_messages_read_dm_sets_postgres_rls_identity(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """PostgreSQL read updates bind the caller identity before updating rows."""
    reader = await user_factory()
    peer = await user_factory()
    dm_id = _changed_ordered_uuids(1)[0]
    await _changed_seed_chat(
        db_session, dm_id, (reader.id, peer.id), created_at=_CHANGED_BASE_TIME
    )
    await _changed_seed_message(
        db_session, dm_id, peer.id, "unread", created_at=_CHANGED_BASE_TIME
    )

    mark_time = _CHANGED_BASE_TIME + timedelta(seconds=10)
    monkeypatch.setattr(chat_module, "utc_now", lambda: mark_time)
    session = _ChangedPostgresSession(db_session)
    repo = ChatRepository(session)

    read_at, affected = await repo.mark_messages_read(dm_id, reader.id, "dm")

    assert session.identities == [str(reader.id)]
    assert read_at == mark_time
    assert affected == 1


@pytest.mark.asyncio
async def test_remove_participant_scopes_membership_and_receipt_deletion(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Removing a member deletes only that member's receipt inside that chat."""
    member = await user_factory()
    other = await user_factory()
    group_a_id, group_b_id, group_c_id = _changed_ordered_uuids(3)

    await _changed_seed_chat(
        db_session,
        group_a_id,
        (member.id, other.id),
        created_at=_CHANGED_BASE_TIME,
        chat_type="group",
        name="Group A",
        created_by=other.id,
    )
    await _changed_seed_chat(
        db_session,
        group_b_id,
        (member.id, other.id),
        created_at=_CHANGED_BASE_TIME,
        chat_type="group",
        name="Group B",
        created_by=other.id,
    )
    await _changed_seed_chat(
        db_session,
        group_c_id,
        (member.id, other.id),
        created_at=_CHANGED_BASE_TIME,
        chat_type="group",
        name="Group C",
        created_by=other.id,
    )
    await _changed_seed_receipt(db_session, group_a_id, member.id, _CHANGED_BASE_TIME)
    await _changed_seed_receipt(db_session, group_a_id, other.id, _CHANGED_BASE_TIME)
    await _changed_seed_receipt(db_session, group_b_id, member.id, _CHANGED_BASE_TIME)
    await _changed_seed_receipt(db_session, group_b_id, other.id, _CHANGED_BASE_TIME)

    repo = ChatRepository(db_session)
    assert await repo.remove_participant(group_a_id, member.id) == 1
    assert await _changed_participant_pairs(
        db_session, (group_a_id, group_b_id, group_c_id)
    ) == {
        (group_a_id, other.id),
        (group_b_id, member.id),
        (group_b_id, other.id),
        (group_c_id, member.id),
        (group_c_id, other.id),
    }
    assert await _changed_read_receipts(
        db_session, (group_a_id, group_b_id, group_c_id)
    ) == {
        (group_a_id, other.id): _CHANGED_BASE_TIME,
        (group_b_id, member.id): _CHANGED_BASE_TIME,
        (group_b_id, other.id): _CHANGED_BASE_TIME,
    }

    assert await repo.remove_participant(group_a_id, member.id) == 0
    assert await repo.remove_participant(group_c_id, member.id) == 1
    assert await _changed_participant_pairs(
        db_session, (group_a_id, group_b_id, group_c_id)
    ) == {
        (group_a_id, other.id),
        (group_b_id, member.id),
        (group_b_id, other.id),
        (group_c_id, other.id),
    }


@pytest.mark.asyncio
async def test_remove_participant_non_member_preserves_receipt_and_handles_rowcount(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Removing a non-member returns zero and does not delete existing receipts."""
    owner = await user_factory()
    non_member = await user_factory()
    group_id = _changed_ordered_uuids(1)[0]

    await _changed_seed_chat(
        db_session,
        group_id,
        (owner.id,),
        created_at=_CHANGED_BASE_TIME,
        chat_type="group",
        name="Solo Group",
        created_by=owner.id,
    )
    await _changed_seed_receipt(db_session, group_id, non_member.id, _CHANGED_BASE_TIME)

    repo = ChatRepository(db_session)
    assert await repo.remove_participant(group_id, non_member.id) == 0
    assert await _changed_read_receipts(db_session, (group_id,)) == {
        (group_id, non_member.id): _CHANGED_BASE_TIME,
    }

    negative_session = _ChangedRowcountSession(-1)
    assert (
        await ChatRepository(negative_session).remove_participant(
            group_id, non_member.id
        )
        == 0
    )
    assert negative_session.execute_calls == 1

    zero_session = _ChangedRowcountSession(0)
    assert (
        await ChatRepository(zero_session).remove_participant(group_id, non_member.id)
        == 0
    )
    assert zero_session.execute_calls == 1

    positive_session = _ChangedRowcountSession(2)
    assert (
        await ChatRepository(positive_session).remove_participant(group_id, owner.id)
        == 2
    )
    assert positive_session.execute_calls == 2


@pytest.mark.asyncio
async def test_remove_reaction_deletes_only_matching_row_and_is_idempotent(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Removing a reaction deletes only the exact message, user, and emoji row."""
    u1 = await user_factory()
    u2 = await user_factory()
    chat_id = _changed_ordered_uuids(1)[0]
    await _changed_seed_chat(
        db_session, chat_id, (u1.id, u2.id), created_at=_CHANGED_BASE_TIME
    )
    msg_a = await _changed_seed_message(
        db_session, chat_id, u1.id, "first", created_at=_CHANGED_BASE_TIME
    )
    msg_b = await _changed_seed_message(
        db_session,
        chat_id,
        u2.id,
        "second",
        created_at=_CHANGED_BASE_TIME + timedelta(seconds=5),
    )

    await _changed_seed_reaction(db_session, msg_a.id, u1.id, "👍")
    await _changed_seed_reaction(db_session, msg_a.id, u1.id, "❤️")
    await _changed_seed_reaction(db_session, msg_a.id, u2.id, "👍")
    await _changed_seed_reaction(db_session, msg_b.id, u1.id, "👍")

    repo = ChatRepository(db_session)
    assert await repo.remove_reaction(msg_a.id, u1.id, "👍") == 1
    assert await _changed_reaction_rows(db_session, (msg_a.id, msg_b.id)) == {
        (msg_a.id, u1.id, "❤️"),
        (msg_a.id, u2.id, "👍"),
        (msg_b.id, u1.id, "👍"),
    }
    assert await repo.remove_reaction(msg_a.id, u1.id, "👍") == 0
    assert await repo.remove_reaction(msg_b.id, u2.id, "🎉") == 0
    assert await _changed_reaction_rows(db_session, (msg_a.id, msg_b.id)) == {
        (msg_a.id, u1.id, "❤️"),
        (msg_a.id, u2.id, "👍"),
        (msg_b.id, u1.id, "👍"),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("rowcount", "expected"),
    [(-1, 0), (None, 0), (0, 0), (1, 1), (2, 2)],
)
async def test_remove_reaction_clamps_driver_rowcount(
    rowcount: int | None,
    expected: int,
) -> None:
    """Negative or missing driver rowcounts report zero removed reactions."""
    message_id, user_id = _changed_ordered_uuids(2)
    repo = ChatRepository(_ChangedRowcountSession(rowcount))

    assert await repo.remove_reaction(message_id, user_id, "👍") == expected


_GC_BASE_TIME = datetime(2026, 6, 15, 10, 0, 0, tzinfo=UTC)
_GC_NULL_CURSOR_TIME = datetime(1, 1, 1, tzinfo=UTC)


def _gc_uuid(number: int) -> uuid.UUID:
    return uuid.UUID(f"019c0000-0000-7000-8000-{number:012d}")


async def _gc_add_message(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    sender_id: uuid.UUID,
    *,
    created_at: datetime,
    message_id: uuid.UUID | None = None,
    content: str = "hello",
    read_status: bool = False,
    deleted_at: datetime | None = None,
    forwarded_from_chat_id: uuid.UUID | None = None,
) -> Message:
    message = Message(
        id=message_id if message_id is not None else uuid.uuid4(),
        chat_id=chat_id,
        sender_id=sender_id,
        content=content,
        created_at=created_at,
        read_status=read_status,
        deleted_at=deleted_at,
        forwarded_from_chat_id=forwarded_from_chat_id,
    )
    db_session.add(message)
    await db_session.flush()
    return message


def _gc_chat_map(
    rows: list[tuple[ChatDTO, int, uuid.UUID | None]],
) -> dict[uuid.UUID, tuple[ChatDTO, int, uuid.UUID | None]]:
    return {chat.id: (chat, unread, last_id) for chat, unread, last_id in rows}


@pytest.mark.asyncio
async def test_get_chats_empty_membership_and_outsider_isolation(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    viewer = await user_factory()
    outsider_a = await user_factory()
    outsider_b = await user_factory()
    repo = ChatRepository(db_session)

    empty_rows, empty_has_more, empty_cursor = await repo.get_chats_for_user(
        viewer.id, None, 10
    )
    assert empty_rows == []
    assert empty_has_more is False
    assert empty_cursor is None

    outsider_chat = Chat(
        id=_gc_uuid(1),
        chat_type="dm",
        participants=[outsider_a, outsider_b],
    )
    db_session.add(outsider_chat)
    await db_session.flush()
    await _gc_add_message(
        db_session,
        outsider_chat.id,
        outsider_a.id,
        created_at=_GC_BASE_TIME,
        message_id=_gc_uuid(101),
    )

    rows, has_more, next_cursor = await repo.get_chats_for_user(viewer.id, None, 10)
    assert rows == []
    assert has_more is False
    assert next_cursor is None


@pytest.mark.asyncio
async def test_get_chats_unread_counts_for_dm_and_group_and_receipts(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    viewer = await user_factory()
    dm_peer = await user_factory()
    group_owner = await user_factory()
    group_other = await user_factory()
    repo = ChatRepository(db_session)

    dm = Chat(
        id=_gc_uuid(10),
        chat_type="dm",
        participants=[viewer, dm_peer],
    )
    group = Chat(
        id=_gc_uuid(20),
        chat_type="group",
        name="Study Group",
        created_by=group_owner.id,
        participants=[viewer, group_owner, group_other],
    )
    empty_dm = Chat(
        id=_gc_uuid(30),
        chat_type="dm",
        participants=[viewer, dm_peer],
    )
    empty_group = Chat(
        id=_gc_uuid(40),
        chat_type="group",
        name="Quiet Room",
        created_by=group_owner.id,
        participants=[viewer, group_owner],
    )
    outsider_chat = Chat(
        id=_gc_uuid(50),
        chat_type="group",
        name="Hidden",
        created_by=group_owner.id,
        participants=[group_owner, group_other],
    )
    db_session.add_all([dm, group, empty_dm, empty_group, outsider_chat])
    await db_session.flush()

    t0 = _GC_BASE_TIME
    t1 = t0 + timedelta(minutes=1)
    t2 = t0 + timedelta(minutes=2)
    t3 = t0 + timedelta(minutes=3)

    # DM messages: two unread from peer (one forwarded from the group), one read
    # from peer, and one unread self-message.
    await _gc_add_message(
        db_session,
        dm.id,
        dm_peer.id,
        created_at=t0,
        read_status=False,
        forwarded_from_chat_id=group.id,
    )
    await _gc_add_message(
        db_session,
        dm.id,
        dm_peer.id,
        created_at=t1,
        read_status=False,
    )
    await _gc_add_message(
        db_session,
        dm.id,
        dm_peer.id,
        created_at=t2,
        read_status=True,
    )
    await _gc_add_message(
        db_session,
        dm.id,
        viewer.id,
        created_at=t3,
        read_status=False,
    )
    # A read receipt on a DM must not override Message.read_status counting.
    db_session.add(
        ChatReadReceipt(
            chat_id=dm.id,
            user_id=viewer.id,
            last_read_at=t3 + timedelta(hours=1),
        )
    )

    # Group messages: read_status must be ignored in favour of ChatReadReceipt.
    await _gc_add_message(
        db_session,
        group.id,
        group_owner.id,
        created_at=t0,
        read_status=True,
        forwarded_from_chat_id=dm.id,
    )
    await _gc_add_message(
        db_session,
        group.id,
        group_owner.id,
        created_at=t1,
        read_status=False,
    )
    await _gc_add_message(
        db_session,
        group.id,
        group_other.id,
        created_at=t2,
        read_status=False,
    )
    await _gc_add_message(
        db_session,
        group.id,
        viewer.id,
        created_at=t3,
        read_status=False,
    )
    await _gc_add_message(
        db_session,
        outsider_chat.id,
        group_owner.id,
        created_at=t3 + timedelta(minutes=1),
        read_status=False,
    )

    rows_before, has_more_before, cursor_before = await repo.get_chats_for_user(
        viewer.id, None, 20
    )
    assert has_more_before is False
    assert cursor_before is None
    by_id_before = _gc_chat_map(rows_before)
    assert set(by_id_before) == {dm.id, group.id, empty_dm.id, empty_group.id}
    assert by_id_before[dm.id][1] == 2
    assert by_id_before[group.id][1] == 3
    assert by_id_before[empty_dm.id][1] == 0
    assert by_id_before[empty_group.id][1] == 0
    assert by_id_before[empty_dm.id][2] is None
    assert by_id_before[empty_group.id][2] is None
    assert by_id_before[group.id][0].chat_type == "group"
    assert by_id_before[group.id][0].name == "Study Group"
    assert by_id_before[group.id][0].created_by == group_owner.id

    # Mark group read at t1: messages at t0 and t1 are read; only t2 remains unread.
    db_session.add(
        ChatReadReceipt(chat_id=group.id, user_id=viewer.id, last_read_at=t1)
    )
    await db_session.flush()

    viewer_rows, _, _ = await repo.get_chats_for_user(viewer.id, None, 20)
    viewer_map = _gc_chat_map(viewer_rows)
    assert viewer_map[dm.id][1] == 2
    assert viewer_map[group.id][1] == 1

    # Another group member has no receipt, so their unread count stays intact.
    other_rows, _, _ = await repo.get_chats_for_user(group_other.id, None, 20)
    other_map = _gc_chat_map(other_rows)
    assert other_map[group.id][1] == 3


@pytest.mark.asyncio
async def test_get_chats_last_message_breaks_timestamp_ties_by_highest_id(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    viewer = await user_factory()
    peer = await user_factory()
    repo = ChatRepository(db_session)

    chat_distinct = Chat(id=_gc_uuid(1), chat_type="dm", participants=[viewer, peer])
    chat_tied = Chat(id=_gc_uuid(2), chat_type="dm", participants=[viewer, peer])
    chat_newer_lower = Chat(id=_gc_uuid(3), chat_type="dm", participants=[viewer, peer])
    chat_deleted = Chat(id=_gc_uuid(4), chat_type="dm", participants=[viewer, peer])
    chat_empty = Chat(id=_gc_uuid(5), chat_type="dm", participants=[viewer, peer])
    outsider_chat = Chat(id=_gc_uuid(6), chat_type="dm", participants=[peer])
    db_session.add_all(
        [
            chat_distinct,
            chat_tied,
            chat_newer_lower,
            chat_deleted,
            chat_empty,
            outsider_chat,
        ]
    )
    await db_session.flush()

    t0 = _GC_BASE_TIME
    t1 = t0 + timedelta(minutes=1)
    t2 = t0 + timedelta(minutes=2)
    t3 = t0 + timedelta(minutes=3)

    # Insert oldest-first with ascending ids.
    await _gc_add_message(
        db_session, chat_distinct.id, peer.id, created_at=t0, message_id=_gc_uuid(11)
    )
    await _gc_add_message(
        db_session, chat_distinct.id, peer.id, created_at=t1, message_id=_gc_uuid(12)
    )
    distinct_last = await _gc_add_message(
        db_session, chat_distinct.id, peer.id, created_at=t2, message_id=_gc_uuid(13)
    )

    # Identical timestamps inserted in ascending id order must select highest id.
    await _gc_add_message(
        db_session, chat_tied.id, peer.id, created_at=t2, message_id=_gc_uuid(21)
    )
    await _gc_add_message(
        db_session, chat_tied.id, peer.id, created_at=t2, message_id=_gc_uuid(22)
    )
    tied_last = await _gc_add_message(
        db_session, chat_tied.id, peer.id, created_at=t2, message_id=_gc_uuid(23)
    )

    # Newer timestamp with lower id must beat older timestamp with higher id.
    await _gc_add_message(
        db_session,
        chat_newer_lower.id,
        peer.id,
        created_at=t0,
        message_id=_gc_uuid(39),
    )
    newer_lower_last = await _gc_add_message(
        db_session,
        chat_newer_lower.id,
        peer.id,
        created_at=t2,
        message_id=_gc_uuid(31),
    )

    # Deleted tombstone message remains the latest message id for the chat.
    await _gc_add_message(
        db_session, chat_deleted.id, peer.id, created_at=t0, message_id=_gc_uuid(41)
    )
    deleted_last = await _gc_add_message(
        db_session,
        chat_deleted.id,
        peer.id,
        created_at=t2,
        message_id=_gc_uuid(42),
        content="",
        deleted_at=t2,
    )

    await _gc_add_message(
        db_session, outsider_chat.id, peer.id, created_at=t3, message_id=_gc_uuid(99)
    )

    rows, has_more, next_cursor = await repo.get_chats_for_user(viewer.id, None, 20)
    assert has_more is False
    assert next_cursor is None
    by_id = _gc_chat_map(rows)
    assert set(by_id) == {
        chat_distinct.id,
        chat_tied.id,
        chat_newer_lower.id,
        chat_deleted.id,
        chat_empty.id,
    }
    assert by_id[chat_distinct.id][2] == distinct_last.id
    assert by_id[chat_tied.id][2] == tied_last.id
    assert by_id[chat_newer_lower.id][2] == newer_lower_last.id
    assert by_id[chat_deleted.id][2] == deleted_last.id
    assert by_id[chat_empty.id][2] is None


@pytest.mark.asyncio
async def test_get_chats_ordering_and_non_null_cursor_pagination(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    viewer = await user_factory()
    peer = await user_factory()
    repo = ChatRepository(db_session)

    # Insert tied chats in ascending id order so Chat.id.desc() reverses insertion order.
    older_chat = Chat(id=_gc_uuid(2), chat_type="dm", participants=[viewer, peer])
    tie_low = Chat(id=_gc_uuid(10), chat_type="dm", participants=[viewer, peer])
    tie_mid = Chat(id=_gc_uuid(20), chat_type="dm", participants=[viewer, peer])
    tie_high = Chat(id=_gc_uuid(30), chat_type="dm", participants=[viewer, peer])
    newest_chat = Chat(id=_gc_uuid(1), chat_type="dm", participants=[viewer, peer])
    empty_chat = Chat(id=_gc_uuid(99), chat_type="dm", participants=[viewer, peer])
    db_session.add_all(
        [older_chat, tie_low, tie_mid, tie_high, newest_chat, empty_chat]
    )
    await db_session.flush()

    t0 = _GC_BASE_TIME
    t2 = t0 + timedelta(minutes=2)
    t3 = t0 + timedelta(minutes=3)

    await _gc_add_message(db_session, older_chat.id, peer.id, created_at=t0)
    await _gc_add_message(db_session, tie_low.id, peer.id, created_at=t2)
    await _gc_add_message(db_session, tie_mid.id, peer.id, created_at=t2)
    await _gc_add_message(db_session, tie_high.id, peer.id, created_at=t2)
    await _gc_add_message(db_session, newest_chat.id, peer.id, created_at=t3)

    expected_order = [
        newest_chat.id,
        tie_high.id,
        tie_mid.id,
        tie_low.id,
        older_chat.id,
        empty_chat.id,
    ]

    full_rows, full_has_more, full_cursor = await repo.get_chats_for_user(
        viewer.id, None, 6
    )
    assert [chat.id for chat, _, _ in full_rows] == expected_order
    assert full_has_more is False
    assert full_cursor is None

    overflow_rows, overflow_has_more, overflow_cursor = await repo.get_chats_for_user(
        viewer.id, None, 5
    )
    assert [chat.id for chat, _, _ in overflow_rows] == expected_order[:5]
    assert overflow_has_more is True
    assert overflow_cursor is not None
    assert decode_datetime_cursor(overflow_cursor) == (t0, str(older_chat.id))

    page1, has_more1, cursor1 = await repo.get_chats_for_user(viewer.id, None, 2)
    assert [chat.id for chat, _, _ in page1] == [newest_chat.id, tie_high.id]
    assert has_more1 is True
    assert cursor1 is not None
    assert decode_datetime_cursor(cursor1) == (t2, str(tie_high.id))

    page2, has_more2, cursor2 = await repo.get_chats_for_user(viewer.id, cursor1, 2)
    assert [chat.id for chat, _, _ in page2] == [tie_mid.id, tie_low.id]
    assert has_more2 is True
    assert cursor2 is not None
    assert decode_datetime_cursor(cursor2) == (t2, str(tie_low.id))

    page3, has_more3, cursor3 = await repo.get_chats_for_user(viewer.id, cursor2, 2)
    assert [chat.id for chat, _, _ in page3] == [older_chat.id, empty_chat.id]
    assert has_more3 is False
    assert cursor3 is None

    single_rows, single_has_more, single_cursor = await repo.get_chats_for_user(
        viewer.id, cursor1, 1
    )
    assert [chat.id for chat, _, _ in single_rows] == [tie_mid.id]
    assert single_has_more is True
    assert single_cursor is not None
    assert decode_datetime_cursor(single_cursor) == (t2, str(tie_mid.id))

    viewer_id = viewer.id
    expected_first_two = [newest_chat.id, tie_high.id]
    db_session.expunge_all()
    loaded_chat_ids: list[uuid.UUID] = []

    def _gc_record_chat_load(target: Chat, _context: object) -> None:
        loaded_chat_ids.append(target.id)

    event.listen(Chat, "load", _gc_record_chat_load)
    try:
        capped_rows, capped_has_more, capped_cursor = await repo.get_chats_for_user(
            viewer_id, None, 1
        )
    finally:
        event.remove(Chat, "load", _gc_record_chat_load)
    assert [chat.id for chat, _, _ in capped_rows] == [expected_first_two[0]]
    assert capped_has_more is True
    assert capped_cursor is not None
    assert loaded_chat_ids == expected_first_two

    for bad_cursor in ("not-a-valid-cursor", "12345:not-a-uuid"):
        bad_rows, bad_has_more, _ = await repo.get_chats_for_user(
            viewer_id, bad_cursor, 2
        )
        assert [chat.id for chat, _, _ in bad_rows] == expected_first_two
        assert bad_has_more is True


@pytest.mark.asyncio
async def test_get_chats_null_last_message_cursor_pagination(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    viewer = await user_factory()
    peer = await user_factory()
    repo = ChatRepository(db_session)

    # active_chat intentionally has a lower id than every empty chat so omitting
    # the null-timestamp guard would pull it back on the null-tail page.
    active_chat = Chat(id=_gc_uuid(1), chat_type="dm", participants=[viewer, peer])
    empty_low = Chat(id=_gc_uuid(10), chat_type="dm", participants=[viewer, peer])
    empty_mid = Chat(id=_gc_uuid(20), chat_type="dm", participants=[viewer, peer])
    empty_high = Chat(id=_gc_uuid(30), chat_type="dm", participants=[viewer, peer])
    db_session.add_all([active_chat, empty_low, empty_mid, empty_high])
    await db_session.flush()

    await _gc_add_message(
        db_session,
        active_chat.id,
        peer.id,
        created_at=_GC_BASE_TIME,
    )

    page1, has_more1, cursor1 = await repo.get_chats_for_user(viewer.id, None, 2)
    assert [chat.id for chat, _, _ in page1] == [active_chat.id, empty_high.id]
    assert has_more1 is True
    assert cursor1 is not None
    assert decode_datetime_cursor(cursor1) == (
        _GC_NULL_CURSOR_TIME,
        str(empty_high.id),
    )

    page2, has_more2, cursor2 = await repo.get_chats_for_user(viewer.id, cursor1, 2)
    assert [chat.id for chat, _, _ in page2] == [empty_mid.id, empty_low.id]
    assert has_more2 is False
    assert cursor2 is None

    single_mid, has_more_mid, cursor_mid = await repo.get_chats_for_user(
        viewer.id, cursor1, 1
    )
    assert [chat.id for chat, _, _ in single_mid] == [empty_mid.id]
    assert has_more_mid is True
    assert cursor_mid is not None
    assert decode_datetime_cursor(cursor_mid) == (
        _GC_NULL_CURSOR_TIME,
        str(empty_mid.id),
    )

    single_low, has_more_low, cursor_low = await repo.get_chats_for_user(
        viewer.id, cursor_mid, 1
    )
    assert [chat.id for chat, _, _ in single_low] == [empty_low.id]
    assert has_more_low is False
    assert cursor_low is None

    exhausted_cursor = encode_datetime_cursor(_GC_NULL_CURSOR_TIME, str(empty_low.id))
    tail_rows, tail_has_more, tail_cursor = await repo.get_chats_for_user(
        viewer.id, exhausted_cursor, 2
    )
    assert tail_rows == []
    assert tail_has_more is False
    assert tail_cursor is None


@pytest.mark.asyncio
async def test_get_chats_hydrates_participant_avatar_urls(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    owner = await user_factory(
        full_name="Owner", avatar_url="/static/avatars/owner.png"
    )
    with_avatar = await user_factory(
        full_name="Peer One", avatar_url="/static/avatars/peer.png"
    )
    null_avatar = await user_factory(full_name="Peer Two", avatar_url=None)
    no_profile = await user_factory(
        full_name="Removed Profile", avatar_url="/static/avatars/old.png"
    )
    await db_session.execute(
        delete(UserProfile).where(UserProfile.user_id == no_profile.id)
    )

    dm = Chat(id=_gc_uuid(1), chat_type="dm", participants=[owner, with_avatar])
    group = Chat(
        id=_gc_uuid(2),
        chat_type="group",
        name="Avatars",
        created_by=owner.id,
        participants=[owner, null_avatar, no_profile],
    )
    db_session.add_all([dm, group])
    await db_session.flush()

    owner_id = owner.id
    with_avatar_id = with_avatar.id
    null_avatar_id = null_avatar.id
    no_profile_id = no_profile.id
    dm_id = dm.id
    group_id = group.id
    db_session.expunge_all()

    repo = ChatRepository(db_session)
    rows, has_more, next_cursor = await repo.get_chats_for_user(owner_id, None, 10)
    assert has_more is False
    assert next_cursor is None
    by_id = _gc_chat_map(rows)
    assert set(by_id) == {dm_id, group_id}

    dm_avatars = {p.id: p.avatar_url for p in by_id[dm_id][0].participants}
    assert dm_avatars == {
        owner_id: "/static/avatars/owner.png",
        with_avatar_id: "/static/avatars/peer.png",
    }

    group_avatars = {p.id: p.avatar_url for p in by_id[group_id][0].participants}
    assert group_avatars == {
        owner_id: "/static/avatars/owner.png",
        null_avatar_id: None,
        no_profile_id: None,
    }


_OTH_CHAT_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df01")
_OTH_OTHER_CHAT_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df02")
_OTH_OWNER_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df0a")
_OTH_LOW_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df0b")
_OTH_HIGH_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df0f")
_OTH_EARLIEST_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df05")
_OTH_MESSAGE_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df10")
_OTH_FIXED_NOW = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)


class _OthFakeScalars:
    def __init__(self, values: list[object]) -> None:
        self._values = values

    def all(self) -> list[object]:
        return list(self._values)


class _OthFakeResult:
    def __init__(
        self,
        *,
        row: tuple[object, ...] | None = None,
        scalars: list[object] | None = None,
    ) -> None:
        self._row = row
        self._scalars = list(scalars) if scalars is not None else []

    def one_or_none(self) -> tuple[object, ...] | None:
        return self._row

    def scalars(self) -> list[object]:
        return list(self._scalars)


class _OthScriptedSession:
    def __init__(
        self,
        *,
        dialect: str,
        in_tx: bool = True,
        execute_results: list[_OthFakeResult] | None = None,
        scalar_results: list[object] | None = None,
        scalar_list_results: list[list[object]] | None = None,
    ) -> None:
        self._dialect = dialect
        self._in_tx = in_tx
        self._execute_results = list(execute_results) if execute_results else []
        self._scalar_results = list(scalar_results) if scalar_results else []
        self._scalar_list_results = (
            list(scalar_list_results) if scalar_list_results else []
        )
        self.events: list[str] = []
        self.execute_params: list[Mapping[str, object] | None] = []
        self.added: list[object] = []

    def get_bind(self) -> SimpleNamespace:
        return SimpleNamespace(dialect=SimpleNamespace(name=self._dialect))

    def in_transaction(self) -> bool:
        return self._in_tx

    async def begin(self) -> None:
        self.events.append("begin")
        self._in_tx = True

    async def execute(
        self,
        statement: Executable,
        params: Mapping[str, object] | None = None,
    ) -> _OthFakeResult:
        del statement
        self.events.append("execute")
        self.execute_params.append(params)
        if self._execute_results:
            return self._execute_results.pop(0)
        return _OthFakeResult()

    async def scalar(self, statement: Executable) -> object:
        del statement
        self.events.append("scalar")
        return self._scalar_results.pop(0)

    async def scalars(self, statement: Executable) -> _OthFakeScalars:
        del statement
        self.events.append("scalars")
        values = self._scalar_list_results.pop(0) if self._scalar_list_results else []
        return _OthFakeScalars(values)

    def add(self, instance: object) -> None:
        self.events.append("add")
        self.added.append(instance)

    async def flush(self) -> None:
        self.events.append("flush")

    async def commit(self) -> None:
        self.events.append("commit")


class _OthBeforeDeleteSession:
    def __init__(
        self,
        real: AsyncSession,
        before_delete: Callable[[], Awaitable[None]],
    ) -> None:
        self._real = real
        self._before_delete = before_delete
        self._hook_ran = False

    def get_bind(self) -> object:
        return self._real.get_bind()

    def in_transaction(self) -> bool:
        return self._real.in_transaction()

    async def begin(self) -> object:
        return await self._real.begin()

    async def scalars(self, statement: Executable) -> object:
        return await self._real.scalars(statement)

    async def execute(
        self,
        statement: Executable,
        params: Mapping[str, object] | None = None,
    ) -> object:
        if not self._hook_ran:
            self._hook_ran = True
            await self._before_delete()
        if params is None:
            return await self._real.execute(statement)
        return await self._real.execute(statement, params)


async def _oth_make_group(
    db_session: AsyncSession,
    *members: User,
    name: str = "Group",
) -> Chat:
    chat = Chat(
        id=uuid.uuid4(),
        chat_type="group",
        name=name,
        participants=list(members),
        created_at=_OTH_FIXED_NOW,
        updated_at=_OTH_FIXED_NOW,
    )
    db_session.add(chat)
    await db_session.commit()
    return chat


async def _oth_make_message(
    db_session: AsyncSession,
    chat: Chat,
    sender: User,
    *,
    content: str = "text",
    reply_to_message_id: uuid.UUID | None = None,
    forwarded_from_name: str | None = None,
    read_status: bool = False,
    read_at: datetime | None = None,
    edited_at: datetime | None = None,
    deleted_at: datetime | None = None,
    created_at: datetime = _OTH_FIXED_NOW,
) -> Message:
    message = Message(
        id=uuid.uuid4(),
        chat_id=chat.id,
        sender_id=sender.id,
        content=content,
        reply_to_message_id=reply_to_message_id,
        forwarded_from_name=forwarded_from_name,
        read_status=read_status,
        read_at=read_at,
        edited_at=edited_at,
        deleted_at=deleted_at,
        created_at=created_at,
    )
    db_session.add(message)
    await db_session.commit()
    return message


async def _oth_make_receipt(
    db_session: AsyncSession,
    *,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
    key_digest: str,
    message_id: uuid.UUID | None,
    expires_at: datetime,
    receipt_id: uuid.UUID | None = None,
) -> ChatSendReceipt:
    receipt = ChatSendReceipt(
        id=receipt_id or uuid.uuid4(),
        chat_id=chat_id,
        user_id=user_id,
        key_digest=key_digest,
        message_id=message_id,
        completed_at=expires_at - timedelta(hours=24),
        expires_at=expires_at,
    )
    db_session.add(receipt)
    await db_session.commit()
    return receipt


def _oth_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value


@pytest.mark.asyncio
async def test_message_dto_without_senders_excludes_senders_and_nested_reply(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    alice = await user_factory(full_name="Alice")
    bob = await user_factory(full_name="Bob")
    chat = await _oth_make_group(db_session, alice, bob)
    ancestor = await _oth_make_message(db_session, chat, alice, content="ancestor")
    target = await _oth_make_message(
        db_session,
        chat,
        bob,
        content="target",
        reply_to_message_id=ancestor.id,
        created_at=_OTH_FIXED_NOW + timedelta(seconds=1),
    )
    read_at = _OTH_FIXED_NOW + timedelta(seconds=10)
    edited_at = _OTH_FIXED_NOW + timedelta(seconds=20)
    root = await _oth_make_message(
        db_session,
        chat,
        alice,
        content="root",
        reply_to_message_id=target.id,
        forwarded_from_name="Archive",
        read_status=True,
        read_at=read_at,
        edited_at=edited_at,
        created_at=_OTH_FIXED_NOW + timedelta(seconds=2),
    )
    db_session.expunge_all()

    rows = (
        await db_session.scalars(
            select(Message)
            .where(Message.id.in_([ancestor.id, target.id, root.id]))
            .options(
                selectinload(Message.attachments),
                selectinload(Message.reactions),
                selectinload(Message.sender),
                selectinload(Message.replied_to),
            )
        )
    ).all()
    loaded = {row.id: row for row in rows}
    assert loaded[root.id].sender is not None
    assert loaded[target.id].sender is not None
    assert loaded[root.id].replied_to is loaded[target.id]
    assert loaded[target.id].replied_to is loaded[ancestor.id]

    dto = _message_dto_without_senders(loaded[root.id])
    assert dto.id == root.id
    assert dto.chat_id == chat.id
    assert dto.sender_id == alice.id
    assert dto.content == "root"
    assert dto.forwarded_from_name == "Archive"
    assert dto.read_status is True
    assert dto.read_at is not None and _oth_utc(dto.read_at) == read_at
    assert dto.edited_at is not None and _oth_utc(dto.edited_at) == edited_at
    assert dto.deleted_at is None
    assert dto.sender is None
    assert dto.replied_to is not None
    assert dto.replied_to.id == target.id
    assert dto.replied_to.sender_id == bob.id
    assert dto.replied_to.content == "target"
    assert dto.replied_to.sender is None
    assert dto.replied_to.replied_to is None

    standalone = _message_dto_without_senders(loaded[ancestor.id])
    assert standalone.id == ancestor.id
    assert standalone.sender is None
    assert standalone.replied_to is None


@pytest.mark.asyncio
async def test_hydrate_message_senders_projects_missing_and_distinct_copies(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    named = await user_factory(full_name="Clara", is_active=True)
    unnamed = await user_factory(full_name=None, is_active=False)
    profileless = await user_factory(full_name="Hidden", is_active=True)
    await db_session.execute(
        delete(UserProfile).where(UserProfile.user_id == profileless.id)
    )
    await db_session.commit()
    missing_id = uuid.uuid4()

    stale_sender = ChatParticipantDTO(id=missing_id, full_name="Old Name")
    reply_msg = MessageDTO(
        id=uuid.uuid4(),
        chat_id=_OTH_CHAT_ID,
        sender_id=named.id,
        content="reply",
        created_at=_OTH_FIXED_NOW,
    )
    root_named = MessageDTO(
        id=uuid.uuid4(),
        chat_id=_OTH_CHAT_ID,
        sender_id=named.id,
        content="first",
        created_at=_OTH_FIXED_NOW,
        replied_to=reply_msg,
    )
    root_unnamed = MessageDTO(
        id=uuid.uuid4(),
        chat_id=_OTH_CHAT_ID,
        sender_id=unnamed.id,
        content="second",
        created_at=_OTH_FIXED_NOW,
    )
    root_profileless = MessageDTO(
        id=uuid.uuid4(),
        chat_id=_OTH_CHAT_ID,
        sender_id=profileless.id,
        content="third",
        created_at=_OTH_FIXED_NOW,
    )
    root_missing = MessageDTO(
        id=uuid.uuid4(),
        chat_id=_OTH_CHAT_ID,
        sender_id=missing_id,
        content="fourth",
        created_at=_OTH_FIXED_NOW,
        sender=stale_sender,
    )

    repo = ChatRepository(db_session)
    await repo._hydrate_message_senders(
        [root_named, root_unnamed, root_profileless, root_missing],
        include_root_senders=True,
    )

    assert root_named.sender == ChatParticipantDTO(
        id=named.id, is_active=True, full_name="Clara"
    )
    assert reply_msg.sender == ChatParticipantDTO(
        id=named.id, is_active=True, full_name="Clara"
    )
    assert root_named.sender is not reply_msg.sender
    root_named.sender.full_name = "Changed"
    assert reply_msg.sender.full_name == "Clara"
    assert root_unnamed.sender == ChatParticipantDTO(
        id=unnamed.id, is_active=False, full_name=None
    )
    assert root_profileless.sender == ChatParticipantDTO(
        id=profileless.id, is_active=True, full_name=None
    )
    assert root_missing.sender is None


@pytest.mark.asyncio
async def test_hydrate_message_senders_reply_only_and_empty_targets(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    author = await user_factory(full_name="Reply Author", is_active=False)
    empty_session = _OthScriptedSession(dialect="sqlite")
    standalone = MessageDTO(
        id=uuid.uuid4(),
        chat_id=_OTH_CHAT_ID,
        sender_id=author.id,
        content="alone",
        created_at=_OTH_FIXED_NOW,
    )
    await ChatRepository(empty_session)._hydrate_message_senders(
        [standalone], include_root_senders=False
    )
    assert empty_session.events == []
    assert standalone.sender is None

    quoted = MessageDTO(
        id=uuid.uuid4(),
        chat_id=_OTH_CHAT_ID,
        sender_id=author.id,
        content="quoted",
        created_at=_OTH_FIXED_NOW,
    )
    root = MessageDTO(
        id=uuid.uuid4(),
        chat_id=_OTH_CHAT_ID,
        sender_id=uuid.uuid4(),
        content="root",
        created_at=_OTH_FIXED_NOW,
        replied_to=quoted,
    )
    await ChatRepository(db_session)._hydrate_message_senders(
        [root], include_root_senders=False
    )
    assert root.sender is None
    assert quoted.sender == ChatParticipantDTO(
        id=author.id, is_active=False, full_name="Reply Author"
    )


@pytest.mark.asyncio
async def test_create_message_binds_sender_on_postgresql_before_add_and_flush() -> None:
    session = _OthScriptedSession(dialect="postgresql", in_tx=False)
    repo = ChatRepository(session)
    message = Message(
        id=_OTH_MESSAGE_ID,
        chat_id=_OTH_CHAT_ID,
        sender_id=_OTH_OWNER_ID,
        content="Hello",
        created_at=_OTH_FIXED_NOW,
        read_status=False,
    )

    dto = await repo.create_message(message)

    assert session.events == ["begin", "execute", "add", "flush"]
    assert session.execute_params == [{"uid": str(_OTH_OWNER_ID)}]
    assert session.added == [message]
    assert dto.id == _OTH_MESSAGE_ID
    assert dto.chat_id == _OTH_CHAT_ID
    assert dto.sender_id == _OTH_OWNER_ID
    assert dto.content == "Hello"
    assert dto.created_at == _OTH_FIXED_NOW
    assert dto.read_status is False


@pytest.mark.asyncio
async def test_create_message_on_postgresql_rejects_missing_sender_id() -> None:
    session = _OthScriptedSession(dialect="postgresql", in_tx=True)
    repo = ChatRepository(session)
    message = Message(
        id=_OTH_MESSAGE_ID,
        chat_id=_OTH_CHAT_ID,
        sender_id=None,
        content="Hello",
        created_at=_OTH_FIXED_NOW,
        read_status=False,
    )

    with pytest.raises(ValueError, match=r"^user_id is required for PostgreSQL"):
        await repo.create_message(message)

    assert session.events == []
    assert session.added == []


@pytest.mark.asyncio
async def test_create_message_persists_without_rls_call_off_postgresql(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    scripted = _OthScriptedSession(dialect="sqlite", in_tx=True)
    transient = Message(
        id=_OTH_MESSAGE_ID,
        chat_id=_OTH_CHAT_ID,
        sender_id=_OTH_OWNER_ID,
        content="Offline",
        created_at=_OTH_FIXED_NOW,
        read_status=False,
    )
    dto = await ChatRepository(scripted).create_message(transient)
    assert scripted.events == ["add", "flush"]
    assert scripted.execute_params == []
    assert dto.content == "Offline"

    sender = await user_factory()
    chat = await _oth_make_group(db_session, sender)
    saved_msg = Message(chat_id=chat.id, sender_id=sender.id, content="Stored")
    saved_dto = await ChatRepository(db_session).create_message(saved_msg)
    await db_session.commit()

    stored_content = await db_session.scalar(
        select(Message.content).where(Message.id == saved_dto.id)
    )
    assert stored_content == "Stored"
    assert saved_dto.chat_id == chat.id
    assert saved_dto.sender_id == sender.id
    assert saved_dto.read_status is False


@pytest.mark.asyncio
async def test_create_send_receipt_binds_rls_on_postgresql_and_never_commits() -> None:
    session = _OthScriptedSession(
        dialect="postgresql",
        in_tx=False,
        scalar_results=[_OTH_FIXED_NOW],
    )
    repo = ChatRepository(session)

    expires_at = await repo.create_send_receipt(
        _OTH_CHAT_ID, _OTH_OWNER_ID, "receipt-pg", _OTH_MESSAGE_ID
    )

    assert session.events == ["begin", "execute", "execute", "scalar", "add", "flush"]
    assert session.execute_params[0] == {"uid": str(_OTH_OWNER_ID)}
    assert expires_at == datetime(2026, 6, 2, 12, 0, tzinfo=UTC)
    assert len(session.added) == 1
    staged = session.added[0]
    assert isinstance(staged, ChatSendReceipt)
    assert staged.chat_id == _OTH_CHAT_ID
    assert staged.user_id == _OTH_OWNER_ID
    assert staged.key_digest == "receipt-pg"
    assert staged.message_id == _OTH_MESSAGE_ID
    assert staged.completed_at == _OTH_FIXED_NOW
    assert staged.expires_at == datetime(2026, 6, 2, 12, 0, tzinfo=UTC)


@pytest.mark.asyncio
async def test_create_send_receipt_replaces_expired_and_rejects_live_duplicate(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    owner = await user_factory()
    chat = await _oth_make_group(db_session, owner)
    first_msg = await _oth_make_message(db_session, chat, owner, content="first")
    second_msg = await _oth_make_message(db_session, chat, owner, content="second")
    repo = ChatRepository(db_session)

    live_expiry = await repo.create_send_receipt(
        chat.id, owner.id, "receipt-live", first_msg.id
    )
    await db_session.commit()
    stored_completed = await db_session.scalar(
        select(ChatSendReceipt.completed_at).where(
            ChatSendReceipt.chat_id == chat.id,
            ChatSendReceipt.user_id == owner.id,
            ChatSendReceipt.key_digest == "receipt-live",
        )
    )
    assert stored_completed is not None
    assert live_expiry == _oth_utc(stored_completed) + timedelta(hours=24)

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await repo.create_send_receipt(
                chat.id, owner.id, "receipt-live", second_msg.id
            )

    old_expired = await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="receipt-expired",
        message_id=first_msg.id,
        expires_at=datetime.now(UTC).replace(microsecond=0) - timedelta(days=2),
    )
    loaded = await db_session.get(ChatSendReceipt, old_expired.id)
    assert loaded is not None
    old_message_id = loaded.message_id

    await repo.create_send_receipt(chat.id, owner.id, "receipt-expired", second_msg.id)
    assert loaded in db_session
    assert loaded not in db_session.deleted
    assert loaded.message_id == old_message_id

    await db_session.commit()
    replacement_msg_id = await db_session.scalar(
        select(ChatSendReceipt.message_id).where(
            ChatSendReceipt.chat_id == chat.id,
            ChatSendReceipt.user_id == owner.id,
            ChatSendReceipt.key_digest == "receipt-expired",
        )
    )
    assert replacement_msg_id == second_msg.id


@pytest.mark.asyncio
async def test_get_send_receipt_returns_utc_expiry_for_live_expired_and_deleted(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    owner = await user_factory()
    chat = await _oth_make_group(db_session, owner)
    msg = await _oth_make_message(db_session, chat, owner)
    now = datetime.now(UTC).replace(microsecond=0)
    live_expires = now + timedelta(hours=12)
    past_expires = now - timedelta(days=3)

    await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="receipt-live",
        message_id=msg.id,
        expires_at=live_expires,
    )
    await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="receipt-tombstone",
        message_id=None,
        expires_at=past_expires,
    )
    repo = ChatRepository(db_session)

    live = await repo.get_send_receipt(chat.id, owner.id, "receipt-live")
    assert live is not None
    assert live.message_id == msg.id
    assert live.expires_at == live_expires
    assert live.expires_at.tzinfo is UTC
    assert live.observed_at.tzinfo is UTC
    assert live.observed_at < live.expires_at

    expired = await repo.get_send_receipt(chat.id, owner.id, "receipt-tombstone")
    assert expired is not None
    assert expired.message_id is None
    assert expired.expires_at == past_expires
    assert expired.expires_at.tzinfo is UTC
    assert expired.observed_at.tzinfo is UTC
    assert expired.observed_at > expired.expires_at

    assert await repo.get_send_receipt(chat.id, owner.id, "receipt-absent") is None

    pg_session = _OthScriptedSession(
        dialect="postgresql",
        in_tx=True,
        execute_results=[
            _OthFakeResult(),
            _OthFakeResult(
                row=(
                    _OTH_MESSAGE_ID,
                    datetime(2026, 6, 2, 12, 0),
                    datetime(2026, 6, 1, 12, 0),
                )
            ),
        ],
    )
    pg_state = await ChatRepository(pg_session).get_send_receipt(
        _OTH_CHAT_ID, _OTH_OWNER_ID, "receipt-pg"
    )
    assert pg_session.execute_params[0] == {"uid": str(_OTH_OWNER_ID)}
    assert pg_state is not None
    assert pg_state.message_id == _OTH_MESSAGE_ID
    assert pg_state.expires_at == datetime(2026, 6, 2, 12, 0, tzinfo=UTC)
    assert pg_state.observed_at == datetime(2026, 6, 1, 12, 0, tzinfo=UTC)


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_limit", [0, -1, -50])
async def test_prune_expired_send_receipts_rejects_non_positive_limit(
    bad_limit: int,
) -> None:
    session = _OthScriptedSession(dialect="postgresql", in_tx=True)
    with pytest.raises(ValueError, match=r"^Receipt cleanup limit must be positive$"):
        await ChatRepository(session).prune_expired_send_receipts(
            _OTH_CHAT_ID, _OTH_OWNER_ID, limit=bad_limit
        )
    assert session.events == []


@pytest.mark.asyncio
async def test_prune_expired_send_receipts_orders_caps_and_keeps_session_row(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    owner = await user_factory()
    peer = await user_factory()
    chat = await _oth_make_group(db_session, owner, peer)
    other_chat = await _oth_make_group(db_session, owner, name="Other")
    msg = await _oth_make_message(db_session, chat, owner)
    now = datetime.now(UTC).replace(microsecond=0)

    oldest = await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="oldest",
        message_id=msg.id,
        expires_at=now - timedelta(days=5),
    )
    tie_low = await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="tie-low",
        message_id=msg.id,
        expires_at=now - timedelta(days=3),
        receipt_id=_OTH_LOW_ID,
    )
    tie_high = await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="tie-high",
        message_id=msg.id,
        expires_at=now - timedelta(days=3),
        receipt_id=_OTH_HIGH_ID,
    )
    live = await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="live",
        message_id=msg.id,
        expires_at=now + timedelta(days=5),
    )
    other_scope = await _oth_make_receipt(
        db_session,
        chat_id=other_chat.id,
        user_id=owner.id,
        key_digest="other-chat",
        message_id=msg.id,
        expires_at=now - timedelta(days=6),
    )
    other_user = await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=peer.id,
        key_digest="other-user",
        message_id=msg.id,
        expires_at=now - timedelta(days=6),
    )
    loaded_oldest = await db_session.get(ChatSendReceipt, oldest.id)
    assert loaded_oldest is not None
    oldest_digest = loaded_oldest.key_digest

    repo = ChatRepository(db_session)
    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=1) == 1
    assert loaded_oldest in db_session
    assert loaded_oldest not in db_session.deleted
    assert loaded_oldest.key_digest == oldest_digest

    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=1) == 1
    remaining = set(await db_session.scalars(select(ChatSendReceipt.id)))
    assert remaining == {tie_high.id, live.id, other_scope.id, other_user.id}

    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=1) == 1
    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=1) == 0
    remaining = set(await db_session.scalars(select(ChatSendReceipt.id)))
    assert remaining == {live.id, other_scope.id, other_user.id}
    assert tie_low.id not in remaining

    db_session.add_all(
        [
            ChatSendReceipt(
                chat_id=chat.id,
                user_id=owner.id,
                key_digest=f"bulk-{index}",
                message_id=msg.id,
                completed_at=now - timedelta(days=4),
                expires_at=now - timedelta(days=3),
            )
            for index in range(102)
        ]
    )
    await db_session.commit()
    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=105) == 100
    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=105) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["chat_id", "user_id", "expires_at"])
async def test_prune_expired_send_receipts_rechecks_scope_and_expiry_on_delete(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    field: str,
) -> None:
    owner = await user_factory()
    peer = await user_factory()
    chat = await _oth_make_group(db_session, owner, peer)
    other_chat = await _oth_make_group(db_session, owner, name="Moved")
    msg = await _oth_make_message(db_session, chat, owner)
    now = datetime.now(UTC).replace(microsecond=0)
    expired = now - timedelta(days=2)
    renewed = now + timedelta(days=10)

    staying = await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="staying",
        message_id=msg.id,
        expires_at=expired,
    )
    changing = await _oth_make_receipt(
        db_session,
        chat_id=chat.id,
        user_id=owner.id,
        key_digest="changing",
        message_id=msg.id,
        expires_at=expired,
    )
    changes: dict[str, object] = {
        "chat_id": other_chat.id,
        "user_id": peer.id,
        "expires_at": renewed,
    }
    target_value = changes[field]

    async def mutate_before_delete() -> None:
        await db_session.execute(
            update(ChatSendReceipt)
            .where(ChatSendReceipt.id == changing.id)
            .values(**{field: target_value})
            .execution_options(synchronize_session=False)
        )

    wrapped = _OthBeforeDeleteSession(db_session, mutate_before_delete)
    deleted = await ChatRepository(wrapped).prune_expired_send_receipts(
        chat.id, owner.id
    )
    assert deleted == 1

    rows = (
        await db_session.execute(
            select(
                ChatSendReceipt.id,
                ChatSendReceipt.chat_id,
                ChatSendReceipt.user_id,
                ChatSendReceipt.expires_at,
            )
        )
    ).all()
    assert len(rows) == 1
    row_id, row_chat_id, row_user_id, row_expires_at = rows[0]
    assert row_id == changing.id
    assert row_id != staying.id
    if field == "chat_id":
        assert row_chat_id == other_chat.id
    elif field == "user_id":
        assert row_user_id == peer.id
    else:
        assert _oth_utc(row_expires_at) == renewed


@pytest.mark.asyncio
async def test_prune_expired_send_receipts_binds_rls_on_postgresql() -> None:
    empty_session = _OthScriptedSession(
        dialect="postgresql",
        in_tx=True,
        scalar_list_results=[[]],
    )
    assert (
        await ChatRepository(empty_session).prune_expired_send_receipts(
            _OTH_CHAT_ID, _OTH_OWNER_ID
        )
        == 0
    )
    assert empty_session.events == ["execute", "scalars"]
    assert empty_session.execute_params == [{"uid": str(_OTH_OWNER_ID)}]

    active_session = _OthScriptedSession(
        dialect="postgresql",
        in_tx=True,
        execute_results=[
            _OthFakeResult(),
            _OthFakeResult(scalars=[_OTH_LOW_ID, _OTH_HIGH_ID]),
        ],
        scalar_list_results=[[_OTH_LOW_ID, _OTH_HIGH_ID]],
    )
    assert (
        await ChatRepository(active_session).prune_expired_send_receipts(
            _OTH_CHAT_ID, _OTH_OWNER_ID
        )
        == 2
    )
    assert active_session.events == ["execute", "scalars", "execute"]
    assert active_session.execute_params[0] == {"uid": str(_OTH_OWNER_ID)}


@pytest.mark.asyncio
async def test_select_group_heir_breaks_joined_at_ties_by_user_id_with_index() -> None:
    metadata = MetaData()
    participants = Table(
        "chat_participants",
        metadata,
        Column("chat_id", UUID(as_uuid=True), primary_key=True),
        Column("user_id", UUID(as_uuid=True), primary_key=True),
        Column("joined_at", DateTime(timezone=True), nullable=False),
        Index("ix_oth_participants_chat_joined", "chat_id", "joined_at"),
    )
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(metadata.create_all)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)
        async with session_factory() as session:
            tied_time = _OTH_FIXED_NOW + timedelta(hours=1)
            later_time = _OTH_FIXED_NOW + timedelta(hours=2)
            rows = [
                (_OTH_CHAT_ID, _OTH_OWNER_ID, _OTH_FIXED_NOW),
                (_OTH_CHAT_ID, _OTH_HIGH_ID, tied_time),
                (_OTH_CHAT_ID, _OTH_LOW_ID, tied_time),
                (_OTH_CHAT_ID, _OTH_EARLIEST_ID, later_time),
                (_OTH_OTHER_CHAT_ID, _OTH_OWNER_ID, _OTH_FIXED_NOW),
                (_OTH_OTHER_CHAT_ID, _OTH_LOW_ID, tied_time),
                (_OTH_OTHER_CHAT_ID, _OTH_HIGH_ID, tied_time),
            ]
            for chat_id, user_id, joined_at in rows:
                await session.execute(
                    insert(participants).values(
                        chat_id=chat_id,
                        user_id=user_id,
                        joined_at=joined_at,
                    )
                )
            await session.commit()

            repo = ChatRepository(session)
            assert await repo.select_group_heir(_OTH_CHAT_ID, _OTH_OWNER_ID) == (
                _OTH_LOW_ID
            )
            assert await repo.select_group_heir(_OTH_OTHER_CHAT_ID, _OTH_OWNER_ID) == (
                _OTH_LOW_ID
            )
            assert await repo.select_group_heir(_OTH_CHAT_ID, _OTH_LOW_ID) == (
                _OTH_OWNER_ID
            )
            assert await repo.select_group_heir(uuid.uuid4(), _OTH_OWNER_ID) is None
    finally:
        await engine.dispose()
