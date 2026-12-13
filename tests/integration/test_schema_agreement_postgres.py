"""Models and migrations must produce one schema: compare two owned PostgreSQL databases.

One database is built from the models, the other by ``alembic upgrade head``. Lengths
and CHECK constraints are then read from both catalogs, because ``alembic check``
ignores a length that only the models declare and does not compare CHECK constraints.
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
from tests.fixtures.schema_agreement import SchemaFacts, disagreements, read_facts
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


def test_models_and_migrations_produce_the_same_lengths_and_checks(
    databases: tuple[sa.Engine, sa.Engine],
) -> None:
    model_engine, migrated_engine = databases
    model, migrated = _facts(model_engine), _facts(migrated_engine)

    # The comparison must have something to compare.
    assert ("events", "title") in model.text_columns
    assert ("events", "ck_events_title_max_length") in model.checks
    assert ("attachments", "ck_attachment_url_scheme") in model.checks
    assert len(model.checks) > 40
    assert disagreements(model, migrated) == []


def test_bounded_columns_stay_unbounded_character_varying(
    databases: tuple[sa.Engine, sa.Engine],
) -> None:
    _, migrated_engine = databases
    migrated = _facts(migrated_engine)

    assert migrated.text_columns[("events", "title")] == "character varying"
    assert migrated.text_columns[("attachments", "filename")] == "character varying"
    assert migrated.checks[("events", "ck_events_title_max_length")] == (
        "CHECK ((length((title)::text) <= 512))",
        True,
    )


def test_drift_in_the_migrated_schema_is_reported(
    databases: tuple[sa.Engine, sa.Engine],
) -> None:
    model_engine, migrated_engine = databases
    model = _facts(model_engine)

    with migrated_engine.connect() as connection:
        transaction = connection.begin()
        try:
            connection.exec_driver_sql(
                "ALTER TABLE events DROP CONSTRAINT ck_events_title_max_length"
            )
            connection.exec_driver_sql(
                "ALTER TABLE schedule ALTER COLUMN subject TYPE varchar(10)"
            )
            connection.exec_driver_sql(
                "ALTER TABLE news DROP CONSTRAINT ck_news_title_max_length, "
                "ADD CONSTRAINT ck_news_title_max_length "
                "CHECK (length(title) <= 511) NOT VALID"
            )
            connection.exec_driver_sql(
                "ALTER TABLE news ADD CONSTRAINT ck_news_unreviewed "
                "CHECK (length(content) > 0) NOT VALID"
            )
            drifted = read_facts(connection)
        finally:
            transaction.rollback()

    assert disagreements(model, drifted) == [
        "column schedule.subject: models character varying, "
        "migrations character varying(10)",
        "check events.ck_events_title_max_length: only the models declare it",
        "check news.ck_news_title_max_length: models "
        "CHECK ((length((title)::text) <= 512)), migrations "
        "CHECK ((length((title)::text) <= 511)) NOT VALID",
        "check news.ck_news_title_max_length: migrations leave it NOT VALID",
        "check news.ck_news_unreviewed: only the migrations create it",
    ]
    # Nothing leaks out of the rolled-back transaction.
    assert disagreements(model, _facts(migrated_engine)) == []
