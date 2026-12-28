"""The revision that drops notification_queue_jobs and restores its baseline shape."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import app.models as models
from app.core.db.retained_table_metadata import build_migration_metadata
from tests.test_bound_text_columns_migration import _statements

VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"
TIMEOUTS = [
    "SET LOCAL lock_timeout = '10s'",
    "SET LOCAL statement_timeout = '60s'",
]


def _revision(filename: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        f"queue_drop_{filename.split('_', 1)[0]}", VERSIONS / filename
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _migration() -> ModuleType:
    return _revision("202612270002_drop_notification_queue_jobs.py")


def _flat(statement: str) -> str:
    return " ".join(statement.split()).replace("( ", "(").replace(" )", ")")


def test_revision_follows_push_subscription_sign_in() -> None:
    migration = _migration()
    assert migration.revision == "202612270002"
    assert migration.down_revision == "202612270001"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_drops_notification_queue_jobs() -> None:
    assert _statements(_migration().upgrade) == [
        *TIMEOUTS,
        "DROP TABLE IF EXISTS public.notification_queue_jobs",
    ]


def test_no_model_or_retained_table_keeps_notification_queue_jobs() -> None:
    target = build_migration_metadata(models.Base.metadata, dialect_name="postgresql")
    assert "dead_letter_jobs" in target.tables
    assert "notification_queue_jobs" not in target.tables


def test_downgrade_restores_the_structure_of_the_baseline() -> None:
    statements = [_flat(s) for s in _statements(_migration().downgrade)]
    assert statements[:2] == TIMEOUTS

    baseline = _revision("202611020000_mvp_baseline.py")
    [queue_table] = [
        _flat(s)
        for s in baseline._TABLES
        if "CREATE TABLE public.notification_queue_jobs (" in s
    ]
    queue_unique = [
        _flat(s).split(" ADD CONSTRAINT ", 1)[1]
        for s in baseline._CONSTRAINTS
        if "ALTER TABLE ONLY public.notification_queue_jobs " in _flat(s)
    ]
    assert len(queue_unique) == 1
    expected_table = (
        queue_table.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ", 1)[:-1]
        + ", "
        + ", ".join(f"CONSTRAINT {constraint}" for constraint in queue_unique)
        + ")"
    )
    assert statements[2] == expected_table
    for section in (
        baseline._ROW_LEVEL_SECURITY,
        baseline._POLICIES,
        baseline._FOREIGN_KEYS,
        baseline._TRIGGERS,
        baseline._PG_CRON_STATEMENTS,
    ):
        assert not [item for item in section if "notification_queue_jobs" in item]

    indexes = [
        _flat(s).replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ", 1)
        for s in baseline._INDEXES
        if " ON public.notification_queue_jobs " in s
    ]
    assert len(indexes) == 6
    assert sorted(statements[3:]) == sorted(indexes)
