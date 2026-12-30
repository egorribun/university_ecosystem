"""The direct-chat uniqueness revision orders its DDL and matches the model."""

from __future__ import annotations

import importlib.util
import inspect
import pkgutil
from contextlib import nullcontext
from pathlib import Path
from types import ModuleType, SimpleNamespace
from uuid import uuid4

import pydantic
import pytest
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.schema import CreateIndex

import app.schemas
from app.models.chat import Chat, dm_key_for
from tests.test_bound_text_columns_migration import _statements

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT / "alembic" / "versions" / "202612290002_enforce_unique_dm_chat_per_pair.py"
)


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "enforce_unique_dm_chat_per_pair", MIGRATION_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_revision_follows_event_publication_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612290002"
    assert migration.down_revision == "202612290001"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_orders_rls_check_column_not_valid_check_concurrent_index_and_backfill() -> (
    None
):
    statements = _statements(_migration().upgrade)

    assert len(statements) == 19
    assert statements[:2] == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
    ]

    rls_guard = statements[2]
    assert "row_security_active('public.chats')" in rls_guard
    assert "row_security_active('public.users')" in rls_guard
    assert "pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER')" in rls_guard
    assert "RAISE EXCEPTION" in rls_guard
    assert "ALTER TABLE" not in rls_guard

    assert statements[3:13] == [
        "ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS dm_key character varying",
        "ALTER TABLE public.chats DROP CONSTRAINT IF EXISTS ck_chats_dm_key",
        "ALTER TABLE public.chats ADD CONSTRAINT ck_chats_dm_key "
        "CHECK (dm_key IS NULL OR chat_type = 'dm') NOT VALID",
        "ALTER TABLE public.chats DROP CONSTRAINT IF EXISTS ck_chats_dm_key_max_length",
        "ALTER TABLE public.chats ADD CONSTRAINT ck_chats_dm_key_max_length "
        "CHECK (length(dm_key) <= 73) NOT VALID",
        "COMMIT",
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '15min'",
        "ALTER TABLE public.chats VALIDATE CONSTRAINT ck_chats_dm_key",
        "ALTER TABLE public.chats VALIDATE CONSTRAINT ck_chats_dm_key_max_length",
    ]

    # The index comes first: every batch of the backfill looks up the held keys.
    assert statements[13:15] == [
        "DROP INDEX CONCURRENTLY IF EXISTS public.uq_chats_dm_key",
        "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_chats_dm_key "
        "ON public.chats (dm_key) WHERE dm_key IS NOT NULL",
    ]
    backfill = statements[15]
    assert backfill.startswith("DO $$")
    for clause in (
        "row_security_active('public.chats')",
        "row_security_active('public.users')",
        "pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER')",
        "RAISE EXCEPTION",
        "chat_type = 'dm'",
        "HAVING count(*) = 2",
        "count(DISTINCT member.user_id) = 2",
        "DISTINCT ON (computed_key)",
        "ORDER BY computed_key, created_at, id",
        "target.dm_key IS NULL",
        "NOT EXISTS",
        "held.dm_key = winner.computed_key",
        "public.users",
        "u.is_active = false",
        "'deleted' = u.hashed_password",
        "LIMIT 1000",
        "EXIT WHEN updated = 0; COMMIT;",
    ):
        assert clause in backfill

    assert statements[16:] == [
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
    ]
    assert statements.count("COMMIT") == statements.count("BEGIN") == 1


def test_upgrade_resets_session_timeouts_if_autocommit_step_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    executed: list[str] = []

    def _execute(statement: object) -> None:
        normalized = " ".join(str(statement).split())
        executed.append(normalized)
        if "CREATE UNIQUE INDEX CONCURRENTLY" in normalized:
            raise RuntimeError("boom")

    monkeypatch.setattr(migration.op, "execute", _execute)
    monkeypatch.setattr(
        migration.op,
        "get_context",
        lambda: SimpleNamespace(autocommit_block=nullcontext),
    )

    with pytest.raises(RuntimeError, match="boom"):
        migration.upgrade()

    assert "SET lock_timeout = DEFAULT" in executed
    assert "SET statement_timeout = DEFAULT" in executed


def test_downgrade_drops_index_concurrently_then_check_and_column() -> None:
    statements = _statements(_migration().downgrade)

    assert statements == [
        "COMMIT",
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '15min'",
        "DROP INDEX CONCURRENTLY IF EXISTS public.uq_chats_dm_key",
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        "ALTER TABLE public.chats DROP CONSTRAINT IF EXISTS ck_chats_dm_key",
        "ALTER TABLE public.chats DROP CONSTRAINT IF EXISTS ck_chats_dm_key_max_length",
        "ALTER TABLE public.chats DROP COLUMN IF EXISTS dm_key",
    ]
    assert statements.count("COMMIT") == statements.count("BEGIN") == 1


def test_downgrade_resets_session_timeouts_if_drop_index_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    executed: list[str] = []

    def _execute(statement: object) -> None:
        normalized = " ".join(str(statement).split())
        executed.append(normalized)
        if "DROP INDEX CONCURRENTLY" in normalized:
            raise RuntimeError("boom")

    monkeypatch.setattr(migration.op, "execute", _execute)
    monkeypatch.setattr(
        migration.op,
        "get_context",
        lambda: SimpleNamespace(autocommit_block=nullcontext),
    )

    with pytest.raises(RuntimeError, match="boom"):
        migration.downgrade()

    assert "SET lock_timeout = DEFAULT" in executed
    assert "SET statement_timeout = DEFAULT" in executed


def test_model_declares_dm_key_check_and_partial_unique_index() -> None:
    table = Chat.__table__
    column = table.c.dm_key
    assert isinstance(column.type, sa.String) and column.type.length is None
    assert column.nullable is True
    assert column.default is None
    assert column.server_default is None

    checks = {
        constraint.name: constraint
        for constraint in table.constraints
        if isinstance(constraint, sa.CheckConstraint)
    }
    assert "ck_chats_dm_key" in checks
    assert (
        checks["ck_chats_dm_key"].sqltext.text == "dm_key IS NULL OR chat_type = 'dm'"
    )
    # The bound is exactly the canonical key: two UUIDs and a colon.
    assert checks["ck_chats_dm_key_max_length"].sqltext.text == "length(dm_key) <= 73"
    assert len(dm_key_for(uuid4(), uuid4())) == 73

    indexes = {index.name: index for index in table.indexes}
    assert "uq_chats_dm_key" in indexes
    dm_index = indexes["uq_chats_dm_key"]
    assert dm_index.unique is True
    assert [col.name for col in dm_index.columns] == ["dm_key"]

    pg_ddl = str(CreateIndex(dm_index).compile(dialect=postgresql.dialect()))
    assert (
        pg_ddl == "CREATE UNIQUE INDEX uq_chats_dm_key ON chats (dm_key) "
        "WHERE dm_key IS NOT NULL"
    )
    sqlite_ddl = str(CreateIndex(dm_index).compile(dialect=sqlite.dialect()))
    assert "WHERE dm_key IS NOT NULL" in sqlite_ddl


def test_no_schema_or_dto_exposes_dm_key() -> None:
    exposed: list[str] = []
    for module_info in pkgutil.walk_packages(app.schemas.__path__, "app.schemas."):
        module = importlib.import_module(module_info.name)
        for _name, model in inspect.getmembers(module, inspect.isclass):
            if issubclass(model, pydantic.BaseModel) and "dm_key" in model.model_fields:
                exposed.append(f"{module.__name__}.{model.__name__}")
    assert exposed == []
