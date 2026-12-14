"""Exercise the bounds revision against a real PostgreSQL database holding data."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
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
from tests.test_bound_text_columns_migration import _migration

# Same opt-in as the other owned-PostgreSQL proofs: it needs the local Docker daemon.
pytestmark = roundtrip.pytestmark
ROOT = roundtrip.PROJECT_ROOT
PREVIOUS = "202611200001"
HEAD = "202612130001"
NEW_CONSTRAINTS = 55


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

    def upgrade(self, revision: str = "head") -> None:
        command.upgrade(self.config, revision)

    def downgrade(self, revision: str) -> None:
        command.downgrade(self.config, revision)

    def revision(self) -> str | None:
        with self.engine.connect() as connection:
            return MigrationContext.configure(connection).get_current_revision()

    def scalar(self, statement: str, **parameters: object) -> object:
        with self.engine.connect() as connection:
            return connection.execute(sa.text(statement), parameters).scalar_one()

    def execute(self, statement: str, **parameters: object) -> None:
        with self.engine.begin() as connection:
            connection.execute(sa.text(statement), parameters)

    def new_constraints(self, *, unvalidated_only: bool = False) -> int:
        return int(
            self.scalar(
                "SELECT count(*) FROM pg_constraint AS con "
                "JOIN pg_class AS rel ON rel.oid = con.conrelid "
                "WHERE NOT rel.relispartition AND (con.conname LIKE 'ck\\_%\\_max\\_length' "
                "OR con.conname IN ('ck_attachment_url_scheme', "
                "'ck_schedule_weekday_valid', 'ck_schedule_parity_valid', "
                "'ck_stored_events_status_valid')) "
                "AND (NOT :unvalidated_only OR NOT con.convalidated)",
                unvalidated_only=unvalidated_only,
            )
        )


@pytest.fixture(scope="module")
def server() -> Iterator[owned.OwnedPostgres]:
    with owned.owned_postgres_server() as lease:
        yield lease


@pytest.fixture
def scratch(server: owned.OwnedPostgres) -> Iterator[Scratch]:
    """A fresh database at the revision before the bounds revision."""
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
                database.upgrade(PREVIOUS)
                yield database
        finally:
            engine.dispose()


def _event(database: Scratch, title: str) -> UUID:
    identifier = uuid4()
    database.execute(
        "INSERT INTO events (id, title, starts_at, ends_at) "
        "VALUES (:id, :title, now(), now() + interval '1 hour')",
        id=identifier,
        title=title,
    )
    return identifier


def _violating_rows(database: Scratch) -> None:
    """One row per new rule that the old schema accepts."""
    _event(database, "x" * 513)
    group = uuid4()
    database.execute("INSERT INTO groups (id) VALUES (:id)", id=group)
    database.execute(
        "INSERT INTO schedule (id, group_id, subject, weekday, start_time, end_time) "
        "VALUES (:id, :group, 'Math', 'Monday', now(), now() + interval '1 hour')",
        id=uuid4(),
        group=group,
    )
    database.execute(
        "INSERT INTO stored_events "
        "(id, event_type, aggregate_type, aggregate_id, payload, status) "
        "VALUES (:id, 'x', 'x', 'x', '{}', 'bogus')",
        id=uuid4(),
    )
    user, message = _message(database)
    database.execute(
        "INSERT INTO attachments (id, message_id, url, file_type, filename, size) "
        "VALUES (:id, :message, '/static/relative.png', 'image', :filename, 1)",
        id=uuid4(),
        message=message,
        filename="f" * 256,
    )
    database.execute(
        "INSERT INTO spotify_integrations (user_id, last_track_id) "
        "VALUES (:user, :track)",
        user=user,
        track="t" * 65,
    )


def _message(database: Scratch) -> tuple[UUID, UUID]:
    """Insert a user with a message; return their identifiers."""
    user, chat, message = uuid4(), uuid4(), uuid4()
    database.execute(
        "INSERT INTO users (id, email, hashed_password) "
        "VALUES (:id, 'writer@example.invalid', 'hash')",
        id=user,
    )
    database.execute("INSERT INTO chats (id) VALUES (:id)", id=chat)
    database.execute(
        "INSERT INTO messages (id, chat_id, sender_id, content) "
        "VALUES (:id, :chat, :sender, 'hello')",
        id=message,
        chat=chat,
        sender=user,
    )
    return user, message


def test_upgrade_refuses_existing_violations_and_changes_nothing(
    scratch: Scratch,
) -> None:
    _violating_rows(scratch)

    with pytest.raises(sa.exc.DBAPIError) as refusal:
        scratch.upgrade()

    message = str(refusal.value)
    assert "text bound preflight: existing rows violate" in message
    assert "events.title holds 513 characters, limit 512" in message
    assert "attachments.filename holds 256 characters, limit 255" in message
    assert "spotify_integrations.last_track_id holds 65 characters, limit 64" in (
        message
    )
    assert "attachments has 1 rows that violate ck_attachment_url_scheme" in message
    assert "schedule has 1 rows that violate ck_schedule_weekday_valid" in message
    assert "stored_events has 1 rows that violate ck_stored_events_status_valid" in (
        message
    )
    assert scratch.revision() == PREVIOUS
    assert scratch.new_constraints() == 0
    assert scratch.scalar("SELECT max(length(title)) FROM events") == 513


def test_upgrade_succeeds_once_the_violations_are_corrected(scratch: Scratch) -> None:
    _violating_rows(scratch)
    scratch.execute("UPDATE events SET title = left(title, 512)")
    scratch.execute("UPDATE attachments SET filename = left(filename, 255)")
    scratch.execute("UPDATE spotify_integrations SET last_track_id = 'short'")
    scratch.execute("UPDATE schedule SET weekday = lower(weekday)")
    scratch.execute("UPDATE stored_events SET status = 'failed'")
    scratch.execute("UPDATE attachments SET url = 'https://example.invalid' || url")

    scratch.upgrade()

    assert scratch.revision() == HEAD
    assert scratch.new_constraints() == NEW_CONSTRAINTS
    assert scratch.scalar("SELECT count(*) FROM events") == 1
    assert scratch.scalar("SELECT count(*) FROM attachments") == 1
    assert (
        scratch.scalar("SELECT count(*) FROM pg_constraint WHERE NOT convalidated") == 0
    )


def test_upgrade_refuses_a_column_that_is_not_character_varying(
    scratch: Scratch,
) -> None:
    scratch.execute("ALTER TABLE news ALTER COLUMN title TYPE text")

    with pytest.raises(sa.exc.DBAPIError, match=r"not character varying: news\.title"):
        scratch.upgrade()

    assert scratch.revision() == PREVIOUS
    assert scratch.new_constraints() == 0


def test_new_bounds_count_characters_and_leave_null_alone(scratch: Scratch) -> None:
    scratch.upgrade()

    _event(scratch, "x" * 512)
    _event(scratch, "Я" * 512)
    assert scratch.scalar("SELECT count(*) FROM events WHERE title_en IS NULL") == 2
    with pytest.raises(sa.exc.IntegrityError) as too_long:
        _event(scratch, "x" * 513)
    assert getattr(too_long.value.orig, "sqlstate", None) == "23514"
    assert "ck_events_title_max_length" in str(too_long.value)
    with pytest.raises(sa.exc.IntegrityError, match="ck_events_title_max_length"):
        _event(scratch, "Я" * 513)
    # A trailing space is a character too; the CHECK does not truncate it away.
    with pytest.raises(sa.exc.IntegrityError, match="ck_events_title_max_length"):
        _event(scratch, "x" * 512 + " ")
    assert scratch.scalar("SELECT count(*) FROM events") == 2


def _repeat_into_spotify(database: Scratch, column: str, count: int) -> None:
    table = sa.table("spotify_integrations", sa.column(column))
    with database.engine.begin() as connection:
        connection.execute(
            sa.update(table).values({column: sa.func.repeat("x", count)})
        )


def test_file_name_and_spotify_bounds_reject_longer_values(scratch: Scratch) -> None:
    scratch.upgrade()
    user, message = _message(scratch)
    attach = (
        "INSERT INTO attachments (id, message_id, url, file_type, filename, size) "
        "VALUES (:id, :message, 'https://example.invalid/a', 'file', :filename, 1)"
    )

    scratch.execute(attach, id=uuid4(), message=message, filename="f" * 255)
    with pytest.raises(sa.exc.IntegrityError, match="ck_attachments_filename_max"):
        scratch.execute(attach, id=uuid4(), message=message, filename="f" * 256)

    scratch.execute(
        "INSERT INTO spotify_integrations (user_id, scope, display_name, "
        "last_track_id, last_track_name, last_track_url) VALUES (:user, "
        "repeat('s', 1024), repeat('d', 256), repeat('t', 64), repeat('n', 512), "
        "repeat('u', 2048))",
        user=user,
    )
    for column, limit in (
        ("spotify_user_id", 128),
        ("scope", 1024),
        ("display_name", 256),
        ("last_track_id", 64),
        ("last_track_name", 512),
        ("last_artist_name", 512),
        ("last_album_name", 512),
        ("last_track_url", 2048),
        ("last_album_image_url", 2048),
    ):
        with pytest.raises(
            sa.exc.IntegrityError, match=f"ck_spotify_integrations_{column}_max_length"
        ):
            _repeat_into_spotify(scratch, column, limit + 1)
        _repeat_into_spotify(scratch, column, limit)


def test_domain_checks_reject_values_outside_their_vocabulary(
    scratch: Scratch,
) -> None:
    scratch.upgrade()
    group = uuid4()
    scratch.execute("INSERT INTO groups (id) VALUES (:id)", id=group)
    insert = (
        "INSERT INTO schedule (id, group_id, subject, weekday, parity, start_time, "
        "end_time) VALUES (:id, :group, 'Math', :weekday, :parity, now(), "
        "now() + interval '1 hour')"
    )

    scratch.execute(insert, id=uuid4(), group=group, weekday="monday", parity="odd")
    with pytest.raises(sa.exc.IntegrityError, match="ck_schedule_weekday_valid"):
        scratch.execute(insert, id=uuid4(), group=group, weekday="Monday", parity="odd")
    with pytest.raises(sa.exc.IntegrityError, match="ck_schedule_parity_valid"):
        scratch.execute(
            insert, id=uuid4(), group=group, weekday="monday", parity="sometimes"
        )
    with pytest.raises(sa.exc.IntegrityError, match="ck_stored_events_status_valid"):
        scratch.execute(
            "INSERT INTO stored_events "
            "(id, event_type, aggregate_type, aggregate_id, payload, status) "
            "VALUES (:id, 'x', 'x', 'x', '{}', 'bogus')",
            id=uuid4(),
        )


def test_downgrade_removes_only_what_the_upgrade_added_and_reupgrade_restores_it(
    scratch: Scratch,
) -> None:
    scratch.upgrade()
    existing = int(
        scratch.scalar(
            "SELECT count(*) FROM pg_constraint AS con "
            "JOIN pg_class AS rel ON rel.oid = con.conrelid "
            "WHERE con.contype = 'c' AND NOT rel.relispartition"
        )
    )

    scratch.downgrade(PREVIOUS)

    assert scratch.revision() == PREVIOUS
    assert scratch.new_constraints() == 0
    assert (
        scratch.scalar(
            "SELECT count(*) FROM pg_constraint WHERE conname = 'ck_schedule_time_order'"
        )
        == 1
    )
    # The old schema accepts the long title again, so a re-upgrade must refuse it.
    _event(scratch, "x" * 513)
    with pytest.raises(sa.exc.DBAPIError, match=r"events\.title holds 513 characters"):
        scratch.upgrade()
    scratch.execute("DELETE FROM events")

    scratch.upgrade()

    assert scratch.revision() == HEAD
    assert scratch.new_constraints() == NEW_CONSTRAINTS
    assert (
        int(
            scratch.scalar(
                "SELECT count(*) FROM pg_constraint AS con "
                "JOIN pg_class AS rel ON rel.oid = con.conrelid "
                "WHERE con.contype = 'c' AND NOT rel.relispartition"
            )
        )
        == existing
    )


def test_upgrade_replaces_a_same_named_constraint_instead_of_failing(
    scratch: Scratch,
) -> None:
    _event(scratch, "short")
    scratch.execute(
        "ALTER TABLE events ADD CONSTRAINT ck_events_title_max_length "
        "CHECK (length(title) <= 5)"
    )

    scratch.upgrade()

    definition = scratch.scalar(
        "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
        "WHERE conname = 'ck_events_title_max_length' "
        "AND conrelid = 'public.events'::regclass"
    )
    assert definition == "CHECK ((length((title)::text) <= 512))"


def test_interrupted_validation_keeps_the_added_constraints_and_a_rerun_completes(
    scratch: Scratch, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Validation runs outside the transaction that added the constraints.

    A failure while validating therefore leaves every constraint committed and
    not yet validated, the revision unrecorded, and a second upgrade finishes.
    """
    _event(scratch, "short")
    execute = Operations.execute

    def interrupt(
        self: Operations,
        sqltext: sa.sql.expression.Executable | str,
        *,
        execution_options: dict[str, object] | None = None,
    ) -> None:
        if "VALIDATE CONSTRAINT ck_groups_name_max_length" in str(sqltext):
            raise RuntimeError("validation interrupted")
        execute(self, sqltext, execution_options=execution_options)

    with monkeypatch.context() as patch:
        patch.setattr(Operations, "execute", interrupt)
        with pytest.raises(RuntimeError, match="validation interrupted"):
            scratch.upgrade()

    assert scratch.revision() == PREVIOUS
    assert scratch.new_constraints() == NEW_CONSTRAINTS
    unvalidated = scratch.new_constraints(unvalidated_only=True)
    # Those before the interrupted one were validated; it and the rest were not.
    assert 0 < unvalidated < NEW_CONSTRAINTS

    scratch.upgrade()

    assert scratch.revision() == HEAD
    assert scratch.new_constraints() == NEW_CONSTRAINTS
    assert scratch.new_constraints(unvalidated_only=True) == 0


def test_every_bound_lives_in_the_constraint_the_migration_names(
    scratch: Scratch,
) -> None:
    scratch.upgrade()
    migration = _migration()

    for table, column, limit in migration._LENGTH_LIMITS:
        definition = scratch.scalar(
            "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
            "WHERE conname = :name AND conrelid = CAST(:relation AS regclass)",
            name=f"ck_{table}_{column}_max_length",
            relation=f"public.{table}",
        )
        assert definition == f"CHECK ((length(({column})::text) <= {limit}))"
