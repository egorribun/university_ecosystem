"""ChatRepository group-chat methods against a real DB session.

Exercises create_group / add_participant / remove_participant / rename_chat via
the db_session fixture (the test suite runs on SQLite; the schema is built from
the models, so the new Chat.chat_type/name/created_by columns are present).
Membership-count + name assertions use column-level SELECTs so they read fresh
DB state rather than the session identity map (a Core INSERT/UPDATE/DELETE does
not refresh mapped instances).
"""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import func, select, update

from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.models import Notification
from app.models.chat import Chat, ChatReadReceipt, Message, chat_participants
from app.repositories.chat_repository import ChatRepository


async def _participant_count(db_session, chat_id) -> int:
    return (
        await db_session.execute(
            select(func.count())
            .select_from(chat_participants)
            .where(chat_participants.c.chat_id == chat_id)
        )
    ).scalar_one()


@pytest.mark.asyncio
async def test_create_group_sets_identity_and_members(db_session, user_factory):
    creator = await user_factory()
    m1 = await user_factory()
    m2 = await user_factory()
    repo = ChatRepository(db_session)

    dto = await repo.create_group(creator, "Team Chat", [m1, m2])

    assert dto.chat_type == "group"
    assert dto.name == "Team Chat"
    assert dto.created_by == creator.id
    assert {p.id for p in dto.participants} == {creator.id, m1.id, m2.id}
    assert await _participant_count(db_session, dto.id) == 3


@pytest.mark.asyncio
async def test_create_group_dedupes_creator(db_session, user_factory):
    creator = await user_factory()
    m1 = await user_factory()
    repo = ChatRepository(db_session)

    # The creator passed again in member_users must not be double-added.
    dto = await repo.create_group(creator, "Dup", [m1, creator])

    assert {p.id for p in dto.participants} == {creator.id, m1.id}
    assert await _participant_count(db_session, dto.id) == 2


@pytest.mark.asyncio
async def test_add_participant_is_idempotent(db_session, user_factory):
    creator = await user_factory()
    m1 = await user_factory()
    m2 = await user_factory()
    newcomer = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [m1, m2])

    assert await repo.add_participant(dto.id, newcomer.id) is True
    assert await _participant_count(db_session, dto.id) == 4
    # Second add of the same user is a no-op.
    assert await repo.add_participant(dto.id, newcomer.id) is False
    assert await _participant_count(db_session, dto.id) == 4


@pytest.mark.asyncio
async def test_remove_participant_is_idempotent(db_session, user_factory):
    creator = await user_factory()
    m1 = await user_factory()
    m2 = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [m1, m2])

    assert await repo.remove_participant(dto.id, m2.id) == 1
    assert await _participant_count(db_session, dto.id) == 2
    # Removing a non-member is a benign no-op.
    assert await repo.remove_participant(dto.id, m2.id) == 0
    assert await _participant_count(db_session, dto.id) == 2


@pytest.mark.asyncio
async def test_rename_chat_persists(db_session, user_factory):
    creator = await user_factory()
    m1 = await user_factory()
    m2 = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Old Name", [m1, m2])

    affected = await repo.rename_chat(dto.id, "New Name")
    assert affected == 1

    name = (
        await db_session.execute(select(Chat.name).where(Chat.id == dto.id))
    ).scalar_one()
    assert name == "New Name"


@pytest.mark.asyncio
async def test_set_group_owner_persists(db_session, user_factory):
    creator = await user_factory()
    heir = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [heir])

    assert await repo.set_group_owner(dto.id, heir.id) == 1

    owner = (
        await db_session.execute(select(Chat.created_by).where(Chat.id == dto.id))
    ).scalar_one()
    assert owner == heir.id


async def _receipt_times(db_session, chat_id, user_id) -> list[datetime]:
    rows = await db_session.execute(
        select(ChatReadReceipt.last_read_at).where(
            ChatReadReceipt.chat_id == chat_id, ChatReadReceipt.user_id == user_id
        )
    )
    return list(rows.scalars().all())


@pytest.mark.asyncio
async def test_seed_read_receipt_starts_the_mark_once(db_session, user_factory):
    creator = await user_factory()
    newcomer = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [])
    joined_at = datetime(2026, 12, 13, 12, 0, tzinfo=UTC)

    await repo.seed_read_receipt(dto.id, newcomer.id, joined_at)
    # A later seed never moves an existing mark, forward or back.
    await repo.seed_read_receipt(dto.id, newcomer.id, joined_at + timedelta(hours=1))

    times = await _receipt_times(db_session, dto.id, newcomer.id)
    assert [t.replace(tzinfo=UTC) for t in times] == [joined_at]


@pytest.mark.asyncio
async def test_mark_chat_notifications_read_only_touches_this_chat_and_user(
    db_session, user_factory
):
    reader = await user_factory()
    other = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(reader, "Team", [other])
    elsewhere = await repo.create_group(reader, "Elsewhere", [other])

    def alert(user_id, kind, url, *, read=False):
        return Notification(
            user_id=user_id,
            title="Team",
            type=kind,
            url=url,
            read=read,
            _allow_system_managed_assignment=True,
        )

    here = f"/messenger/{dto.id}"
    mine = [
        alert(reader.id, "chat.message", here),
        alert(reader.id, "chat.reply", here),
    ]
    untouched = [
        alert(reader.id, "chat.message", f"/messenger/{elsewhere.id}"),
        alert(reader.id, "event.reminder", here),
        alert(other.id, "chat.message", here),
    ]
    already = alert(reader.id, "chat.message", here, read=True)
    db_session.add_all([*mine, *untouched, already])
    await db_session.flush()
    untouched_ids = {n.id for n in untouched}
    await db_session.commit()

    reader_id = reader.id
    assert await repo.mark_chat_notifications_read(dto.id, reader_id) == 2
    await db_session.commit()
    db_session.expire_all()

    unread = (
        (
            await db_session.execute(
                select(Notification.id).where(Notification.read.is_(False))
            )
        )
        .scalars()
        .all()
    )
    assert set(unread) == untouched_ids
    assert await repo.mark_chat_notifications_read(dto.id, reader_id) == 0


async def _joined_at(db_session, chat_id) -> dict:
    rows = await db_session.execute(
        select(chat_participants.c.user_id, chat_participants.c.joined_at).where(
            chat_participants.c.chat_id == chat_id
        )
    )
    return {user_id: joined_at for user_id, joined_at in rows.all()}


async def _set_joined_at(db_session, chat_id, user_id, joined_at) -> None:
    await db_session.execute(
        update(chat_participants)
        .where(
            chat_participants.c.chat_id == chat_id,
            chat_participants.c.user_id == user_id,
        )
        .values(joined_at=joined_at)
    )


@pytest.mark.asyncio
async def test_create_group_gives_every_founding_member_the_same_join_time(
    db_session, user_factory
):
    creator = await user_factory()
    members = [await user_factory() for _ in range(3)]
    repo = ChatRepository(db_session)

    dto = await repo.create_group(creator, "Team", members)

    joined = await _joined_at(db_session, dto.id)
    assert set(joined) == {creator.id, *(m.id for m in members)}
    assert len(set(joined.values())) == 1
    created_at = (
        await db_session.execute(select(Chat.created_at).where(Chat.id == dto.id))
    ).scalar_one()
    assert next(iter(joined.values())).replace(tzinfo=UTC) == created_at.replace(
        tzinfo=UTC
    )


@pytest.mark.asyncio
async def test_a_new_membership_gets_the_current_time(db_session, user_factory):
    creator = await user_factory()
    newcomer = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [])
    before = datetime.now(UTC) - timedelta(seconds=2)

    assert await repo.add_participant(dto.id, newcomer.id) is True

    joined = await _joined_at(db_session, dto.id)
    assert joined[newcomer.id].replace(tzinfo=UTC) >= before
    assert joined[newcomer.id] >= joined[creator.id]


@pytest.mark.asyncio
async def test_heir_is_the_member_who_joined_first_not_the_oldest_account(
    db_session, user_factory
):
    oldest = await user_factory()
    creator = await user_factory()
    early = await user_factory()
    late = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [early])
    await repo.add_participant(dto.id, late.id)
    await repo.add_participant(dto.id, oldest.id)
    base = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
    for offset, member in enumerate((early, late, oldest), start=1):
        await _set_joined_at(
            db_session, dto.id, member.id, base + timedelta(hours=offset)
        )

    # `oldest` has the lowest user id of the three but joined last.
    assert min(early.id, late.id, oldest.id) == oldest.id
    assert await repo.select_group_heir(dto.id, creator.id) == early.id


@pytest.mark.asyncio
async def test_heirs_who_joined_at_the_same_instant_go_by_lowest_user_id(
    db_session, user_factory
):
    creator = await user_factory()
    members = sorted([await user_factory() for _ in range(3)], key=lambda m: m.id)
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", list(reversed(members)))

    assert await repo.select_group_heir(dto.id, creator.id) == members[0].id


@pytest.mark.asyncio
async def test_a_tie_for_first_place_beats_a_later_lower_id(db_session, user_factory):
    creator = await user_factory()
    low = await user_factory()
    high = await user_factory()
    laggard = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [high, low])
    await repo.add_participant(dto.id, laggard.id)
    base = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
    await _set_joined_at(db_session, dto.id, creator.id, base)
    await _set_joined_at(db_session, dto.id, high.id, base + timedelta(hours=1))
    await _set_joined_at(db_session, dto.id, low.id, base + timedelta(hours=1))
    await _set_joined_at(db_session, dto.id, laggard.id, base + timedelta(hours=2))

    assert await repo.select_group_heir(dto.id, creator.id) == low.id


@pytest.mark.asyncio
async def test_the_leaving_member_is_never_the_heir(db_session, user_factory):
    creator = await user_factory()
    member = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [member])
    base = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
    # The creator joined first and has the lowest id, and still must be skipped.
    await _set_joined_at(db_session, dto.id, creator.id, base)
    await _set_joined_at(db_session, dto.id, member.id, base + timedelta(days=30))

    assert await repo.select_group_heir(dto.id, creator.id) == member.id
    assert await repo.select_group_heir(dto.id, member.id) == creator.id


@pytest.mark.asyncio
async def test_heir_is_none_when_nobody_else_is_in_the_group(db_session, user_factory):
    creator = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [])

    assert await repo.select_group_heir(dto.id, creator.id) is None
    # An unknown chat has no members either.
    assert await repo.select_group_heir(uuid.uuid4(), creator.id) is None


@pytest.mark.asyncio
async def test_rows_backfilled_from_the_chat_creation_time_order_by_user_id(
    db_session, user_factory
):
    """Legacy rows carry the chat's created_at, so they all tie and the lowest id wins."""
    creator = await user_factory()
    members = sorted([await user_factory() for _ in range(3)], key=lambda m: m.id)
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", list(reversed(members)))
    created_at = datetime(2026, 1, 5, 9, 0, tzinfo=UTC)
    for member in (creator, *members):
        await _set_joined_at(db_session, dto.id, member.id, created_at)
    newcomer = await user_factory()
    await repo.add_participant(dto.id, newcomer.id)

    # A member added after the backfill never outranks the legacy rows.
    assert await repo.select_group_heir(dto.id, creator.id) == members[0].id
    assert await repo.select_group_heir(dto.id, members[0].id) == min(
        creator.id, members[1].id, members[2].id
    )
    assert newcomer.id not in {
        await repo.select_group_heir(dto.id, members[0].id),
        await repo.select_group_heir(dto.id, creator.id),
    }


@pytest.mark.asyncio
async def test_removed_member_starts_with_zero_unread_when_readded_and_leaves_receipts(
    db_session, user_factory
):
    creator = await user_factory()
    member = await user_factory()
    other = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [member, other])
    t0 = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=1)
    t2 = t0 + timedelta(minutes=2)
    t3 = t0 + timedelta(minutes=3)
    t4 = t0 + timedelta(minutes=4)

    db_session.add(
        Message(
            chat_id=dto.id,
            sender_id=creator.id,
            content="before leave",
            created_at=t0,
        )
    )
    await db_session.flush()
    await repo.seed_read_receipt(dto.id, member.id, t1)
    await repo.seed_read_receipt(dto.id, other.id, t1)
    assert {uid for uid, _ in await repo.get_read_receipts(dto.id)} == {
        member.id,
        other.id,
    }

    assert await repo.remove_participant(dto.id, member.id) == 1
    assert {uid for uid, _ in await repo.get_read_receipts(dto.id)} == {other.id}
    assert await _receipt_times(db_session, dto.id, member.id) == []
    assert len(await _receipt_times(db_session, dto.id, other.id)) == 1

    db_session.add(
        Message(
            chat_id=dto.id,
            sender_id=creator.id,
            content="while absent",
            created_at=t2,
        )
    )
    await db_session.flush()
    assert await repo.add_participant(dto.id, member.id) is True
    await repo.seed_read_receipt(dto.id, member.id, t3)
    assert await repo.get_unread_count(dto.id, member.id, "group") == 0

    db_session.add(
        Message(
            chat_id=dto.id,
            sender_id=creator.id,
            content="after return",
            created_at=t4,
        )
    )
    await db_session.flush()
    assert await repo.get_unread_count(dto.id, member.id, "group") == 1


@pytest.mark.asyncio
async def test_get_read_receipts_excludes_preexisting_orphan_receipt(
    db_session, user_factory
):
    creator = await user_factory()
    member = await user_factory()
    former = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [member, former])
    assert await repo.remove_participant(dto.id, former.id) == 1

    t1 = datetime(2026, 12, 10, 12, 1, tzinfo=UTC)
    db_session.add_all(
        [
            ChatReadReceipt(chat_id=dto.id, user_id=former.id, last_read_at=t1),
            ChatReadReceipt(chat_id=dto.id, user_id=member.id, last_read_at=t1),
        ]
    )
    await db_session.flush()
    await repo.create_group(creator, "Other", [former])

    assert {uid for uid, _ in await repo.get_read_receipts(dto.id)} == {member.id}
    assert await repo.remove_participant(dto.id, former.id) == 0


@pytest.mark.asyncio
async def test_select_group_heir_excludes_earlier_erased_member(
    db_session, user_factory
) -> None:
    creator = await user_factory()
    erased = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    living = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [erased, living])
    base = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
    await _set_joined_at(db_session, dto.id, creator.id, base)
    await _set_joined_at(db_session, dto.id, erased.id, base + timedelta(hours=1))
    await _set_joined_at(db_session, dto.id, living.id, base + timedelta(hours=2))

    assert await repo.select_group_heir(dto.id, creator.id) == living.id


@pytest.mark.asyncio
async def test_select_group_heir_returns_none_when_only_erased_remain(
    db_session, user_factory
) -> None:
    creator = await user_factory()
    first_erased = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    second_erased = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [first_erased, second_erased])

    assert await repo.select_group_heir(dto.id, creator.id) is None


@pytest.mark.asyncio
async def test_select_group_heir_keeps_inactive_non_erased_member_eligible(
    db_session, user_factory
) -> None:
    creator = await user_factory()
    inactive = await user_factory(is_active=False)
    living = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(creator, "Team", [inactive, living])
    base = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
    await _set_joined_at(db_session, dto.id, creator.id, base)
    await _set_joined_at(db_session, dto.id, inactive.id, base + timedelta(hours=1))
    await _set_joined_at(db_session, dto.id, living.id, base + timedelta(hours=2))

    assert inactive.hashed_password != ANONYMIZED_USER_CREDENTIAL
    assert await repo.select_group_heir(dto.id, creator.id) == inactive.id


@pytest.mark.asyncio
async def test_select_group_heir_breaks_equal_joined_at_ties_by_lowest_id(
    db_session, user_factory
) -> None:
    creator = await user_factory()
    erased = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    first_living = await user_factory()
    second_living = await user_factory()
    repo = ChatRepository(db_session)
    dto = await repo.create_group(
        creator, "Team", [erased, second_living, first_living]
    )
    joined_at = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
    for member in (creator, erased, first_living, second_living):
        await _set_joined_at(db_session, dto.id, member.id, joined_at)

    expected = min(first_living.id, second_living.id)
    assert await repo.select_group_heir(dto.id, creator.id) == expected
