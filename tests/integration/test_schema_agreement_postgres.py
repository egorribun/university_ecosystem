"""Models and migrations must produce one schema: compare two owned PostgreSQL databases.

One database is built from the models, the other by ``alembic upgrade head``. Both
catalogs are then compared, because ``alembic check`` ignores a length that only the
models declare and does not compare CHECK constraints, primary keys, index
predicates or enum labels.
"""

from __future__ import annotations

from collections.abc import Iterator

import pytest
import sqlalchemy as sa
from alembic.config import Config

import app.models as models
from alembic import command
from app.core.db.retained_table_metadata import build_migration_metadata
from scripts.quality.render_live_alembic_sql import _owned_scratch_database
from tests.fixtures import owned_baseline_postgres as owned
from tests.fixtures.schema_agreement import (
    KNOWN_DIFFERENCES,
    SchemaFacts,
    disagreements,
    python_default_disagreements,
    read_facts,
    unexplained,
)
from tests.integration import test_migration_roundtrip as roundtrip

# Same opt-in as the other owned-PostgreSQL proofs: it needs the local Docker daemon.
pytestmark = roundtrip.pytestmark
ROOT = roundtrip.PROJECT_ROOT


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


@pytest.fixture(scope="module")
def databases() -> Iterator[tuple[sa.Engine, sa.Engine]]:
    """Yield engines for the model-built and the migrated scratch database."""
    with owned.owned_postgres_server() as server:
        base_url = server.url.render_as_string(hide_password=False)
        with (
            _owned_scratch_database(base_url) as model_url,
            _owned_scratch_database(base_url) as migrated_url,
        ):
            model_engine = sa.create_engine(
                sa.engine.make_url(model_url).set(drivername="postgresql+psycopg"),
                poolclass=sa.pool.NullPool,
            )
            migrated_engine = sa.create_engine(
                sa.engine.make_url(migrated_url).set(drivername="postgresql+psycopg"),
                poolclass=sa.pool.NullPool,
            )
            try:
                with model_engine.begin() as connection:
                    connection.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS vector")
                    connection.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS pg_trgm")
                # The migrations also own the retained tables, so build the models'
                # database from the same metadata Alembic compares against.
                build_migration_metadata(
                    models.Base.metadata, dialect_name="postgresql"
                ).create_all(model_engine)

                asyncpg_url = (
                    sa.engine.make_url(migrated_url)
                    .set(drivername="postgresql+asyncpg", query={})
                    .render_as_string(hide_password=False)
                )
                config = Config(str(ROOT / "alembic.ini"))
                config.set_main_option("script_location", str(ROOT / "alembic"))
                config.set_main_option("sqlalchemy.url", asyncpg_url)
                with pytest.MonkeyPatch.context() as patch:
                    patch.setenv("DATABASE_URL", asyncpg_url)
                    command.upgrade(config, "head")
                yield model_engine, migrated_engine
            finally:
                model_engine.dispose()
                migrated_engine.dispose()


def _facts(engine: sa.Engine) -> SchemaFacts:
    with engine.connect() as connection:
        return read_facts(connection)


def test_models_and_migrations_produce_the_same_schema(
    databases: tuple[sa.Engine, sa.Engine],
) -> None:
    model_engine, migrated_engine = databases
    model, migrated = _facts(model_engine), _facts(migrated_engine)

    # The comparison must have something to compare.
    assert ("column", "events", "title") in model.objects
    assert {kind for kind, _, _ in model.objects} == {
        "column",
        "default",
        "enum",
        "foreign key",
        "index",
        "index options",
        "nullability",
        "primary key",
        "unique constraint",
    }
    assert ("events", "ck_events_title_max_length") in model.checks
    assert ("attachments", "ck_attachment_url_scheme") in model.checks
    assert len(model.checks) > 40
    assert unexplained(disagreements(model, migrated)) == []


def test_scalar_python_defaults_equal_the_migrated_server_defaults(
    databases: tuple[sa.Engine, sa.Engine],
) -> None:
    _, migrated_engine = databases
    metadata = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    with migrated_engine.connect() as connection:
        compared, found = python_default_disagreements(metadata, connection)

    assert compared > 30
    assert found == []


def test_bounded_columns_stay_unbounded_character_varying(
    databases: tuple[sa.Engine, sa.Engine],
) -> None:
    _, migrated_engine = databases
    migrated = _facts(migrated_engine)

    assert migrated.objects["column", "events", "title"] == "character varying"
    assert migrated.objects["column", "attachments", "filename"] == "character varying"
    assert migrated.checks[("events", "ck_events_title_max_length")] == (
        "CHECK ((length((title)::text) <= 512))",
        True,
    )


def test_drift_in_the_migrated_schema_is_reported(
    databases: tuple[sa.Engine, sa.Engine],
) -> None:
    model_engine, migrated_engine = databases
    existing = disagreements(_facts(model_engine), _facts(migrated_engine))

    with model_engine.connect() as model, migrated_engine.connect() as migrated:
        transactions = (model.begin(), migrated.begin())
        try:
            # A new table whose migration forgets the key, and reordered labels.
            model.exec_driver_sql("CREATE TABLE proof_log (id integer PRIMARY KEY)")
            model.exec_driver_sql("CREATE TYPE proof_mood AS ENUM ('calm', 'busy')")
            for statement in (
                "CREATE TABLE proof_log (id integer NOT NULL)",
                "CREATE TYPE proof_mood AS ENUM ('busy', 'calm')",
                "ALTER TABLE events DROP CONSTRAINT ck_events_title_max_length",
                "ALTER TABLE schedule ALTER COLUMN subject TYPE varchar(10)",
                "ALTER TABLE news DROP CONSTRAINT ck_news_title_max_length, "
                "ADD CONSTRAINT ck_news_title_max_length "
                "CHECK (length(title) <= 511) NOT VALID",
                "ALTER TABLE news ADD CONSTRAINT ck_news_unreviewed "
                "CHECK (length(content) > 0) NOT VALID",
                "ALTER TABLE news ALTER COLUMN title DROP NOT NULL",
                "ALTER TABLE chat_participants ALTER COLUMN joined_at DROP DEFAULT",
                "ALTER TABLE schedule DROP CONSTRAINT fk_schedule_group_id",
                "DROP INDEX ix_events_search_vector",
                "ALTER TYPE userrole RENAME VALUE 'anonymous' TO 'guest'",
                "ALTER TABLE users ALTER COLUMN is_active SET DEFAULT false",
                # A changed predicate, and a listed difference that disappears.
                "DROP INDEX ix_schedule_creator_id",
                "CREATE INDEX ix_schedule_creator_id ON schedule (creator_id) "
                "WHERE group_id IS NOT NULL",
                "ALTER TABLE events ALTER COLUMN search_vector SET NOT NULL",
            ):
                migrated.exec_driver_sql(statement)
            reported = disagreements(read_facts(model), read_facts(migrated))
            _, python_defaults = python_default_disagreements(
                build_migration_metadata(
                    models.Base.metadata, dialect_name="postgresql"
                ),
                migrated,
            )
        finally:
            for transaction in transactions:
                transaction.rollback()

    changed = ("enum userrole:", "index options schedule.", "nullability events.")
    gone = [line for line in KNOWN_DIFFERENCES if line.startswith(changed)]
    assert len(gone) == 3
    assert unexplained(reported) == [
        "column schedule.subject: models character varying, "
        "migrations character varying(10)",
        "default chat_participants.joined_at: models now(), migrations none",
        "default users.is_active: models true, migrations false",
        "enum proof_mood: models calm, busy, migrations busy, calm",
        "enum userrole: models student, teacher, admin, superuser, anonymous, "
        "migrations STUDENT, TEACHER, ADMIN, SUPERUSER, "
        "student, teacher, admin, superuser, guest",
        "foreign key schedule FOREIGN KEY (group_id) REFERENCES groups(id) "
        "ON DELETE CASCADE: models 1, migrations absent",
        "index events.ix_events_search_vector: models CREATE INDEX "
        "ix_events_search_vector ON public.events USING gin (search_vector), "
        "migrations absent",
        "index options events.ix_events_search_vector: models none, migrations absent",
        "index options schedule.ix_schedule_creator_id: "
        "models none, migrations WHERE (group_id IS NOT NULL)",
        "nullability news.title: models NOT NULL, migrations NULL",
        "primary key proof_log: models PRIMARY KEY (id), migrations absent",
        "check events.ck_events_title_max_length: only the models declare it",
        "check news.ck_news_title_max_length: models "
        "CHECK ((length((title)::text) <= 512)), migrations "
        "CHECK ((length((title)::text) <= 511)) NOT VALID",
        "check news.ck_news_title_max_length: migrations leave it NOT VALID",
        "check news.ck_news_unreviewed: only the migrations create it",
        *(f"listed but not found: {line}" for line in gone),
    ]
    assert python_defaults == [
        "python default users.is_active: models true, migrations false"
    ]
    # Nothing leaks out of the rolled-back transactions.
    assert disagreements(_facts(model_engine), _facts(migrated_engine)) == existing
