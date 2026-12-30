"""The event publication revision adds and drops the nullable column cleanly."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import sqlalchemy as sa

from app import models
from tests.test_bound_text_columns_migration import _statements

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT / "alembic" / "versions" / "202612290001_add_event_is_published.py"
)
TIMEOUTS = [
    "SET LOCAL lock_timeout = '10s'",
    "SET LOCAL statement_timeout = '60s'",
]


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location("event_is_published", MIGRATION_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_revision_metadata() -> None:
    migration = _migration()

    assert migration.revision == "202612290001"
    assert migration.down_revision == "202612280001"
    assert migration.branch_labels is None
    assert migration.depends_on is None


def test_upgrade_adds_nullable_is_published_column() -> None:
    assert _statements(_migration().upgrade) == [
        *TIMEOUTS,
        "ALTER TABLE public.events ADD COLUMN IF NOT EXISTS is_published boolean",
    ]


def test_downgrade_drops_is_published_column() -> None:
    assert _statements(_migration().downgrade) == [
        *TIMEOUTS,
        "ALTER TABLE public.events DROP COLUMN IF EXISTS is_published",
    ]


def test_model_declares_nullable_boolean_without_defaults() -> None:
    column = models.Event.__table__.c.is_published

    assert isinstance(column.type, sa.Boolean)
    assert column.nullable is True
    assert column.default is None
    assert column.server_default is None
