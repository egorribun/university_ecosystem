"""The notification deliveries created-at index migration indexes parent and leaves."""

from __future__ import annotations

import importlib.util
import re
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import ModuleType

import pytest

import app.models as models

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT
    / "alembic"
    / "versions"
    / "202612290005_add_notification_deliveries_created_at_index.py"
)
INDEX_NAME = "ix_notification_deliveries_notification_created_at"
PARENT_CREATE_SQL = (
    f"CREATE INDEX IF NOT EXISTS {INDEX_NAME} "
    "ON ONLY public.notification_deliveries USING btree (notification_created_at)"
)
FIRST_LEAF = "notification_deliveries_2026_05"
FIRST_LEAF_INDEX = "ix_notification_deliveries_2026_05_notification_created_at"


def _migration() -> ModuleType:
    if not MIGRATION_PATH.exists():
        pytest.fail(f"Migration file not found: {MIGRATION_PATH}")
    spec = importlib.util.spec_from_file_location(
        "add_notification_deliveries_created_at_index", MIGRATION_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _normalize_sql(statement: object) -> str:
    return " ".join(str(statement).split())


class _FakeResult:
    def __init__(self, rows: list[tuple[str, str]]) -> None:
        self._rows = rows

    def fetchall(self) -> list[tuple[str, str]]:
        return self._rows


class _FakeBind:
    def __init__(self, fake_op: _FakeOp) -> None:
        self._fake_op = fake_op

    def execute(
        self, statement: object, *args: object, **kwargs: object
    ) -> _FakeResult:
        sql = _normalize_sql(statement)
        self._fake_op.events.append(("bind_execute", sql))
        return _FakeResult(list(self._fake_op.leaf_rows))


class _FakeContext:
    def __init__(self, fake_op: _FakeOp) -> None:
        self._fake_op = fake_op

    @contextmanager
    def autocommit_block(self) -> Iterator[None]:
        self._fake_op.events.append(("autocommit_enter", ""))
        try:
            yield
        finally:
            self._fake_op.events.append(("autocommit_exit", ""))


class _FakeOp:
    def __init__(
        self,
        leaf_rows: list[tuple[str, str]] | None = None,
        fail_on: str | None = None,
    ) -> None:
        self.leaf_rows = leaf_rows or []
        self.fail_on = fail_on
        self.events: list[tuple[str, str]] = []
        self._bind = _FakeBind(self)
        self._context = _FakeContext(self)

    def execute(self, statement: object, *args: object, **kwargs: object) -> None:
        sql = _normalize_sql(statement)
        self.events.append(("execute", sql))
        if self.fail_on is not None and self.fail_on in sql:
            raise RuntimeError("boom")

    def get_bind(self) -> _FakeBind:
        return self._bind

    def get_context(self) -> _FakeContext:
        return self._context


def test_revision_metadata_follows_previous_head() -> None:
    migration = _migration()
    assert migration.revision == "202612290005"
    assert migration.down_revision == "202612290004"
    assert not hasattr(migration, "downgrade_policy")


def test_notification_delivery_model_indexes_notification_created_at() -> None:
    indexes = {
        index.name: tuple(column.name for column in index.columns)
        for index in models.NotificationDelivery.__table__.indexes
        if index.name
    }
    assert INDEX_NAME in indexes
    assert indexes[INDEX_NAME] == ("notification_created_at",)


def test_upgrade_creates_parent_index_and_handles_no_leaves(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    fake_op = _FakeOp(leaf_rows=[])
    monkeypatch.setattr(migration, "op", fake_op)

    migration.upgrade()

    assert len(fake_op.events) == 10
    assert fake_op.events[:6] == [
        ("execute", "SET LOCAL lock_timeout = '10s'"),
        ("execute", "SET LOCAL statement_timeout = '60s'"),
        ("execute", PARENT_CREATE_SQL),
        ("autocommit_enter", ""),
        ("execute", "SET lock_timeout = '10s'"),
        ("execute", "SET statement_timeout = '15min'"),
    ]
    query_kind, query_sql = fake_op.events[6]
    assert query_kind == "bind_execute"
    query_lower = query_sql.lower()
    assert "pg_inherits" in query_lower
    assert "notification_deliveries" in query_lower
    assert fake_op.events[7:] == [
        ("execute", "SET lock_timeout = DEFAULT"),
        ("execute", "SET statement_timeout = DEFAULT"),
        ("autocommit_exit", ""),
    ]


def test_upgrade_builds_leaf_indexes_concurrently_and_attaches_partitions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    long_leaf = "notification_deliveries_" + "x" * 50
    migration = _migration()
    fake_op = _FakeOp(leaf_rows=[("public", FIRST_LEAF), ("public", long_leaf)])
    monkeypatch.setattr(migration, "op", fake_op)

    migration.upgrade()

    assert len(FIRST_LEAF_INDEX.encode("utf-8")) <= 63
    assert len(fake_op.events) == 16
    assert fake_op.events[7:10] == [
        (
            "execute",
            f'DROP INDEX CONCURRENTLY IF EXISTS "public"."{FIRST_LEAF_INDEX}"',
        ),
        (
            "execute",
            f'CREATE INDEX CONCURRENTLY IF NOT EXISTS "{FIRST_LEAF_INDEX}" '
            f'ON "public"."{FIRST_LEAF}" USING btree (notification_created_at)',
        ),
        (
            "execute",
            f"ALTER INDEX public.{INDEX_NAME} "
            f'ATTACH PARTITION "public"."{FIRST_LEAF_INDEX}"',
        ),
    ]

    long_create_kind, long_create_sql = fake_op.events[11]
    assert long_create_kind == "execute"
    match = re.fullmatch(
        r'CREATE INDEX CONCURRENTLY IF NOT EXISTS "([^"]+)" '
        rf'ON "public"\."{re.escape(long_leaf)}" '
        r"USING btree \(notification_created_at\)",
        long_create_sql,
    )
    assert match is not None
    long_leaf_index = match.group(1)
    assert long_leaf_index.startswith("ix_notif_deliv_")
    assert long_leaf_index.endswith("_created_at")
    assert len(long_leaf_index.encode("utf-8")) <= 63

    assert fake_op.events[10] == (
        "execute",
        f'DROP INDEX CONCURRENTLY IF EXISTS "public"."{long_leaf_index}"',
    )
    assert fake_op.events[12:] == [
        (
            "execute",
            f"ALTER INDEX public.{INDEX_NAME} "
            f'ATTACH PARTITION "public"."{long_leaf_index}"',
        ),
        ("execute", "SET lock_timeout = DEFAULT"),
        ("execute", "SET statement_timeout = DEFAULT"),
        ("autocommit_exit", ""),
    ]


def test_upgrade_resets_timeouts_when_leaf_build_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    fake_op = _FakeOp(
        leaf_rows=[("public", FIRST_LEAF)],
        fail_on="CREATE INDEX CONCURRENTLY",
    )
    monkeypatch.setattr(migration, "op", fake_op)

    with pytest.raises(RuntimeError, match="boom"):
        migration.upgrade()

    assert ("autocommit_enter", "") in fake_op.events
    assert ("execute", "SET lock_timeout = '10s'") in fake_op.events
    assert ("execute", "SET statement_timeout = '15min'") in fake_op.events
    assert not any("ATTACH PARTITION" in sql for _, sql in fake_op.events)
    assert fake_op.events[-3:] == [
        ("execute", "SET lock_timeout = DEFAULT"),
        ("execute", "SET statement_timeout = DEFAULT"),
        ("autocommit_exit", ""),
    ]


def test_downgrade_drops_parent_index_with_bounded_timeouts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration = _migration()
    fake_op = _FakeOp()
    monkeypatch.setattr(migration, "op", fake_op)

    migration.downgrade()

    assert fake_op.events == [
        ("execute", "SET LOCAL lock_timeout = '10s'"),
        ("execute", "SET LOCAL statement_timeout = '60s'"),
        ("execute", f"DROP INDEX IF EXISTS public.{INDEX_NAME}"),
    ]


@pytest.mark.asyncio
async def test_sqlite_database_fixture_declares_notification_created_at_index() -> None:
    from sqlalchemy.ext.asyncio import create_async_engine

    from tests.fixtures.database.database import create_sqlite_schema

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        await create_sqlite_schema(engine)
        async with engine.connect() as conn:
            index_rows = (
                await conn.exec_driver_sql(
                    "PRAGMA index_list('notification_deliveries')"
                )
            ).all()
            index_names = {row[1] for row in index_rows}
            assert INDEX_NAME in index_names

            info_rows = (
                await conn.exec_driver_sql(f"PRAGMA index_info('{INDEX_NAME}')")
            ).all()
            assert [row[2] for row in info_rows] == ["notification_created_at"]
    finally:
        await engine.dispose()
