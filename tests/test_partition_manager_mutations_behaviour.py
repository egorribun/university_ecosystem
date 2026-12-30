"""Behavioral tests for partition pruning, delivery cleanup, and strict failures."""

from __future__ import annotations

import copy
import re
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.dialects.postgresql import asyncpg as pg_asyncpg
from sqlalchemy.exc import OperationalError, ProgrammingError

from app.services import partition_manager as manager

_LITERAL = r"'((?:[^']|'')*)'"
_RANGE_DDL = re.compile(
    rf"CREATE TABLE (\S+) PARTITION OF (\S+) FOR VALUES FROM \({_LITERAL}\) "
    rf"TO \({_LITERAL}\)"
)
_DEFAULT_DDL = re.compile(
    r"CREATE TABLE IF NOT EXISTS (\S+) PARTITION OF (\S+) DEFAULT"
)
_KEYS = {
    "notifications": "created_at",
    "notification_deliveries": "attempted_at",
    "data_access_logs": "created_at",
    "failed_login_attempts": "attempted_at",
}
_FROZEN_NOW = datetime(2026, 11, 15, tzinfo=UTC)


def _bare(relation: str) -> str:
    return relation.split(".")[-1].strip('"')


def _bound(year: int, month: int) -> str:
    end_year, end_month = (year + 1, 1) if month == 12 else (year, month + 1)
    return (
        f"FOR VALUES FROM ('{year}-{month:02}-01 00:00:00+00') "
        f"TO ('{end_year}-{end_month:02}-01 00:00:00+00')"
    )


@dataclass(frozen=True)
class _Leaf:
    parent: str
    bound: str
    oid: int
    schema: str = "public"


class _Rows:
    def __init__(self, rows: Any = ()) -> None:
        self._rows = list(rows)

    def all(self) -> list[Any]:
        return self._rows

    def scalars(self) -> _Rows:
        return self

    def scalar_one(self) -> Any:
        (row,) = self._rows
        return row


class _Database:
    def __init__(self) -> None:
        self.dialect = postgresql.dialect()
        self.leaves: dict[str, _Leaf] = {}
        self.granted: set[str] = set()
        self.timeout_ms = 0
        self.failures: dict[str, Exception] = {}
        self.operations: list[tuple[str, str, list[str], dict[str, object]]] = []
        self._next_oid = 100
        self._committed = self._snapshot()

    def add(
        self,
        parent: str,
        name: str,
        bound: str,
        *,
        schema: str = "public",
    ) -> None:
        self._next_oid += 1
        self.leaves[name] = _Leaf(parent, bound, self._next_oid, schema=schema)
        self._committed = self._snapshot()

    def _snapshot(self) -> tuple[dict[str, _Leaf], set[str]]:
        return copy.copy(self.leaves), set(self.granted)

    def _restore(self, snapshot: tuple[dict[str, _Leaf], set[str]]) -> None:
        self.leaves, self.granted = copy.copy(snapshot[0]), set(snapshot[1])

    def _fail(self, key: str) -> None:
        if key in self.failures:
            raise self.failures[key]

    async def __aenter__(self) -> _Database:
        return self

    async def __aexit__(self, *_args: object) -> bool:
        self._restore(self._committed)
        return False

    async def commit(self) -> None:
        self._committed = self._snapshot()

    async def rollback(self) -> None:
        self._restore(self._committed)

    @asynccontextmanager
    async def begin_nested(self) -> AsyncIterator[None]:
        savepoint, timeout = self._snapshot(), self.timeout_ms
        try:
            yield
        except BaseException:
            self._restore(savepoint)
            self.timeout_ms = timeout
            raise

    async def execute(
        self,
        statement: Any,
        parameters: dict[str, Any] | None = None,
    ) -> _Rows:
        raw_query = " ".join(str(statement).split()).lower()
        if raw_query.startswith("delete "):
            compiled = statement.compile(dialect=pg_asyncpg.dialect())
            self.operations.append(
                (
                    "delete",
                    str(compiled),
                    list(compiled.positiontup or ()),
                    dict(compiled.params),
                )
            )
            self._fail("delete")
            return _Rows()
        values = statement.compile().construct_params(parameters or {})
        if not raw_query.startswith("select"):
            raise ProgrammingError(raw_query, values, Exception("syntax error"))
        if "has_schema_privilege" in raw_query:
            return _Rows([True])
        if "pg_roles" in raw_query:
            return _Rows([values["role_name"] == "ue_app"])
        if "set_config" in raw_query:
            self.timeout_ms = int(values["timeout"].removesuffix("ms"))
            return _Rows([values["timeout"]])
        if "pg_settings" in raw_query:
            return _Rows([str(self.timeout_ms)])
        if "transaction_isolation" in raw_query:
            return _Rows(["read committed"])
        if "pg_try_advisory_xact_lock" in raw_query:
            return _Rows([True])
        if "pg_advisory_xact_lock" in raw_query:
            return _Rows([None])
        if "pg_partitioned_table" in raw_query:
            return self._prunable(values)
        if "child_ns.nspname as child_schema" in raw_query:
            return _Rows(
                SimpleNamespace(child_schema=leaf.schema, partition_name=name)
                for name, leaf in self.leaves.items()
                if leaf.parent == values["table_name"]
            )
        assert "pg_get_expr" in raw_query, raw_query
        return _Rows(
            leaf.bound
            for leaf in self.leaves.values()
            if leaf.parent == values["table_name"]
        )

    def _prunable(self, values: dict[str, Any]) -> _Rows:
        table = values["table_name"]
        rows = []
        for name, leaf in self.leaves.items():
            if (
                leaf.parent != table
                or _KEYS.get(table, values["partition_key"]) != values["partition_key"]
            ):
                continue
            if values["child_oid"] not in (None, leaf.oid):
                continue
            if values["parent_oid"] not in (None, 7):
                continue
            rows.append(
                SimpleNamespace(
                    parent_oid=7,
                    parent_schema=leaf.schema,
                    child_oid=leaf.oid,
                    child_schema=leaf.schema,
                    partition_name=name,
                    partition_bound=leaf.bound,
                )
            )
        return _Rows(rows)

    async def exec_driver_sql(self, statement: str) -> None:
        if created := _DEFAULT_DDL.fullmatch(statement):
            name, parent = (_bare(part) for part in created.groups())
            self._fail(f"create:{name}")
            if name not in self.leaves:
                self._create(name, parent, "DEFAULT")
        elif created := _RANGE_DDL.fullmatch(statement):
            name, parent = (_bare(part) for part in created.groups()[:2])
            self._fail(f"create:{name}")
            start, end = (part.replace("''", "'") for part in created.groups()[2:])
            self._create(name, parent, f"FOR VALUES FROM ('{start}') TO ('{end}')")
        elif statement.startswith("REVOKE ALL ON "):
            relation, role = statement.removeprefix("REVOKE ALL ON ").split(" FROM ")
            assert role == "ue_app"
            self.granted.discard(_bare(relation))
        elif statement.startswith("LOCK TABLE ONLY "):
            return
        elif statement.startswith("ALTER TABLE ") and " DETACH PARTITION " in statement:
            return
        elif statement.startswith("DROP TABLE "):
            name = _bare(statement.removeprefix("DROP TABLE "))
            self._fail(f"drop:{name}")
            self.operations.append(("drop", statement, [], {}))
            del self.leaves[name]
        else:
            raise ProgrammingError(statement, None, Exception("syntax error"))

    def _create(self, name: str, parent: str, bound: str) -> None:
        self._next_oid += 1
        self.leaves[name] = _Leaf(parent, bound, self._next_oid)
        self.granted.add(name)


class _Rust:
    def get_partition_info(self, table: str, offset: int) -> SimpleNamespace:
        year, month = divmod(10 + offset, 12)
        end_year, end_month = divmod(11 + offset, 12)
        return SimpleNamespace(
            name=f"{table}_y{2026 + year}m{month + 1:02}",
            start_date=f"{2026 + year}-{month + 1:02}-01T00:00:00Z",
            end_date=f"{2026 + end_year}-{end_month + 1:02}-01T00:00:00Z",
        )

    def is_partition_expired(
        self,
        name: str,
        table: str,
        retention_days: int,
    ) -> bool:
        return True


def _freeze(monkeypatch: pytest.MonkeyPatch, now: datetime) -> None:
    class _Clock(datetime):
        @classmethod
        def now(cls, tz: Any = None) -> datetime:
            return now.astimezone(tz) if tz is not None else now.replace(tzinfo=None)

        @classmethod
        def fromisoformat(cls, date_string: str) -> datetime:
            return datetime.fromisoformat(date_string)

    monkeypatch.setattr(manager, "datetime", _Clock)


@pytest.fixture
def server(monkeypatch: pytest.MonkeyPatch) -> _Database:
    database = _Database()
    monkeypatch.setattr(manager, "engine", SimpleNamespace(connect=lambda: database))
    return database


@pytest.fixture
def rust(monkeypatch: pytest.MonkeyPatch) -> _Rust:
    extension = _Rust()
    monkeypatch.setitem(sys.modules, "rust_ext", extension)
    return extension


def _configure(
    monkeypatch: pytest.MonkeyPatch,
    *,
    warmup: int = 0,
    retention: int = 30,
) -> None:
    monkeypatch.setattr(
        "app.core.config.settings",
        SimpleNamespace(
            partition_warmup_months=warmup,
            partition_retention_days=retention,
        ),
    )


async def test_notifications_prune_deletes_deliveries_with_exact_bounds_and_schema(
    server: _Database,
    rust: _Rust,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze(monkeypatch, _FROZEN_NOW)
    server.add(
        "notifications",
        "notifications_y2020m01",
        "  FOR VALUES FROM ('2020-01-01') TO ('2020-02-01')  ",
        schema="archive_schema",
    )
    (candidate,) = await manager._list_prunable_partitions(
        server, "notifications", "created_at"
    )
    recorded: list[str] = []

    pruned = await manager._prune_expired_partition(
        server,
        "notifications",
        "created_at",
        30,
        rust,
        candidate,
        failed_prunes=recorded,
    )

    assert pruned is True
    assert recorded == []
    assert len(server.operations) == 2
    delete_kind, delete_sql, delete_positions, delete_params = server.operations[0]
    assert delete_kind == "delete"
    assert delete_sql == (
        'DELETE FROM "archive_schema"."notification_deliveries" '
        "WHERE notification_created_at >= $1::TIMESTAMP WITH TIME ZONE "
        "AND notification_created_at < $2::TIMESTAMP WITH TIME ZONE"
    )
    assert delete_positions == ["start_bound", "end_bound"]
    assert delete_params == {
        "start_bound": datetime(2020, 1, 1, tzinfo=UTC),
        "end_bound": datetime(2020, 2, 1, tzinfo=UTC),
    }
    start_value = delete_params["start_bound"]
    end_value = delete_params["end_bound"]
    assert isinstance(start_value, datetime)
    assert isinstance(end_value, datetime)
    assert start_value.tzinfo is UTC
    assert end_value.tzinfo is UTC
    assert server.operations[1] == (
        "drop",
        'DROP TABLE "archive_schema"."notifications_y2020m01"',
        [],
        {},
    )


@pytest.mark.parametrize(
    ("table", "partition_key"),
    [
        ("notification_deliveries", "attempted_at"),
        ("data_access_logs", "created_at"),
        ("failed_login_attempts", "attempted_at"),
    ],
)
async def test_non_notification_tables_do_not_delete_deliveries_when_pruned(
    server: _Database,
    rust: _Rust,
    monkeypatch: pytest.MonkeyPatch,
    table: str,
    partition_key: str,
) -> None:
    _freeze(monkeypatch, _FROZEN_NOW)
    partition_name = f"{table}_y2020m01"
    server.add(table, partition_name, _bound(2020, 1))
    (candidate,) = await manager._list_prunable_partitions(server, table, partition_key)
    recorded: list[str] = []

    pruned = await manager._prune_expired_partition(
        server,
        table,
        partition_key,
        30,
        rust,
        candidate,
        failed_prunes=recorded,
    )

    assert pruned is True
    assert recorded == []
    assert server.operations == [
        ("drop", f'DROP TABLE "public"."{partition_name}"', [], {})
    ]


async def test_delivery_delete_failure_prevents_drop_and_records_prune_failure(
    server: _Database,
    rust: _Rust,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze(monkeypatch, _FROZEN_NOW)
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.failures["delete"] = OperationalError("DELETE", None, OSError("deadlock"))
    (candidate,) = await manager._list_prunable_partitions(
        server, "notifications", "created_at"
    )
    recorded: list[str] = []

    pruned = await manager._prune_expired_partition(
        server,
        "notifications",
        "created_at",
        30,
        rust,
        candidate,
        failed_prunes=recorded,
    )

    assert pruned is False
    assert recorded == ["notifications_y2020m01"]
    assert "notifications_y2020m01" in server.leaves
    assert [op[0] for op in server.operations] == ["delete"]


async def test_prune_failure_appends_exact_partition_name_to_collector(
    server: _Database,
    rust: _Rust,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze(monkeypatch, _FROZEN_NOW)
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.failures["drop:notifications_y2020m01"] = ConnectionError("lost")
    (candidate,) = await manager._list_prunable_partitions(
        server, "notifications", "created_at"
    )
    recorded = ["earlier_leaf"]

    pruned = await manager._prune_expired_partition(
        server,
        "notifications",
        "created_at",
        30,
        rust,
        candidate,
        failed_prunes=recorded,
    )

    assert pruned is False
    assert recorded == ["earlier_leaf", "notifications_y2020m01"]


async def test_strict_mode_reports_exact_prune_failure_count_after_isolation(
    server: _Database,
    rust: _Rust,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze(monkeypatch, _FROZEN_NOW)
    _configure(monkeypatch)
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.add("notifications", "notifications_y2020m02", _bound(2020, 2))
    server.add("data_access_logs", "data_access_logs_2099_01", _bound(2099, 1))
    server.granted.add("data_access_logs_2099_01")
    server._committed = server._snapshot()
    server.failures["drop:notifications_y2020m01"] = ConnectionError("lost")
    server.failures["drop:notifications_y2020m02"] = OSError("busy")

    with pytest.raises(manager.PartitionMaintenanceError) as failure:
        await manager.ensure_partitions_exist(strict=True)

    assert str(failure.value) == "2 partition prune(s) failed"
    assert "data_access_logs_2099_01" not in server.granted
    assert {"notifications_y2020m01", "notifications_y2020m02"} <= set(server.leaves)


async def test_strict_mode_reports_exact_creation_and_prune_failure_counts(
    server: _Database,
    rust: _Rust,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _freeze(monkeypatch, _FROZEN_NOW)
    _configure(monkeypatch)
    server.failures["create:notifications_y2026m11"] = ConnectionError("lost")
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.add("notifications", "notifications_y2020m02", _bound(2020, 2))
    server.add("data_access_logs", "data_access_logs_2099_01", _bound(2099, 1))
    server.granted.add("data_access_logs_2099_01")
    server._committed = server._snapshot()
    server.failures["drop:notifications_y2020m01"] = ConnectionError("lost")
    server.failures["drop:notifications_y2020m02"] = OperationalError(
        "DROP", None, Exception("unavailable")
    )

    with pytest.raises(manager.PartitionMaintenanceError) as failure:
        await manager.ensure_partitions_exist(strict=True)

    assert (
        str(failure.value) == "1 partition creation(s) and 2 partition prune(s) failed"
    )
    assert "data_access_logs_2099_01" not in server.granted
    assert "notifications_y2026m11" not in server.leaves
    assert {"notifications_y2020m01", "notifications_y2020m02"} <= set(server.leaves)
