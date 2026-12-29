"""A group chat goes, with its messages and files, when nobody is left in it.

The two paths of app/services/chat/group_deletion.py, account erasure and the
nightly clean-up, on real sessions of the SQLite test database. Row-level
security is not the point here: the same deletion under the request role is
proven in tests/integration/test_chat_membership_http_postgres.py.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

import pytest
import structlog
from sqlalchemy import func, select, text

from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.events import AttachmentCleanupRequested, ChatDeleted
from app.models import User
from app.models.chat import Attachment, Chat, Message, chat_participants
from app.models.domain_events import StoredEvent
from app.repositories.chat_repository import ChatRepository
from app.services.chat.group_deletion import (
    delete_abandoned_group_chats,
    delete_groups_left_by_erased_account,
)

_FAILED = "abandoned_group_chat_cleanup_failed"
_REMOVED = "Removed %d group chats without members"


def _url(chat_id: uuid.UUID) -> str:
    return f"https://files.test/chat/{chat_id.hex}/history.txt"


async def _erased(user_factory: Any) -> User:
    user: User = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    return user


async def _group(
    db_session: Any, *members: User, author: User | None = None
) -> uuid.UUID:
    """A group with one message and one file, if there is somebody to write them."""
    chat = Chat(chat_type="group", name="study group")
    db_session.add(chat)
    await db_session.flush()
    if members:
        await db_session.execute(
            chat_participants.insert(),
            [{"chat_id": chat.id, "user_id": member.id} for member in members],
        )
    writer = author or (members[0] if members else None)
    if writer:
        message = Message(chat_id=chat.id, sender_id=writer.id, content="history")
        db_session.add(message)
        await db_session.flush()
        db_session.add(
            Attachment(
                message_id=message.id,
                url=_url(chat.id),
                file_type="file",
                filename="history.txt",
                size=7,
            )
        )
    await db_session.commit()
    return chat.id


async def _left_of(db_session: Any, chat_id: uuid.UUID) -> tuple[int, ...]:
    """Count the chat row, its members, messages and attachments."""
    counts = []
    for table, condition in (
        (Chat, Chat.id == chat_id),
        (chat_participants, chat_participants.c.chat_id == chat_id),
        (Message, Message.chat_id == chat_id),
        (Attachment, Attachment.url == _url(chat_id)),
    ):
        counts.append(
            await db_session.scalar(
                select(func.count()).select_from(table).where(condition)
            )
        )
    return tuple(counts)


async def _payloads(
    db_session: Any, chat_id: uuid.UUID, event_type: str
) -> list[dict[str, Any]]:
    result = await db_session.execute(
        select(StoredEvent.payload).where(
            StoredEvent.aggregate_id == str(chat_id),
            StoredEvent.event_type == event_type,
        )
    )
    return list(result.scalars())


async def _files_to_clean(db_session: Any, chat_id: uuid.UUID) -> list[str]:
    payloads = await _payloads(
        db_session, chat_id, AttachmentCleanupRequested.EVENT_TYPE
    )
    return [url for payload in payloads for url in payload["attachment_urls"]]


async def _told(db_session: Any, chat_id: uuid.UUID) -> list[str]:
    payloads = await _payloads(db_session, chat_id, ChatDeleted.EVENT_TYPE)
    return sorted(payload["participant_id"] for payload in payloads)


def _outcome(logs: list[Any]) -> list[tuple[str, str, tuple[Any, ...]]]:
    return [
        (line["log_level"], line["event"], line.get("positional_args", ()))
        for line in logs
        if line["event"] in (_FAILED, _REMOVED)
    ]


@pytest.fixture
def history_reads(
    monkeypatch: pytest.MonkeyPatch,
) -> list[tuple[uuid.UUID, uuid.UUID, bool]]:
    """Note each history read: chat, reader, and whether the reader was a member.

    The message policy of PostgreSQL shows a history to members only; SQLite has
    no such policy, so the roster is looked up at the moment of the read.
    """
    reads: list[tuple[uuid.UUID, uuid.UUID, bool]] = []
    get_messages = ChatRepository.get_messages

    async def noting(
        repository: ChatRepository, chat_id: uuid.UUID, *args: Any, **kwargs: Any
    ) -> Any:
        roster = await repository.db.execute(
            select(chat_participants.c.user_id).where(
                chat_participants.c.chat_id == chat_id
            )
        )
        reader = kwargs["user_id"]
        reads.append((chat_id, reader, reader in roster.scalars().all()))
        return await get_messages(repository, chat_id, *args, **kwargs)

    monkeypatch.setattr(ChatRepository, "get_messages", noting)
    return reads


@pytest.mark.asyncio
async def test_an_erasure_takes_only_the_groups_that_it_leaves_with_nobody(
    db_session: Any, user_factory: Any, history_reads: list[Any]
) -> None:
    living = await user_factory()
    deactivated = await user_factory(is_active=False)
    owner = await _erased(user_factory)
    long_gone = await _erased(user_factory)
    shared = await _group(db_session, owner, living)
    # A deactivated account is still a member.
    paused = await _group(db_session, owner, deactivated)
    alone = await _group(db_session, owner)
    with_erased = await _group(db_session, owner, long_gone)
    # The groups are taken in id order: the kept ones must not end the run.
    assert shared < paused < alone < with_erased

    await delete_groups_left_by_erased_account(db_session, owner.id)
    await db_session.commit()

    for chat_id in (shared, paused):
        assert await _left_of(db_session, chat_id) == (1, 2, 1, 1)
        assert await _files_to_clean(db_session, chat_id) == []
        assert await _told(db_session, chat_id) == []
    for chat_id, roster in ((alone, [owner]), (with_erased, [owner, long_gone])):
        assert await _left_of(db_session, chat_id) == (0, 0, 0, 0)
        assert await _files_to_clean(db_session, chat_id) == [_url(chat_id)]
        assert await _told(db_session, chat_id) == sorted(str(m.id) for m in roster)
    assert history_reads == [(alone, owner.id, True), (with_erased, owner.id, True)]


@pytest.mark.asyncio
async def test_an_erasure_passes_over_a_group_that_changed_before_its_lock(
    db_session: Any, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Not marked erased here: the account being erased is left out of the other
    # members whatever its row says.
    owner = await user_factory()
    gone = await _group(db_session, owner)
    left = await _group(db_session, owner)
    alone = await _group(db_session, owner)
    list_groups = ChatRepository.group_chat_ids_of

    async def change_after_listing(
        repository: ChatRepository, user_id: uuid.UUID
    ) -> list[uuid.UUID]:
        listed = await list_groups(repository, user_id)
        assert listed == [gone, left, alone]
        await repository.delete_chat(gone)
        await repository.remove_participant(left, user_id)
        return listed

    monkeypatch.setattr(ChatRepository, "group_chat_ids_of", change_after_listing)

    await delete_groups_left_by_erased_account(db_session, owner.id)
    await db_session.commit()

    assert await _left_of(db_session, left) == (1, 0, 1, 1)
    assert await _left_of(db_session, alone) == (0, 0, 0, 0)
    for chat_id in (gone, left):
        assert await _files_to_clean(db_session, chat_id) == []
        assert await _told(db_session, chat_id) == []


@pytest.mark.asyncio
async def test_the_nightly_run_removes_the_groups_without_a_member(
    db_session: Any, user_factory: Any, history_reads: list[Any]
) -> None:
    # Created first: it has the lowest id and so serves as the stand-in reader.
    living = await user_factory()
    erased = await _erased(user_factory)
    empty = await _group(db_session, author=living)
    erased_only = await _group(db_session, erased)
    occupied = await _group(db_session, living, erased)

    with structlog.testing.capture_logs() as logs:
        assert await delete_abandoned_group_chats() == 2
        assert await delete_abandoned_group_chats() == 0

    for chat_id in (empty, erased_only):
        assert await _left_of(db_session, chat_id) == (0, 0, 0, 0)
        assert await _files_to_clean(db_session, chat_id) == [_url(chat_id)]
        assert await _told(db_session, chat_id) == []
    assert await _left_of(db_session, occupied) == (1, 2, 1, 1)
    assert await db_session.scalar(select(func.count()).select_from(User)) == 2
    assert history_reads == [(empty, living.id, True), (erased_only, erased.id, True)]
    assert _outcome(logs) == [("info", _REMOVED, (2,))]


@pytest.mark.asyncio
async def test_the_nightly_run_keeps_a_group_when_no_account_can_read_it(
    db_session: Any,
) -> None:
    chat_id = await _group(db_session)
    assert await db_session.scalar(select(func.count()).select_from(User)) == 0
    await db_session.commit()

    with structlog.testing.capture_logs() as logs:
        assert await delete_abandoned_group_chats() == 0

    assert await _left_of(db_session, chat_id) == (1, 0, 0, 0)
    assert _outcome(logs) == []


@pytest.mark.asyncio
async def test_the_nightly_run_looks_at_each_group_again_under_its_lock(
    db_session: Any, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    living = await user_factory()
    gone = await _group(db_session, author=living)
    rejoined = await _group(db_session, author=living)
    abandoned = await _group(db_session, author=living)
    list_abandoned = ChatRepository.abandoned_group_chat_ids

    async def change_after_listing(repository: ChatRepository) -> list[uuid.UUID]:
        listed = await list_abandoned(repository)
        assert listed == [gone, rejoined, abandoned]
        await repository.delete_chat(gone)
        await repository.add_participant(rejoined, living.id)
        await repository.db.commit()
        return listed

    monkeypatch.setattr(
        ChatRepository, "abandoned_group_chat_ids", change_after_listing
    )

    with structlog.testing.capture_logs() as logs:
        assert await delete_abandoned_group_chats() == 1

    assert await _left_of(db_session, rejoined) == (1, 1, 1, 1)
    assert await _files_to_clean(db_session, rejoined) == []
    assert await _left_of(db_session, abandoned) == (0, 0, 0, 0)
    assert _outcome(logs) == [("info", _REMOVED, (1,))]


@pytest.mark.asyncio
async def test_a_database_error_on_one_group_does_not_stop_the_next(
    db_session: Any, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    living = await user_factory()
    refused = await _group(db_session, author=living)
    following = await _group(db_session, author=living)
    assert refused < following
    delete_chat = ChatRepository.delete_chat

    async def refuse_one(repository: ChatRepository, chat_id: uuid.UUID) -> None:
        if chat_id == refused:
            # The database itself refuses, after the clean-up events were staged.
            await repository.db.execute(text("SELECT id FROM no_such_table"))
        await delete_chat(repository, chat_id)

    monkeypatch.setattr(ChatRepository, "delete_chat", refuse_one)

    with structlog.testing.capture_logs() as logs:
        assert await delete_abandoned_group_chats() == 1

    # Its own transaction: nothing of the refused group was committed.
    assert await _left_of(db_session, refused) == (1, 0, 1, 1)
    assert await _files_to_clean(db_session, refused) == []
    assert await _left_of(db_session, following) == (0, 0, 0, 0)
    assert _outcome(logs) == [("error", _FAILED, ()), ("info", _REMOVED, (1,))]


@pytest.mark.asyncio
async def test_erasing_owner_hands_group_to_earliest_living_member(
    db_session: Any, user_factory: Any
) -> None:
    owner = await _erased(user_factory)
    old_erased = await _erased(user_factory)
    heir = await user_factory()
    other = await user_factory()
    chat = Chat(chat_type="group", name="study group", created_by=owner.id)
    db_session.add(chat)
    await db_session.flush()
    await db_session.execute(
        chat_participants.insert(),
        [
            {
                "chat_id": chat.id,
                "user_id": owner.id,
                "joined_at": datetime(2026, 1, 1, 0, 0, tzinfo=UTC),
            },
            {
                "chat_id": chat.id,
                "user_id": old_erased.id,
                "joined_at": datetime(2026, 1, 1, 0, 1, tzinfo=UTC),
            },
            {
                "chat_id": chat.id,
                "user_id": heir.id,
                "joined_at": datetime(2026, 1, 1, 0, 2, tzinfo=UTC),
            },
            {
                "chat_id": chat.id,
                "user_id": other.id,
                "joined_at": datetime(2026, 1, 1, 0, 3, tzinfo=UTC),
            },
        ],
    )
    await db_session.commit()

    await delete_groups_left_by_erased_account(db_session, owner.id)
    await db_session.commit()

    created_by = await db_session.scalar(
        select(Chat.created_by).where(Chat.id == chat.id)
    )
    assert created_by == heir.id
    roster = set(
        (
            await db_session.scalars(
                select(chat_participants.c.user_id).where(
                    chat_participants.c.chat_id == chat.id
                )
            )
        ).all()
    )
    assert roster == {owner.id, old_erased.id, heir.id, other.id}

    # Erasing a non-owner member leaves the current owner unchanged.
    other.is_active = False
    other.hashed_password = ANONYMIZED_USER_CREDENTIAL
    await db_session.commit()

    await delete_groups_left_by_erased_account(db_session, other.id)
    await db_session.commit()

    created_by_after_member_erasure = await db_session.scalar(
        select(Chat.created_by).where(Chat.id == chat.id)
    )
    assert created_by_after_member_erasure == heir.id


@pytest.mark.asyncio
async def test_erasing_owner_breaks_equal_joined_at_tie_by_lowest_living_id(
    db_session: Any, user_factory: Any
) -> None:
    owner = await _erased(user_factory)
    old_erased = await _erased(user_factory)
    first_living = await user_factory()
    second_living = await user_factory()
    joined_at = datetime(2026, 1, 1, 0, 0, tzinfo=UTC)
    chat = Chat(chat_type="group", name="study group", created_by=owner.id)
    db_session.add(chat)
    await db_session.flush()
    await db_session.execute(
        chat_participants.insert(),
        [
            {"chat_id": chat.id, "user_id": member.id, "joined_at": joined_at}
            for member in (owner, old_erased, first_living, second_living)
        ],
    )
    await db_session.commit()

    await delete_groups_left_by_erased_account(db_session, owner.id)
    await db_session.commit()

    created_by = await db_session.scalar(
        select(Chat.created_by).where(Chat.id == chat.id)
    )
    assert created_by == min(first_living.id, second_living.id)


@pytest.mark.asyncio
async def test_erasing_member_with_null_created_by_leaves_owner_unset(
    db_session: Any, user_factory: Any
) -> None:
    erased = await _erased(user_factory)
    living = await user_factory()
    chat = Chat(chat_type="group", name="study group", created_by=None)
    db_session.add(chat)
    await db_session.flush()
    await db_session.execute(
        chat_participants.insert(),
        [
            {"chat_id": chat.id, "user_id": erased.id},
            {"chat_id": chat.id, "user_id": living.id},
        ],
    )
    await db_session.commit()

    await delete_groups_left_by_erased_account(db_session, erased.id)
    await db_session.commit()

    created_by = await db_session.scalar(
        select(Chat.created_by).where(Chat.id == chat.id)
    )
    assert created_by is None
    roster = set(
        (
            await db_session.scalars(
                select(chat_participants.c.user_id).where(
                    chat_participants.c.chat_id == chat.id
                )
            )
        ).all()
    )
    assert roster == {erased.id, living.id}
