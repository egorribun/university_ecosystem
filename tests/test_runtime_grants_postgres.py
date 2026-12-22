"""A fresh server: role bootstrap, then the migrations, then no second bootstrap.

The append-only and registry tables do not exist while the bootstrap runs, so the
tables the migrations create carry the default privileges until the maintenance step
that follows ``alembic upgrade head`` narrows them. An existing server, bootstrapped
again with its tables in place, must end with the same privileges.
"""

from __future__ import annotations

import asyncio
import signal
from collections.abc import Awaitable, Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import psycopg
import pytest
from alembic.config import Config
from psycopg import errors, sql
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, create_async_engine

from alembic import command
from app.services import partition_manager, runtime_grants
from tests.fixtures.owned_baseline_postgres import (
    OwnedPostgres,
    owned_postgres_server,
)
from tests.fixtures.owned_baseline_postgres import (
    clean_database as clean_database,
)
from tests.fixtures.owned_baseline_postgres import (
    default_database_guard as default_database_guard,
)
from tests.fixtures.owned_baseline_postgres import (
    initialize_database_for_tests as initialize_database_for_tests,
)
from tests.fixtures.owned_baseline_postgres import (
    prepare_database as prepare_database,
)
from tests.test_service_role_bootstrap_postgres import (
    APP_DATABASE,
    _login,
    _provision,
    _run_roles_bootstrap,
)

pytestmark = [
    pytest.mark.integration,
    pytest.mark.timeout(
        600, method="signal" if hasattr(signal, "SIGALRM") else "thread"
    ),
]

ROOT = Path(__file__).resolve().parents[1]
# Statements the runtime login must be refused on a provisioned server.
DENIED = (
    "UPDATE public.data_access_logs SET action = 'tampered' WHERE false",
    "UPDATE public.stored_events SET payload = payload WHERE false",
    "DELETE FROM public.stored_events WHERE false",
    "UPDATE public.tenants SET name = 'x' WHERE false",
    "DELETE FROM public.tenants WHERE false",
    "DELETE FROM public.alembic_version WHERE false",
)


@pytest.fixture
def fresh_server(request: pytest.FixtureRequest) -> Iterator[OwnedPostgres]:
    request.getfixturevalue("default_database_guard")
    with owned_postgres_server() as server:
        yield server


def _migrator_url(server: OwnedPostgres, password: str) -> str:
    return server.url.set(
        drivername="postgresql+asyncpg",
        username="ue_migrator",
        password=password,
        database=APP_DATABASE,
        query={},
    ).render_as_string(hide_password=False)


def _upgrade_and_maintain(
    server: OwnedPostgres,
    password: str,
    monkeypatch: pytest.MonkeyPatch,
    *,
    status: int = 0,
) -> None:
    """The two steps of the migrations one-shot, as the schema owner."""
    url = _migrator_url(server, password)
    monkeypatch.delenv("DATABASE_URL_FILE", raising=False)
    monkeypatch.setenv("DATABASE_URL", url)
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(ROOT / "alembic"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "head")
    monkeypatch.setattr(
        "app.core.config.settings",
        SimpleNamespace(partition_warmup_months=1, partition_retention_days=365),
    )

    async def maintain() -> int:
        monkeypatch.setattr(partition_manager, "engine", create_async_engine(url))
        return await partition_manager.run_maintenance()

    assert asyncio.run(maintain()) == status


def _runtime_privileges(connection: psycopg.Connection) -> set[tuple[str, ...]]:
    """Every table and column privilege of the runtime roles in schema public."""
    rows = connection.execute(
        "SELECT relation.relname::text, '', grantee.rolname::text, "
        "acl.privilege_type FROM pg_class AS relation "
        "CROSS JOIN LATERAL aclexplode(relation.relacl) AS acl "
        "JOIN pg_roles AS grantee ON grantee.oid = acl.grantee "
        "WHERE relation.relnamespace = 'public'::regnamespace "
        "AND grantee.rolname IN ('ue_app', 'ue_worker') "
        "UNION ALL SELECT relation.relname::text, attribute.attname::text, "
        "grantee.rolname::text, acl.privilege_type FROM pg_attribute AS attribute "
        "JOIN pg_class AS relation ON relation.oid = attribute.attrelid "
        "CROSS JOIN LATERAL aclexplode(attribute.attacl) AS acl "
        "JOIN pg_roles AS grantee ON grantee.oid = acl.grantee "
        "WHERE relation.relnamespace = 'public'::regnamespace "
        "AND grantee.rolname IN ('ue_app', 'ue_worker')"
    ).fetchall()
    return {tuple(row) for row in rows}


def _assert_narrowed(
    server: OwnedPostgres, passwords: dict[str, str], *, worker_role: bool = True
) -> None:
    with _login(server, "ue_app", passwords["ue_app"], APP_DATABASE) as runtime:
        for statement in DENIED:
            with pytest.raises(errors.InsufficientPrivilege):
                runtime.execute(statement)
        leaves = runtime.execute(
            "SELECT child.relname::text FROM pg_inherits "
            "JOIN pg_class AS child ON child.oid = inhrelid "
            "WHERE inhparent = 'public.data_access_logs'::regclass"
        ).fetchall()
        assert leaves
        for (leaf,) in leaves:
            delete = sql.SQL("DELETE FROM {} WHERE false")
            with pytest.raises(errors.InsufficientPrivilege):
                runtime.execute(delete.format(sql.Identifier("public", leaf)))
        # What the application does write stays allowed.
        runtime.execute("DELETE FROM public.data_access_logs WHERE false")
        runtime.execute("UPDATE public.stored_events SET status = status WHERE false")
        runtime.execute("SELECT count(*) FROM public.tenants")
    if not worker_role:
        return
    with _login(server, "ue_worker", passwords["ue_worker"], APP_DATABASE) as worker:
        with pytest.raises(errors.InsufficientPrivilege):
            worker.execute("UPDATE public.tenants SET name = 'x' WHERE false")


def test_a_fresh_server_is_narrowed_without_a_second_bootstrap(
    fresh_server: OwnedPostgres, monkeypatch: pytest.MonkeyPatch
) -> None:
    passwords = _provision(fresh_server)

    _upgrade_and_maintain(fresh_server, passwords["ue_migrator"], monkeypatch)

    _assert_narrowed(fresh_server, passwords)
    with _login(
        fresh_server, "ue_migrator", passwords["ue_migrator"], APP_DATABASE
    ) as owner:
        fresh = _runtime_privileges(owner)

    # An existing server: the next start bootstraps again with the tables in place.
    result = _run_roles_bootstrap(fresh_server, passwords)
    assert result.exit_code == 0, f"bootstrap failed: {result}"
    _assert_narrowed(fresh_server, passwords)
    _upgrade_and_maintain(fresh_server, passwords["ue_migrator"], monkeypatch)
    _assert_narrowed(fresh_server, passwords)
    with _login(
        fresh_server, "ue_migrator", passwords["ue_migrator"], APP_DATABASE
    ) as owner:
        assert _runtime_privileges(owner) == fresh


def _administer(server: OwnedPostgres, *statements: str) -> None:
    """Run statements as the server's superuser in the application database."""
    with psycopg.connect(
        host=server.url.host,
        port=server.url.port,
        user=server.url.username,
        password=server.url.password,
        dbname=APP_DATABASE,
        connect_timeout=5,
        autocommit=True,
    ) as admin:
        for statement in statements:
            admin.execute(statement)


def test_a_server_without_ue_worker_is_still_narrowed(
    fresh_server: OwnedPostgres, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Hand-provisioned like the Helm chart describes it: no notification worker.
    passwords = _provision(fresh_server)
    _administer(fresh_server, "DROP OWNED BY ue_worker", "DROP ROLE ue_worker")

    _upgrade_and_maintain(fresh_server, passwords["ue_migrator"], monkeypatch)

    _assert_narrowed(fresh_server, passwords, worker_role=False)


def test_a_privilege_that_cannot_be_removed_stops_the_maintenance(
    fresh_server: OwnedPostgres, monkeypatch: pytest.MonkeyPatch
) -> None:
    passwords = _provision(fresh_server)
    # The runtime login inherits the schema owner: no REVOKE can take this away.
    _administer(fresh_server, "GRANT ue_migrator TO ue_app")
    messages: list[str] = []
    monkeypatch.setattr(
        partition_manager.logger,
        "error",
        lambda event, *args: messages.append(event % args),
    )

    _upgrade_and_maintain(fresh_server, passwords["ue_migrator"], monkeypatch, status=1)

    (message,) = messages
    assert "runtime grants cannot be narrowed" in message
    assert "ue_app on public.tenants" in message


def test_the_runtime_login_cannot_narrow_its_own_grants(
    fresh_server: OwnedPostgres,
) -> None:
    passwords = _provision(fresh_server)
    with (
        _login(fresh_server, "ue_app", passwords["ue_app"], APP_DATABASE) as runtime,
        pytest.raises(psycopg.DatabaseError, match="as the runtime login ue_app"),
    ):
        runtime.execute(runtime_grants.SQL_FILE.read_text(encoding="utf-8"))


class _HeldCommit:
    """A connection whose commit waits, so that a second run overlaps the first."""

    def __init__(self, connection: AsyncConnection) -> None:
        self._connection = connection
        self.reached = asyncio.Event()
        self.release = asyncio.Event()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._connection, name)

    async def commit(self) -> None:
        self.reached.set()
        await self.release.wait()
        await self._connection.commit()


async def _overlap(url: str, run: Callable[[Any], Awaitable[object]]) -> None:
    """Start a second run while the first one has not committed its changes."""
    blocked = text(
        "SELECT count(*) FROM pg_stat_activity "
        "WHERE datname = current_database() AND wait_event_type = 'Lock'"
    )
    engine = create_async_engine(url)
    try:
        async with (
            engine.connect() as first,
            engine.connect() as second,
            engine.connect() as watcher,
        ):
            held = _HeldCommit(first)
            leader = asyncio.create_task(run(held))
            await asyncio.wait_for(held.reached.wait(), timeout=60)
            follower = asyncio.create_task(run(second))
            async with asyncio.timeout(60):
                while not follower.done() and not await watcher.scalar(blocked):
                    await watcher.rollback()  # the next read sees fresh activity
                    await asyncio.sleep(0.05)
            assert not follower.done(), "the second run did not overlap the first"
            held.release.set()
            await asyncio.gather(leader, follower)
    finally:
        await engine.dispose()


@pytest.mark.parametrize(
    "run",
    [
        partition_manager._isolate_audit_partitions,
        runtime_grants.narrow_runtime_grants,
    ],
    ids=["leaf-isolation", "narrowing"],
)
def test_two_overlapping_runs_both_succeed(
    fresh_server: OwnedPostgres,
    monkeypatch: pytest.MonkeyPatch,
    run: Callable[[Any], Awaitable[object]],
) -> None:
    # Two replicas start together: both revoke on the same catalog rows.
    passwords = _provision(fresh_server)
    _upgrade_and_maintain(fresh_server, passwords["ue_migrator"], monkeypatch)

    asyncio.run(_overlap(_migrator_url(fresh_server, passwords["ue_migrator"]), run))

    _assert_narrowed(fresh_server, passwords)
