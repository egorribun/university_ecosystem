"""The schedule weekday migration restricts lessons to Monday through Saturday."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import pytest
import sqlalchemy as sa

import app.models as models
from tests.test_bound_text_columns_migration import _statements

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT / "alembic" / "versions" / "202612290003_restrict_schedule_weekday_mon_sat.py"
)
SIX_DAY_CHECK = (
    "weekday IN ('monday','tuesday','wednesday','thursday','friday','saturday')"
)
SEVEN_DAY_CHECK = "weekday IN ('monday','tuesday','wednesday','thursday','friday','saturday','sunday')"


def _migration() -> ModuleType:
    if not MIGRATION_PATH.exists():
        pytest.fail(f"Migration file not found: {MIGRATION_PATH}")
    spec = importlib.util.spec_from_file_location(
        "restrict_schedule_weekday_mon_sat", MIGRATION_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_revision_metadata_follows_previous_head() -> None:
    migration = _migration()
    assert migration.revision == "202612290003"
    assert migration.down_revision == "202612290002"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_preflights_adds_not_valid_and_validates_after_commit() -> None:
    migration = _migration()
    statements = _statements(migration.upgrade)

    assert len(statements) == 14
    assert statements[:2] == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
    ]
    # A role that row-level security filters would count no rows: it stops first.
    guard = statements[2]
    assert "row_security_active('public.schedule')" in guard
    assert "pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER')" in guard
    assert "RAISE EXCEPTION" in guard
    assert statements[3] == "LOCK TABLE public.schedule IN ACCESS EXCLUSIVE MODE"
    preflight = statements[4]
    assert preflight.startswith("DO $$")
    assert (
        "weekday NOT IN ('monday','tuesday','wednesday','thursday','friday','saturday')"
    ) in preflight
    assert "RAISE EXCEPTION" in preflight
    assert not any("DELETE" in statement.upper() for statement in statements)
    assert statements[5:] == [
        "ALTER TABLE public.schedule DROP CONSTRAINT IF EXISTS ck_schedule_weekday_valid",
        "ALTER TABLE public.schedule ADD CONSTRAINT ck_schedule_weekday_valid "
        f"CHECK ({SIX_DAY_CHECK}) NOT VALID",
        "COMMIT",
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '60s'",
        "ALTER TABLE public.schedule VALIDATE CONSTRAINT ck_schedule_weekday_valid",
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
    ]


def test_downgrade_restores_seven_day_check_and_validates_after_commit() -> None:
    migration = _migration()
    statements = _statements(migration.downgrade)

    assert statements == [
        "SET LOCAL lock_timeout = '10s'",
        "SET LOCAL statement_timeout = '60s'",
        "ALTER TABLE public.schedule DROP CONSTRAINT IF EXISTS ck_schedule_weekday_valid",
        "ALTER TABLE public.schedule ADD CONSTRAINT ck_schedule_weekday_valid "
        f"CHECK ({SEVEN_DAY_CHECK}) NOT VALID",
        "COMMIT",
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '60s'",
        "ALTER TABLE public.schedule VALIDATE CONSTRAINT ck_schedule_weekday_valid",
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
    ]


def test_schedule_model_uses_six_day_weekday_check_constraint() -> None:
    checks = {
        constraint.name: constraint.sqltext.text
        for constraint in models.Schedule.__table__.constraints
        if isinstance(constraint, sa.CheckConstraint) and constraint.name
    }
    assert checks["ck_schedule_weekday_valid"] == SIX_DAY_CHECK
    assert "'sunday'" not in checks["ck_schedule_weekday_valid"]


@pytest.mark.parametrize("direction", ["upgrade", "downgrade"])
def test_migration_resets_timeouts_when_validate_fails(
    monkeypatch: pytest.MonkeyPatch, direction: str
) -> None:
    from contextlib import nullcontext
    from types import SimpleNamespace

    migration = _migration()
    executed: list[str] = []

    def _execute(statement: object) -> None:
        normalized = " ".join(str(statement).split())
        executed.append(normalized)
        if "VALIDATE CONSTRAINT" in normalized:
            raise RuntimeError("validate boom")

    monkeypatch.setattr(migration.op, "execute", _execute)
    monkeypatch.setattr(
        migration.op,
        "get_context",
        lambda: SimpleNamespace(autocommit_block=nullcontext),
    )

    with pytest.raises(RuntimeError, match="validate boom"):
        getattr(migration, direction)()

    assert executed[-5:] == [
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '60s'",
        "ALTER TABLE public.schedule VALIDATE CONSTRAINT ck_schedule_weekday_valid",
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
    ]
