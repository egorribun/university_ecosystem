"""The join-time revision orders its DDL and agrees with the model."""

from __future__ import annotations

import importlib.util
import inspect
import pkgutil
from datetime import datetime
from pathlib import Path
from types import ModuleType

import pydantic
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql
from sqlalchemy.schema import CreateTable

import app.models as models
import app.schemas
from app.models.chat import ChatParticipant, chat_participants, utc_now
from tests.test_bound_text_columns_migration import _statements

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT / "alembic" / "versions" / "202612140001_add_chat_participants_joined_at.py"
)
TABLE = "public.chat_participants"


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "chat_participants_joined_at", MIGRATION_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_revision_follows_the_bounds_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612140001"
    assert migration.down_revision == "202612130001"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_adds_the_column_backfills_outside_a_transaction_then_sets_the_default() -> (
    None
):
    migration = _migration()
    statements = _statements(migration.upgrade)

    timeouts = [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
    ]
    lock = f"LOCK TABLE {TABLE} IN ACCESS EXCLUSIVE MODE"
    assert statements[:4] == [*timeouts, lock, " ".join(migration._PREFLIGHT.split())]
    assert " ".join(statements[4].split()) == (
        f"ALTER TABLE {TABLE} ADD COLUMN IF NOT EXISTS joined_at timestamp with time "
        "zone DEFAULT '-infinity'::timestamp with time zone NOT NULL"
    )
    # The backfill is the only statement between the two transactions that commit.
    assert statements[5] == "COMMIT"
    assert statements[6:8] == [
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '15min'",
    ]
    assert statements[8] == " ".join(migration._BACKFILL.split())
    assert statements[9:11] == [
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
    ]
    assert statements[11] == "BEGIN"
    assert statements[12:] == [
        *timeouts,
        lock,
        "UPDATE public.chat_participants SET joined_at = now() "
        "WHERE joined_at = '-infinity'::timestamp with time zone",
        f"ALTER TABLE {TABLE} ALTER COLUMN joined_at SET DEFAULT now()",
    ]
    assert statements.count("COMMIT") == statements.count("BEGIN") == 1


def test_backfill_commits_each_thousand_rows_and_handles_a_missing_chat() -> None:
    sql = " ".join(_migration()._BACKFILL.split())

    assert "LIMIT 1000" in sql
    assert "EXIT WHEN updated = 0; COMMIT;" in sql
    assert "FROM public.chats AS chat WHERE chat.id = member.chat_id" in sql
    # A chat that is gone (or has no usable time) falls back to the migration time.
    assert "COALESCE( (SELECT NULLIF(chat.created_at, '-infinity'::timestamptz)" in sql
    assert sql.count("'-infinity'::timestamptz") == 3


def test_preflight_names_each_expectation_and_changes_nothing() -> None:
    sql = _migration()._PREFLIGHT

    for expected in (
        "('chat_participants', 'chat_id', 'pg_catalog.uuid')",
        "('chat_participants', 'user_id', 'pg_catalog.uuid')",
        "('chats', 'id', 'pg_catalog.uuid')",
        "('chats', 'created_at', 'pg_catalog.timestamptz')",
    ):
        assert expected in sql
    assert sql.count("RAISE EXCEPTION") == 2
    assert "ALTER TABLE" not in sql and "UPDATE" not in sql


def test_downgrade_drops_only_the_column() -> None:
    statements = _statements(_migration().downgrade)

    assert statements == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        f"ALTER TABLE {TABLE} DROP COLUMN IF EXISTS joined_at",
    ]


def test_model_declares_the_column_the_migration_leaves_behind() -> None:
    column = chat_participants.c.joined_at
    # One table, two handles: the mapped class and the Core table agree.
    assert ChatParticipant.__table__ is chat_participants
    assert ChatParticipant.joined_at.property.columns[0] is column
    assert sa.inspect(ChatParticipant).relationships.keys() == []
    assert all(
        relationship.mapper.class_ is not ChatParticipant
        for mapper in models.Base.registry.mappers
        for relationship in mapper.relationships
    )

    assert isinstance(column.type, sa.DateTime) and column.type.timezone is True
    assert column.nullable is False
    assert column.primary_key is False
    assert column.foreign_keys == set()
    ddl = str(CreateTable(chat_participants).compile(dialect=postgresql.dialect()))
    assert "joined_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL" in ddl
    assert column.default is not None and column.default.is_callable
    assert column.default.arg(None) is not None
    assert isinstance(utc_now(), datetime) and utc_now().tzinfo is not None
    # The key columns keep their composite primary key.
    assert {c.name for c in chat_participants.primary_key} == {"chat_id", "user_id"}


def test_no_schema_or_dto_exposes_the_join_time() -> None:
    exposed: list[str] = []
    for module_info in pkgutil.walk_packages(app.schemas.__path__, "app.schemas."):
        module = importlib.import_module(module_info.name)
        for _name, model in inspect.getmembers(module, inspect.isclass):
            if (
                issubclass(model, pydantic.BaseModel)
                and "joined_at" in model.model_fields
            ):
                exposed.append(f"{module.__name__}.{model.__name__}")
    assert exposed == []
    assert not hasattr(models.Chat, "joined_at")
