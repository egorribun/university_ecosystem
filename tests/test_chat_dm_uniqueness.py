"""Direct-chat uniqueness key, lookup fallback, race recovery, and erasure."""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, event, func, select, update
from sqlalchemy.exc import IntegrityError

from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.localization import translate
from app.models import User
from app.models.chat import Chat, Message, chat_participants
from app.models.domain_events import StoredEvent
from app.models.enums import UserRole
from app.repositories.chat_repository import ChatRepository, ErasedParticipantError
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.services.audit_service import AuditService
from app.services.chat.creation_service import ChatCreationService
from app.services.user.compliance_service import UserComplianceService


class _FakeDbError(Exception):
    def __init__(self, message: str = "db error", **attrs: object) -> None:
        super().__init__(message)
        for key, value in attrs.items():
            setattr(self, key, value)


def _fake_cache() -> tuple[SimpleNamespace, SimpleNamespace, SimpleNamespace]:
    lock = SimpleNamespace(acquire=AsyncMock(return_value=True), release=AsyncMock())
    client = SimpleNamespace(lock=MagicMock(return_value=lock))
    cache = SimpleNamespace(_get_client=AsyncMock(return_value=client))
    return cache, client, lock


def _request() -> MagicMock:
    request = MagicMock()
    request.client.host = "127.0.0.1"
    request.headers = {}
    return request


def _asyncpg_dm_conflict() -> _FakeDbError:
    return _FakeDbError(
        "duplicate key value violates unique constraint",
        sqlstate="23505",
        constraint_name="uq_chats_dm_key",
        table_name="chats",
    )


def _postgres_conflict_case(case: str) -> BaseException:
    if case == "asyncpg":
        return _asyncpg_dm_conflict()
    if case == "psycopg":
        return _FakeDbError(
            "duplicate key value violates unique constraint",
            pgcode="23505",
            diag=SimpleNamespace(
                constraint_name="uq_chats_dm_key",
                table_name="chats",
            ),
        )
    if case == "missing_table_name":
        return _FakeDbError(
            "duplicate key value violates unique constraint",
            sqlstate="23505",
            constraint_name="uq_chats_dm_key",
            table_name=None,
        )
    outer = _FakeDbError("wrapped driver error")
    outer.__cause__ = _asyncpg_dm_conflict()
    return outer


def _unrelated_integrity_orig(case: str) -> BaseException | None:
    if case == "demo_seed_key":
        return _FakeDbError(
            "duplicate key value violates unique constraint",
            sqlstate="23505",
            constraint_name="uq_chats_demo_seed_key",
            table_name="chats",
        )
    if case == "wrong_table":
        return _FakeDbError(
            "duplicate key value violates unique constraint",
            sqlstate="23505",
            constraint_name="uq_chats_dm_key",
            table_name="users",
        )
    if case == "foreign_key":
        return _FakeDbError(
            "foreign key violation",
            sqlstate="23503",
            constraint_name="uq_chats_dm_key",
            table_name="chats",
        )
    if case == "sqlite_other_column":
        err = sqlite3.IntegrityError("UNIQUE constraint failed: chats.demo_seed_key")
        err.sqlite_errorcode = sqlite3.SQLITE_CONSTRAINT_UNIQUE
        return err
    if case == "none_orig":
        return None
    cyclic = _FakeDbError(
        "duplicate key value violates unique constraint",
        sqlstate="23505",
        constraint_name="other_constraint",
        table_name="chats",
    )
    cyclic.__cause__ = cyclic
    return cyclic


def test_dm_key_for_is_symmetric_and_uses_canonical_uuid_order() -> None:
    from app.models.chat import dm_key_for

    low_id = uuid.UUID("019c0000-0000-7000-8000-000000000001")
    high_id = uuid.UUID("019c0000-0000-7000-8000-000000000002")
    assert low_id < high_id

    expected = f"{low_id}:{high_id}"
    assert dm_key_for(low_id, high_id) == expected
    assert dm_key_for(high_id, low_id) == expected
    assert len(expected) == 73


@pytest.mark.asyncio
async def test_create_chat_sets_dm_key_and_group_chat_leaves_dm_key_null(
    db_session, user_factory
) -> None:
    from app.models.chat import dm_key_for

    alice = await user_factory()
    bob = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    repo = ChatRepository(db_session)

    dm = await repo.create_chat([alice, bob])
    group = await repo.create_group(alice, "Team", [bob])
    solo = await repo.create_chat([alice])
    await db_session.commit()
    db_session.expire_all()

    dm_row = await db_session.get(Chat, dm.id)
    group_row = await db_session.get(Chat, group.id)
    solo_row = await db_session.get(Chat, solo.id)
    assert dm_row is not None and dm_row.dm_key == dm_key_for(alice_id, bob_id)
    assert group_row is not None and group_row.dm_key is None
    assert solo_row is not None and solo_row.dm_key is None


@pytest.mark.asyncio
async def test_database_enforces_partial_unique_index_and_check_constraint(
    db_session,
) -> None:
    from app.models.chat import dm_key_for

    null_dm_a = Chat(chat_type="dm", dm_key=None)
    null_dm_b = Chat(chat_type="dm", dm_key=None)
    db_session.add_all([null_dm_a, null_dm_b])
    await db_session.commit()
    assert await db_session.get(Chat, null_dm_a.id) is not None
    assert await db_session.get(Chat, null_dm_b.id) is not None

    shared_key = dm_key_for(uuid.uuid4(), uuid.uuid4())
    db_session.add(Chat(chat_type="dm", dm_key=shared_key))
    await db_session.commit()

    db_session.add(Chat(chat_type="dm", dm_key=shared_key))
    with pytest.raises(IntegrityError):
        await db_session.flush()
    await db_session.rollback()

    group_key = dm_key_for(uuid.uuid4(), uuid.uuid4())
    db_session.add(Chat(chat_type="group", name="Invalid", dm_key=group_key))
    with pytest.raises(IntegrityError):
        await db_session.flush()
    await db_session.rollback()


@pytest.mark.asyncio
async def test_find_existing_dm_uses_dm_key_and_falls_back_to_oldest_unkeyed_dm(
    db_session, user_factory
) -> None:
    from app.models.chat import dm_key_for

    alice = await user_factory()
    bob = await user_factory()
    carol = await user_factory()
    dave = await user_factory()
    eve = await user_factory()
    frank = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    carol_id, dave_id = carol.id, dave.id
    eve_id, frank_id = eve.id, frank.id
    older_ts = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    newer_ts = datetime(2026, 12, 10, 12, 10, tzinfo=UTC)

    older_unkeyed = Chat(
        chat_type="dm",
        dm_key=None,
        participants=[alice, bob],
        created_at=older_ts,
        updated_at=older_ts,
    )
    newer_keyed = Chat(
        chat_type="dm",
        dm_key=dm_key_for(alice_id, bob_id),
        participants=[alice, bob],
        created_at=newer_ts,
        updated_at=newer_ts,
    )
    legacy_newer = Chat(
        chat_type="dm",
        dm_key=None,
        participants=[carol, dave],
        created_at=newer_ts,
        updated_at=newer_ts,
    )
    legacy_older = Chat(
        chat_type="dm",
        dm_key=None,
        participants=[carol, dave],
        created_at=older_ts,
        updated_at=older_ts,
    )
    pair_group = Chat(
        chat_type="group",
        name="Pair Group",
        dm_key=None,
        participants=[eve, frank],
        created_at=older_ts,
        updated_at=older_ts,
    )
    db_session.add_all(
        [older_unkeyed, newer_keyed, legacy_newer, legacy_older, pair_group]
    )
    await db_session.flush()
    keyed_id = newer_keyed.id
    legacy_older_id = legacy_older.id
    await db_session.commit()
    db_session.expunge_all()

    repo = ChatRepository(db_session)
    chat_selects: list[str] = []
    bind = db_session.sync_session.get_bind()

    def _record_select(
        _conn: object,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _executemany: bool,
    ) -> None:
        if statement.lstrip().upper().startswith("SELECT") and re.search(
            r"\bFROM\s+chats\b(?!\s+AS\s+)", statement, re.IGNORECASE
        ):
            chat_selects.append(statement)

    event.listen(bind, "before_cursor_execute", _record_select)
    try:
        found_forward = await repo.find_existing_dm(alice_id, bob_id)
        forward_count = len(chat_selects)
        found_reverse = await repo.find_existing_dm(bob_id, alice_id)
    finally:
        event.remove(bind, "before_cursor_execute", _record_select)

    assert found_forward is not None and found_forward.id == keyed_id
    assert forward_count == 1
    assert found_reverse is not None and found_reverse.id == keyed_id
    assert len(chat_selects) == 2
    for query in chat_selects:
        lowered = query.lower()
        assert "chats.dm_key" in lowered
        assert "count(*)" not in lowered

    found_legacy = await repo.find_existing_dm(carol_id, dave_id)
    assert found_legacy is not None and found_legacy.id == legacy_older_id

    assert await repo.find_existing_dm(eve_id, frank_id) is None


@pytest.mark.asyncio
async def test_create_chat_recovers_from_sqlite_dm_key_race_without_exposing_key(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from app.models.chat import dm_key_for

    alice = await user_factory()
    bob = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    key = dm_key_for(alice_id, bob_id)

    existing = Chat(chat_type="dm", dm_key=key, participants=[alice, bob])
    db_session.add(existing)
    await db_session.flush()
    existing_id = existing.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None

    uow = uow_from_session(db_session)
    real_find_existing_dm = uow.chats.find_existing_dm
    find_calls = 0

    async def _miss_once(user1_id: uuid.UUID, user2_id: uuid.UUID):
        nonlocal find_calls
        find_calls += 1
        if find_calls == 1:
            return None
        return await real_find_existing_dm(user1_id, user2_id)

    monkeypatch.setattr(uow.chats, "find_existing_dm", _miss_once)

    cache, _client, lock = _fake_cache()
    service = ChatCreationService(uow, db_session, cache)
    with (
        caplog.at_level(logging.DEBUG),
        patch(
            "app.services.chat.creation_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
    ):
        result = await service.create_chat(alice_reloaded, bob_id, "en")

    assert find_calls == 2
    assert result.id == existing_id
    assert {participant.id for participant in result.participants} == {
        alice_id,
        bob_id,
    }
    assert "dm_key" not in result.model_dump()
    app_records = [r for r in caplog.records if r.name.startswith("app.")]
    for record in app_records:
        message = record.getMessage()
        assert "dm_key" not in message
        assert key not in message

    stored_events = (await db_session.scalars(select(StoredEvent))).all()
    for stored_event in stored_events:
        serialized = json.dumps(stored_event.payload, default=str)
        assert "dm_key" not in serialized
        assert key not in serialized

    pair_count = await db_session.scalar(
        select(func.count(Chat.id)).where(
            Chat.chat_type == "dm",
            Chat.id.in_(
                select(chat_participants.c.chat_id).where(
                    chat_participants.c.user_id == alice_id
                )
            ),
            Chat.id.in_(
                select(chat_participants.c.chat_id).where(
                    chat_participants.c.user_id == bob_id
                )
            ),
        )
    )
    assert pair_count == 1
    lock.release.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    ["asyncpg", "psycopg", "missing_table_name", "wrapped_cause"],
)
async def test_create_chat_recovers_from_postgres_shaped_dm_key_conflicts(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    from app.models.chat import dm_key_for

    alice = await user_factory()
    bob = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    existing = Chat(
        chat_type="dm",
        dm_key=dm_key_for(alice_id, bob_id),
        participants=[alice, bob],
    )
    db_session.add(existing)
    await db_session.flush()
    existing_id = existing.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None

    uow = uow_from_session(db_session)
    real_find = uow.chats.find_existing_dm
    find_calls = 0

    async def _miss_once(user1_id: uuid.UUID, user2_id: uuid.UUID):
        nonlocal find_calls
        find_calls += 1
        if find_calls == 1:
            return None
        return await real_find(user1_id, user2_id)

    conflict = IntegrityError(
        "INSERT INTO chats (dm_key) VALUES (:dm_key)",
        {},
        _postgres_conflict_case(case),
    )
    rollback_spy = AsyncMock(wraps=uow.rollback)
    monkeypatch.setattr(uow.chats, "find_existing_dm", _miss_once)
    monkeypatch.setattr(uow.chats, "create_chat", AsyncMock(side_effect=conflict))
    monkeypatch.setattr(uow, "rollback", rollback_spy)

    cache, _client, _lock = _fake_cache()
    service = ChatCreationService(uow, db_session, cache)
    with patch(
        "app.services.chat.creation_service.build_presence_map",
        new=AsyncMock(return_value={}),
    ):
        result = await service.create_chat(alice_reloaded, bob_id, "en")

    rollback_spy.assert_awaited_once()
    assert find_calls == 2
    assert result.id == existing_id


@pytest.mark.asyncio
async def test_create_chat_reraises_if_dm_key_conflict_row_is_missing_after_rollback(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    alice = await user_factory()
    bob = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None

    uow = uow_from_session(db_session)
    conflict = IntegrityError(
        "INSERT INTO chats (dm_key) VALUES (:dm_key)",
        {},
        _asyncpg_dm_conflict(),
    )
    find_spy = AsyncMock(wraps=uow.chats.find_existing_dm)
    rollback_spy = AsyncMock(wraps=uow.rollback)
    monkeypatch.setattr(uow.chats, "find_existing_dm", find_spy)
    monkeypatch.setattr(uow.chats, "create_chat", AsyncMock(side_effect=conflict))
    monkeypatch.setattr(uow, "rollback", rollback_spy)

    cache, _client, _lock = _fake_cache()
    service = ChatCreationService(uow, db_session, cache)

    with pytest.raises(IntegrityError) as exc_info:
        await service.create_chat(alice_reloaded, bob_id, "en")

    assert exc_info.value is conflict
    rollback_spy.assert_awaited_once()
    assert find_spy.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    [
        "demo_seed_key",
        "wrong_table",
        "foreign_key",
        "sqlite_other_column",
        "none_orig",
        "cyclic_cause",
    ],
)
async def test_create_chat_reraises_unrelated_integrity_errors(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    alice = await user_factory()
    bob = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None

    uow = uow_from_session(db_session)
    error = IntegrityError(
        "INSERT INTO chats ...",
        {},
        _unrelated_integrity_orig(case),
    )
    find_spy = AsyncMock(wraps=uow.chats.find_existing_dm)
    monkeypatch.setattr(uow.chats, "find_existing_dm", find_spy)
    monkeypatch.setattr(uow.chats, "create_chat", AsyncMock(side_effect=error))

    cache, _client, _lock = _fake_cache()
    service = ChatCreationService(uow, db_session, cache)

    with pytest.raises(IntegrityError) as exc_info:
        await service.create_chat(alice_reloaded, bob_id, "en")

    assert exc_info.value is error
    assert find_spy.await_count == 1


@pytest.mark.asyncio
async def test_account_erasure_clears_dm_key_for_erased_user_only(
    db_session, user_factory
) -> None:
    from app.models.chat import dm_key_for

    ordered_users = sorted(
        [
            await user_factory(email=f"dm-erase-{idx}-{uuid.uuid4().hex}@example.com")
            for idx in range(4)
        ],
        key=lambda user: user.id,
    )
    peer2, target, peer1, peer3 = ordered_users
    assert peer2.id < target.id < peer1.id < peer3.id

    key_target_peer1 = dm_key_for(target.id, peer1.id)
    key_peer2_target = dm_key_for(peer2.id, target.id)
    key_bystander = dm_key_for(peer1.id, peer2.id)
    key_orphan = dm_key_for(target.id, peer3.id)

    chat_target_peer1 = Chat(
        chat_type="dm",
        dm_key=key_target_peer1,
        participants=[target, peer1],
    )
    chat_peer2_target = Chat(
        chat_type="dm",
        dm_key=key_peer2_target,
        participants=[peer2, target],
    )
    chat_bystander = Chat(
        chat_type="dm",
        dm_key=key_bystander,
        participants=[peer1, peer2],
    )
    chat_orphan = Chat(
        chat_type="dm",
        dm_key=key_orphan,
        participants=[target, peer3],
    )
    db_session.add_all(
        [chat_target_peer1, chat_peer2_target, chat_bystander, chat_orphan]
    )
    await db_session.flush()

    msg_1 = Message(
        chat_id=chat_target_peer1.id,
        sender_id=target.id,
        content="first direct message",
    )
    msg_2 = Message(
        chat_id=chat_peer2_target.id,
        sender_id=peer2.id,
        content="second direct message",
    )
    db_session.add_all([msg_1, msg_2])
    await db_session.execute(
        delete(chat_participants).where(
            chat_participants.c.chat_id == chat_orphan.id,
            chat_participants.c.user_id == target.id,
        )
    )
    await db_session.commit()

    target_id = target.id
    chat_ids = (
        chat_target_peer1.id,
        chat_peer2_target.id,
        chat_bystander.id,
        chat_orphan.id,
    )
    msg_ids = (msg_1.id, msg_2.id)

    await UserRepository(db_session).delete_sensitive_data(target_id)
    await db_session.commit()
    db_session.expire_all()

    row_target_peer1 = await db_session.get(Chat, chat_ids[0])
    row_peer2_target = await db_session.get(Chat, chat_ids[1])
    row_bystander = await db_session.get(Chat, chat_ids[2])
    row_orphan = await db_session.get(Chat, chat_ids[3])

    assert row_target_peer1 is not None and row_target_peer1.dm_key is None
    assert row_peer2_target is not None and row_peer2_target.dm_key is None
    assert row_orphan is not None and row_orphan.dm_key is None
    assert row_bystander is not None and row_bystander.dm_key == key_bystander

    kept_messages = (
        await db_session.scalars(select(Message).where(Message.id.in_(msg_ids)))
    ).all()
    assert len(kept_messages) == 2

    admin = await user_factory(role=UserRole.ADMIN)
    erased_user = await user_factory(email=f"dm-comp-{uuid.uuid4().hex}@example.com")
    other_user = await user_factory(email=f"dm-other-{uuid.uuid4().hex}@example.com")
    bystander_peer_a = await user_factory(
        email=f"dm-comp-by-a-{uuid.uuid4().hex}@example.com"
    )
    bystander_peer_b = await user_factory(
        email=f"dm-comp-by-b-{uuid.uuid4().hex}@example.com"
    )
    comp_bystander_key = dm_key_for(bystander_peer_a.id, bystander_peer_b.id)
    compliance_chat = Chat(
        chat_type="dm",
        dm_key=dm_key_for(erased_user.id, other_user.id),
        participants=[erased_user, other_user],
    )
    comp_bystander = Chat(
        chat_type="dm",
        dm_key=comp_bystander_key,
        participants=[bystander_peer_a, bystander_peer_b],
    )
    db_session.add_all([compliance_chat, comp_bystander])
    await db_session.flush()
    compliance_msg = Message(
        chat_id=compliance_chat.id,
        sender_id=erased_user.id,
        content="kept message",
    )
    db_session.add(compliance_msg)
    await db_session.flush()
    erased_user_id = erased_user.id
    compliance_chat_id = compliance_chat.id
    comp_bystander_id = comp_bystander.id
    compliance_msg_id = compliance_msg.id
    await db_session.commit()

    service = UserComplianceService(uow_from_session(db_session), AuditService())
    with patch.object(service, "_revoke_user_sessions", new=AsyncMock(return_value=0)):
        await service.admin_delete_user(erased_user_id, _request(), admin)

    db_session.expire_all()
    compliance_row = await db_session.get(Chat, compliance_chat_id)
    comp_bystander_row = await db_session.get(Chat, comp_bystander_id)
    erased_row = await db_session.get(User, erased_user_id)
    assert compliance_row is not None and compliance_row.dm_key is None
    assert (
        comp_bystander_row is not None
        and comp_bystander_row.dm_key == comp_bystander_key
    )
    assert await db_session.get(Message, compliance_msg_id) is not None
    assert (
        erased_row is not None
        and erased_row.is_active is False
        and erased_row.hashed_password == ANONYMIZED_USER_CREDENTIAL
    )


@pytest.mark.asyncio
async def test_create_chat_with_erased_account_leaves_dm_key_null_and_reuses_chat(
    db_session, user_factory
) -> None:
    from app.models.chat import dm_key_for

    admin = await user_factory(role=UserRole.ADMIN)
    alice = await user_factory(email=f"dm-alice-{uuid.uuid4().hex}@example.com")
    erased = await user_factory(email=f"dm-erased-{uuid.uuid4().hex}@example.com")
    inactive = await user_factory(
        email=f"dm-inactive-{uuid.uuid4().hex}@example.com",
        is_active=False,
    )
    assert inactive.hashed_password != ANONYMIZED_USER_CREDENTIAL
    alice_id, erased_id, inactive_id = alice.id, erased.id, inactive.id

    compliance = UserComplianceService(uow_from_session(db_session), AuditService())
    with patch.object(
        compliance, "_revoke_user_sessions", new=AsyncMock(return_value=0)
    ):
        await compliance.admin_delete_user(erased_id, _request(), admin)

    db_session.expunge_all()
    alice_reloaded = await db_session.get(User, alice_id)
    erased_reloaded = await db_session.get(User, erased_id)
    assert alice_reloaded is not None and erased_reloaded is not None

    # The conversation is older than the erasure; the service starts no new one.
    first = await ChatRepository(db_session).create_chat(
        [alice_reloaded, erased_reloaded]
    )
    await db_session.commit()
    await db_session.refresh(alice_reloaded)

    cache, _client, _lock = _fake_cache()
    service = ChatCreationService(uow_from_session(db_session), db_session, cache)
    with patch(
        "app.services.chat.creation_service.build_presence_map",
        new=AsyncMock(return_value={}),
    ):
        second = await service.create_chat(alice_reloaded, erased_id, "en")

    assert second.id == first.id
    db_session.expire_all()
    created_row = await db_session.get(Chat, first.id)
    assert created_row is not None and created_row.dm_key is None

    inactive_reloaded = await db_session.get(User, inactive_id)
    alice_again = await db_session.get(User, alice_id)
    assert inactive_reloaded is not None and alice_again is not None
    inactive_dm = await ChatRepository(db_session).create_chat(
        [alice_again, inactive_reloaded]
    )
    await db_session.flush()
    inactive_row = await db_session.get(Chat, inactive_dm.id)
    assert inactive_row is not None and inactive_row.dm_key == dm_key_for(
        alice_id, inactive_id
    )


@pytest.mark.asyncio
async def test_create_chat_locks_users_and_checks_live_erasure(
    db_session, user_factory
) -> None:
    stale_actor = await user_factory(
        email=f"dm-stale-actor-{uuid.uuid4().hex}@example.com"
    )
    stale_target = await user_factory(
        email=f"dm-stale-target-{uuid.uuid4().hex}@example.com"
    )
    stale_target_id = stale_target.id
    await db_session.flush()
    assert stale_target.is_active is True

    await db_session.execute(
        update(User)
        .where(User.id == stale_target_id)
        .values(is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL)
        .execution_options(synchronize_session=False)
    )
    assert stale_target.is_active is True
    stale_dm = await ChatRepository(db_session).create_chat([stale_actor, stale_target])
    await db_session.flush()
    stale_row = await db_session.get(Chat, stale_dm.id)
    assert stale_row is not None and stale_row.dm_key is None

    db_session.expire_all()
    erased_actor = await db_session.get(User, stale_target_id)
    assert (
        erased_actor is not None
        and erased_actor.is_active is False
        and erased_actor.hashed_password == ANONYMIZED_USER_CREDENTIAL
    )
    fresh_peer = await user_factory(
        email=f"dm-fresh-peer-{uuid.uuid4().hex}@example.com"
    )
    actor_erased_dm = await ChatRepository(db_session).create_chat(
        [erased_actor, fresh_peer]
    )
    await db_session.flush()
    actor_erased_row = await db_session.get(Chat, actor_erased_dm.id)
    assert actor_erased_row is not None and actor_erased_row.dm_key is None


@pytest.mark.asyncio
async def test_create_chat_refuses_new_dm_when_peer_is_erased_before_row_lock(
    db_session, user_factory
) -> None:
    alice = await user_factory(email=f"dm-alice-race-{uuid.uuid4().hex}@example.com")
    bob = await user_factory(email=f"dm-bob-race-{uuid.uuid4().hex}@example.com")
    already_erased = await user_factory(
        email=f"dm-erased-expected-{uuid.uuid4().hex}@example.com",
        is_active=False,
        hashed_password=ANONYMIZED_USER_CREDENTIAL,
    )
    alice_id, bob_id, already_erased_id = alice.id, bob.id, already_erased.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None

    expected_cache, _expected_client, _expected_lock = _fake_cache()
    expected_service = ChatCreationService(
        uow_from_session(db_session), db_session, expected_cache
    )
    with pytest.raises(HTTPException) as expected_exc:
        await expected_service.create_chat(alice_reloaded, already_erased_id, "en")
    assert expected_exc.value.status_code == 404

    cache, _client, lock = _fake_cache()
    uow = uow_from_session(db_session)
    service = ChatCreationService(uow, db_session, cache)
    real_find = uow.chats.find_existing_dm
    find_calls = 0

    async def _erase_bob_after_first_lookup(user1_id: uuid.UUID, user2_id: uuid.UUID):
        nonlocal find_calls
        find_calls += 1
        found = await real_find(user1_id, user2_id)
        if find_calls == 1:
            await db_session.execute(
                update(User)
                .where(User.id == bob_id)
                .values(is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL)
                .execution_options(synchronize_session=False)
            )
            await db_session.commit()
            await db_session.refresh(alice_reloaded)
        return found

    with (
        patch.object(uow.chats, "find_existing_dm", new=_erase_bob_after_first_lookup),
        patch(
            "app.services.chat.creation_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
        pytest.raises(HTTPException) as race_exc,
    ):
        await service.create_chat(alice_reloaded, bob_id, "en")

    assert race_exc.value.status_code == expected_exc.value.status_code
    assert race_exc.value.detail == expected_exc.value.detail
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 0
    assert lock.release.await_count == 1


@pytest.mark.asyncio
async def test_create_chat_reopens_existing_dm_when_peer_is_erased_before_row_lock(
    db_session, user_factory
) -> None:
    alice = await user_factory(email=f"dm-alice-reopen-{uuid.uuid4().hex}@example.com")
    bob = await user_factory(email=f"dm-bob-reopen-{uuid.uuid4().hex}@example.com")
    alice_id, bob_id = alice.id, bob.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None

    cache, _client, lock = _fake_cache()
    uow = uow_from_session(db_session)
    service = ChatCreationService(uow, db_session, cache)
    real_find = uow.chats.find_existing_dm
    find_calls = 0
    existing_chat_id: uuid.UUID | None = None

    async def _create_dm_and_erase_bob(user1_id: uuid.UUID, user2_id: uuid.UUID):
        nonlocal find_calls, existing_chat_id
        find_calls += 1
        if find_calls == 1:
            assert await real_find(user1_id, user2_id) is None
            bob_reloaded = await db_session.get(User, bob_id)
            assert bob_reloaded is not None
            existing = Chat(dm_key=None)
            existing.participants.append(alice_reloaded)
            existing.participants.append(bob_reloaded)
            db_session.add(existing)
            await db_session.flush()
            existing_chat_id = existing.id
            await db_session.execute(
                update(User)
                .where(User.id == bob_id)
                .values(is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL)
                .execution_options(synchronize_session=False)
            )
            await db_session.commit()
            await db_session.refresh(alice_reloaded)
            return None
        return await real_find(user1_id, user2_id)

    with (
        patch.object(uow.chats, "find_existing_dm", new=_create_dm_and_erase_bob),
        patch(
            "app.services.chat.creation_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
    ):
        result = await service.create_chat(alice_reloaded, bob_id, "en")

    assert existing_chat_id is not None
    assert result.id == existing_chat_id
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 1
    assert lock.release.await_count == 1


@pytest.mark.asyncio
async def test_create_chat_reject_erased_guards_all_locked_participants(
    db_session, user_factory
) -> None:
    erased_actor = await user_factory(
        email=f"dm-guard-erased-{uuid.uuid4().hex}@example.com",
        is_active=False,
        hashed_password=ANONYMIZED_USER_CREDENTIAL,
    )
    fresh_peer = await user_factory(
        email=f"dm-guard-fresh-{uuid.uuid4().hex}@example.com"
    )
    erased_actor_id, fresh_peer_id = erased_actor.id, fresh_peer.id
    await db_session.commit()
    db_session.expunge_all()

    erased_reloaded = await db_session.get(User, erased_actor_id)
    fresh_reloaded = await db_session.get(User, fresh_peer_id)
    assert erased_reloaded is not None and fresh_reloaded is not None

    repo = ChatRepository(db_session)
    with pytest.raises(ErasedParticipantError) as exc_info:
        await repo.create_chat(
            [fresh_reloaded, erased_reloaded],
            reject_erased=True,
        )
    assert exc_info.value.erased_ids == frozenset({erased_actor_id})
    await db_session.rollback()
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 0

    erased_reloaded = await db_session.get(User, erased_actor_id)
    fresh_reloaded = await db_session.get(User, fresh_peer_id)
    assert erased_reloaded is not None and fresh_reloaded is not None

    with pytest.raises(ErasedParticipantError) as caller_exc:
        await repo.create_chat(
            [erased_reloaded, fresh_reloaded],
            reject_erased=True,
        )
    assert caller_exc.value.erased_ids == frozenset({erased_actor_id})
    await db_session.rollback()
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 0


@pytest.mark.asyncio
async def test_create_chat_refuses_new_dm_when_caller_is_erased_before_row_lock(
    db_session, user_factory
) -> None:
    alice = await user_factory(email=f"dm-alice-erased-{uuid.uuid4().hex}@example.com")
    bob = await user_factory(email=f"dm-bob-fresh-{uuid.uuid4().hex}@example.com")
    alice_id, bob_id = alice.id, bob.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None

    cache, _client, lock = _fake_cache()
    uow = uow_from_session(db_session)
    service = ChatCreationService(uow, db_session, cache)
    real_find = uow.chats.find_existing_dm

    async def _erase_alice_then_find(user1_id: uuid.UUID, user2_id: uuid.UUID):
        await db_session.execute(
            update(User)
            .where(User.id == alice_id)
            .values(is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL)
            .execution_options(synchronize_session=False)
        )
        await db_session.commit()
        await db_session.refresh(alice_reloaded)
        return await real_find(user1_id, user2_id)

    with (
        patch.object(uow.chats, "find_existing_dm", new=_erase_alice_then_find),
        pytest.raises(HTTPException) as exc,
    ):
        await service.create_chat(alice_reloaded, bob_id, "en")

    assert exc.value.status_code == 404
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 0
    assert lock.release.await_count == 1


@pytest.mark.asyncio
async def test_create_chat_refuses_existing_dm_when_caller_is_erased(
    db_session, user_factory
) -> None:
    alice = await user_factory(
        email=f"dm-alice-existing-erased-{uuid.uuid4().hex}@example.com"
    )
    bob = await user_factory(
        email=f"dm-bob-existing-fresh-{uuid.uuid4().hex}@example.com"
    )
    alice_id, bob_id = alice.id, bob.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    bob_reloaded = await db_session.get(User, bob_id)
    assert alice_reloaded is not None and bob_reloaded is not None

    await ChatRepository(db_session).create_chat([alice_reloaded, bob_reloaded])
    await db_session.execute(
        update(User)
        .where(User.id == alice_id)
        .values(is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL)
        .execution_options(synchronize_session=False)
    )
    await db_session.commit()
    await db_session.refresh(alice_reloaded)

    cache, _client, lock = _fake_cache()
    uow = uow_from_session(db_session)
    service = ChatCreationService(uow, db_session, cache)

    with pytest.raises(HTTPException) as exc:
        await service.create_chat(alice_reloaded, bob_id, "en")

    assert exc.value.status_code == 404
    assert exc.value.detail == translate("errors.users.not_found", locale="en")
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 1
    assert lock.acquire.await_count == lock.release.await_count
