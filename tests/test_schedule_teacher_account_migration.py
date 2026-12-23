"""The teacher-account revision adds, validates and indexes without blocking."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

from app import models
from tests.test_bound_text_columns_migration import _statements

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT / "alembic" / "versions" / "202612220004_add_schedule_teacher_account.py"
)
TIMEOUTS = [
    "SET LOCAL lock_timeout = '10s'",
    "SET LOCAL statement_timeout = '60s'",
]


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location("teacher_account", MIGRATION_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_upgrade_validates_and_indexes_outside_the_schema_transaction() -> None:
    statements = _statements(_migration().upgrade)

    assert statements[:2] == TIMEOUTS
    assert statements[2:5] == [
        "ALTER TABLE public.schedule ADD COLUMN IF NOT EXISTS teacher_id uuid",
        "ALTER TABLE public.schedule DROP CONSTRAINT IF EXISTS fk_schedule_teacher_id",
        "ALTER TABLE public.schedule ADD CONSTRAINT fk_schedule_teacher_id "
        "FOREIGN KEY (teacher_id) REFERENCES public.users(id) "
        "ON DELETE SET NULL NOT VALID",
    ]
    assert statements[5:8] == [
        "COMMIT",
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '15min'",
    ]
    assert statements[8:11] == [
        "ALTER TABLE public.schedule VALIDATE CONSTRAINT fk_schedule_teacher_id",
        "DROP INDEX CONCURRENTLY IF EXISTS public.ix_schedule_teacher_id",
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_schedule_teacher_id "
        "ON public.schedule (teacher_id)",
    ]
    assert statements[11:] == [
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
    ]


def test_downgrade_drops_the_column() -> None:
    assert _statements(_migration().downgrade) == [
        *TIMEOUTS,
        "ALTER TABLE public.schedule DROP COLUMN IF EXISTS teacher_id",
    ]


def test_the_model_names_the_column_as_the_revision_creates_it() -> None:
    column = models.Schedule.__table__.c.teacher_id
    (foreign_key,) = column.foreign_keys

    assert column.nullable
    assert foreign_key.name == "fk_schedule_teacher_id"
    assert foreign_key.ondelete == "SET NULL"
    assert "ix_schedule_teacher_id" in {
        index.name for index in models.Schedule.__table__.indexes
    }
