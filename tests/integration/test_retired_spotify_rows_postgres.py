"""Account deletion reaches the emptied table of the removed Spotify integration."""

from __future__ import annotations

from collections.abc import Iterator
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.config import Config
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from alembic import command
from app.repositories.user_repository import UserRepository
from scripts.quality.render_live_alembic_sql import _owned_scratch_database
from tests.fixtures import owned_baseline_postgres as owned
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


@pytest.fixture
def migrated_url() -> Iterator[str]:
    """The asyncpg URL of a fresh owned database at the current head."""
    with (
        owned.owned_postgres_server() as lease,
        _owned_scratch_database(lease.url.render_as_string(hide_password=False)) as url,
    ):
        asyncpg_url = (
            sa.engine.make_url(url)
            .set(drivername="postgresql+asyncpg", query={})
            .render_as_string(hide_password=False)
        )
        config = Config(str(ROOT / "alembic.ini"))
        config.set_main_option("script_location", str(ROOT / "alembic"))
        config.set_main_option("sqlalchemy.url", asyncpg_url)
        with pytest.MonkeyPatch.context() as patch:
            patch.setenv("DATABASE_URL", asyncpg_url)
            command.upgrade(config, "head")
        yield asyncpg_url


async def test_account_deletion_removes_a_row_written_after_the_erase(
    migrated_url: str,
) -> None:
    """Anonymisation keeps the user row, so the cascade cannot do this."""
    leaver, keeper = uuid4(), uuid4()
    engine = create_async_engine(migrated_url, poolclass=sa.pool.NullPool)
    try:
        async with AsyncSession(engine) as session:
            for user in (leaver, keeper):
                await session.execute(
                    sa.text(
                        "INSERT INTO users (id, email, hashed_password) "
                        "VALUES (:id, :email, 'hash')"
                    ),
                    {"id": user, "email": f"{user}@example.invalid"},
                )
                # What an instance of the earlier release stores on connect.
                await session.execute(
                    sa.text(
                        "INSERT INTO spotify_integrations (user_id, refresh_token) "
                        "VALUES (:id, 'ciphertext')"
                    ),
                    {"id": user},
                )
            await session.commit()

            await UserRepository(session).delete_sensitive_data(leaver)
            await session.commit()

            rows = await session.scalars(
                sa.text("SELECT user_id FROM spotify_integrations")
            )
            assert rows.all() == [keeper]
    finally:
        await engine.dispose()
