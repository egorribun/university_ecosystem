"""Bring an owned PostgreSQL baseline to the migration head."""

from __future__ import annotations

from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory

from alembic import command
from tests.fixtures.owned_baseline_postgres import BaselineDatabase

_ROOT = Path(__file__).resolve().parents[2]


def upgrade_to_head(baseline: BaselineDatabase) -> None:
    """Add every revision after the baseline to the committed schema.

    Alembic runs its own event loop, so a coroutine calls this in a thread.
    """
    url = baseline.url.set(drivername="postgresql+asyncpg", query={}).render_as_string(
        hide_password=False
    )
    config = Config(str(_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(_ROOT / "alembic"))
    config.set_main_option("sqlalchemy.url", url)
    engine = sa.create_engine(
        baseline.url,
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"connect_timeout": 5},
    )
    try:
        with engine.begin() as connection:
            # The baseline was applied directly, so record it before upgrading.
            MigrationContext.configure(connection).stamp(
                ScriptDirectory.from_config(config), baseline.migration.revision
            )
    finally:
        engine.dispose()
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("DATABASE_URL", url)
        command.upgrade(config, "head")
