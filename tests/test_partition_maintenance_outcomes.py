"""What a partition maintenance run leaves behind in the database and in the log.

The database is an in-memory stand-in for the few PostgreSQL facts the manager
relies on: attached leaves and their bounds, transactions with savepoints,
transaction-scoped locks, the statement timeout and the runtime role's grants.
Real statements are bound and applied, so a missing parameter or a broken
literal fails here as it would on a server.
"""

from __future__ import annotations

import asyncio
import copy
import re
import sys
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.dialects.postgresql import asyncpg as pg_asyncpg
from sqlalchemy.exc import OperationalError, ProgrammingError

from app.services import partition_manager as manager
from tests.helpers.log_events import captured_log_events

_LITERAL = r"'((?:[^']|'')*)'"
_RANGE_DDL = re.compile(
    rf"CREATE TABLE (\S+) PARTITION OF (\S+) FOR VALUES FROM \({_LITERAL}\) "
    rf"TO \({_LITERAL}\)"
)
_DEFAULT_DDL = re.compile(
    r"CREATE TABLE IF NOT EXISTS (\S+) PARTITION OF (\S+) DEFAULT"
)
_TABLES = (
    "notification_deliveries",
    "notifications",
    "data_access_logs",
    "failed_login_attempts",
)
_KEYS = {
    "notifications": "created_at",
    "notification_deliveries": "attempted_at",
    "data_access_logs": "created_at",
    "failed_login_attempts": "attempted_at",
}


def _bare(relation: str) -> str:
    return relation.split(".")[-1].strip('"')


@dataclass(frozen=True)
class _Leaf:
    parent: str
    bound: str
    oid: int
    schema: str = "public"


class _Rows:
    def __init__(self, rows):
        self._rows = list(rows)

    def all(self):
        return self._rows

    def scalars(self):
        return self

    def scalar_one(self):
        (row,) = self._rows
        return row


class _PgError(Exception):
    def __init__(
        self,
        message: str,
        *,
        sqlstate: str | None = None,
        pgcode: str | None = None,
    ) -> None:
        super().__init__(message)
        if sqlstate is not None:
            self.sqlstate = sqlstate
        if pgcode is not None:
            self.pgcode = pgcode


class _Database:
    """One connection to a server that holds partitioned tables."""

    def __init__(self) -> None:
        self.dialect = postgresql.dialect()
        self.leaves: dict[str, _Leaf] = {}
        self.granted: set[str] = set()
        self.detached: set[str] = set()
        self.locks: set[str] = set()
        self.locks_at_change: dict[str, set[str]] = {}
        self.timeout_ms = 0
        self.lock_timeout_ms = 0
        self.timeouts_seen: list[int] = []
        self.lock_timeouts_seen: list[int] = []
        self.isolation: object = "read committed"
        self.can_create = True
        self.roles = {"ue_app"}
        self.busy: set[str] = set()
        self.lock_error_attr = "sqlstate"
        self.failures: dict[str, Exception] = {}
        self.moved_after_lock: set[str] = set()
        self.drops: list[str] = []
        self.operations: list[tuple[str, str, dict[str, object]]] = []
        self._next_oid = 100
        self._committed = self._snapshot()

    # --- server state -------------------------------------------------------

    def add(self, parent: str, name: str, bound: str, **leaf) -> None:
        self._next_oid += 1
        self.leaves[name] = _Leaf(parent, bound, self._next_oid, **leaf)
        self._committed = self._snapshot()

    def _snapshot(self):
        return copy.copy(self.leaves), set(self.granted), set(self.detached)

    def _restore(self, snapshot) -> None:
        self.leaves = copy.copy(snapshot[0])
        self.granted = set(snapshot[1])
        self.detached = set(snapshot[2])

    def _fail(self, key: str) -> None:
        if key in self.failures:
            raise self.failures[key]

    # --- connection ---------------------------------------------------------

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        self._restore(self._committed)
        self.locks.clear()
        return False

    async def commit(self):
        self._fail("commit")
        self._committed = self._snapshot()
        self.locks.clear()

    async def rollback(self):
        self._restore(self._committed)
        self.locks.clear()

    @asynccontextmanager
    async def begin_nested(self):
        savepoint = self._snapshot()
        timeout, lock_timeout = self.timeout_ms, self.lock_timeout_ms
        try:
            yield
        except BaseException:
            self._restore(savepoint)
            self.timeout_ms = timeout
            self.lock_timeout_ms = lock_timeout
            raise

    async def execute(self, statement, parameters=None):
        values = statement.compile().construct_params(parameters or {})
        query = " ".join(str(statement).split()).lower()
        if query.startswith("delete "):
            self.lock_timeouts_seen.append(self.lock_timeout_ms)
            self._fail("delete")
            compiled = statement.compile(dialect=pg_asyncpg.dialect())
            self.operations.append(
                ("delete", str(compiled).lower(), dict(compiled.params))
            )
            return _Rows([])
        if not query.startswith("select"):
            raise ProgrammingError(query, values, Exception("syntax error"))
        if "has_schema_privilege" in query:
            return _Rows([self.can_create])
        if "pg_roles" in query:
            return _Rows([values["role_name"] in self.roles])
        if "set_config" in query:
            parsed_ms = int(values["timeout"].removesuffix("ms"))
            if "'lock_timeout'" in query:
                self.lock_timeout_ms = parsed_ms
            else:
                self.timeout_ms = parsed_ms
            return _Rows([values["timeout"]])
        if "pg_settings" in query:
            current = (
                self.lock_timeout_ms if "'lock_timeout'" in query else self.timeout_ms
            )
            return _Rows([str(current)])
        if "transaction_isolation" in query:
            return _Rows([self.isolation])
        if "pg_try_advisory_xact_lock" in query:
            table = values["table_name"]
            if f"advisory:{table}" in self.busy:
                return _Rows([False])
            self.locks.add(f"advisory:{table}")
            return _Rows([True])
        if "pg_advisory_xact_lock(hashtext" in query:
            self.locks.add(f"advisory:{values['table_name']}")
            return _Rows([None])
        if "pg_advisory_xact_lock" in query:
            self.locks.add("runtime-grants")
            return _Rows([None])
        if "pg_partitioned_table" in query:
            return self._prunable(values)
        if "child_ns.nspname as child_schema" in query:
            return _Rows(
                SimpleNamespace(child_schema=leaf.schema, partition_name=name)
                for name, leaf in self.leaves.items()
                if leaf.parent == values["table_name"]
            )
        assert "pg_get_expr" in query, query
        return _Rows(
            leaf.bound
            for leaf in self.leaves.values()
            if leaf.parent == values["table_name"]
        )

    def _prunable(self, values):
        table = values["table_name"]
        self.timeouts_seen.append(self.timeout_ms)
        self._fail(f"list:{table}")
        rows = []
        for name, leaf in self.leaves.items():
            if (
                leaf.parent != table
                or _KEYS.get(table, values["partition_key"])
                != (values["partition_key"])
            ):
                continue
            if values["child_oid"] not in (None, leaf.oid):
                continue
            if values["parent_oid"] not in (None, 7):
                continue
            moved = values["child_oid"] is not None and name in self.moved_after_lock
            rows.append(
                SimpleNamespace(
                    parent_oid=7,
                    parent_schema="public",
                    child_oid=leaf.oid,
                    child_schema="archive" if moved else leaf.schema,
                    partition_name=name,
                    partition_bound=leaf.bound,
                )
            )
        return _Rows(rows)

    async def exec_driver_sql(self, statement: str):
        if created := _DEFAULT_DDL.fullmatch(statement):
            name, parent = (_bare(part) for part in created.groups())
            self._fail(f"create:{name}")
            if name not in self.leaves:
                self._create(name, parent, "DEFAULT")
        elif created := _RANGE_DDL.fullmatch(statement):
            name, parent = (_bare(part) for part in created.groups()[:2])
            self._fail(f"create:{name}")
            if name in self.leaves:
                raise ProgrammingError(statement, None, Exception("already exists"))
            start, end = (part.replace("''", "'") for part in created.groups()[2:])
            self._create(name, parent, f"FOR VALUES FROM ('{start}') TO ('{end}')")
        elif statement.startswith("REVOKE ALL ON "):
            relation, role = statement.removeprefix("REVOKE ALL ON ").split(" FROM ")
            assert role == "ue_app"
            self._fail(f"revoke:{_bare(relation)}")
            self.locks_at_change[f"revoke:{_bare(relation)}"] = set(self.locks)
            self.granted.discard(_bare(relation))
        elif statement.startswith("LOCK TABLE ONLY "):
            relation, mode = statement.removeprefix("LOCK TABLE ONLY ").split(" IN ")
            assert mode == "ACCESS EXCLUSIVE MODE NOWAIT"
            if _bare(relation) in self.busy:
                raise OperationalError(
                    statement,
                    None,
                    _PgError("lock not available", **{self.lock_error_attr: "55P03"}),
                )
            self.locks.add(f"table:{relation}")
        elif statement.startswith("ALTER TABLE ") and " DETACH PARTITION " in statement:
            parent, child = (
                part.strip()
                for part in statement.removeprefix("ALTER TABLE ").split(
                    " DETACH PARTITION ", 1
                )
            )
            assert f"table:{parent}" in self.locks
            assert f"table:{child}" in self.locks
            child_name = _bare(child)
            parent_name = _bare(parent)
            self.lock_timeouts_seen.append(self.lock_timeout_ms)
            self._fail(f"detach:{child_name}")
            self.locks_at_change[f"detach:{child_name}"] = set(self.locks)
            self.detached.add(child_name)
            self.operations.append(("detach", child_name, {"parent": parent_name}))
        elif statement.startswith("DROP TABLE "):
            name = _bare(statement.removeprefix("DROP TABLE "))
            self.lock_timeouts_seen.append(self.lock_timeout_ms)
            self._fail(f"drop:{name}")
            if (
                self.leaves[name].parent == "notifications"
                and name not in self.detached
            ):
                raise OperationalError(
                    statement,
                    None,
                    Exception("cannot drop table because other objects depend on it"),
                )
            self.locks_at_change[f"drop:{name}"] = set(self.locks)
            self.drops.append(name)
            self.operations.append(("drop", name, {}))
            del self.leaves[name]
        else:
            raise ProgrammingError(statement, None, Exception("syntax error"))

    def _create(self, name: str, parent: str, bound: str) -> None:
        self._next_oid += 1
        self.leaves[name] = _Leaf(parent, bound, self._next_oid)
        # Default privileges hand every new table to the runtime role.
        self.granted.add(name)
        self.locks_at_change[f"create:{name}"] = set(self.locks)


def _month(offset: int) -> tuple[int, int]:
    years, month = divmod(10 + offset, 12)
    return 2026 + years, month + 1


class _Rust:
    """Partition names and bounds for the months that start in November 2026."""

    def __init__(self) -> None:
        self.asked: list[tuple[str, int]] = []
        self.expiry_checks: list[tuple[str, str, int]] = []
        self.overrides: dict[tuple[str, int], dict[str, str]] = {}
        self.expired = True

    def get_partition_info(self, table: str, offset: int):
        self.asked.append((table, offset))
        year, month = _month(offset)
        end_year, end_month = _month(offset + 1)
        info = {
            "name": f"{table}_y{year}m{month:02}",
            "start_date": f"{year}-{month:02}-01T00:00:00Z",
            "end_date": f"{end_year}-{end_month:02}-01T00:00:00Z",
        }
        return SimpleNamespace(**info | self.overrides.get((table, offset), {}))

    def is_partition_expired(self, name: str, table: str, retention_days: int):
        self.expiry_checks.append((name, table, retention_days))
        return self.expired


def _bound(year: int, month: int) -> str:
    end_year, end_month = (year + 1, 1) if month == 12 else (year, month + 1)
    return (
        f"FOR VALUES FROM ('{year}-{month:02}-01 00:00:00+00') "
        f"TO ('{end_year}-{end_month:02}-01 00:00:00+00')"
    )


@pytest.fixture
def server(monkeypatch: pytest.MonkeyPatch) -> _Database:
    database = _Database()
    engine = SimpleNamespace(connect=lambda: database, dispose=AsyncMock())
    monkeypatch.setattr(manager, "engine", engine)
    return database


@pytest.fixture
def rust(monkeypatch: pytest.MonkeyPatch) -> _Rust:
    extension = _Rust()
    monkeypatch.setitem(sys.modules, "rust_ext", extension)
    return extension


def _configure(monkeypatch, *, warmup: int = 0, retention: int = 0) -> None:
    monkeypatch.setattr(
        "app.core.config.settings",
        SimpleNamespace(
            partition_warmup_months=warmup, partition_retention_days=retention
        ),
    )


def _freeze(monkeypatch, now: datetime) -> None:
    class _Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz)

        @classmethod
        def fromisoformat(cls, date_string: str) -> datetime:
            return datetime.fromisoformat(date_string)

    monkeypatch.setattr(manager, "datetime", _Clock)


def _events(events, level: str) -> list[dict]:
    return [event for event in events if event["log_level"] == level]


# --- creation ---------------------------------------------------------------


async def test_a_first_run_creates_each_month_of_the_warmup_window(
    server, rust, monkeypatch
) -> None:
    _configure(monkeypatch, warmup=2)

    assert await manager.ensure_partitions_exist() is True

    expected = {"notifications_default", "notification_deliveries_default"} | {
        f"{table}_y{suffix}"
        for table in _TABLES
        for suffix in ("2026m11", "2026m12", "2027m01")
    }
    assert set(server.leaves) == expected
    assert server.leaves["data_access_logs_y2026m12"] == _Leaf(
        "data_access_logs",
        "FOR VALUES FROM ('2026-12-01T00:00:00Z') TO ('2027-01-01T00:00:00Z')",
        server.leaves["data_access_logs_y2026m12"].oid,
    )
    assert server.leaves["notifications_default"].bound == "DEFAULT"
    assert server.leaves["notification_deliveries_default"].parent == (
        "notification_deliveries"
    )
    assert rust.asked == [(table, offset) for table in _TABLES for offset in (0, 1, 2)]


async def test_each_leaf_is_created_under_the_lock_of_its_own_parent(
    server, rust, monkeypatch
) -> None:
    _configure(monkeypatch)

    await manager.ensure_partitions_exist()

    for name, leaf in server.leaves.items():
        assert server.locks_at_change[f"create:{name}"] == {f"advisory:{leaf.parent}"}


async def test_only_audit_leaves_lose_the_runtime_grant(
    server, rust, monkeypatch
) -> None:
    _configure(monkeypatch, warmup=1)

    await manager.ensure_partitions_exist()

    assert server.granted == {
        name
        for name, leaf in server.leaves.items()
        if leaf.parent != "data_access_logs"
    }


async def test_an_older_audit_leaf_is_swept_under_the_grant_lock(
    server, rust, monkeypatch
) -> None:
    server.add("data_access_logs", "data_access_logs_2020_01", _bound(2020, 1))
    server.granted.add("data_access_logs_2020_01")
    server._committed = server._snapshot()
    _configure(monkeypatch)

    await manager.ensure_partitions_exist()

    assert "data_access_logs_2020_01" not in server.granted
    assert server.locks_at_change["revoke:data_access_logs_2020_01"] == {
        "runtime-grants"
    }


async def test_a_month_that_already_has_a_leaf_is_not_created_again(
    server, rust, monkeypatch
) -> None:
    server.add("notifications", "notifications_2026_11", _bound(2026, 11))
    _configure(monkeypatch, warmup=1)

    assert await manager.ensure_partitions_exist(strict=True) is True

    assert "notifications_y2026m11" not in server.leaves
    assert "notifications_y2026m12" in server.leaves


async def test_a_quote_inside_a_date_stays_inside_the_literal(
    server, rust, monkeypatch
) -> None:
    # Any single character may separate date and time in an ISO timestamp.
    start = "2026-11-01'00:00:00+00:00"
    end = "2026-12-01'00:00:00+00:00"
    rust.overrides["notifications", 0] = {"start_date": start, "end_date": end}
    _configure(monkeypatch)

    assert await manager.ensure_partitions_exist(strict=True) is True

    assert server.leaves["notifications_y2026m11"].bound == (
        f"FOR VALUES FROM ('{start}') TO ('{end}')"
    )


@pytest.mark.parametrize("field", ["start_date", "end_date"])
async def test_a_date_that_is_no_timestamp_never_reaches_the_server(
    server, rust, monkeypatch, field
) -> None:
    rust.overrides["notifications", 0] = {field: "2026-11-01') TO ('2099"}
    _configure(monkeypatch)

    with pytest.raises(ValueError, match="isoformat"):
        await manager.ensure_partitions_exist()

    assert "notifications_y2026m11" not in server.leaves


async def test_an_unsafe_partition_name_is_skipped_and_the_next_month_created(
    server, rust, monkeypatch
) -> None:
    rust.overrides["notifications", 0] = {"name": "x; DROP TABLE users"}
    _configure(monkeypatch, warmup=1)

    with captured_log_events(manager) as events:
        assert await manager.ensure_partitions_exist(strict=True) is True

    assert [
        n for n, leaf in server.leaves.items() if leaf.parent == "notifications"
    ] == [
        "notifications_default",
        "notifications_y2026m12",
    ]
    assert _events(events, "error") == [
        {
            "event": "Partition name %r failed identifier validation — skipping",
            "positional_args": ("x; DROP TABLE users",),
            "log_level": "error",
        }
    ]


async def test_an_unsafe_table_name_is_refused_for_every_month(
    server, rust, monkeypatch
) -> None:
    monkeypatch.setattr(
        manager,
        "PARTITIONED_TABLES",
        [("bad-table", "created_at"), ("failed_login_attempts", "attempted_at")],
    )
    for offset in (0, 1):
        rust.overrides["bad-table", offset] = {"name": f"leaf_{offset}"}
    _configure(monkeypatch, warmup=1)

    with captured_log_events(manager) as events:
        await manager.ensure_partitions_exist()

    assert not any(leaf.parent == "bad-table" for leaf in server.leaves.values())
    assert "failed_login_attempts_y2026m12" in server.leaves
    assert _events(events, "error") == 2 * [
        {
            "event": "Table name %r failed identifier validation — skipping",
            "positional_args": ("bad-table",),
            "log_level": "error",
        }
    ]


async def test_an_unsafe_default_table_is_refused_and_the_other_one_kept(
    server, rust, monkeypatch
) -> None:
    safe = manager._SAFE_IDENTIFIER_RE
    monkeypatch.setattr(
        manager,
        "_SAFE_IDENTIFIER_RE",
        SimpleNamespace(
            match=lambda value: None if value == "notifications" else safe.match(value),
            fullmatch=safe.fullmatch,
        ),
    )
    monkeypatch.setattr(manager, "PARTITIONED_TABLES", [])
    _configure(monkeypatch)

    with captured_log_events(manager) as events:
        await manager.ensure_partitions_exist()

    assert set(server.leaves) == {"notification_deliveries_default"}
    assert _events(events, "error") == [
        {
            "event": "Table name %r failed identifier validation — skipping default "
            "partition",
            "positional_args": ("notifications",),
            "log_level": "error",
        }
    ]


async def test_each_step_of_the_creation_is_traced(server, rust, monkeypatch) -> None:
    _configure(monkeypatch)

    with captured_log_events(manager) as events:
        await manager.ensure_partitions_exist()

    assert [event["positional_args"] for event in _events(events, "debug")] == [
        (f"{table}_y2026m11", table) for table in _TABLES
    ]
    assert {event["event"] for event in _events(events, "debug")} == {
        "Ensuring partition %s exists for table %s"
    }


@pytest.mark.parametrize("strict", [True, False])
async def test_failed_creations_keep_the_other_leaves_and_are_counted(
    server, rust, monkeypatch, strict
) -> None:
    for name in (
        "notifications_default",
        "notification_deliveries_default",
        "data_access_logs_y2026m12",
    ):
        server.failures[f"create:{name}"] = OSError("unavailable")
    server.failures["create:notifications_y2026m11"] = ConnectionError("lost")
    _configure(monkeypatch, warmup=1)

    with captured_log_events(manager) as events:
        if strict:
            with pytest.raises(manager.PartitionMaintenanceError) as failure:
                await manager.ensure_partitions_exist(strict=True)
            assert str(failure.value) == "4 partition creation(s) failed"
        else:
            assert await manager.ensure_partitions_exist() is True

    assert {"notifications_y2026m12", "data_access_logs_y2026m11"} <= set(server.leaves)
    assert "failed_login_attempts_y2026m12" in server.leaves
    assert _events(events, "error") == [
        {
            "event": "Failed to ensure default partition",
            "table": "notifications",
            "exception_type": "OSError",
            "log_level": "error",
        },
        {
            "event": "Failed to ensure default partition",
            "table": "notification_deliveries",
            "exception_type": "OSError",
            "log_level": "error",
        },
        {
            "event": "Failed to create partition",
            "table": "notifications",
            "month_offset": 0,
            "exception_type": "ConnectionError",
            "log_level": "error",
        },
        {
            "event": "Failed to create partition",
            "table": "data_access_logs",
            "month_offset": 1,
            "exception_type": "OSError",
            "log_level": "error",
        },
    ]


async def test_an_audit_leaf_that_cannot_be_revoked_is_not_kept(
    server, rust, monkeypatch
) -> None:
    server.failures["revoke:data_access_logs_y2026m11"] = OperationalError(
        "REVOKE", None, Exception("refused")
    )
    _configure(monkeypatch)

    with pytest.raises(manager.PartitionMaintenanceError):
        await manager.ensure_partitions_exist(strict=True)

    assert "data_access_logs_y2026m11" not in server.leaves
    assert "failed_login_attempts_y2026m11" in server.leaves


async def test_a_login_without_create_is_refused_with_a_reason(
    server, rust, monkeypatch
) -> None:
    server.can_create = False
    _configure(monkeypatch)

    with captured_log_events(manager) as events:
        assert await manager.ensure_partitions_exist(strict=True) is False

    assert server.leaves == {}
    assert events == [
        {
            "event": "Partition management skipped: this database role cannot create "
            "tables; the migrator maintenance step owns partition DDL",
            "log_level": "info",
        }
    ]


async def test_another_database_is_left_alone(server, rust, monkeypatch) -> None:
    server.dialect = SimpleNamespace(name="sqlite")
    _configure(monkeypatch)

    with captured_log_events(manager) as events:
        assert await manager.ensure_partitions_exist() is True

    assert server.leaves == {}
    assert events == [
        {
            "event": "Partition management skipped: not a PostgreSQL database",
            "log_level": "debug",
        }
    ]


# --- retention --------------------------------------------------------------


async def test_retention_drops_expired_months_of_every_table_and_no_other(
    server, rust, monkeypatch
) -> None:
    for table in _TABLES:
        server.add(table, f"{table}_2020_01", _bound(2020, 1))
        server.add(table, f"{table}_y2020m12", _bound(2020, 12))
        server.add(table, f"{table}_y2099m01", _bound(2099, 1))
    _configure(monkeypatch, retention=1)
    _freeze(monkeypatch, datetime(2026, 11, 15, tzinfo=UTC))

    with captured_log_events(manager) as events:
        assert await manager.ensure_partitions_exist(strict=True) is True

    old = [f"{t}_{s}" for t in _TABLES for s in ("2020_01", "y2020m12")]
    assert not set(old) & set(server.leaves)
    assert {f"{table}_y2099m01" for table in _TABLES} <= set(server.leaves)
    assert _events(events, "info") == [
        {
            "event": "Pruned old partition %s",
            "positional_args": (name,),
            "log_level": "info",
        }
        for name in old
    ]
    assert rust.expiry_checks == [
        (name, table, 1)
        for table in _TABLES
        for name in (f"{table}_2020_01", f"{table}_y2020m12")
    ]
    for name in old:
        table = name.rsplit("_", 2 if name.endswith("_01") else 1)[0]
        assert server.locks_at_change[f"drop:{name}"] == {
            f"advisory:{table}",
            f'table:"public"."{table}"',
            f'table:"public"."{name}"',
        }


async def test_no_retention_means_the_catalog_is_not_read_for_pruning(
    server, rust, monkeypatch
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    _configure(monkeypatch, retention=0)

    await manager.ensure_partitions_exist()

    assert "notifications_y2020m01" in server.leaves
    assert server.timeouts_seen == []


async def test_a_table_that_cannot_be_inspected_does_not_stop_the_others(
    server, rust, monkeypatch
) -> None:
    for table in ("notifications", "notification_deliveries"):
        server.add(table, f"{table}_y2020m01", _bound(2020, 1))
    server.failures["list:notification_deliveries"] = OperationalError(
        "q", None, Exception()
    )
    _configure(monkeypatch, retention=30)

    with captured_log_events(manager) as events:
        assert await manager.ensure_partitions_exist(strict=True) is True

    assert "notification_deliveries_y2020m01" in server.leaves
    assert "notifications_y2020m01" not in server.leaves
    assert _events(events, "warning") == [
        {
            "event": "Could not inspect partitions for %s (%s)",
            "positional_args": ("notification_deliveries", "OperationalError"),
            "log_level": "warning",
        }
    ]


@pytest.mark.parametrize(
    "busy",
    [
        "advisory:notifications",
        "notifications",
        "notifications_y2020m01",
    ],
)
async def test_a_leaf_is_kept_while_another_session_holds_a_lock(
    server, rust, monkeypatch, busy
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.busy.add(busy)
    _configure(monkeypatch, retention=30)

    assert await manager.ensure_partitions_exist() is True

    assert "notifications_y2020m01" in server.leaves


async def test_a_refused_drop_is_reported_and_the_next_leaf_still_pruned(
    server, rust, monkeypatch
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.add("notifications", "notifications_y2020m02", _bound(2020, 2))
    server.failures["drop:notifications_y2020m01"] = ConnectionError("lost")
    _configure(monkeypatch, retention=30)

    with captured_log_events(manager) as events:
        await manager.ensure_partitions_exist()

    assert "notifications_y2020m01" in server.leaves
    assert "notifications_y2020m02" not in server.leaves
    assert _events(events, "warning") == [
        {
            "event": "Could not safely prune partition %s (%s)",
            "positional_args": ("notifications_y2020m01", "ConnectionError"),
            "log_level": "warning",
        }
    ]
    assert [event["positional_args"] for event in _events(events, "info")] == [
        ("notifications_y2020m02",)
    ]


async def test_a_failed_commit_of_a_drop_keeps_the_leaf_and_is_raised(
    server, rust, monkeypatch
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    monkeypatch.setattr(
        manager, "PARTITIONED_TABLES", [("notifications", "created_at")]
    )
    drop = server.exec_driver_sql

    async def drop_then_lose_the_commit(statement):
        await drop(statement)
        if statement.startswith("DROP"):
            server.failures["commit"] = ConnectionError("lost")

    server.exec_driver_sql = drop_then_lose_the_commit
    _configure(monkeypatch, retention=30)

    with pytest.raises(ConnectionError, match="lost"):
        await manager.ensure_partitions_exist()

    assert "notifications_y2020m01" in server.leaves


async def test_a_leaf_that_changed_after_the_lock_is_kept(
    server, rust, monkeypatch
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.moved_after_lock.add("notifications_y2020m01")
    _configure(monkeypatch, retention=30)

    await manager.ensure_partitions_exist()

    assert "notifications_y2020m01" in server.leaves


async def test_a_leaf_that_the_extension_keeps_is_not_dropped(
    server, rust, monkeypatch
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    rust.expired = False
    _configure(monkeypatch, retention=30)

    await manager.ensure_partitions_exist()

    assert "notifications_y2020m01" in server.leaves
    assert server.locks_at_change.get("drop:notifications_y2020m01") is None


@pytest.mark.parametrize(
    ("isolation", "dropped"),
    [
        ("read committed", True),
        ("READ UNCOMMITTED", True),
        ("repeatable read", False),
        ("serializable", False),
        (None, False),
    ],
)
async def test_a_leaf_is_dropped_only_when_the_catalog_can_be_read_again(
    server, rust, monkeypatch, isolation, dropped
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.isolation = isolation
    _configure(monkeypatch, retention=30)

    await manager.ensure_partitions_exist()

    assert ("notifications_y2020m01" not in server.leaves) is dropped


@pytest.mark.parametrize(("previous", "bounded"), [(0, 5000), (60000, 5000), (20, 20)])
async def test_catalog_reads_are_time_limited_and_the_limit_is_given_back(
    server, rust, monkeypatch, previous, bounded
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    monkeypatch.setattr(
        manager, "PARTITIONED_TABLES", [("notifications", "created_at")]
    )
    server.timeout_ms = previous
    _configure(monkeypatch, retention=30)

    await manager.ensure_partitions_exist()

    assert server.timeouts_seen == [bounded, bounded]
    assert server.timeout_ms == previous


@pytest.mark.parametrize(
    ("table", "dropped"),
    [("t" * 54, True), ("t" * 55, False), ("bad-table", False)],
    ids=["longest-identifier", "one-character-too-long", "unsafe-parent"],
)
async def test_only_a_safe_identifier_is_ever_dropped(
    server, rust, monkeypatch, table, dropped
) -> None:
    name = f"{table}_y2020m01"
    server.add(table, name, _bound(2020, 1))
    monkeypatch.setattr(manager, "PARTITIONED_TABLES", [(table, "at")])
    _configure(monkeypatch, retention=30)

    await manager.ensure_partitions_exist()

    assert (name not in server.leaves) is dropped


@pytest.mark.parametrize(
    ("name", "month", "now", "expired"),
    [
        # The month ends exactly at the cutoff: its last instant is still kept.
        ("events_y2026m11", (2026, 11), datetime(2026, 12, 2, tzinfo=UTC), False),
        ("events_y2026m11", (2026, 11), datetime(2026, 12, 3, tzinfo=UTC), True),
        ("events_2026_11", (2026, 11), datetime(2026, 12, 3, tzinfo=UTC), True),
        ("events_y2026m12", (2026, 12), datetime(2027, 1, 2, tzinfo=UTC), False),
        ("events_y2026m12", (2026, 12), datetime(2027, 1, 3, tzinfo=UTC), True),
        ("events_2026_12", (2026, 12), datetime(2027, 1, 3, tzinfo=UTC), True),
    ],
)
async def test_a_month_expires_once_it_ended_before_the_retention_window(
    server, rust, monkeypatch, name, month, now, expired
) -> None:
    server.add("events", name, _bound(*month))
    monkeypatch.setattr(manager, "PARTITIONED_TABLES", [("events", "at")])
    _configure(monkeypatch, retention=1)
    _freeze(monkeypatch, now)

    await manager.ensure_partitions_exist()

    assert (name not in server.leaves) is expired


@pytest.mark.parametrize(
    "bound",
    [
        "FOR VALUES FROM ('2026-11-01') TO ('2026-12-01')",
        "FOR VALUES FROM ('2026-11-01 03:00:00+03') TO ('2026-12-01 03:00:00+03')",
    ],
    ids=["without-zone", "other-zone"],
)
async def test_the_same_month_written_differently_is_not_created_again(
    server, rust, monkeypatch, bound
) -> None:
    server.add("notifications", "notifications_2026_11", bound)
    _configure(monkeypatch)

    assert await manager.ensure_partitions_exist(strict=True) is True

    assert "notifications_y2026m11" not in server.leaves


async def test_deliveries_partition_and_cross_month_rows_are_removed_before_notifications(
    server, rust, monkeypatch
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.add(
        "notification_deliveries",
        "notification_deliveries_y2020m01",
        _bound(2020, 1),
    )
    _configure(monkeypatch, retention=30)
    _freeze(monkeypatch, datetime(2026, 11, 15, tzinfo=UTC))

    assert await manager.ensure_partitions_exist(strict=True) is True

    assert server.drops.index("notification_deliveries_y2020m01") < server.drops.index(
        "notifications_y2020m01"
    )
    drop_index = server.operations.index(("drop", "notifications_y2020m01", {}))
    prior_deletes = [
        (query, params)
        for kind, query, params in server.operations[:drop_index]
        if kind == "delete" and 'from "public"."notification_deliveries"' in query
    ]
    assert len(prior_deletes) == 1
    delete_index = next(
        index
        for index, (kind, query, _params) in enumerate(server.operations[:drop_index])
        if kind == "delete" and 'from "public"."notification_deliveries"' in query
    )
    detach_index = server.operations.index(
        ("detach", "notifications_y2020m01", {"parent": "notifications"})
    )
    assert delete_index < detach_index < drop_index
    query, params = prior_deletes[0]
    assert "::timestamp with time zone" in query
    assert all(
        isinstance(value, datetime) and value.tzinfo is not None
        for value in params.values()
    )
    assert set(params.values()) == {
        datetime(2020, 1, 1, tzinfo=UTC),
        datetime(2020, 2, 1, tzinfo=UTC),
    }


@pytest.mark.parametrize("attr", ["sqlstate", "pgcode"])
async def test_strict_mode_defers_lock_not_available_without_failing_prune(
    server, rust, monkeypatch, attr
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.lock_error_attr = attr
    server.busy.add("notifications_y2020m01")
    _configure(monkeypatch, retention=30)

    with captured_log_events(manager) as events:
        assert await manager.ensure_partitions_exist(strict=True) is True

    assert "notifications_y2020m01" in server.leaves
    warnings = _events(events, "warning")
    assert len(warnings) == 1
    assert "notifications_y2020m01" in str(warnings[0])


@pytest.mark.parametrize(
    ("table", "partition_key"),
    [
        ("notification_deliveries", "attempted_at"),
        ("data_access_logs", "created_at"),
        ("failed_login_attempts", "attempted_at"),
    ],
)
async def test_non_notification_tables_drop_without_detaching(
    server, rust, monkeypatch, table, partition_key
) -> None:
    name = f"{table}_y2020m01"
    server.add(table, name, _bound(2020, 1))
    monkeypatch.setattr(manager, "PARTITIONED_TABLES", [(table, partition_key)])
    _configure(monkeypatch, retention=30)
    _freeze(monkeypatch, datetime(2026, 11, 15, tzinfo=UTC))

    assert await manager.ensure_partitions_exist(strict=True) is True

    assert name not in server.leaves
    assert name not in server.detached
    assert server.operations == [("drop", name, {})]


@pytest.mark.parametrize(("previous", "bounded"), [(0, 250), (1000, 250), (100, 100)])
async def test_prune_ddl_and_cleanup_bound_and_restore_lock_timeout(
    server, rust, monkeypatch, previous, bounded
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    monkeypatch.setattr(
        manager, "PARTITIONED_TABLES", [("notifications", "created_at")]
    )
    server.timeout_ms = 500
    server.lock_timeout_ms = previous
    _configure(monkeypatch, retention=30)
    _freeze(monkeypatch, datetime(2026, 11, 15, tzinfo=UTC))

    assert await manager.ensure_partitions_exist(strict=True) is True

    assert [op[0] for op in server.operations] == ["delete", "detach", "drop"]
    assert server.lock_timeouts_seen == [bounded, bounded, bounded]
    assert server.lock_timeout_ms == previous
    assert server.timeout_ms == 500


@pytest.mark.parametrize(
    "failure_key",
    [
        "delete",
        "detach:notifications_y2020m01",
        "drop:notifications_y2020m01",
    ],
    ids=["delete", "detach", "drop"],
)
async def test_strict_mode_defers_lock_timeout_during_cleanup_detach_and_drop(
    server, rust, monkeypatch, failure_key
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    monkeypatch.setattr(
        manager, "PARTITIONED_TABLES", [("notifications", "created_at")]
    )
    server.timeout_ms = 500
    server.lock_timeout_ms = 1000
    server.failures[failure_key] = OperationalError(
        failure_key,
        None,
        _PgError("canceling statement due to lock timeout", sqlstate="55P03"),
    )
    _configure(monkeypatch, retention=30)
    _freeze(monkeypatch, datetime(2026, 11, 15, tzinfo=UTC))

    with captured_log_events(manager) as events:
        assert await manager.ensure_partitions_exist(strict=True) is True

    assert "notifications_y2020m01" in server.leaves
    assert "notifications_y2020m01" not in server.detached
    assert server.lock_timeouts_seen[-1] == 250
    assert server.lock_timeout_ms == 1000
    assert server.timeout_ms == 500
    warnings = _events(events, "warning")
    assert warnings == [
        {
            "event": "Deferring prune of busy partition %s (%s)",
            "positional_args": ("notifications_y2020m01", "OperationalError"),
            "log_level": "warning",
        }
    ]


async def test_strict_mode_fails_when_a_partition_prune_fails(
    server, rust, monkeypatch
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.failures["drop:notifications_y2020m01"] = ConnectionError("lost")
    _configure(monkeypatch, retention=30)

    with pytest.raises(manager.PartitionMaintenanceError) as failure:
        await manager.ensure_partitions_exist(strict=True)

    assert "prune" in str(failure.value).lower()


async def test_strict_mode_reports_both_creation_and_prune_failures(
    server, rust, monkeypatch
) -> None:
    server.failures["create:notifications_y2026m11"] = ConnectionError("lost")
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.failures["drop:notifications_y2020m01"] = OperationalError(
        "DROP", None, Exception("unavailable")
    )
    _configure(monkeypatch, retention=30)

    with pytest.raises(manager.PartitionMaintenanceError) as failure:
        await manager.ensure_partitions_exist(strict=True)

    message = str(failure.value).lower()
    assert "creation" in message
    assert "prune" in message


@pytest.mark.parametrize(
    "failure",
    [
        ConnectionError("lost"),
        OperationalError(
            "DROP", None, _PgError("lock not available", sqlstate="55P03")
        ),
    ],
    ids=["connection_error", "lock_not_available"],
)
async def test_prune_expired_partition_returns_false_without_failure_collector(
    server, rust, failure: Exception
) -> None:
    server.add("notifications", "notifications_y2020m01", _bound(2020, 1))
    server.failures["drop:notifications_y2020m01"] = failure
    (candidate,) = await manager._list_prunable_partitions(
        server, "notifications", "created_at"
    )

    assert (
        await manager._prune_expired_partition(
            server, "notifications", "created_at", 30, rust, candidate
        )
        is False
    )


# --- the maintenance command ------------------------------------------------


@pytest.fixture
def narrow(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    grants = AsyncMock()
    monkeypatch.setattr(manager, "narrow_runtime_grants", grants)
    return grants


async def test_maintenance_creates_the_leaves_and_narrows_the_grants(
    server, rust, narrow, monkeypatch
) -> None:
    _configure(monkeypatch)

    with captured_log_events(manager) as events:
        assert await manager.run_maintenance() == 0

    assert "notifications_y2026m11" in server.leaves
    narrow.assert_awaited_once_with(server)
    assert events[-1] == {
        "event": "Partition maintenance completed",
        "log_level": "info",
    }


async def test_maintenance_says_which_login_it_needs(
    server, rust, narrow, monkeypatch
) -> None:
    server.can_create = False
    _configure(monkeypatch)

    with captured_log_events(manager) as events:
        assert await manager.run_maintenance() == 1

    narrow.assert_not_awaited()
    assert _events(events, "error") == [
        {
            "event": "Partition maintenance refused: run it as the migrator role",
            "log_level": "error",
        }
    ]


async def test_maintenance_fails_when_one_leaf_could_not_be_created(
    server, rust, narrow, monkeypatch
) -> None:
    server.failures["create:notifications_y2026m11"] = OSError("unavailable")
    _configure(monkeypatch)

    with captured_log_events(manager) as events:
        assert await manager.run_maintenance() == 1

    narrow.assert_not_awaited()
    assert _events(events, "error")[-1] == {
        "event": "Partition maintenance failed (%s)",
        "positional_args": ("PartitionMaintenanceError",),
        "log_level": "error",
    }


# --- the scheduler ----------------------------------------------------------


class _Registry:
    def __init__(self) -> None:
        self.tasks: list[asyncio.Task] = []
        self.shutdown_timeouts: list[float] = []

    def create_task(self, coroutine, *, name):
        self.tasks.append(asyncio.create_task(coroutine, name=name))

    async def shutdown(self, *, timeout):
        self.shutdown_timeouts.append(timeout)


async def test_the_scheduler_runs_daily_and_survives_a_failed_cycle(
    monkeypatch,
) -> None:
    registry = _Registry()
    monkeypatch.setattr("app.core.task_registry.TaskRegistry", lambda: registry)
    cycle = AsyncMock(side_effect=[OSError("down"), True])
    monkeypatch.setattr(manager, "ensure_partitions_exist", cycle)
    pause = AsyncMock(side_effect=[None, asyncio.CancelledError])
    monkeypatch.setattr(
        manager,
        "asyncio",
        SimpleNamespace(sleep=pause, CancelledError=asyncio.CancelledError),
    )

    with captured_log_events(manager) as events:
        stop = await manager.start_partition_management_scheduler()
        (task,) = registry.tasks
        with pytest.raises(asyncio.CancelledError):
            await task
        await stop()

    assert task.get_name() == "partition_manager"
    assert cycle.await_count == 2
    assert [call.args for call in pause.await_args_list] == [(86400,), (86400,)]
    assert registry.shutdown_timeouts == [10.0]
    assert events == [
        {
            "event": "Partition management cycle failed (%s)",
            "positional_args": ("OSError",),
            "log_level": "error",
        }
    ]


async def test_the_scheduler_refuses_an_interval_that_never_waits() -> None:
    with pytest.raises(ValueError) as refusal:
        await manager.start_partition_management_scheduler(interval_seconds=0)

    assert str(refusal.value) == "interval_seconds must be greater than zero"
