"""Behavioral tests for changed ChatRepository queries."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.models.chat import Chat, ChatReadReceipt, Message
from app.models.users import User
from app.repositories.chat_repository import ChatRepository

_BASE = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


async def _add_user_with_id(
    db_session: AsyncSession,
    user_id: uuid.UUID,
    *,
    email_label: str | None = None,
    is_active: bool = True,
    credential: str = "synthetic-placeholder",
) -> User:
    label = email_label if email_label is not None else f"u-{user_id.hex}"
    user = User(
        id=user_id,
        email=f"{label}@example.test",
        hashed_password=credential,
        is_active=is_active,
    )
    db_session.add(user)
    await db_session.flush()
    return user


@pytest.mark.asyncio
async def test_chat_list_excludes_deleted_unread_dm_message_but_keeps_its_order(
    db_session: AsyncSession, user_factory: Any
) -> None:
    viewer = await user_factory()
    dm_peer = await user_factory()
    other_peer = await user_factory()
    dm = Chat(
        chat_type="dm",
        participants=[viewer, dm_peer],
        created_at=_BASE,
        updated_at=_BASE,
    )
    other_dm = Chat(
        chat_type="dm",
        participants=[viewer, other_peer],
        created_at=_BASE,
        updated_at=_BASE,
    )
    db_session.add_all([dm, other_dm])
    await db_session.flush()

    first_unread = Message(
        chat_id=dm.id,
        sender_id=dm_peer.id,
        content="First unread",
        created_at=_BASE,
        read_status=False,
    )
    second_unread = Message(
        chat_id=dm.id,
        sender_id=dm_peer.id,
        content="Second unread",
        created_at=_BASE + timedelta(seconds=1),
        read_status=False,
    )
    other_read = Message(
        chat_id=other_dm.id,
        sender_id=other_peer.id,
        content="Read elsewhere",
        created_at=_BASE + timedelta(seconds=2),
        read_status=True,
    )
    deleted_unread = Message(
        chat_id=dm.id,
        sender_id=dm_peer.id,
        content="",
        created_at=_BASE + timedelta(seconds=3),
        read_status=False,
        deleted_at=_BASE + timedelta(seconds=3),
    )
    db_session.add_all([first_unread, second_unread, other_read, deleted_unread])
    await db_session.commit()

    repo = ChatRepository(db_session)
    rows, has_more, next_cursor = await repo.get_chats_for_user(viewer.id, None, 10)

    assert has_more is False
    assert next_cursor is None
    assert [(chat.id, unread, last_id) for chat, unread, last_id in rows] == [
        (dm.id, 2, deleted_unread.id),
        (other_dm.id, 0, other_read.id),
    ]


@pytest.mark.asyncio
async def test_chat_list_excludes_deleted_messages_from_group_unread_count(
    db_session: AsyncSession, user_factory: Any
) -> None:
    viewer = await user_factory()
    peer = await user_factory()
    with_receipt = Chat(
        chat_type="group",
        name="With receipt",
        created_by=peer.id,
        participants=[viewer, peer],
        created_at=_BASE,
        updated_at=_BASE,
    )
    without_receipt = Chat(
        chat_type="group",
        name="Without receipt",
        created_by=peer.id,
        participants=[viewer, peer],
        created_at=_BASE,
        updated_at=_BASE,
    )
    db_session.add_all([with_receipt, without_receipt])
    await db_session.flush()

    receipt = ChatReadReceipt(
        chat_id=with_receipt.id,
        user_id=viewer.id,
        last_read_at=_BASE + timedelta(seconds=1),
    )
    live_one = Message(
        chat_id=with_receipt.id,
        sender_id=peer.id,
        content="Live one",
        created_at=_BASE + timedelta(seconds=2),
    )
    live_two = Message(
        chat_id=with_receipt.id,
        sender_id=peer.id,
        content="Live two",
        created_at=_BASE + timedelta(seconds=3),
    )
    deleted_after_receipt = Message(
        chat_id=with_receipt.id,
        sender_id=peer.id,
        content="",
        created_at=_BASE + timedelta(seconds=4),
        deleted_at=_BASE + timedelta(seconds=4),
    )
    deleted_without_receipt = Message(
        chat_id=without_receipt.id,
        sender_id=peer.id,
        content="",
        created_at=_BASE,
        deleted_at=_BASE,
    )
    db_session.add_all(
        [
            receipt,
            live_one,
            live_two,
            deleted_after_receipt,
            deleted_without_receipt,
        ]
    )
    await db_session.commit()

    repo = ChatRepository(db_session)
    rows, has_more, next_cursor = await repo.get_chats_for_user(viewer.id, None, 10)

    assert has_more is False
    assert next_cursor is None
    assert [(chat.id, unread, last_id) for chat, unread, last_id in rows] == [
        (with_receipt.id, 2, deleted_after_receipt.id),
        (without_receipt.id, 0, deleted_without_receipt.id),
    ]


@pytest.mark.asyncio
async def test_any_account_not_erased_checks_state_duplicates_and_missing_ids(
    db_session: AsyncSession, user_factory: Any
) -> None:
    erased_one = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    erased_two = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    deactivated = await user_factory(is_active=False)
    active_anonymized = await user_factory(
        is_active=True, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    missing_id = uuid.uuid4()
    repo = ChatRepository(db_session)

    assert await repo.any_account_not_erased([]) is False
    assert await repo.any_account_not_erased([erased_one.id]) is False
    assert await repo.any_account_not_erased([erased_one.id, erased_two.id]) is False
    assert await repo.any_account_not_erased([erased_one.id, erased_one.id]) is False
    assert await repo.any_account_not_erased([active_anonymized.id]) is True
    assert await repo.any_account_not_erased([deactivated.id]) is True
    assert await repo.any_account_not_erased([missing_id]) is True
    assert await repo.any_account_not_erased([erased_one.id, missing_id]) is True


@pytest.mark.asyncio
async def test_group_chat_ids_of_returns_only_members_groups_in_id_order(
    db_session: AsyncSession, user_factory: Any
) -> None:
    target = await user_factory()
    other = await user_factory()
    lonely = await user_factory()
    high_id = uuid.UUID("019c0000-0000-7000-8000-000000000020")
    low_id = uuid.UUID("019c0000-0000-7000-8000-000000000010")

    direct = Chat(chat_type="dm", participants=[target, other])
    other_group = Chat(chat_type="group", name="Other", participants=[other])
    high_group = Chat(id=high_id, chat_type="group", name="High", participants=[target])
    db_session.add_all([direct, other_group, high_group])
    await db_session.flush()
    low_group = Chat(
        id=low_id,
        chat_type="group",
        name="Low",
        participants=[target, other],
    )
    db_session.add(low_group)
    await db_session.flush()

    repo = ChatRepository(db_session)
    assert await repo.group_chat_ids_of(target.id) == [low_id, high_id]
    assert await repo.group_chat_ids_of(lonely.id) == []


@pytest.mark.asyncio
async def test_abandoned_group_chat_ids_filters_type_and_erasure_in_id_order(
    db_session: AsyncSession, user_factory: Any
) -> None:
    living = await user_factory()
    deactivated = await user_factory(is_active=False)
    active_anonymized = await user_factory(
        is_active=True, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    erased = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    high_id = uuid.UUID("019c0000-0000-7000-8000-000000000040")
    low_id = uuid.UUID("019c0000-0000-7000-8000-000000000030")

    empty_dm = Chat(chat_type="dm")
    erased_dm = Chat(chat_type="dm", participants=[erased])
    paused_group = Chat(chat_type="group", name="Paused", participants=[deactivated])
    active_anon_group = Chat(
        chat_type="group",
        name="Active anon",
        participants=[active_anonymized],
    )
    mixed_group = Chat(chat_type="group", name="Mixed", participants=[living, erased])
    high_abandoned = Chat(id=high_id, chat_type="group", name="High empty")
    db_session.add_all(
        [
            empty_dm,
            erased_dm,
            paused_group,
            active_anon_group,
            mixed_group,
            high_abandoned,
        ]
    )
    await db_session.flush()
    low_abandoned = Chat(
        id=low_id,
        chat_type="group",
        name="Low erased",
        participants=[erased],
    )
    db_session.add(low_abandoned)
    await db_session.flush()

    assert await ChatRepository(db_session).abandoned_group_chat_ids() == [
        low_id,
        high_id,
    ]


@pytest.mark.asyncio
async def test_any_account_id_returns_lowest_id_regardless_of_insertion_order(
    db_session: AsyncSession,
) -> None:
    high_id = uuid.UUID("019c0000-0000-7000-8000-000000000002")
    low_id = uuid.UUID("019c0000-0000-7000-8000-000000000001")
    await _add_user_with_id(db_session, high_id, email_label="a-high")
    await _add_user_with_id(db_session, low_id, email_label="z-low")

    assert await ChatRepository(db_session).any_account_id() == low_id


@pytest.mark.asyncio
async def test_get_unread_count_excludes_deleted_messages_in_group(
    db_session: AsyncSession, user_factory: Any
) -> None:
    viewer = await user_factory()
    peer = await user_factory()
    with_receipt = Chat(
        chat_type="group",
        name="With receipt",
        created_by=peer.id,
        participants=[viewer, peer],
    )
    without_receipt = Chat(
        chat_type="group",
        name="Without receipt",
        created_by=peer.id,
        participants=[viewer, peer],
    )
    db_session.add_all([with_receipt, without_receipt])
    await db_session.flush()

    db_session.add_all(
        [
            ChatReadReceipt(
                chat_id=with_receipt.id,
                user_id=viewer.id,
                last_read_at=_BASE + timedelta(seconds=1),
            ),
            Message(
                chat_id=with_receipt.id,
                sender_id=peer.id,
                content="Live one",
                created_at=_BASE + timedelta(seconds=2),
            ),
            Message(
                chat_id=with_receipt.id,
                sender_id=peer.id,
                content="Live two",
                created_at=_BASE + timedelta(seconds=3),
            ),
            Message(
                chat_id=with_receipt.id,
                sender_id=peer.id,
                content="",
                created_at=_BASE + timedelta(seconds=4),
                deleted_at=_BASE + timedelta(seconds=4),
            ),
            Message(
                chat_id=with_receipt.id,
                sender_id=viewer.id,
                content="Own live",
                created_at=_BASE + timedelta(seconds=5),
            ),
            Message(
                chat_id=without_receipt.id,
                sender_id=peer.id,
                content="Live one",
                created_at=_BASE + timedelta(seconds=2),
            ),
            Message(
                chat_id=without_receipt.id,
                sender_id=peer.id,
                content="Live two",
                created_at=_BASE + timedelta(seconds=3),
            ),
            Message(
                chat_id=without_receipt.id,
                sender_id=peer.id,
                content="",
                created_at=_BASE + timedelta(seconds=4),
                deleted_at=_BASE + timedelta(seconds=4),
            ),
        ]
    )
    await db_session.flush()

    repo = ChatRepository(db_session)
    assert await repo.get_unread_count(with_receipt.id, viewer.id, "group") == 2
    assert await repo.get_unread_count(without_receipt.id, viewer.id, "group") == 2


@pytest.mark.asyncio
async def test_get_unread_count_excludes_deleted_messages_in_dm(
    db_session: AsyncSession, user_factory: Any
) -> None:
    viewer = await user_factory()
    peer = await user_factory()
    dm = Chat(chat_type="dm", participants=[viewer, peer])
    db_session.add(dm)
    await db_session.flush()

    db_session.add_all(
        [
            Message(
                chat_id=dm.id,
                sender_id=peer.id,
                content="Live unread one",
                created_at=_BASE + timedelta(seconds=1),
                read_status=False,
            ),
            Message(
                chat_id=dm.id,
                sender_id=peer.id,
                content="Live unread two",
                created_at=_BASE + timedelta(seconds=2),
                read_status=False,
            ),
            Message(
                chat_id=dm.id,
                sender_id=peer.id,
                content="",
                created_at=_BASE + timedelta(seconds=3),
                read_status=False,
                deleted_at=_BASE + timedelta(seconds=3),
            ),
            Message(
                chat_id=dm.id,
                sender_id=peer.id,
                content="Already read",
                created_at=_BASE + timedelta(seconds=4),
                read_status=True,
            ),
            Message(
                chat_id=dm.id,
                sender_id=viewer.id,
                content="Own unread",
                created_at=_BASE + timedelta(seconds=5),
                read_status=False,
            ),
        ]
    )
    await db_session.flush()

    assert await ChatRepository(db_session).get_unread_count(dm.id, viewer.id) == 2


@pytest.mark.asyncio
async def test_get_presence_audiences_deduplicates_excludes_self_and_scopes_chats(
    db_session: AsyncSession, user_factory: Any
) -> None:
    alice = await user_factory()
    bob = await user_factory()
    lonely = await user_factory()
    self_only = await user_factory()
    outsider = await user_factory()
    stranger = await user_factory()

    db_session.add_all(
        [
            Chat(chat_type="dm", participants=[alice, bob]),
            Chat(chat_type="group", name="Shared", participants=[alice, bob]),
            Chat(chat_type="group", name="Solo", participants=[self_only]),
            Chat(chat_type="dm", participants=[outsider, stranger]),
        ]
    )
    await db_session.flush()

    repo = ChatRepository(db_session)
    assert await repo.get_presence_audiences([]) == {}
    audiences = await repo.get_presence_audiences([alice.id, lonely.id, self_only.id])
    assert audiences == {alice.id: [bob.id]}
    repeated = await repo.get_presence_audiences([alice.id, alice.id])
    assert repeated == {alice.id: [bob.id]}


@pytest.mark.asyncio
async def test_get_presence_audiences_caps_each_subject_to_lowest_viewer_ids(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    s1 = await _add_user_with_id(
        db_session, uuid.UUID("019c0000-0000-7000-8000-000000000001")
    )
    s2 = await _add_user_with_id(
        db_session, uuid.UUID("019c0000-0000-7000-8000-000000000002")
    )
    s3 = await _add_user_with_id(
        db_session, uuid.UUID("019c0000-0000-7000-8000-000000000003")
    )
    s4 = await _add_user_with_id(
        db_session, uuid.UUID("019c0000-0000-7000-8000-000000000004")
    )
    s5 = await _add_user_with_id(
        db_session, uuid.UUID("019c0000-0000-7000-8000-000000000005")
    )
    v1 = await _add_user_with_id(
        db_session, uuid.UUID("019c0000-0000-7000-8000-000000000011")
    )
    v2 = await _add_user_with_id(
        db_session, uuid.UUID("019c0000-0000-7000-8000-000000000012")
    )
    v3 = await _add_user_with_id(
        db_session, uuid.UUID("019c0000-0000-7000-8000-000000000013")
    )

    # Insert higher viewer IDs first so ascending order_by is required.
    for subject in (s1, s2, s3):
        for viewer in (v3, v2, v1):
            db_session.add(Chat(chat_type="dm", participants=[subject, viewer]))
            await db_session.flush()
    db_session.add(Chat(chat_type="group", name="Dup", participants=[s1, v1]))
    db_session.add(Chat(chat_type="dm", participants=[s4, v1]))
    db_session.add(Chat(chat_type="dm", participants=[s5, v2]))
    db_session.add(Chat(chat_type="dm", participants=[s5, v1]))
    await db_session.flush()

    repo = ChatRepository(db_session)
    monkeypatch.setattr(repo, "_PRESENCE_AUDIENCE_LIMIT", 2)

    audiences = await repo.get_presence_audiences([s1.id, s2.id, s3.id, s4.id, s5.id])

    assert set(audiences) == {s1.id, s2.id, s3.id, s4.id, s5.id}
    assert sorted(audiences[s1.id]) == [v1.id, v2.id]
    assert sorted(audiences[s2.id]) == [v1.id, v2.id]
    assert sorted(audiences[s3.id]) == [v1.id, v2.id]
    assert audiences[s4.id] == [v1.id]
    assert sorted(audiences[s5.id]) == [v1.id, v2.id]
