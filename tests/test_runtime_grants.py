"""The narrowing of the runtime grants after the migrations (unit level).

The behavioural proof on PostgreSQL is in test_runtime_grants_postgres.py.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.services import partition_manager, runtime_grants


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
@pytest.mark.parametrize("roles", [0, 1])
async def test_a_database_without_the_runtime_roles_is_left_alone(roles: int) -> None:
    conn = _connection(roles)

    assert await runtime_grants.narrow_runtime_grants(conn) is False

    conn.exec_driver_sql.assert_not_awaited()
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
