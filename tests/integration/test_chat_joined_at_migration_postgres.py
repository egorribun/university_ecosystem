"""Exercise the chat-membership join-time revision against real PostgreSQL data."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations

from alembic import command
from scripts.quality.render_live_alembic_sql import _owned_scratch_database
from tests.fixtures import owned_baseline_postgres as owned
from tests.integration import test_migration_roundtrip as roundtrip

# Same opt-in as the other owned-PostgreSQL proofs: it needs the local Docker daemon.
pytestmark = roundtrip.pytestmark
ROOT = roundtrip.PROJECT_ROOT
PREVIOUS = "202612130001"
HEAD = "202612140001"
LEGACY_CREATED = datetime(2026, 3, 1, 8, 30, tzinfo=UTC)
HEIR_QUERY = (
    "SELECT user_id FROM chat_participants WHERE chat_id = :chat "
    "AND user_id <> :leaving ORDER BY joined_at, user_id LIMIT 1"
)


@pytest.fixture(scope="module", autouse=True)
def default_database_guard() -> Iterator[None]:
    with owned.forbid_default_database():
        yield


@pytest.fixture(scope="module", autouse=True)
def initialize_database_for_tests() -> None:
    pass


@pytest.fixture(scope="module", autouse=True)
def prepare_database() -> None:
    pass


@pytest.fixture(autouse=True)
def clean_database() -> None:
    pass


@dataclass(frozen=True)
class Scratch:
    engine: sa.Engine
    config: Config

    def upgrade(self, revision: str = HEAD) -> None:
        command.upgrade(self.config, revision)

    def downgrade(self, revision: str) -> None:
        command.downgrade(self.config, revision)

    def revision(self) -> str | None:
        with self.engine.connect() as connection:
            return MigrationContext.configure(connection).get_current_revision()

    def scalar(self, statement: str, **parameters: object) -> object:
        with self.engine.connect() as connection:
            return connection.execute(sa.text(statement), parameters).scalar_one()

    def rows(self, statement: str, **parameters: object) -> list[sa.Row]:
        with self.engine.connect() as connection:
            return list(connection.execute(sa.text(statement), parameters).all())

    def execute(self, statement: str, **parameters: object) -> None:
        with self.engine.begin() as connection:
            connection.execute(sa.text(statement), parameters)

    def has_column(self) -> bool:
        return bool(
            self.scalar(
                "SELECT EXISTS (SELECT 1 FROM information_schema.columns "
                "WHERE table_schema = 'public' AND table_name = 'chat_participants' "
                "AND column_name = 'joined_at')"
            )
        )


@pytest.fixture(scope="module")
def server() -> Iterator[owned.OwnedPostgres]:
    with owned.owned_postgres_server() as lease:
        yield lease


def scratch_at(server: owned.OwnedPostgres, revision: str) -> Iterator[Scratch]:
    """A fresh database migrated to ``revision``."""
    with _owned_scratch_database(
        server.url.render_as_string(hide_password=False)
    ) as url:
        asyncpg_url = (
            sa.engine.make_url(url)
            .set(drivername="postgresql+asyncpg", query={})
            .render_as_string(hide_password=False)
        )
        config = Config(str(ROOT / "alembic.ini"))
        config.set_main_option("script_location", str(ROOT / "alembic"))
        config.set_main_option("sqlalchemy.url", asyncpg_url)
        engine = sa.create_engine(
            sa.engine.make_url(url).set(drivername="postgresql+psycopg"),
            poolclass=sa.pool.NullPool,
        )
        try:
            with pytest.MonkeyPatch.context() as patch:
                patch.setenv("DATABASE_URL", asyncpg_url)
                database = Scratch(engine, config)
                database.upgrade(revision)
                yield database
        finally:
            engine.dispose()


@pytest.fixture
def scratch(server: owned.OwnedPostgres) -> Iterator[Scratch]:
    """A fresh database at the revision before the join-time revision."""
    yield from scratch_at(server, PREVIOUS)


def _user(database: Scratch) -> UUID:
    identifier = uuid4()
    database.execute(
        "INSERT INTO users (id, email, hashed_password) VALUES (:id, :email, 'hash')",
        id=identifier,
        email=f"{identifier}@example.invalid",
    )
    return identifier


def _join(database: Scratch, chat: UUID, user: UUID) -> None:
    """Add a member the way an application that predates joined_at does."""
    database.execute(
        "INSERT INTO chat_participants (chat_id, user_id) VALUES (:chat, :user)",
        chat=chat,
        user=user,
    )


def _chat(database: Scratch, created_at: datetime, members: list[UUID]) -> UUID:
    """A group created at ``created_at`` holding ``members``."""
    identifier = uuid4()
    database.execute(
        "INSERT INTO chats (id, created_at, chat_type) VALUES (:id, :at, 'group')",
        id=identifier,
        at=created_at,
    )
    for member in members:
        _join(database, identifier, member)
    return identifier


def _joined(database: Scratch, chat: UUID) -> dict[UUID, datetime]:
    return {
        row.user_id: row.joined_at
        for row in database.rows(
            "SELECT user_id, joined_at FROM chat_participants WHERE chat_id = :chat",
            chat=chat,
        )
    }


def test_upgrade_backfills_each_membership_with_its_chat_creation_time(
    scratch: Scratch,
) -> None:
    first, second = _user(scratch), _user(scratch)
    old_chat = _chat(scratch, LEGACY_CREATED, [first, second])
    newer_chat = _chat(scratch, LEGACY_CREATED + timedelta(days=40), [second])
    assert not scratch.has_column()

    scratch.upgrade()

    assert scratch.revision() == HEAD
    assert _joined(scratch, old_chat) == {
        first: LEGACY_CREATED,
        second: LEGACY_CREATED,
    }
    assert _joined(scratch, newer_chat) == {second: LEGACY_CREATED + timedelta(days=40)}


def test_column_is_timestamptz_not_null_with_a_now_default_and_no_leftovers(
    scratch: Scratch,
) -> None:
    scratch.upgrade()

    column = scratch.rows(
        "SELECT data_type, is_nullable, column_default FROM information_schema.columns "
        "WHERE table_schema = 'public' AND table_name = 'chat_participants' "
        "AND column_name = 'joined_at'"
    )[0]
    assert column.data_type == "timestamp with time zone"
    assert column.is_nullable == "NO"
    assert column.column_default == "now()"
    # No helper constraint or sentinel survives.
    assert (
        scratch.scalar(
            "SELECT count(*) FROM pg_constraint "
            "WHERE conrelid = 'public.chat_participants'::regclass AND contype = 'c'"
        )
        == 0
    )
    assert (
        scratch.scalar(
            "SELECT count(*) FROM chat_participants "
            "WHERE joined_at = '-infinity'::timestamptz"
        )
        == 0
    )


def test_a_membership_added_after_the_upgrade_gets_the_current_time(
    scratch: Scratch,
) -> None:
    scratch.upgrade()
    member, newcomer = _user(scratch), _user(scratch)
    chat = _chat(scratch, LEGACY_CREATED, [member])
    before = datetime.now(UTC) - timedelta(minutes=1)

    _join(scratch, chat, newcomer)

    joined = _joined(scratch, chat)
    assert joined[member] >= before
    assert joined[newcomer] >= before
    assert joined[newcomer] <= datetime.now(UTC) + timedelta(minutes=1)


def test_legacy_members_tie_and_the_lowest_user_id_is_the_heir(
    scratch: Scratch,
) -> None:
    members = sorted([_user(scratch) for _ in range(3)])
    chat = _chat(scratch, LEGACY_CREATED, list(reversed(members)))

    scratch.upgrade()
    newcomer = _user(scratch)
    _join(scratch, chat, newcomer)

    assert scratch.scalar(HEIR_QUERY, chat=chat, leaving=members[1]) == members[0]
    assert scratch.scalar(HEIR_QUERY, chat=chat, leaving=members[0]) == members[1]
    # A member who joined after the backfill ranks behind every legacy row.
    scratch.execute(
        "DELETE FROM chat_participants WHERE chat_id = :chat "
        "AND user_id IN (:first, :second)",
        chat=chat,
        first=members[0],
        second=members[1],
    )
    assert scratch.scalar(HEIR_QUERY, chat=chat, leaving=members[2]) == newcomer
    assert scratch.scalar(HEIR_QUERY, chat=chat, leaving=newcomer) == members[2]


def test_backfill_runs_in_batches_and_leaves_no_row_unmarked(scratch: Scratch) -> None:
    scratch.execute(
        "INSERT INTO users (id, email, hashed_password) "
        "SELECT gen_random_uuid(), 'bulk' || n || '@example.invalid', 'hash' "
        "FROM generate_series(1, 2500) AS n"
    )
    scratch.execute(
        "INSERT INTO chats (id, created_at, chat_type) "
        "SELECT gen_random_uuid(), CAST(:at AS timestamptz) + n * interval '1 minute', "
        "'group' FROM generate_series(1, 25) AS n",
        at=LEGACY_CREATED,
    )
    # 2,500 memberships spread over 25 chats: three batches of 1,000 rows.
    scratch.execute(
        "INSERT INTO chat_participants (chat_id, user_id) "
        "SELECT chat.id, member.id FROM ("
        "  SELECT id, row_number() OVER (ORDER BY id) AS position FROM chats"
        ") AS chat JOIN ("
        "  SELECT id, row_number() OVER (ORDER BY id) AS position FROM users"
        ") AS member ON chat.position = (member.position - 1) % 25 + 1"
    )
    total = scratch.scalar("SELECT count(*) FROM chat_participants")
    assert total == 2500

    scratch.upgrade()

    assert scratch.scalar("SELECT count(*) FROM chat_participants") == total
    assert (
        scratch.scalar(
            "SELECT count(*) FROM chat_participants AS member "
            "JOIN chats AS chat ON chat.id = member.chat_id "
            "WHERE member.joined_at <> chat.created_at"
        )
        == 0
    )
    assert (
        scratch.scalar("SELECT count(DISTINCT joined_at) FROM chat_participants") == 25
    )


def test_a_row_written_during_the_upgrade_by_an_older_instance_gets_now(
    scratch: Scratch, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A row left marked after the backfill is a new member, not a legacy one."""
    member, straggler = _user(scratch), _user(scratch)
    chat = _chat(scratch, LEGACY_CREATED, [member])
    execute = Operations.execute

    def write_after_backfill(
        self: Operations,
        sqltext: sa.sql.expression.Executable | str,
        *,
        execution_options: dict[str, object] | None = None,
    ) -> None:
        execute(self, sqltext, execution_options=execution_options)
        if "GET DIAGNOSTICS" in str(sqltext):
            # The older application writes without the column: the sentinel default.
            _join(scratch, chat, straggler)

    before = datetime.now(UTC) - timedelta(minutes=1)
    with monkeypatch.context() as patch:
        patch.setattr(Operations, "execute", write_after_backfill)
        scratch.upgrade()

    joined = _joined(scratch, chat)
    assert joined[member] == LEGACY_CREATED
    assert joined[straggler] >= before


def test_an_interrupted_upgrade_resumes_where_it_stopped(scratch: Scratch) -> None:
    member = _user(scratch)
    chat = _chat(scratch, LEGACY_CREATED, [member])
    # What the first phase leaves behind when the process dies right after it.
    scratch.execute(
        "ALTER TABLE chat_participants ADD COLUMN joined_at timestamp with time "
        "zone DEFAULT '-infinity'::timestamptz NOT NULL"
    )

    scratch.upgrade()

    assert scratch.revision() == HEAD
    assert _joined(scratch, chat) == {member: LEGACY_CREATED}
    assert (
        scratch.scalar(
            "SELECT column_default FROM information_schema.columns "
            "WHERE table_name = 'chat_participants' AND column_name = 'joined_at'"
        )
        == "now()"
    )


def test_upgrade_refuses_a_column_that_is_not_timestamptz_and_changes_nothing(
    scratch: Scratch,
) -> None:
    scratch.execute("ALTER TABLE chat_participants ADD COLUMN joined_at text")

    with pytest.raises(sa.exc.DBAPIError) as refusal:
        scratch.upgrade()

    assert "chat_participants.joined_at is not timestamptz" in str(refusal.value)
    assert scratch.revision() == PREVIOUS


def test_upgrade_refuses_a_missing_chats_column_and_changes_nothing(
    scratch: Scratch,
) -> None:
    scratch.execute("ALTER TABLE chats RENAME COLUMN created_at TO created_when")

    with pytest.raises(sa.exc.DBAPIError) as refusal:
        scratch.upgrade()

    assert "joined_at preflight: missing or mistyped: chats.created_at" in str(
        refusal.value
    )
    assert scratch.revision() == PREVIOUS
    assert not scratch.has_column()


def test_downgrade_drops_the_column_and_a_second_upgrade_backfills_again(
    scratch: Scratch,
) -> None:
    member = _user(scratch)
    chat = _chat(scratch, LEGACY_CREATED, [member])

    scratch.upgrade()
    assert scratch.has_column()
    scratch.downgrade(PREVIOUS)
    assert scratch.revision() == PREVIOUS
    assert not scratch.has_column()
    # The roster is untouched by the round trip.
    assert (
        scratch.scalar(
            "SELECT count(*) FROM chat_participants WHERE chat_id = :chat", chat=chat
        )
        == 1
    )

    scratch.upgrade()

    assert scratch.revision() == HEAD
    assert _joined(scratch, chat) == {member: LEGACY_CREATED}


def test_downgrade_tolerates_a_column_that_is_already_gone(scratch: Scratch) -> None:
    scratch.upgrade()
    scratch.execute("ALTER TABLE chat_participants DROP COLUMN joined_at")

    scratch.downgrade(PREVIOUS)

    assert scratch.revision() == PREVIOUS
