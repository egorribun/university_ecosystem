"""The narrowing of the runtime grants after the migrations (unit level).

The behavioural proof on PostgreSQL is in test_runtime_grants_postgres.py.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import create_async_engine

from app.services import partition_manager, runtime_grants
from tests.helpers.log_events import captured_log_events


class _AdapterError(Exception):
    def __init__(self, sqlstate: str) -> None:
        super().__init__("driver wrapper")
        self.sqlstate = sqlstate


def _connection(roles: int) -> AsyncMock:
    conn = AsyncMock()
    conn.scalar.return_value = roles
    return conn


@pytest.mark.asyncio
async def test_the_bootstrap_file_is_applied_under_its_lock_and_committed() -> None:
    conn = _connection(2)

    assert await runtime_grants.narrow_runtime_grants(conn) is True

    lock = str(conn.execute.await_args.args[0])
    assert "pg_advisory_xact_lock(1868911986, 1)" in lock
    conn.exec_driver_sql.assert_awaited_once_with(
        runtime_grants.SQL_FILE.read_text(encoding="utf-8")
    )
    conn.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_one_runtime_role_alone_is_still_narrowed() -> None:
    conn = _connection(1)

    with captured_log_events(runtime_grants) as events:
        assert await runtime_grants.narrow_runtime_grants(conn) is True

    assert events == [{"event": "Runtime grants narrowed", "log_level": "info"}]

    conn.exec_driver_sql.assert_awaited_once()
    conn.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_database_without_the_runtime_roles_is_left_alone() -> None:
    conn = _connection(0)

    with captured_log_events(runtime_grants) as events:
        assert await runtime_grants.narrow_runtime_grants(conn) is False

    assert events == [
        {
            "event": "Runtime grants not narrowed: no ue_app or ue_worker role",
            "log_level": "warning",
        }
    ]

    conn.exec_driver_sql.assert_not_awaited()
    conn.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("roles", "narrowed"),
    [
        (["ue_app", "ue_worker"], True),
        (["ue_app"], True),
        (["ue_worker"], True),
        (["postgres"], False),
    ],
)
async def test_the_role_catalog_decides_whether_there_is_work(
    roles: list[str], narrowed: bool
) -> None:
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.connect() as database:
            await database.execute(text("ATTACH ':memory:' AS pg_catalog"))
            await database.execute(
                text("CREATE TABLE pg_catalog.pg_roles (rolname TEXT)")
            )
            for role in roles:
                await database.execute(
                    text("INSERT INTO pg_catalog.pg_roles VALUES (:name)"),
                    {"name": role},
                )
            conn = AsyncMock()
            conn.scalar.side_effect = database.scalar

            assert await runtime_grants.narrow_runtime_grants(conn) is narrowed
    finally:
        await engine.dispose()

    assert conn.commit.await_count == int(narrowed)


@pytest.mark.asyncio
@pytest.mark.parametrize("original", [None, Exception("no SQLSTATE here")])
async def test_an_error_without_a_sqlstate_is_passed_on(
    original: Exception | None,
) -> None:
    conn = _connection(2)
    failure = DBAPIError("DO ...", None, original)
    conn.exec_driver_sql.side_effect = failure

    with pytest.raises(DBAPIError) as raised:
        await runtime_grants.narrow_runtime_grants(conn)

    assert raised.value is failure
    conn.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("sqlstate", "expected"),
    [("UE001", runtime_grants.RuntimeGrantsError), ("42501", DBAPIError)],
)
async def test_only_the_refusal_of_the_file_is_translated(
    sqlstate: str, expected: type[Exception]
) -> None:
    refusal = Exception("runtime grants cannot be narrowed, these stay: x")
    # Like the asyncpg adapter: the SQLSTATE, and the server's error as the cause.
    original = _AdapterError(sqlstate)
    original.__cause__ = refusal
    conn = _connection(2)
    conn.exec_driver_sql.side_effect = DBAPIError("DO ...", None, original)

    with pytest.raises(expected) as raised:
        await runtime_grants.narrow_runtime_grants(conn)

    if sqlstate == "UE001":
        assert str(raised.value) == str(refusal)
    conn.commit.assert_not_awaited()


def test_the_file_is_one_statement_that_the_server_can_run() -> None:
    sql = runtime_grants.SQL_FILE.read_text(encoding="utf-8")
    code = [line for line in sql.splitlines() if not line.startswith("--")]
    assert code[0] == "DO $narrow$" and code[-1] == "$narrow$;"
    assert sql.count("$narrow$") == 2
    assert not [line for line in code if line.startswith("\\")]


def test_the_backend_image_ships_the_file_where_the_module_reads_it() -> None:
    root = runtime_grants.SQL_FILE.parents[2]
    relative = runtime_grants.SQL_FILE.relative_to(root).as_posix()
    dockerfile = (root / "backend.Dockerfile").read_text(encoding="utf-8")
    runtime = " ".join(
        dockerfile[dockerfile.index("AS runtime") :].replace("\\\n", " ").split()
    )
    assert f"COPY --chown=app:app {relative} ./{relative}" in runtime


@pytest.mark.asyncio
@pytest.mark.parametrize(("dialect", "narrowed"), [("postgresql", 1), ("sqlite", 0)])
async def test_partition_maintenance_narrows_the_grants_on_postgresql_only(
    dialect: str, narrowed: int
) -> None:
    conn = AsyncMock()
    conn.dialect = SimpleNamespace(name=dialect)
    engine = MagicMock()
    engine.connect.return_value.__aenter__ = AsyncMock(return_value=conn)
    engine.connect.return_value.__aexit__ = AsyncMock(return_value=False)
    engine.dispose = AsyncMock()
    with (
        patch.object(partition_manager, "engine", engine),
        patch.object(
            partition_manager,
            "ensure_partitions_exist",
            AsyncMock(return_value=True),
        ),
        patch.object(partition_manager, "narrow_runtime_grants", AsyncMock()) as narrow,
    ):
        assert await partition_manager.run_maintenance() == 0
    assert narrow.await_count == narrowed


@pytest.mark.asyncio
async def test_a_refused_narrowing_stops_the_maintenance_with_its_reason() -> None:
    conn = AsyncMock()
    conn.dialect = SimpleNamespace(name="postgresql")
    engine = MagicMock()
    engine.connect.return_value.__aenter__ = AsyncMock(return_value=conn)
    engine.connect.return_value.__aexit__ = AsyncMock(return_value=False)
    engine.dispose = AsyncMock()
    reason = runtime_grants.RuntimeGrantsError("these stay: ue_app on public.tenants")
    with (
        patch.object(partition_manager, "engine", engine),
        patch.object(
            partition_manager,
            "ensure_partitions_exist",
            AsyncMock(return_value=True),
        ),
        patch.object(
            partition_manager, "narrow_runtime_grants", AsyncMock(side_effect=reason)
        ),
        patch.object(partition_manager.logger, "error") as error,
    ):
        assert await partition_manager.run_maintenance() == 1
    error.assert_called_once_with("Partition maintenance failed: %s", reason)


@pytest.mark.asyncio
async def test_narrowing_holds_the_bootstrap_lock_and_reports_success() -> None:
    engine = create_async_engine("sqlite+aiosqlite://")
    locks: list[tuple[int, int]] = []
    try:
        async with engine.connect() as database:
            raw = await database.get_raw_connection()
            await raw.driver_connection.create_function(
                "pg_advisory_xact_lock", 2, lambda *key: locks.append(key)
            )
            conn = _connection(2)
            conn.execute.side_effect = database.execute

            with captured_log_events(runtime_grants) as events:
                assert await runtime_grants.narrow_runtime_grants(conn) is True
    finally:
        await engine.dispose()

    assert locks == [(1868911986, 1)]
    assert events == [{"event": "Runtime grants narrowed", "log_level": "info"}]
