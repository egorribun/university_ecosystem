"""Exercise direct-chat pair uniqueness and its migration on real PostgreSQL."""

from __future__ import annotations

import asyncio
import importlib.util
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.deps.cache import BaseCache
from app.models import User
from app.models.chat import dm_key_for
from app.repositories.chat_repository import ChatRepository
from app.repositories.unit_of_work import uow_from_session
from app.schemas.chat import ChatResponse, PresenceStatus
from app.schemas.dtos.chat import ChatDTO
from app.services.chat import creation_service
from app.services.chat.creation_service import ChatCreationService
from tests.fixtures import owned_baseline_postgres as owned
from tests.integration import test_chat_joined_at_migration_postgres as joined_at

pytestmark = joined_at.pytestmark
default_database_guard = joined_at.default_database_guard
initialize_database_for_tests = joined_at.initialize_database_for_tests
prepare_database = joined_at.prepare_database
clean_database = joined_at.clean_database
server = joined_at.server

PREVIOUS = "202612290001"
HEAD = "202612290002"
_BASE_TIME = datetime(2026, 4, 1, 9, 0, tzinfo=UTC)
_MIGRATION_PATH = (
    joined_at.ROOT
    / "alembic"
    / "versions"
    / "202612290002_enforce_unique_dm_chat_per_pair.py"
)


def _load_backfill_sql() -> str:
    spec = importlib.util.spec_from_file_location(
        "enforce_unique_dm_chat_per_pair", _MIGRATION_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    sql = vars(module)["_BACKFILL_DM_KEYS"]
    assert isinstance(sql, str)
    return sql


@pytest.fixture
def before(server: owned.OwnedPostgres) -> Iterator[joined_at.Scratch]:
    """A fresh database at the revision before direct-chat pair uniqueness."""
    yield from joined_at.scratch_at(server, PREVIOUS)


class _NoopLock:
    async def acquire(self) -> bool:
        return True

    async def release(self) -> None:
        return None


class _NoopLockClient:
    def lock(
        self,
        _name: str,
        *,
        timeout: int = 10,
        blocking_timeout: int = 4,
    ) -> _NoopLock:
        del timeout, blocking_timeout
        return _NoopLock()


class _NoopLockCache(BaseCache):
    enabled = False

    async def _get_client(self) -> _NoopLockClient:
        return _NoopLockClient()


async def _empty_presence_map(
    _user_ids: object, **_kwargs: object
) -> dict[UUID, PresenceStatus]:
    return {}


def _user(database: joined_at.Scratch, *, erased: bool = False) -> UUID:
    identifier = uuid4()
    credential = ANONYMIZED_USER_CREDENTIAL if erased else "hash"
    database.execute(
        "INSERT INTO users (id, email, hashed_password, is_active) "
        "VALUES (:id, :email, :credential, :is_active)",
        id=identifier,
        email=f"{identifier}@example.invalid",
        credential=credential,
        is_active=not erased,
    )
    return identifier


def _chat(
    database: joined_at.Scratch,
    created_at: datetime,
    members: list[UUID],
    *,
    chat_id: UUID | None = None,
    chat_type: str = "dm",
    dm_key: str | None = None,
) -> UUID:
    identifier = chat_id or uuid4()
    if dm_key is None:
        database.execute(
            "INSERT INTO chats (id, created_at, chat_type) "
            "VALUES (:id, :at, :chat_type)",
            id=identifier,
            at=created_at,
            chat_type=chat_type,
        )
    else:
        database.execute(
            "INSERT INTO chats (id, created_at, chat_type, dm_key) "
            "VALUES (:id, :at, :chat_type, :dm_key)",
            id=identifier,
            at=created_at,
            chat_type=chat_type,
            dm_key=dm_key,
        )
    for member in members:
        database.execute(
            "INSERT INTO chat_participants (chat_id, user_id) VALUES (:chat, :user)",
            chat=identifier,
            user=member,
        )
    return identifier


def _dm_keys(database: joined_at.Scratch) -> dict[UUID, str | None]:
    return {
        row.id: row.dm_key
        for row in database.rows("SELECT id, dm_key FROM public.chats")
    }


def _has_column(database: joined_at.Scratch) -> bool:
    return bool(
        database.scalar(
            "SELECT EXISTS ("
            "  SELECT 1 FROM information_schema.columns"
            "  WHERE table_schema = 'public' AND table_name = 'chats'"
            "    AND column_name = 'dm_key'"
            ")"
        )
    )


def _has_check(database: joined_at.Scratch) -> bool:
    return bool(
        database.scalar(
            "SELECT EXISTS ("
            "  SELECT 1 FROM pg_constraint"
            "  WHERE conrelid = 'public.chats'::regclass"
            "    AND conname = 'ck_chats_dm_key'"
            ")"
        )
    )


def _has_index(database: joined_at.Scratch) -> bool:
    return bool(
        database.scalar("SELECT to_regclass('public.uq_chats_dm_key') IS NOT NULL")
    )


def _schema(database: joined_at.Scratch) -> tuple[object, object]:
    return (
        database.scalar(
            "SELECT count(*) = 2 AND bool_and(convalidated) FROM pg_constraint "
            "WHERE conrelid = 'public.chats'::regclass "
            "AND conname IN ('ck_chats_dm_key', 'ck_chats_dm_key_max_length')"
        ),
        database.scalar(
            "SELECT indisvalid FROM pg_index "
            "WHERE indexrelid = 'public.uq_chats_dm_key'::regclass"
        ),
    )


def test_concurrent_dm_creation_without_valkey_lock_creates_one_chat_and_returns_same_id(
    before: joined_at.Scratch,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    before.upgrade(HEAD)
    alice, bob = _user(before), _user(before)
    expected_key = dm_key_for(alice, bob)

    monkeypatch.setattr(creation_service, "build_presence_map", _empty_presence_map)

    barrier = asyncio.Barrier(2)
    waited_repos: set[int] = set()
    original_find = ChatRepository.find_existing_dm

    async def synchronized_find(
        repo: ChatRepository, user1_id: UUID, user2_id: UUID
    ) -> ChatDTO | None:
        found = await original_find(repo, user1_id, user2_id)
        if found is None and id(repo) not in waited_repos:
            waited_repos.add(id(repo))
            await barrier.wait()
        return found

    monkeypatch.setattr(ChatRepository, "find_existing_dm", synchronized_find)

    url = before.engine.url.set(drivername="postgresql+asyncpg", query={})

    async def race() -> tuple[ChatResponse, ChatResponse]:
        engine = create_async_engine(url, poolclass=sa.pool.NullPool)
        sessions = async_sessionmaker(engine, expire_on_commit=False)

        async def create(actor_id: UUID, peer_id: UUID) -> ChatResponse:
            try:
                async with sessions() as session:
                    actor = await session.get(User, actor_id)
                    assert actor is not None
                    service = ChatCreationService(
                        uow_from_session(session), session, _NoopLockCache()
                    )
                    return await service.create_chat(actor, peer_id, locale="en")
            except BaseException:
                if len(waited_repos) < 2:
                    await barrier.abort()
                raise

        try:
            first, second = await asyncio.gather(
                create(alice, bob),
                create(bob, alice),
            )
            return first, second
        finally:
            await engine.dispose()

    first, second = asyncio.run(race())

    assert first.id == second.id
    assert "dm_key" not in first.model_dump()
    assert "dm_key" not in second.model_dump()
    assert (
        before.scalar(
            "SELECT count(*) FROM public.chats WHERE dm_key = :key",
            key=expected_key,
        )
        == 1
    )
    chat_id = before.scalar(
        "SELECT id FROM public.chats WHERE dm_key = :key",
        key=expected_key,
    )
    assert first.id == chat_id
    assert (
        before.scalar(
            "SELECT count(*) FROM public.chat_participants WHERE chat_id = :chat",
            chat=chat_id,
        )
        == 2
    )
    members = {
        row.user_id
        for row in before.rows(
            "SELECT user_id FROM public.chat_participants WHERE chat_id = :chat",
            chat=chat_id,
        )
    }
    assert members == {alice, bob}


def test_upgrade_keys_oldest_double_keeps_both_rows_and_builds_valid_unique_index(
    before: joined_at.Scratch,
) -> None:
    a1, a2 = _user(before), _user(before)
    b1, b2 = _user(before), _user(before)
    c1, c2 = _user(before), _user(before)
    solo_user = _user(before)
    g1, g2 = _user(before), _user(before)
    active_peer = _user(before)
    erased_user = _user(before, erased=True)

    # Insert the newer row first so ordering follows created_at, not insert order.
    pair_a_newer = _chat(before, _BASE_TIME + timedelta(minutes=5), [a1, a2])
    pair_a_older = _chat(before, _BASE_TIME, [a1, a2])

    pair_b_low_id, pair_b_high_id = sorted((uuid4(), uuid4()))
    tie_time = _BASE_TIME + timedelta(minutes=10)
    pair_b_high = _chat(before, tie_time, [b1, b2], chat_id=pair_b_high_id)
    pair_b_low = _chat(before, tie_time, [b1, b2], chat_id=pair_b_low_id)

    pair_c_chat = _chat(before, _BASE_TIME + timedelta(minutes=15), [c1, c2])
    solo_dm = _chat(before, _BASE_TIME + timedelta(minutes=20), [solo_user])
    pair_group = _chat(
        before, _BASE_TIME + timedelta(minutes=25), [g1, g2], chat_type="group"
    )
    erased_dm = _chat(
        before, _BASE_TIME + timedelta(minutes=28), [active_peer, erased_user]
    )
    assert not _has_column(before)

    before.upgrade(HEAD)

    assert before.revision() == HEAD
    column = before.rows(
        "SELECT data_type, character_maximum_length, is_nullable, column_default "
        "FROM information_schema.columns "
        "WHERE table_schema = 'public' AND table_name = 'chats' "
        "AND column_name = 'dm_key'"
    )[0]
    assert tuple(column) == ("character varying", None, "YES", None)

    expected_keys = {
        pair_a_older: dm_key_for(a1, a2),
        pair_a_newer: None,
        pair_b_low: dm_key_for(b1, b2),
        pair_b_high: None,
        pair_c_chat: dm_key_for(c1, c2),
        solo_dm: None,
        pair_group: None,
        erased_dm: None,
    }
    assert before.scalar("SELECT count(*) FROM public.chats") == 8
    assert _dm_keys(before) == expected_keys
    assert _schema(before) == (True, True)

    backfill_sql = _load_backfill_sql()
    with before.engine.connect() as connection:
        autocommit = connection.execution_options(isolation_level="AUTOCOMMIT")
        autocommit.exec_driver_sql(backfill_sql)
    assert _dm_keys(before) == expected_keys

    with pytest.raises(sa.exc.IntegrityError, match="ck_chats_dm_key"):
        _chat(
            before,
            _BASE_TIME + timedelta(minutes=30),
            [],
            chat_type="group",
            dm_key=dm_key_for(g1, g2),
        )

    with pytest.raises(sa.exc.IntegrityError, match="ck_chats_dm_key_max_length"):
        _chat(
            before,
            _BASE_TIME + timedelta(minutes=33),
            [],
            chat_type="dm",
            dm_key=dm_key_for(g1, g2) + "0",
        )

    with pytest.raises(sa.exc.IntegrityError, match="uq_chats_dm_key"):
        _chat(
            before,
            _BASE_TIME + timedelta(minutes=35),
            [],
            chat_type="dm",
            dm_key=dm_key_for(c1, c2),
        )

    extra_dm = _chat(before, _BASE_TIME + timedelta(minutes=40), [], chat_type="dm")
    assert before.scalar("SELECT count(*) FROM public.chats") == 9
    assert (
        before.scalar("SELECT dm_key FROM public.chats WHERE id = :id", id=extra_dm)
        is None
    )


def test_downgrade_and_reupgrade_preserves_chats_and_restores_keys_and_index(
    before: joined_at.Scratch,
) -> None:
    alice, bob = _user(before), _user(before)
    expected_key = dm_key_for(alice, bob)
    older = _chat(before, _BASE_TIME, [alice, bob])
    newer = _chat(before, _BASE_TIME + timedelta(minutes=5), [alice, bob])

    before.upgrade(HEAD)
    assert before.revision() == HEAD
    assert _dm_keys(before) == {older: expected_key, newer: None}
    assert _schema(before) == (True, True)

    before.downgrade(PREVIOUS)
    assert before.revision() == PREVIOUS
    assert not _has_column(before)
    assert not _has_check(before)
    assert not _has_index(before)
    assert {row.id for row in before.rows("SELECT id FROM public.chats")} == {
        older,
        newer,
    }
    assert before.scalar("SELECT count(*) FROM public.chat_participants") == 4

    before.upgrade(HEAD)
    assert before.revision() == HEAD
    assert _dm_keys(before) == {older: expected_key, newer: None}
    assert _schema(before) == (True, True)

    # Confirm an interrupted run with the column and key already stored completes cleanly.
    before.downgrade(PREVIOUS)
    before.execute("ALTER TABLE public.chats ADD COLUMN dm_key character varying")
    before.execute(
        "UPDATE public.chats SET dm_key = :key WHERE id = :id",
        key=expected_key,
        id=older,
    )
    before.upgrade(HEAD)
    assert before.revision() == HEAD
    assert _dm_keys(before) == {older: expected_key, newer: None}
    assert _schema(before) == (True, True)

    # Confirm a non-winner holding the key leaves the older row unkeyed.
    before.downgrade(PREVIOUS)
    before.execute("ALTER TABLE public.chats ADD COLUMN dm_key character varying")
    before.execute(
        "UPDATE public.chats SET dm_key = :key WHERE id = :id",
        key=expected_key,
        id=newer,
    )
    before.upgrade(HEAD)
    assert before.revision() == HEAD
    assert _dm_keys(before) == {older: None, newer: expected_key}
    assert _schema(before) == (True, True)
