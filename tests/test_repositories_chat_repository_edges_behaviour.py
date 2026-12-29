"""Behavioural tests for chat repository edge cases."""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import overload

import pytest
from sqlalchemy import Column, Index, MetaData, Table, event, insert, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import selectinload
from sqlalchemy.pool import StaticPool
from sqlalchemy.sql import Executable

import app.repositories.chat_repository as chat_module
from app.models import User
from app.models.chat import Chat, ChatReadReceipt, Message, chat_participants
from app.models.chat_send_receipt import ChatSendReceipt
from app.repositories.chat_repository import ChatRepository
from app.schemas.dtos.chat import ChatDTO
from app.utils.pagination import decode_datetime_cursor

_BASE_TIME = datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC)


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _ordered_uuid(number: int) -> uuid.UUID:
    return uuid.UUID(f"019c0000-0000-7000-8000-{number:012d}")


async def _seed_chat(
    db_session: AsyncSession,
    participant_ids: Sequence[uuid.UUID],
    *,
    chat_id: uuid.UUID | None = None,
    created_at: datetime = _BASE_TIME,
    chat_type: str = "dm",
    name: str | None = None,
    created_by: uuid.UUID | None = None,
) -> Chat:
    resolved_id = chat_id if chat_id is not None else uuid.uuid4()
    chat = Chat(
        id=resolved_id,
        chat_type=chat_type,
        name=name,
        created_by=created_by,
        created_at=created_at,
        updated_at=created_at,
    )
    db_session.add(chat)
    await db_session.flush()
    if participant_ids:
        await db_session.execute(
            insert(chat_participants),
            [
                {
                    "chat_id": resolved_id,
                    "user_id": user_id,
                    "joined_at": created_at,
                }
                for user_id in participant_ids
            ],
        )
    await db_session.flush()
    return chat


async def _seed_message(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    sender_id: uuid.UUID,
    content: str = "hello",
    *,
    created_at: datetime = _BASE_TIME,
    message_id: uuid.UUID | None = None,
    read_status: bool = False,
    read_at: datetime | None = None,
    deleted_at: datetime | None = None,
    reply_to_message_id: uuid.UUID | None = None,
    forwarded_from_chat_id: uuid.UUID | None = None,
) -> Message:
    message = Message(
        id=message_id if message_id is not None else uuid.uuid4(),
        chat_id=chat_id,
        sender_id=sender_id,
        content=content,
        created_at=created_at,
        read_status=read_status,
        read_at=read_at,
        deleted_at=deleted_at,
        reply_to_message_id=reply_to_message_id,
        forwarded_from_chat_id=forwarded_from_chat_id,
    )
    db_session.add(message)
    await db_session.flush()
    return message


@overload
async def _seed_receipt(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
    *,
    last_read_at: datetime,
) -> ChatReadReceipt: ...


@overload
async def _seed_receipt(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
    *,
    key_digest: str,
    message_id: uuid.UUID | None,
    expires_at: datetime,
    receipt_id: uuid.UUID | None = None,
) -> ChatSendReceipt: ...


async def _seed_receipt(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
    *,
    last_read_at: datetime | None = None,
    key_digest: str | None = None,
    message_id: uuid.UUID | None = None,
    expires_at: datetime | None = None,
    receipt_id: uuid.UUID | None = None,
) -> ChatReadReceipt | ChatSendReceipt:
    if key_digest is not None:
        if expires_at is None:
            raise ValueError("expires_at is required for send receipts")
        receipt: ChatReadReceipt | ChatSendReceipt = ChatSendReceipt(
            id=receipt_id or uuid.uuid4(),
            chat_id=chat_id,
            user_id=user_id,
            key_digest=key_digest,
            message_id=message_id,
            completed_at=expires_at - timedelta(hours=24),
            expires_at=expires_at,
        )
    else:
        if last_read_at is None:
            raise ValueError("last_read_at is required for read receipts")
        receipt = ChatReadReceipt(
            chat_id=chat_id,
            user_id=user_id,
            last_read_at=last_read_at,
        )
    db_session.add(receipt)
    await db_session.flush()
    return receipt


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
    return {(row.chat_id, row.user_id): _as_utc(row.last_read_at) for row in rows}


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


def _gc_chat_map(
    rows: list[tuple[ChatDTO, int, uuid.UUID | None]],
) -> dict[uuid.UUID, tuple[ChatDTO, int, uuid.UUID | None]]:
    return {chat.id: (chat, unread, last_id) for chat, unread, last_id in rows}


@asynccontextmanager
async def _indexed_sqlite_session(
    *indexes: tuple[str, tuple[str, ...]],
) -> AsyncIterator[tuple[AsyncSession, dict[str, Table]]]:
    """Yield an in-memory SQLite session with requested secondary indexes."""
    metadata = MetaData()
    users_tbl = Table(
        "users",
        metadata,
        *(
            Column(col.name, col.type, primary_key=col.primary_key, nullable=True)
            for col in User.__table__.columns
        ),
    )
    chats_tbl = Table(
        "chats",
        metadata,
        *(
            Column(col.name, col.type, primary_key=col.primary_key, nullable=True)
            for col in Chat.__table__.columns
        ),
        *(
            Index(f"ix_chats_{'_'.join(cols)}", *cols)
            for tbl, cols in indexes
            if tbl == "chats"
        ),
    )
    participants_tbl = Table(
        "chat_participants",
        metadata,
        *(
            Column(col.name, col.type, primary_key=col.primary_key, nullable=True)
            for col in chat_participants.columns
        ),
        *(
            Index(f"ix_participants_{'_'.join(cols)}", *cols)
            for tbl, cols in indexes
            if tbl == "chat_participants"
        ),
    )
    tables = {
        "users": users_tbl,
        "chats": chats_tbl,
        "chat_participants": participants_tbl,
    }
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(metadata.create_all)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)
        async with session_factory() as session:
            yield session, tables
    finally:
        await engine.dispose()


class _OthBeforeDeleteSession:
    """Mutate rows immediately before the first execute() call (SQLite DELETE).

    SQLite skips PostgreSQL's set_config execute call, so candidate selection
    uses scalars() and the first execute() is the DELETE. Guard against running
    this wrapper on PostgreSQL where set_config executes first.
    """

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
        if self._real.get_bind().dialect.name == "postgresql":
            raise AssertionError(
                "_OthBeforeDeleteSession assumes SQLite (no set_config execute)"
            )
        if not self._hook_ran:
            self._hook_ran = True
            await self._before_delete()
        if params is None:
            return await self._real.execute(statement)
        return await self._real.execute(statement, params)


@pytest.mark.asyncio
async def test_find_existing_dm_matches_pair_despite_other_chats(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """An older three-member direct chat does not shadow the exact two-member DM."""
    u1, u2, u3 = await user_factory(), await user_factory(), await user_factory()
    await _seed_chat(
        db_session,
        (u1.id, u2.id, u3.id),
        chat_id=_ordered_uuid(1),
        created_at=_BASE_TIME - timedelta(seconds=20),
    )
    target = await _seed_chat(
        db_session, (u1.id, u2.id), chat_id=_ordered_uuid(2), created_at=_BASE_TIME
    )

    found = await ChatRepository(db_session).find_existing_dm(u1.id, u2.id)

    assert found is not None
    assert found.id == target.id
    assert found.chat_type == "dm"
    assert {participant.id for participant in found.participants} == {u1.id, u2.id}


@pytest.mark.asyncio
async def test_find_existing_dm_returns_none_for_non_matching_chats(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """A one-member direct chat does not match a self-pair lookup."""
    solo = await user_factory()
    await _seed_chat(db_session, (solo.id,), chat_id=_ordered_uuid(1))

    assert await ChatRepository(db_session).find_existing_dm(solo.id, solo.id) is None


@pytest.mark.asyncio
async def test_find_existing_dm_breaks_created_at_ties_with_secondary_index() -> None:
    """With a (chat_type, created_at) index, ties still pick the lowest chat ID."""
    async with _indexed_sqlite_session(("chats", ("chat_type", "created_at"))) as (
        session,
        tables,
    ):
        u1_id, u2_id = _ordered_uuid(1), _ordered_uuid(2)
        low_id, high_id = _ordered_uuid(10), _ordered_uuid(20)
        await session.execute(
            insert(tables["users"]),
            [{"id": u1_id, "is_active": True}, {"id": u2_id, "is_active": True}],
        )
        await session.execute(
            insert(tables["chats"]),
            [
                {
                    "id": chat_id,
                    "chat_type": "dm",
                    "created_at": _BASE_TIME,
                    "updated_at": _BASE_TIME,
                }
                for chat_id in (high_id, low_id)
            ],
        )
        await session.execute(
            insert(tables["chat_participants"]),
            [
                {"chat_id": chat_id, "user_id": user_id, "joined_at": _BASE_TIME}
                for chat_id in (high_id, low_id)
                for user_id in (u1_id, u2_id)
            ],
        )
        await session.commit()

        found = await ChatRepository(session).find_existing_dm(u1_id, u2_id)
        assert found is not None
        assert found.id == low_id
        assert {participant.id for participant in found.participants} == {u1_id, u2_id}


@pytest.mark.asyncio
async def test_get_last_message_returns_tombstone_and_ignores_other_chat(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Latest message returns a newest tombstone and ignores newer cross-chat rows."""
    author, peer = await user_factory(), await user_factory()
    target_id, other_id = _ordered_uuid(1), _ordered_uuid(2)
    author_id, peer_id = author.id, peer.id

    await _seed_chat(db_session, (author_id, peer_id), chat_id=target_id)
    await _seed_chat(db_session, (author_id, peer_id), chat_id=other_id)
    await _seed_message(db_session, target_id, peer_id, "older")
    deleted = await _seed_message(
        db_session,
        target_id,
        peer_id,
        "",
        created_at=_BASE_TIME + timedelta(seconds=20),
        deleted_at=_BASE_TIME + timedelta(seconds=25),
    )
    deleted_id = deleted.id
    await _seed_message(
        db_session,
        other_id,
        peer_id,
        "elsewhere",
        created_at=_BASE_TIME + timedelta(seconds=60),
    )
    db_session.expunge_all()

    tombstone = await ChatRepository(db_session).get_last_message(
        target_id, user_id=author_id
    )
    assert tombstone is not None
    assert tombstone.id == deleted_id
    assert tombstone.content == ""
    assert tombstone.deleted_at is not None


@pytest.mark.asyncio
async def test_mark_messages_read_group_creates_advances_and_keeps_high_water_mark(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Group read marks leave Message flags untouched and never move backwards."""
    reader, sender = await user_factory(), await user_factory()
    group_id = _ordered_uuid(1)
    t1 = _BASE_TIME
    t2 = _BASE_TIME + timedelta(seconds=30)

    await _seed_chat(
        db_session,
        (reader.id, sender.id),
        chat_id=group_id,
        created_at=t1 - timedelta(seconds=60),
        chat_type="group",
        name="Study Group",
        created_by=sender.id,
    )
    await _seed_message(
        db_session, group_id, sender.id, "peer-1", created_at=t1 - timedelta(seconds=20)
    )
    current_time = t1
    monkeypatch.setattr(chat_module, "utc_now", lambda: current_time)
    repo = ChatRepository(db_session)

    first_read_at, first_affected = await repo.mark_messages_read(
        group_id, reader.id, "group"
    )
    assert (first_read_at, first_affected) == (t1, 1)
    assert await _changed_read_receipts(db_session, (group_id,)) == {
        (group_id, reader.id): t1
    }
    group_flags = (
        await db_session.execute(
            select(Message.read_status, Message.read_at).where(
                Message.chat_id == group_id
            )
        )
    ).all()
    assert all(row.read_status is False and row.read_at is None for row in group_flags)

    await _seed_message(
        db_session,
        group_id,
        sender.id,
        "after-mark",
        created_at=t1 + timedelta(seconds=5),
    )
    current_time = t2
    assert await repo.mark_messages_read(group_id, reader.id, "group") == (t2, 1)

    await _seed_message(
        db_session,
        group_id,
        sender.id,
        "between-t1-and-t2",
        created_at=t1 + timedelta(seconds=15),
    )
    current_time = t1
    assert await repo.mark_messages_read(group_id, reader.id, "group") == (t1, 0)
    assert await _changed_read_receipts(db_session, (group_id,)) == {
        (group_id, reader.id): t2
    }


@pytest.mark.asyncio
async def test_mark_messages_read_dm_updates_only_other_users_unread_messages(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Direct chat reads update only unread peer messages inside that chat."""
    reader, peer = await user_factory(), await user_factory()
    dm_id, other_dm_id = _ordered_uuid(1), _ordered_uuid(2)
    prior_read_at = _BASE_TIME - timedelta(seconds=90)
    mark_time = _BASE_TIME

    await _seed_chat(
        db_session, (reader.id, peer.id), chat_id=dm_id, created_at=prior_read_at
    )
    await _seed_chat(
        db_session, (reader.id, peer.id), chat_id=other_dm_id, created_at=prior_read_at
    )
    unread_1 = await _seed_message(
        db_session, dm_id, peer.id, "u1", created_at=prior_read_at
    )
    unread_2 = await _seed_message(
        db_session,
        dm_id,
        peer.id,
        "u2",
        created_at=prior_read_at + timedelta(seconds=5),
    )
    own = await _seed_message(
        db_session,
        dm_id,
        reader.id,
        "own",
        created_at=prior_read_at + timedelta(seconds=10),
    )
    already_read = await _seed_message(
        db_session,
        dm_id,
        peer.id,
        "already",
        created_at=prior_read_at + timedelta(seconds=15),
        read_status=True,
        read_at=prior_read_at,
    )
    other_dm_msg = await _seed_message(
        db_session, other_dm_id, peer.id, "elsewhere", created_at=prior_read_at
    )

    monkeypatch.setattr(chat_module, "utc_now", lambda: mark_time)
    repo = ChatRepository(db_session)

    assert await repo.mark_messages_read(dm_id, reader.id) == (mark_time, 2)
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
            _as_utc(row.read_at) if row.read_at is not None else None,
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
    assert await repo.mark_messages_read(dm_id, reader.id) == (mark_time, 0)


@pytest.mark.asyncio
async def test_remove_participant_scopes_membership_and_receipt_deletion(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Removing a member deletes only that member's receipt inside that chat."""
    member, other = await user_factory(), await user_factory()
    group_a_id, group_b_id = _ordered_uuid(1), _ordered_uuid(2)

    for chat_id, name in ((group_a_id, "Group A"), (group_b_id, "Group B")):
        await _seed_chat(
            db_session,
            (member.id, other.id),
            chat_id=chat_id,
            chat_type="group",
            name=name,
            created_by=other.id,
        )
        await _seed_receipt(db_session, chat_id, member.id, last_read_at=_BASE_TIME)
        await _seed_receipt(db_session, chat_id, other.id, last_read_at=_BASE_TIME)

    assert (
        await ChatRepository(db_session).remove_participant(group_a_id, member.id) == 1
    )
    assert await _changed_participant_pairs(db_session, (group_a_id, group_b_id)) == {
        (group_a_id, other.id),
        (group_b_id, member.id),
        (group_b_id, other.id),
    }
    assert await _changed_read_receipts(db_session, (group_a_id, group_b_id)) == {
        (group_a_id, other.id): _BASE_TIME,
        (group_b_id, member.id): _BASE_TIME,
        (group_b_id, other.id): _BASE_TIME,
    }


@pytest.mark.asyncio
async def test_remove_participant_non_member_preserves_receipt(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Removing a non-member returns zero and leaves existing receipts intact."""
    owner, non_member = await user_factory(), await user_factory()
    group_id = _ordered_uuid(1)
    await _seed_chat(
        db_session,
        (owner.id,),
        chat_id=group_id,
        chat_type="group",
        name="Solo Group",
        created_by=owner.id,
    )
    await _seed_receipt(db_session, group_id, non_member.id, last_read_at=_BASE_TIME)

    assert (
        await ChatRepository(db_session).remove_participant(group_id, non_member.id)
        == 0
    )
    assert await _changed_read_receipts(db_session, (group_id,)) == {
        (group_id, non_member.id): _BASE_TIME
    }


@pytest.mark.asyncio
async def test_get_chats_unread_counts_for_dm_and_group_and_receipts(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Forwarded messages stay scoped to their chat and DM receipts stay ignored."""
    viewer, dm_peer = await user_factory(), await user_factory()
    group_owner, group_other = await user_factory(), await user_factory()
    dm = await _seed_chat(
        db_session, (viewer.id, dm_peer.id), chat_id=_ordered_uuid(10)
    )
    group = await _seed_chat(
        db_session,
        (viewer.id, group_owner.id, group_other.id),
        chat_id=_ordered_uuid(20),
        chat_type="group",
        name="Study Group",
        created_by=group_owner.id,
    )
    t0, t1 = _BASE_TIME, _BASE_TIME + timedelta(minutes=1)
    t2, t3 = _BASE_TIME + timedelta(minutes=2), _BASE_TIME + timedelta(minutes=3)

    await _seed_message(
        db_session, dm.id, dm_peer.id, created_at=t0, forwarded_from_chat_id=group.id
    )
    await _seed_message(db_session, dm.id, dm_peer.id, created_at=t1)
    await _seed_message(db_session, dm.id, dm_peer.id, created_at=t2, read_status=True)
    await _seed_message(db_session, dm.id, viewer.id, created_at=t3)
    await _seed_receipt(
        db_session, dm.id, viewer.id, last_read_at=t3 + timedelta(hours=1)
    )

    await _seed_message(db_session, group.id, group_owner.id, created_at=t0)
    await _seed_message(db_session, group.id, group_owner.id, created_at=t1)
    await _seed_message(
        db_session,
        group.id,
        group_other.id,
        created_at=t2,
        read_status=True,
        forwarded_from_chat_id=dm.id,
    )
    await _seed_message(db_session, group.id, viewer.id, created_at=t3)
    await _seed_receipt(db_session, group.id, viewer.id, last_read_at=t1)

    rows, has_more, next_cursor = await ChatRepository(db_session).get_chats_for_user(
        viewer.id, None, 20
    )
    assert (has_more, next_cursor) == (False, None)
    by_id = _gc_chat_map(rows)
    assert set(by_id) == {dm.id, group.id}
    assert by_id[dm.id][1] == 2
    assert by_id[group.id][1] == 1


@pytest.mark.asyncio
async def test_get_chats_last_message_breaks_timestamp_ties_by_highest_id(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Identical timestamps inserted in ascending ID order select the highest ID."""
    viewer, peer = await user_factory(), await user_factory()
    chat_tied = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(2)
    )
    await _seed_message(db_session, chat_tied.id, peer.id, message_id=_ordered_uuid(21))
    await _seed_message(db_session, chat_tied.id, peer.id, message_id=_ordered_uuid(22))
    tied_last = await _seed_message(
        db_session, chat_tied.id, peer.id, message_id=_ordered_uuid(23)
    )

    rows, has_more, next_cursor = await ChatRepository(db_session).get_chats_for_user(
        viewer.id, None, 20
    )
    assert (has_more, next_cursor) == (False, None)
    by_id = _gc_chat_map(rows)
    assert set(by_id) == {chat_tied.id}
    assert by_id[chat_tied.id][2] == tied_last.id


@pytest.mark.asyncio
async def test_get_chats_ordering_and_non_null_cursor_pagination(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Keyset pagination handles ties, limit+1 loading, and malformed cursors."""
    viewer, peer = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    t0 = _BASE_TIME
    t2, t3 = t0 + timedelta(minutes=2), t0 + timedelta(minutes=3)

    older_chat = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(2)
    )
    tie_low = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(10)
    )
    tie_mid = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(20)
    )
    tie_high = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(30)
    )
    newest_chat = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(1)
    )

    await _seed_message(db_session, older_chat.id, peer.id, created_at=t0)
    for chat in (tie_low, tie_mid, tie_high):
        await _seed_message(db_session, chat.id, peer.id, created_at=t2)
    await _seed_message(db_session, newest_chat.id, peer.id, created_at=t3)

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
    assert [chat.id for chat, _, _ in page3] == [older_chat.id]
    assert (has_more3, cursor3) == (False, None)

    viewer_id = viewer.id
    expected_first_two = [newest_chat.id, tie_high.id]
    db_session.expunge_all()
    loaded_chat_ids: list[uuid.UUID] = []

    def _record_load(target: Chat, _context: object) -> None:
        loaded_chat_ids.append(target.id)

    event.listen(Chat, "load", _record_load)
    try:
        capped_rows, capped_has_more, capped_cursor = await repo.get_chats_for_user(
            viewer_id, None, 1
        )
    finally:
        event.remove(Chat, "load", _record_load)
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
    """Empty chats sort deterministically after active chats without looping back."""
    viewer, peer = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)

    # active_chat has a lower ID than every empty chat so omitting the null guard
    # would pull it back on the null-tail pages.
    active_chat = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(1)
    )
    empty_floor = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(5)
    )
    empty_low = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(10)
    )
    empty_mid = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(20)
    )
    empty_high = await _seed_chat(
        db_session, (viewer.id, peer.id), chat_id=_ordered_uuid(30)
    )
    await _seed_message(db_session, active_chat.id, peer.id)

    page1, has_more1, cursor1 = await repo.get_chats_for_user(viewer.id, None, 2)
    assert [chat.id for chat, _, _ in page1] == [active_chat.id, empty_high.id]
    assert has_more1 is True
    assert cursor1 is not None

    page2, has_more2, cursor2 = await repo.get_chats_for_user(viewer.id, cursor1, 2)
    assert [chat.id for chat, _, _ in page2] == [empty_mid.id, empty_low.id]
    assert has_more2 is True
    assert cursor2 is not None

    assert await repo.remove_participant(empty_floor.id, viewer.id) == 1
    tail_rows, tail_has_more, tail_cursor = await repo.get_chats_for_user(
        viewer.id, cursor2, 2
    )
    assert (tail_rows, tail_has_more, tail_cursor) == ([], False, None)


@pytest.mark.asyncio
async def test_get_message_by_id_omits_nested_reply_chain(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """get_message_by_id strips nested replied_to even when preloaded in session."""
    alice, bob = (
        await user_factory(full_name="Alice"),
        await user_factory(full_name="Bob"),
    )
    chat = await _seed_chat(
        db_session, (alice.id, bob.id), chat_type="group", name="Group"
    )
    ancestor = await _seed_message(db_session, chat.id, alice.id, "ancestor")
    target = await _seed_message(
        db_session,
        chat.id,
        bob.id,
        "target",
        reply_to_message_id=ancestor.id,
        created_at=_BASE_TIME + timedelta(seconds=1),
    )
    root = await _seed_message(
        db_session,
        chat.id,
        alice.id,
        "root",
        reply_to_message_id=target.id,
        created_at=_BASE_TIME + timedelta(seconds=2),
    )
    db_session.expunge_all()

    rows = (
        await db_session.scalars(
            select(Message)
            .where(Message.id.in_([ancestor.id, target.id, root.id]))
            .options(
                selectinload(Message.attachments),
                selectinload(Message.reactions),
                selectinload(Message.replied_to),
            )
        )
    ).all()
    loaded = {row.id: row for row in rows}
    assert loaded[root.id].replied_to is loaded[target.id]
    assert loaded[target.id].replied_to is loaded[ancestor.id]

    dto = await ChatRepository(db_session).get_message_by_id(root.id, user_id=alice.id)
    assert dto is not None
    assert dto.id == root.id
    assert dto.replied_to is not None
    assert dto.replied_to.id == target.id
    assert dto.replied_to.replied_to is None


@pytest.mark.asyncio
async def test_get_message_by_id_returns_distinct_sender_copies_for_self_reply(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Self-reply projections return independent sender DTO copies."""
    author = await user_factory(full_name="Clara", is_active=True)
    chat = await _seed_chat(db_session, (author.id,), chat_type="group", name="Group")
    original = await _seed_message(db_session, chat.id, author.id, "original")
    reply = await _seed_message(
        db_session,
        chat.id,
        author.id,
        "reply",
        reply_to_message_id=original.id,
        created_at=_BASE_TIME + timedelta(seconds=1),
    )
    author_id, reply_id = author.id, reply.id
    db_session.expunge_all()

    dto = await ChatRepository(db_session).get_message_by_id(
        reply_id, user_id=author_id
    )
    assert dto is not None
    assert dto.replied_to is not None
    assert dto.sender is not None
    assert dto.replied_to.sender is not None
    assert dto.sender is not dto.replied_to.sender
    dto.sender.full_name = "Changed"
    assert dto.replied_to.sender.full_name == "Clara"


@pytest.mark.asyncio
async def test_create_send_receipt_replaces_expired_and_rejects_live_duplicate(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Live duplicate receipts fail uniqueness while expired ones are replaced."""
    owner = await user_factory()
    chat = await _seed_chat(db_session, (owner.id,), chat_type="group", name="Group")
    first_msg = await _seed_message(db_session, chat.id, owner.id, "first")
    second_msg = await _seed_message(db_session, chat.id, owner.id, "second")
    repo = ChatRepository(db_session)

    await repo.create_send_receipt(chat.id, owner.id, "receipt-live", first_msg.id)
    await db_session.commit()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await repo.create_send_receipt(
                chat.id, owner.id, "receipt-live", second_msg.id
            )

    old_expired = await _seed_receipt(
        db_session,
        chat.id,
        owner.id,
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
async def test_prune_expired_send_receipts_orders_caps_and_keeps_session_row(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Cleanup breaks expiry ties by ID, keeps rows unsynced, and caps at 100."""
    owner, peer = await user_factory(), await user_factory()
    chat = await _seed_chat(
        db_session, (owner.id, peer.id), chat_type="group", name="Group"
    )
    other_chat = await _seed_chat(
        db_session, (owner.id,), chat_type="group", name="Other"
    )
    msg = await _seed_message(db_session, chat.id, owner.id)
    now = datetime.now(UTC).replace(microsecond=0)
    tie_low_id, tie_high_id = _ordered_uuid(1), _ordered_uuid(2)

    seeded: dict[str, ChatSendReceipt] = {}
    for digest, target_chat, target_user, days, receipt_id in (
        ("oldest", chat.id, owner.id, -5, None),
        ("tie-low", chat.id, owner.id, -3, tie_low_id),
        ("tie-high", chat.id, owner.id, -3, tie_high_id),
        ("live", chat.id, owner.id, 5, None),
        ("other-chat", other_chat.id, owner.id, -6, None),
        ("other-user", chat.id, peer.id, -6, None),
    ):
        seeded[digest] = await _seed_receipt(
            db_session,
            target_chat,
            target_user,
            key_digest=digest,
            message_id=msg.id,
            expires_at=now + timedelta(days=days),
            receipt_id=receipt_id,
        )
    loaded_oldest = await db_session.get(ChatSendReceipt, seeded["oldest"].id)
    assert loaded_oldest is not None
    oldest_digest = loaded_oldest.key_digest

    repo = ChatRepository(db_session)
    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=1) == 1
    assert loaded_oldest in db_session
    assert loaded_oldest not in db_session.deleted
    assert loaded_oldest.key_digest == oldest_digest

    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=1) == 1
    remaining = set(await db_session.scalars(select(ChatSendReceipt.id)))
    assert remaining == {
        seeded["tie-high"].id,
        seeded["live"].id,
        seeded["other-chat"].id,
        seeded["other-user"].id,
    }
    assert seeded["tie-low"].id not in remaining

    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=1) == 1
    assert await repo.prune_expired_send_receipts(chat.id, owner.id, limit=1) == 0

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
    chat = await _seed_chat(
        db_session, (owner.id, peer.id), chat_type="group", name="Group"
    )
    other_chat = await _seed_chat(
        db_session, (owner.id,), chat_type="group", name="Moved"
    )
    msg = await _seed_message(db_session, chat.id, owner.id)
    now = datetime.now(UTC).replace(microsecond=0)
    expired = now - timedelta(days=2)
    renewed = now + timedelta(days=10)

    staying = await _seed_receipt(
        db_session,
        chat.id,
        owner.id,
        key_digest="staying",
        message_id=msg.id,
        expires_at=expired,
    )
    changing = await _seed_receipt(
        db_session,
        chat.id,
        owner.id,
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
        assert _as_utc(row_expires_at) == renewed


@pytest.mark.asyncio
async def test_select_group_heir_breaks_joined_at_ties_by_user_id_with_index() -> None:
    """With a (chat_id, joined_at) index, ties still pick the lowest user ID."""
    async with _indexed_sqlite_session(
        ("chat_participants", ("chat_id", "joined_at"))
    ) as (session, tables):
        chat_id = _ordered_uuid(1)
        owner_id, low_id, high_id, latest_id = (
            _ordered_uuid(10),
            _ordered_uuid(11),
            _ordered_uuid(15),
            _ordered_uuid(5),
        )
        tied_time = _BASE_TIME + timedelta(hours=1)
        later_time = _BASE_TIME + timedelta(hours=2)
        await session.execute(
            insert(tables["chat_participants"]),
            [
                {"chat_id": chat_id, "user_id": user_id, "joined_at": joined_at}
                for user_id, joined_at in (
                    (owner_id, _BASE_TIME),
                    (high_id, tied_time),
                    (low_id, tied_time),
                    (latest_id, later_time),
                )
            ],
        )
        await session.commit()

        assert (
            await ChatRepository(session).select_group_heir(chat_id, owner_id) == low_id
        )
