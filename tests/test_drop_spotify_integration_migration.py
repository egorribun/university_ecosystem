"""The revision that drops the Spotify table, and the downgrade that restores it."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import app.models as models
from tests.test_bound_text_columns_migration import _statements

VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"
TABLE = "spotify_integrations"
TIMEOUTS = [
    "SET LOCAL lock_timeout = '10s'",
    "SET LOCAL statement_timeout = '60s'",
]


def _revision(filename: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        f"spotify_drop_{filename.split('_', 1)[0]}", VERSIONS / filename
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _migration() -> ModuleType:
    return _revision("202612220001_drop_spotify_integration.py")


def _one_line(statement: str) -> str:
    return " ".join(statement.split()).replace("( ", "(").replace(" )", ")")


def test_revision_follows_the_join_time_revision() -> None:
    migration = _migration()
    assert migration.revision == "202612220001"
    assert migration.down_revision == "202612140001"
    assert not hasattr(migration, "downgrade_policy")


def test_upgrade_only_drops_the_table() -> None:
    assert _statements(_migration().upgrade) == [
        *TIMEOUTS,
        f"DROP TABLE IF EXISTS public.{TABLE}",
    ]


def test_no_model_maps_the_dropped_table() -> None:
    assert TABLE not in models.Base.metadata.tables


def test_downgrade_restores_every_column_key_index_and_check() -> None:
    statements = [_one_line(s) for s in _statements(_migration().downgrade)]
    assert statements[:2] == TIMEOUTS
    create, indexes = statements[2], statements[3:]
    head = f"CREATE TABLE IF NOT EXISTS public.{TABLE} ("
    assert create.startswith(head) and create.endswith(")")

    baseline = _revision("202611020000_mvp_baseline.py")
    ddl = [_one_line(s) for s in baseline._TABLES if TABLE in s]
    created = next(s for s in ddl if s.startswith(f"CREATE TABLE public.{TABLE} ("))
    columns_and_key = created.split("(", 1)[1].removesuffix(")")

    bounds = _revision("202612130001_bound_text_columns_and_add_checks.py")
    checks = [
        f"CONSTRAINT {name} CHECK ({condition})"
        for table, name, condition in bounds._constraints()
        if table == TABLE
    ]
    assert len(checks) == 9
    foreign_key = (
        f"CONSTRAINT fk_{TABLE}_user_id FOREIGN KEY (user_id) "
        "REFERENCES public.users (id) ON DELETE CASCADE"
    )
    assert create.removeprefix(head).removesuffix(")") == ", ".join(
        [columns_and_key, foreign_key, *checks]
    )

    source = Path(str(baseline.__file__)).read_text(encoding="utf-8")
    restored_names = [statement.split(" ON ")[0].split()[-1] for statement in indexes]
    assert sorted(restored_names) == sorted(
        {word for word in source.split() if word.startswith(f"ix_{TABLE}_")}
    )
    assert [s for s in indexes if s.startswith("CREATE UNIQUE INDEX")] == [
        f"CREATE UNIQUE INDEX IF NOT EXISTS ix_{TABLE}_spotify_user_id "
        f"ON public.{TABLE} USING btree (spotify_user_id)"
    ]
    assert len(indexes) == 6
