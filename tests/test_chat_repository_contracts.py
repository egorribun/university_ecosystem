"""Chat repository contracts: what each query returns, changes and reports."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from sqlalchemy import delete, select, update

from app.core.constants import ANONYMIZED_USER_CREDENTIAL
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
from app.models.notifications import Notification
from app.repositories import chat_repository
from app.repositories.chat_repository import ChatRepository

_BASE = datetime.now(UTC).replace(microsecond=0) - timedelta(hours=1)


@pytest.fixture
def repo(db_session) -> ChatRepository:
    return ChatRepository(db_session)


@pytest.fixture
def make_chat(db_session):
    async def _make(
        *members: Any,
        kind: str = "group",
        name: str | None = None,
        minutes: int = 0,
        chat_id: uuid.UUID | None = None,
    ) -> Chat:
        chat = Chat(
            id=chat_id or uuid.uuid4(),
            chat_type=kind,
            name=name,
            participants=list(members),
            created_at=_BASE,
            updated_at=_BASE + timedelta(minutes=minutes),
        )
        db_session.add(chat)
        await db_session.commit()
        return chat

    return _make


@pytest.fixture
def post(db_session):
    async def _post(
        chat: Chat,
        sender: Any,
        *,
        seconds: int = 0,
        message_id: uuid.UUID | None = None,
        **fields: Any,
    ) -> Message:
        message = Message(
            id=message_id or uuid.uuid4(),
            chat_id=chat.id,
            sender_id=sender.id,
            content="text",
            created_at=_BASE + timedelta(seconds=seconds),
            **fields,
        )
        db_session.add(message)
        await db_session.commit()
        return message

    return _post


@pytest.fixture
def spans(monkeypatch: pytest.MonkeyPatch) -> InMemorySpanExporter:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(chat_repository, "_tracer", provider.get_tracer("tests"))
    return exporter


def _recorded(exporter: InMemorySpanExporter) -> list[tuple[str, dict[str, Any]]]:
    return [
        (span.name, dict(span.attributes or {}))
        for span in exporter.get_finished_spans()
    ]


def _uuid(number: int) -> uuid.UUID:
    return uuid.UUID(int=number)


@pytest.mark.asyncio
async def test_each_traced_lookup_names_its_span_and_subjects(
    user_factory, make_chat, repo, spans
):
    me = await user_factory(full_name="Maria Orlova")
    peer = await user_factory(full_name="Anton Petrov")
    chat = await make_chat(me, peer, kind="dm")

    assert await repo.check_participant(chat.id, me.id) is True
    assert len((await repo.get_chats_for_user(me.id, None, 5))[0]) == 1
    await repo.search_chats(me.id, ["anton"], 5)

    assert _recorded(spans) == [
        (
            "chat_repository.check_participant",
            {"chat.id": str(chat.id), "user.id": str(me.id)},
        ),
        (
            "chat_repository.get_chats_for_user",
            {"user.id": str(me.id), "chat.limit": 5, "chat.result_count": 1},
        ),
        ("chat_repository.search_chats", {"user.id": str(me.id)}),
    ]


@pytest.mark.asyncio
async def test_chat_list_takes_the_higher_id_of_two_messages_of_one_instant(
    user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer, kind="dm")
    await post(chat, peer, message_id=_uuid(2), seconds=5)
    await post(chat, peer, message_id=_uuid(1), seconds=5)
    # An older message with the highest id is neither the last one nor first.
    await post(chat, peer, message_id=_uuid(9), seconds=1)

    items, has_more, cursor = await repo.get_chats_for_user(me.id, None, 20)
    last = await repo.get_last_message(chat.id)

    assert [(dto.id, unread, last_id) for dto, unread, last_id in items] == [
        (chat.id, 3, _uuid(2))
    ]
    assert (has_more, cursor) == (False, None)
    assert last is not None
    assert last.id == _uuid(2)


@pytest.mark.asyncio
async def test_group_unread_is_counted_per_group_after_the_readers_mark(
    db_session, user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    marked = await make_chat(me, peer, name="marked")
    unmarked = await make_chat(me, peer, name="unmarked")
    for seconds in (1, 2, 3):
        await post(marked, peer, seconds=seconds, read_status=True)
    await post(marked, me, seconds=4)
    await post(unmarked, peer, seconds=1, read_status=True)
    db_session.add_all(
        [
            ChatReadReceipt(
                chat_id=marked.id,
                user_id=me.id,
                last_read_at=_BASE + timedelta(seconds=2),
            ),
            # Another member's mark says nothing about what the reader has seen.
            ChatReadReceipt(
                chat_id=unmarked.id,
                user_id=peer.id,
                last_read_at=_BASE + timedelta(seconds=9),
            ),
        ]
    )
    await db_session.commit()

    items, _, _ = await repo.get_chats_for_user(me.id, None, 20)

    assert {dto.id: unread for dto, unread, _ in items} == {
        marked.id: 1,
        unmarked.id: 1,
    }
    assert await repo.get_unread_count(marked.id, me.id, "group") == 1
    assert await repo.get_unread_count(unmarked.id, me.id, "group") == 1


@pytest.mark.asyncio
async def test_marking_a_group_read_counts_newer_messages_and_never_moves_back(
    db_session, user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer)
    mark = datetime.now(UTC).replace(microsecond=0) + timedelta(days=1)
    await post(chat, peer, seconds=1)
    db_session.add(ChatReadReceipt(chat_id=chat.id, user_id=me.id, last_read_at=mark))
    await db_session.commit()
    later = Message(
        chat_id=chat.id,
        sender_id=peer.id,
        content="at the mark",
        created_at=mark,
    )
    db_session.add(later)
    await db_session.commit()

    _, affected = await repo.mark_messages_read(chat.id, me.id, "group")
    await db_session.commit()

    assert affected == 0
    stored = await db_session.scalar(
        select(ChatReadReceipt.last_read_at).where(
            ChatReadReceipt.chat_id == chat.id, ChatReadReceipt.user_id == me.id
        )
    )
    assert stored.replace(tzinfo=UTC) == mark


@pytest.mark.asyncio
async def test_a_first_read_mark_stores_chat_member_and_time(
    db_session, user_factory, make_chat, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer)

    await repo.seed_read_receipt(chat.id, me.id, _BASE)
    await db_session.commit()

    rows = (
        await db_session.execute(
            select(
                ChatReadReceipt.chat_id,
                ChatReadReceipt.user_id,
                ChatReadReceipt.last_read_at,
            )
        )
    ).all()
    assert [(row[0], row[1], row[2].replace(tzinfo=UTC)) for row in rows] == [
        (chat.id, me.id, _BASE)
    ]


@pytest.mark.asyncio
async def test_a_message_and_its_reaction_are_addressed_by_every_key(
    db_session, user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer)
    other_chat = await make_chat(me, peer, name="other")
    first = await post(chat, me)
    second = await post(chat, me)
    keys = [
        (first.id, me.id, "👍"),
        (first.id, me.id, "🎉"),
        (first.id, peer.id, "👍"),
        (second.id, me.id, "👍"),
    ]
    db_session.add_all(
        MessageReaction(message_id=message, user_id=user, emoji=emoji)
        for message, user, emoji in keys
    )
    await db_session.commit()

    assert await repo.message_exists_in_chat(second.id, chat.id) is True
    assert await repo.message_exists_in_chat(second.id, other_chat.id) is False
    assert await repo.message_exists_in_chat(uuid.uuid4(), chat.id) is False
    assert await repo.remove_reaction(first.id, me.id, "👍") == 1
    left = (
        await db_session.execute(
            select(
                MessageReaction.message_id,
                MessageReaction.user_id,
                MessageReaction.emoji,
            )
        )
    ).all()
    assert {tuple(row) for row in left} == set(keys[1:])
    users = await repo.get_users_by_ids([me.id, peer.id])
    assert {user.id for user in users} == {me.id, peer.id}


@pytest.mark.asyncio
async def test_loaded_messages_carry_senders_attachments_and_quotes(
    db_session, user_factory, make_chat, post, repo
):
    me = await user_factory(full_name="Maria Orlova")
    peer = await user_factory(full_name="Anton Petrov")
    chat = await make_chat(me, peer, kind="dm")
    quoted = await post(chat, peer, seconds=1)
    reply = await post(chat, me, seconds=2, reply_to_message_id=quoted.id)
    db_session.add(
        Attachment(
            message_id=reply.id,
            url="https://files.example.test/a.pdf",
            file_type="file",
            filename="a.pdf",
            size=3,
        )
    )
    db_session.add(MessageReaction(message_id=reply.id, user_id=peer.id, emoji="👍"))
    await db_session.commit()
    reply_id, chat_id, me_id, peer_id = reply.id, chat.id, me.id, peer.id

    db_session.expunge_all()
    messages, _, _ = await repo.get_messages(chat_id, None, 10)
    newest = messages[0]
    assert newest.replied_to is not None
    assert newest.replied_to.sender is not None
    assert newest.replied_to.sender.full_name == "Anton Petrov"
    assert [item.filename for item in newest.attachments] == ["a.pdf"]
    assert [item.emoji for item in newest.reactions] == ["👍"]

    db_session.expunge_all()
    last = await repo.get_last_message(chat_id)
    assert last is not None
    assert (last.id, last.sender_id) == (reply_id, me_id)
    assert last.sender is not None
    assert [item.filename for item in last.attachments] == ["a.pdf"]

    db_session.expunge_all()
    one = await repo.get_message_by_id(reply_id)
    assert one is not None
    assert one.replied_to is not None
    assert (one.replied_to.sender_id, len(one.attachments)) == (peer_id, 1)


@pytest.mark.asyncio
async def test_history_pages_newest_first_by_instant_then_id(
    user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer, kind="dm")
    for number, seconds in ((2, 5), (3, 5), (4, 5), (9, 1), (1, 8)):
        await post(chat, peer, message_id=_uuid(number), seconds=seconds)

    seen: list[uuid.UUID] = []
    cursor = None
    for _ in range(5):
        page, has_more, cursor = await repo.get_messages(chat.id, cursor, 1)
        seen.extend(message.id for message in page)

    assert seen == [_uuid(number) for number in (1, 4, 3, 2, 9)]
    assert (has_more, cursor) == (False, None)


@pytest.mark.asyncio
async def test_chat_search_folds_case_and_yo(db_session, user_factory, make_chat, repo):
    me = await user_factory(full_name="Maria Orlova")
    group = await make_chat(me, name="Алёнушка")

    connection = await db_session.connection()
    raw = await connection.get_raw_connection()
    # SQLite folds ASCII only; PostgreSQL folds every letter.
    await raw.driver_connection.create_function("lower", 1, _fold_lower)
    for word in ("аленушка", "алену"):
        rows = await repo.search_chats(me.id, [word], 5)
        assert [(row.chat_id, row.rank) for row in rows] == [(group.id, 0)]


def _fold_lower(value: str | None) -> str | None:
    return None if value is None else value.lower()


@pytest.mark.asyncio
async def test_receipt_cleanup_removes_the_oldest_expired_rows_of_one_member(
    db_session, user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer)
    other_chat = await make_chat(me, peer, name="other")
    long_ago = datetime.now(UTC) - timedelta(days=10)
    rows: dict[str, ChatSendReceipt] = {}
    for number, (label, target, user, age) in enumerate(
        (
            ("newer", chat, me, 1),
            ("oldest", chat, me, 0),
            ("peer", chat, peer, 0),
            ("elsewhere", other_chat, me, 0),
            ("live", chat, me, 30),
        ),
        start=1,
    ):
        message = await post(target, user)
        rows[label] = ChatSendReceipt(
            id=_uuid(number),
            chat_id=target.id,
            user_id=user.id,
            key_digest=label,
            message_id=message.id,
            completed_at=long_ago + timedelta(days=age) - timedelta(days=1),
            expires_at=long_ago + timedelta(days=age),
        )
    db_session.add_all(rows.values())
    await db_session.commit()

    async def remaining() -> set[str]:
        return set(await db_session.scalars(select(ChatSendReceipt.key_digest)))

    assert await repo.prune_expired_send_receipts(chat.id, me.id, limit=1) == 1
    assert await remaining() == {"newer", "peer", "elsewhere", "live"}
    assert await repo.prune_expired_send_receipts(chat.id, me.id) == 1
    assert await remaining() == {"peer", "elsewhere", "live"}


@pytest.mark.asyncio
async def test_a_receipt_is_read_and_replaced_for_exactly_its_own_key(
    db_session, user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer)
    other_chat = await make_chat(me, peer, name="other")
    stale = datetime.now(UTC) - timedelta(days=2)
    messages = {}
    for target, user, digest in (
        (chat, me, "key"),
        (chat, peer, "key"),
        (other_chat, me, "key"),
        (chat, me, "second"),
    ):
        message = await post(target, user)
        messages[(target.id, user.id, digest)] = message.id
        db_session.add(
            ChatSendReceipt(
                chat_id=target.id,
                user_id=user.id,
                key_digest=digest,
                message_id=message.id,
                completed_at=stale - timedelta(days=1),
                expires_at=stale,
            )
        )
    await db_session.commit()

    for key, message_id in messages.items():
        state = await repo.get_send_receipt(*key)
        assert state is not None
        assert state.message_id == message_id

    replacement = await post(chat, me)
    await repo.create_send_receipt(chat.id, me.id, "key", replacement.id)
    await db_session.commit()

    stored = (
        await db_session.execute(
            select(
                ChatSendReceipt.chat_id,
                ChatSendReceipt.user_id,
                ChatSendReceipt.key_digest,
                ChatSendReceipt.message_id,
            )
        )
    ).all()
    expected = dict(messages)
    expected[(chat.id, me.id, "key")] = replacement.id
    assert {(row[0], row[1], row[2]): row[3] for row in stored} == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "arguments"),
    [
        ("mark_chat_notifications_read", 2),
        ("remove_participant", 2),
        ("set_group_owner", 2),
        ("rename_chat", 2),
        ("remove_reaction", 3),
    ],
)
@pytest.mark.parametrize(("rowcount", "affected"), [(None, 0), (0, 0), (3, 3)])
async def test_a_write_reports_the_rows_it_changed(
    method, arguments, rowcount, affected
):
    session = MagicMock()
    session.execute = AsyncMock(return_value=MagicMock(rowcount=rowcount))
    session.get_bind.return_value.dialect.name = "sqlite"
    repo = ChatRepository(session)

    values = [uuid.uuid4() for _ in range(arguments)]

    assert await getattr(repo, method)(*values) == affected


@pytest.mark.asyncio
@pytest.mark.parametrize(("rowcount", "affected"), [(-1, 0), (None, 0), (0, 0), (2, 2)])
async def test_bulk_writes_never_report_a_negative_count(rowcount, affected):
    session = MagicMock()
    session.execute = AsyncMock(return_value=MagicMock(rowcount=rowcount))
    session.get_bind.return_value.dialect.name = "sqlite"
    repo = ChatRepository(session)

    assert await repo.delete_messages([uuid.uuid4()]) == affected
    _, read = await repo.mark_messages_read(uuid.uuid4(), uuid.uuid4())
    assert read == affected
    assert await repo.remove_reaction(uuid.uuid4(), uuid.uuid4(), "👍") == affected
    assert await repo.remove_participant(uuid.uuid4(), uuid.uuid4()) == affected


@pytest.mark.asyncio
@pytest.mark.parametrize(("rowcount", "per_statement"), [(2, 2), (None, 0), (-1, 0)])
async def test_bell_entries_of_every_statement_are_counted(rowcount, per_statement):
    session = MagicMock()
    session.execute = AsyncMock(return_value=MagicMock(rowcount=rowcount))
    session.get_bind.return_value.dialect.name = "sqlite"
    ids = [uuid.uuid4() for _ in range(5000)]

    deleted = await ChatRepository(session).delete_message_notifications(
        uuid.uuid4(), ids
    )

    assert session.execute.await_count > 1
    assert deleted == per_statement * session.execute.await_count


@pytest.mark.asyncio
async def test_reading_a_chat_stamps_its_bell_entries(db_session, user_factory, repo):
    me = await user_factory()
    chat_id = uuid.uuid4()
    entry = Notification(
        user_id=me.id,
        type="chat.message",
        title="New message",
        body="text",
        url=f"/messenger/{chat_id}",
    )
    db_session.add(entry)
    await db_session.commit()

    assert await repo.mark_chat_notifications_read(chat_id, me.id) == 1
    await db_session.commit()
    await db_session.refresh(entry)

    assert entry.read is True
    assert entry.read_at is not None


@pytest.mark.asyncio
async def test_direct_unread_counts_the_other_members_unread_messages_of_this_chat(
    user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer, kind="dm")
    elsewhere = await make_chat(me, peer, kind="dm")
    for seconds in (1, 2):
        await post(chat, peer, seconds=seconds)
    await post(chat, peer, seconds=3, read_status=True)
    for seconds in (4, 5, 6):
        await post(chat, me, seconds=seconds)
    for seconds in range(5):
        await post(elsewhere, peer, seconds=seconds)

    assert await repo.get_unread_count(chat.id, me.id) == 2
    assert await repo.get_unread_count(chat.id, peer.id) == 3


@pytest.mark.asyncio
async def test_group_read_counts_from_this_members_mark_in_this_chat(
    db_session, user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    chat = await make_chat(me, peer)
    other_chat = await make_chat(me, peer, name="other")
    for seconds in (1, 2, 3):
        await post(chat, peer, seconds=seconds)
    mine = _BASE + timedelta(seconds=2)
    marks = [
        (chat.id, me.id, mine),
        (chat.id, peer.id, _BASE),
        (other_chat.id, me.id, _BASE),
    ]
    db_session.add_all(
        ChatReadReceipt(chat_id=c, user_id=u, last_read_at=at) for c, u, at in marks
    )
    await db_session.commit()

    read_at, affected = await repo.mark_messages_read(chat.id, me.id, "group")
    await db_session.commit()

    assert affected == 1
    rows = (
        await db_session.execute(
            select(
                ChatReadReceipt.chat_id,
                ChatReadReceipt.user_id,
                ChatReadReceipt.last_read_at,
            )
        )
    ).all()
    assert {(row[0], row[1]): row[2].replace(tzinfo=UTC) for row in rows} == {
        (chat.id, me.id): read_at,
        (chat.id, peer.id): _BASE,
        (other_chat.id, me.id): _BASE,
    }
    group_flags = (
        await db_session.execute(
            select(Message.read_status, Message.read_at).where(
                Message.chat_id == chat.id
            )
        )
    ).all()
    assert all(row.read_status is False and row.read_at is None for row in group_flags)


@pytest.mark.asyncio
async def test_the_heir_is_a_member_of_the_group_that_is_left(
    db_session, user_factory, make_chat, repo
):
    owner, member, stranger = [await user_factory() for _ in range(3)]
    chat = await make_chat(owner, member)
    other = await make_chat(stranger, owner, name="another group")
    for target, joined in ((chat, _BASE + timedelta(days=1)), (other, _BASE)):
        await db_session.execute(
            update(chat_participants)
            .where(chat_participants.c.chat_id == target.id)
            .values(joined_at=joined)
        )
    await db_session.commit()

    assert await repo.select_group_heir(chat.id, owner.id) == member.id


@pytest.mark.asyncio
async def test_the_presence_audience_holds_only_people_sharing_a_chat(
    user_factory, make_chat, repo
):
    me, friend, third, fourth = [await user_factory() for _ in range(4)]
    await make_chat(me, friend, kind="dm")
    await make_chat(friend, third, kind="dm")
    await make_chat(third, fourth, kind="dm")

    assert await repo.get_presence_audiences([me.id]) == {me.id: [friend.id]}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "arguments"),
    [
        ("get_send_receipt", ("chat", "user", "digest")),
        ("get_chats_for_user", ("user", None, 5)),
        ("mark_messages_read", ("chat", "user", "dm")),
        ("create_send_receipt", ("chat", "user", "digest", "msg")),
    ],
)
async def test_a_postgresql_read_is_bound_to_the_asking_user(method, arguments):
    chat_id, user_id = uuid.uuid4(), uuid.uuid4()
    session = AsyncMock()
    session.get_bind = MagicMock()
    session.get_bind.return_value.dialect.name = "postgresql"
    session.in_transaction = MagicMock(return_value=True)
    session.add = MagicMock()
    session.scalar = AsyncMock(return_value=_BASE)
    empty = MagicMock(rowcount=0)
    empty.all.return_value = []
    empty.one_or_none.return_value = None
    session.execute = AsyncMock(return_value=empty)
    values = {"chat": chat_id, "user": user_id, "digest": "d", "msg": uuid.uuid4()}

    await getattr(ChatRepository(session), method)(
        *(
            values.get(item, item) if isinstance(item, str) else item
            for item in arguments
        )
    )

    assert session.execute.await_args_list[0].args[1] == {"uid": str(user_id)}


@pytest.mark.asyncio
async def test_a_deleted_message_is_not_unread_and_still_dates_its_chat(
    user_factory, make_chat, post, repo
):
    me, peer = await user_factory(), await user_factory()
    direct = await make_chat(me, peer, kind="dm")
    group = await make_chat(me, peer, name="group")
    other = await make_chat(me, peer, name="other")
    for chat, seconds in ((direct, 9), (group, 8)):
        deleted_at = _BASE + timedelta(seconds=seconds + 1)
        await post(chat, peer, seconds=seconds, deleted_at=deleted_at)
    await post(other, peer, seconds=5)

    items, _, _ = await repo.get_chats_for_user(me.id, None, 20)

    assert [(dto.id, unread) for dto, unread, _ in items] == [
        (direct.id, 0),
        (group.id, 0),
        (other.id, 1),
    ]
    assert await repo.get_unread_count(direct.id, me.id) == 0
    assert await repo.get_unread_count(group.id, me.id, "group") == 0


@pytest.mark.asyncio
async def test_active_user_lookups_exclude_deactivated_and_erased_accounts(
    db_session, user_factory, repo
):
    with_profile = await user_factory(full_name="Active Member")
    without_profile = await user_factory()
    deactivated = await user_factory()
    erased = await user_factory()

    await db_session.execute(
        delete(UserProfile).where(UserProfile.user_id == without_profile.id)
    )
    await db_session.execute(
        update(User).where(User.id == deactivated.id).values(is_active=False)
    )
    await db_session.execute(
        update(User)
        .where(User.id == erased.id)
        .values(is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL)
    )
    await db_session.commit()

    found_with_profile = await repo.get_active_user(with_profile.id)
    found_without_profile = await repo.get_active_user(without_profile.id)
    found_deactivated = await repo.get_active_user(deactivated.id)
    found_erased = await repo.get_active_user(erased.id)
    found_missing = await repo.get_active_user(uuid.uuid4())

    assert found_with_profile is not None
    assert found_with_profile.id == with_profile.id
    assert found_without_profile is not None
    assert found_without_profile.id == without_profile.id
    assert found_deactivated is None
    assert found_erased is None
    assert found_missing is None

    active_users = await repo.get_active_users_by_ids(
        [with_profile.id, without_profile.id, deactivated.id, erased.id]
    )
    assert {user.id for user in active_users} == {
        with_profile.id,
        without_profile.id,
    }
    assert await repo.get_active_users_by_ids([]) == []
