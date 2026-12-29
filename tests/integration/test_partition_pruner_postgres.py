"""Partition pruning on the real PostgreSQL catalog (AUD-045).

Every test works in its own two schemas of one owned PostgreSQL container, so
the pruner sees only the tables the test made.
"""

from __future__ import annotations

import asyncio
import signal
import uuid
from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from sqlalchemy import event, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import create_async_engine

from tests.fixtures import owned_baseline_postgres as owned
from tests.helpers.log_events import captured_log_events

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

pytestmark = [
    pytest.mark.integration,
    # One worker, so the module starts one owned PostgreSQL container.
    pytest.mark.xdist_group("partition_pruner_postgres"),
    pytest.mark.timeout(
        300, method="signal" if hasattr(signal, "SIGALRM") else "thread"
    ),
]


@pytest.fixture
async def owned_postgres(
    request: pytest.FixtureRequest,
) -> AsyncIterator[SimpleNamespace]:
    server = request.getfixturevalue("owned_baseline_server")
    url = server.url.set(drivername="postgresql+asyncpg", query={})
    suffix = uuid.uuid4().hex
    schema = f"aud045_{suffix}"
    shadow = f"aud045_shadow_{suffix}"
    engine = create_async_engine(
        url,
        pool_size=3,
        max_overflow=0,
        pool_timeout=3,
        connect_args={"server_settings": {"search_path": f"{schema},pg_catalog"}},
    )
    try:
        async with engine.begin() as connection:
            for name in (schema, shadow):
                await connection.execute(text(f'CREATE SCHEMA "{name}"'))
            await connection.execute(
                text(
                    "CREATE TABLE notifications (created_at timestamptz, marker text) "
                    "PARTITION BY RANGE (created_at)"
                )
            )
            await connection.execute(
                text(
                    "CREATE TABLE notification_deliveries "
                    "(attempted_at timestamptz, marker text, notification_created_at timestamptz) "
                    "PARTITION BY RANGE (attempted_at)"
                )
            )
            await connection.execute(
                text(
                    "CREATE TABLE data_access_logs (created_at timestamptz, marker text) "
                    "PARTITION BY RANGE (created_at)"
                )
            )
            await connection.execute(
                text(
                    "CREATE TABLE other_parent (created_at timestamptz, marker text) "
                    "PARTITION BY RANGE (created_at)"
                )
            )
            await connection.execute(
                text(
                    f'CREATE TABLE "{shadow}".notifications '
                    "(created_at timestamptz, marker text) PARTITION BY RANGE (created_at)"
                )
            )
        yield SimpleNamespace(engine=engine, schema=schema, shadow=shadow)
    finally:
        # The schemas go with the owned container.
        await engine.dispose()


async def _create_month(
    connection, name: str, start: str, end: str, *, parent: str = "notifications"
) -> None:
    await connection.execute(
        text(
            f"CREATE TABLE {name} PARTITION OF {parent} "
            f"FOR VALUES FROM ('{start}') TO ('{end}')"
        )
    )


async def _exists(connection, schema: str, name: str) -> bool:
    return (
        await connection.execute(
            # asyncpg cannot infer the type of a parameter of format().
            text(
                "SELECT to_regclass(format('%I.%I', CAST(:schema AS text), "
                "CAST(:name AS text))) IS NOT NULL"
            ),
            {"schema": schema, "name": name},
        )
    ).scalar_one()


async def _is_attached(connection, schema: str, parent: str, child: str) -> bool:
    return (
        await connection.execute(
            text(
                "SELECT EXISTS ("
                "SELECT 1 FROM pg_catalog.pg_inherits AS inh "
                "JOIN pg_catalog.pg_class AS p ON p.oid = inh.inhparent "
                "JOIN pg_catalog.pg_namespace AS pn ON pn.oid = p.relnamespace "
                "JOIN pg_catalog.pg_class AS c ON c.oid = inh.inhrelid "
                "JOIN pg_catalog.pg_namespace AS cn ON cn.oid = c.relnamespace "
                "WHERE pn.nspname = :schema AND cn.nspname = :schema "
                "AND p.relname = :parent AND c.relname = :child)"
            ),
            {"schema": schema, "parent": parent, "child": child},
        )
    ).scalar_one()


async def _candidate(connection, name: str):
    from app.services import partition_manager

    candidates = await partition_manager._list_prunable_partitions(
        connection, "notifications", "created_at"
    )
    return next(
        candidate for candidate in candidates if candidate.partition_name == name
    )


class _RecordingLogger:
    def __init__(self, wrapped: Any) -> None:
        self._wrapped = wrapped
        self.warnings: list[str] = []

    def warning(self, message: str, *args: object, **kwargs: object) -> None:
        self.warnings.append(message % args if args else message)
        self._wrapped.warning(message, *args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._wrapped, name)


@contextmanager
def _capture_prune_errors(
    engine: Any, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[list[str], list[tuple[str, str | None, str]]]]:
    from app.services import partition_manager

    recorder = _RecordingLogger(partition_manager.logger)
    monkeypatch.setattr(partition_manager, "logger", recorder)
    db_errors: list[tuple[str, str | None, str]] = []

    def _on_error(context: Any) -> None:
        orig = context.original_exception
        sa_exc = context.sqlalchemy_exception
        db_errors.append(
            (
                type(sa_exc).__name__ if sa_exc is not None else type(orig).__name__,
                getattr(orig, "sqlstate", None),
                type(orig).__name__ if orig is not None else "",
            )
        )

    sync_engine = engine.sync_engine
    event.listen(sync_engine, "handle_error", _on_error)
    try:
        yield recorder.warnings, db_errors
    finally:
        event.remove(sync_engine, "handle_error", _on_error)


def _assert_no_unexpected_prune_errors(
    warnings: list[str],
    db_errors: list[tuple[str, str | None, str]],
    *,
    allow_missing_table: bool = False,
) -> None:
    assert not any("UndefinedColumnError" in message for message in warnings)
    assert not any(
        sqlstate == "42703" or "UndefinedColumnError" in orig_name
        for _sa_name, sqlstate, orig_name in db_errors
    )
    if allow_missing_table:
        assert all(
            sqlstate == "42P01" or "UndefinedTableError" in orig_name
            for _sa_name, sqlstate, orig_name in db_errors
        )
        return
    assert not any("ProgrammingError" in message for message in warnings)
    assert not any(
        sa_name == "ProgrammingError" for sa_name, _sqlstate, _orig_name in db_errors
    )


async def _prune(connection, candidate) -> bool:
    import rust_ext

    from app.services import partition_manager

    return await partition_manager._prune_expired_partition(
        connection, "notifications", "created_at", 365, rust_ext, candidate
    )


async def test_worker_prunes_only_exact_expired_monthly_partitions(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    import rust_ext

    from app.core.config import settings
    from app.services import partition_manager

    # Prove this Python process loaded a Rust extension with both name formats.
    assert rust_ext.is_partition_expired("notifications_2001_01", "notifications", 365)
    assert rust_ext.is_partition_expired("notifications_y2001m02", "notifications", 365)

    schema, shadow, engine = (
        owned_postgres.schema,
        owned_postgres.shadow,
        owned_postgres.engine,
    )
    month_end = datetime.now(UTC).replace(
        day=1, hour=0, minute=0, second=0, microsecond=0
    )
    month_start = (month_end - timedelta(days=1)).replace(day=1)
    recent_name = f"notifications_y{month_start.year:04}m{month_start.month:02}"
    async with engine.begin() as connection:
        await _create_month(
            connection, "notifications_2001_01", "2001-01-01", "2001-02-01"
        )
        await _create_month(
            connection, "notifications_y2001m02", "2001-02-01", "2001-03-01"
        )
        # An old-looking name cannot authorize deletion of this future range.
        await _create_month(
            connection, "notifications_2001_03", "2099-03-01", "2099-04-01"
        )
        await _create_month(
            connection, "notifications_2001_1", "2001-04-01", "2001-05-01"
        )
        await _create_month(
            connection, "notifications_y2099m05", "2099-05-01", "2099-06-01"
        )
        await _create_month(
            connection, recent_name, month_start.isoformat(), month_end.isoformat()
        )
        await _create_month(
            connection,
            "notification_deliveries_2001_07",
            "2001-07-01",
            "2001-08-01",
            parent="notification_deliveries",
        )
        await _create_month(
            connection,
            "data_access_logs_y2001m08",
            "2001-08-01",
            "2001-09-01",
            parent="data_access_logs",
        )
        await _create_month(
            connection,
            "notifications_2001_05",
            "2001-05-01",
            "2001-06-01",
            parent="other_parent",
        )
        await _create_month(
            connection, f'"{shadow}".notifications_2001_06', "2001-06-01", "2001-07-01"
        )
        await _create_month(
            connection,
            f'"{shadow}".notifications_2001_01',
            "2001-01-01",
            "2001-02-01",
            parent=f'"{shadow}".notifications',
        )
        await connection.execute(
            text(
                "CREATE TABLE notifications_default PARTITION OF notifications DEFAULT"
            )
        )
        await connection.execute(
            text("INSERT INTO notifications VALUES ('2099-03-15', 'retain-future')")
        )
        await connection.execute(
            text(
                "INSERT INTO notifications VALUES "
                "('2001-01-15', 'expire-legacy'), "
                "('2001-02-15', 'expire-current')"
            )
        )
        await connection.execute(
            text("INSERT INTO notifications VALUES (:created_at, 'retain-recent')"),
            {"created_at": month_start + timedelta(days=1)},
        )
        await connection.execute(
            text(
                "INSERT INTO notification_deliveries (attempted_at, marker) "
                "VALUES ('2001-07-15', 'expire-delivery')"
            )
        )
        await connection.execute(
            text("INSERT INTO data_access_logs VALUES ('2001-08-15', 'expire-access')")
        )
        expired_count = await connection.execute(
            text("SELECT count(*) FROM notifications WHERE marker LIKE 'expire-%'")
        )
        assert expired_count.scalar_one() == 2

    monkeypatch.setattr(partition_manager, "engine", engine)
    monkeypatch.setattr(
        partition_manager,
        "PARTITIONED_TABLES",
        [
            ("notifications", "created_at"),
            ("notification_deliveries", "attempted_at"),
            ("data_access_logs", "created_at"),
        ],
    )
    monkeypatch.setattr(settings, "partition_warmup_months", -1)
    monkeypatch.setattr(settings, "partition_retention_days", 365)
    await partition_manager.ensure_partitions_exist()

    async with engine.connect() as connection:
        assert not await _exists(connection, schema, "notifications_2001_01")
        assert not await _exists(connection, schema, "notifications_y2001m02")
        assert not await _exists(connection, schema, "notification_deliveries_2001_07")
        assert not await _exists(connection, schema, "data_access_logs_y2001m08")
        for name in (
            "notifications_2001_03",
            "notifications_2001_1",
            "notifications_y2099m05",
            "notifications_2001_05",
            "notifications_default",
            recent_name,
        ):
            assert await _exists(connection, schema, name)
        for name in ("notifications_2001_01", "notifications_2001_06"):
            assert await _exists(connection, shadow, name)
        assert (
            await connection.execute(
                text("SELECT marker FROM notifications WHERE marker = 'retain-future'")
            )
        ).scalar_one() == "retain-future"
        expired_count = await connection.execute(
            text("SELECT count(*) FROM notifications WHERE marker LIKE 'expire-%'")
        )
        assert expired_count.scalar_one() == 0
        assert (
            await connection.execute(
                text("SELECT marker FROM notifications WHERE marker = 'retain-recent'")
            )
        ).scalar_one() == "retain-recent"
        for query in (
            "SELECT count(*) FROM notification_deliveries",
            "SELECT count(*) FROM data_access_logs",
        ):
            assert (await connection.execute(text(query))).scalar_one() == 0


async def test_schema_function_shadow_cannot_forge_expired_partition_bounds(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = owned_postgres.engine
    name = "notifications_2001_01"
    async with engine.begin() as connection:
        await _create_month(connection, name, "2099-01-01", "2099-02-01")
        await connection.execute(
            text(
                "CREATE FUNCTION pg_get_expr(pg_catalog.pg_node_tree, pg_catalog.oid) "
                "RETURNS text LANGUAGE sql IMMUTABLE AS $$ "
                "SELECT 'FOR VALUES FROM (''2001-01-01 00:00:00+00'') "
                "TO (''2001-02-01 00:00:00+00'')'::text $$"
            )
        )
        row = (
            await connection.execute(
                text(
                    "SELECT pg_get_expr(c.relpartbound, c.oid), "
                    "pg_catalog.pg_get_expr(c.relpartbound, c.oid) "
                    "FROM pg_catalog.pg_class c WHERE c.oid = to_regclass(:name)"
                ),
                {"name": name},
            )
        ).one()
        assert "2001-01-01" in row[0] and "2099-01-01" in row[1]

    async with engine.connect() as connection:
        candidate = await _candidate(connection, name)
        await connection.commit()
        with _capture_prune_errors(engine, monkeypatch) as (warnings, db_errors):
            assert not await _prune(connection, candidate)
        _assert_no_unexpected_prune_errors(warnings, db_errors)
        await connection.commit()
        assert await _exists(connection, owned_postgres.schema, name)


async def test_prune_preserves_caller_timeout_and_rollback(
    owned_postgres: SimpleNamespace,
) -> None:
    engine = owned_postgres.engine
    name = "notifications_2001_01"
    async with engine.begin() as connection:
        await _create_month(connection, name, "2001-01-01", "2001-02-01")
    async with engine.connect() as worker:
        await worker.execute(text("SET LOCAL statement_timeout = '1000ms'"))
        candidate = await _candidate(worker, name)
        assert await _prune(worker, candidate)
        assert not await _exists(worker, owned_postgres.schema, name)
        timeout = await worker.execute(
            text(
                "SELECT setting FROM pg_catalog.pg_settings WHERE name = 'statement_timeout'"
            )
        )
        assert timeout.scalar_one() == "1000"
        await worker.rollback()
    async with engine.connect() as connection:
        assert await _exists(connection, owned_postgres.schema, name)


async def test_busy_parent_fails_closed_without_changing_caller_timeout(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = owned_postgres.engine
    name = "notifications_2001_01"
    async with engine.begin() as connection:
        await _create_month(connection, name, "2001-01-01", "2001-02-01")
    async with engine.connect() as worker:
        candidate = await _candidate(worker, name)
        await worker.commit()
        await worker.execute(text("SET LOCAL statement_timeout = '1000ms'"))
        async with engine.connect() as blocker:
            await blocker.execute(
                text("LOCK TABLE ONLY notifications IN ACCESS EXCLUSIVE MODE")
            )
            with _capture_prune_errors(engine, monkeypatch) as (warnings, db_errors):
                assert not await asyncio.wait_for(_prune(worker, candidate), timeout=3)
            _assert_no_unexpected_prune_errors(warnings, db_errors)
            timeout = await worker.execute(
                text(
                    "SELECT setting FROM pg_catalog.pg_settings "
                    "WHERE name = 'statement_timeout'"
                )
            )
            assert timeout.scalar_one() == "1000"
            await blocker.rollback()
        await worker.commit()
        assert await _exists(worker, owned_postgres.schema, name)


async def test_busy_child_discovery_is_bounded_and_preserves_caller_transaction(
    owned_postgres: SimpleNamespace,
) -> None:
    from app.services import partition_manager

    engine = owned_postgres.engine
    name = "notifications_2001_01"
    async with engine.begin() as connection:
        await _create_month(connection, name, "2001-01-01", "2001-02-01")
    async with engine.connect() as blocker:
        await blocker.execute(text(f"LOCK TABLE ONLY {name} IN ACCESS EXCLUSIVE MODE"))
        async with engine.connect() as canary:
            await canary.execute(text("SET LOCAL statement_timeout = '250ms'"))
            with pytest.raises(SQLAlchemyError) as caught:
                await canary.execute(
                    text(
                        "SELECT pg_catalog.pg_get_expr(c.relpartbound, c.oid) "
                        "FROM pg_catalog.pg_class AS c "
                        "WHERE c.oid = pg_catalog.to_regclass(:name)"
                    ),
                    {"name": name},
                )
            assert getattr(caught.value.orig, "sqlstate", None) == "57014"
            await canary.rollback()

        async with engine.connect() as worker:
            await worker.execute(text("SET LOCAL statement_timeout = '500ms'"))
            with pytest.raises(SQLAlchemyError):
                await asyncio.wait_for(
                    partition_manager._list_prunable_partitions(
                        worker, "notifications", "created_at"
                    ),
                    timeout=3,
                )
            timeout = await worker.execute(
                text(
                    "SELECT setting FROM pg_catalog.pg_settings "
                    "WHERE name = 'statement_timeout'"
                )
            )
            assert timeout.scalar_one() == "500"
            assert (await worker.execute(text("SELECT 1"))).scalar_one() == 1
            await worker.rollback()
        await blocker.rollback()


@pytest.mark.parametrize(
    "isolation", ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"]
)
async def test_preexisting_snapshot_cannot_prune_reattached_future_partition(
    owned_postgres: SimpleNamespace, isolation: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = owned_postgres.engine
    name = "notifications_2001_01"
    async with engine.begin() as connection:
        await _create_month(connection, name, "2001-01-01", "2001-02-01")
    async with engine.connect() as connection:
        worker = await connection.execution_options(isolation_level=isolation)
        # Keep this transaction open: stronger isolation retains this snapshot.
        candidate = await _candidate(worker, name)
        async with engine.begin() as concurrent:
            await concurrent.execute(
                text(f"ALTER TABLE notifications DETACH PARTITION {name}")
            )
            await concurrent.execute(
                text(
                    f"ALTER TABLE notifications ATTACH PARTITION {name} "
                    "FOR VALUES FROM ('2099-01-01') TO ('2099-02-01')"
                )
            )
            await concurrent.execute(
                text("INSERT INTO notifications VALUES ('2099-01-15', 'retained')")
            )
        with _capture_prune_errors(engine, monkeypatch) as (warnings, db_errors):
            assert not await _prune(worker, candidate)
        _assert_no_unexpected_prune_errors(warnings, db_errors)
        await worker.commit()
    async with engine.connect() as connection:
        assert await _exists(connection, owned_postgres.schema, name)
        assert (
            await connection.execute(
                text("SELECT marker FROM notifications WHERE marker = 'retained'")
            )
        ).scalar_one() == "retained"


@pytest.mark.parametrize(
    "mutation", ["rename", "detach", "replacement", "bounds", "parent"]
)
async def test_stale_catalog_candidate_cannot_remove_changed_partition(
    owned_postgres: SimpleNamespace, mutation: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = owned_postgres.engine
    name = "notifications_2001_01"
    async with engine.begin() as connection:
        await _create_month(connection, name, "2001-01-01", "2001-02-01")
    async with engine.connect() as worker:
        candidate = await _candidate(worker, name)
        await worker.commit()
        async with engine.begin() as concurrent:
            if mutation == "rename":
                await concurrent.execute(
                    text(f"ALTER TABLE {name} RENAME TO notifications_renamed")
                )
            else:
                await concurrent.execute(
                    text(f"ALTER TABLE notifications DETACH PARTITION {name}")
                )
                if mutation == "replacement":
                    await concurrent.execute(
                        text(f"ALTER TABLE {name} RENAME TO notifications_detached")
                    )
                    await _create_month(concurrent, name, "2001-01-01", "2001-02-01")
                elif mutation == "bounds":
                    await concurrent.execute(
                        text(
                            f"ALTER TABLE notifications ATTACH PARTITION {name} FOR VALUES FROM ('2099-01-01') TO ('2099-02-01')"
                        )
                    )
                elif mutation == "parent":
                    await concurrent.execute(
                        text(
                            f"ALTER TABLE other_parent ATTACH PARTITION {name} FOR VALUES FROM ('2001-01-01') TO ('2001-02-01')"
                        )
                    )
        with _capture_prune_errors(engine, monkeypatch) as (warnings, db_errors):
            assert not await _prune(worker, candidate)
        _assert_no_unexpected_prune_errors(
            warnings,
            db_errors,
            allow_missing_table=(mutation == "rename"),
        )
        await worker.commit()
        expected = "notifications_renamed" if mutation == "rename" else name
        assert await _exists(worker, owned_postgres.schema, expected)
        if mutation == "replacement":
            assert await _exists(
                worker, owned_postgres.schema, "notifications_detached"
            )


@pytest.fixture
async def owned_fk_postgres(
    request: pytest.FixtureRequest,
) -> AsyncIterator[SimpleNamespace]:
    server = request.getfixturevalue("owned_baseline_server")
    url = server.url.set(drivername="postgresql+asyncpg", query={})
    schema = f"fk_prune_{uuid.uuid4().hex}"
    engine = create_async_engine(
        url,
        pool_size=3,
        max_overflow=0,
        pool_timeout=3,
        connect_args={"server_settings": {"search_path": f"{schema},pg_catalog"}},
    )
    try:
        async with engine.begin() as connection:
            await connection.execute(text(f'CREATE SCHEMA "{schema}"'))
            await connection.execute(
                text(
                    "CREATE TABLE notifications ("
                    "id uuid NOT NULL, "
                    "created_at timestamptz NOT NULL, "
                    "marker text, "
                    "CONSTRAINT notifications_pkey PRIMARY KEY (id, created_at)"
                    ") PARTITION BY RANGE (created_at)"
                )
            )
            await connection.execute(
                text(
                    "CREATE TABLE notification_deliveries ("
                    "id uuid NOT NULL, "
                    "notification_id uuid NOT NULL, "
                    "notification_created_at timestamptz NOT NULL, "
                    "attempted_at timestamptz NOT NULL, "
                    "marker text, "
                    "CONSTRAINT notification_deliveries_pkey "
                    "PRIMARY KEY (id, attempted_at), "
                    "CONSTRAINT fk_notification_deliveries_notification "
                    "FOREIGN KEY (notification_id, notification_created_at) "
                    "REFERENCES notifications(id, created_at) ON DELETE CASCADE"
                    ") PARTITION BY RANGE (attempted_at)"
                )
            )
        yield SimpleNamespace(engine=engine, schema=schema)
    finally:
        await engine.dispose()


def _recent_prune_window() -> tuple[datetime, datetime, datetime, int]:
    """Return expired month start, later month start, later month end, and retention."""
    now = datetime.now(UTC)
    later_end = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    later_start = (later_end - timedelta(days=1)).replace(day=1)
    expired_start = (later_start - timedelta(days=1)).replace(day=1)
    retention_days = (now - later_start).days - 14
    return expired_start, later_start, later_end, retention_days


async def test_ensure_partitions_prunes_expired_notifications_with_cross_month_deliveries(
    owned_fk_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.config import settings
    from app.services import partition_manager

    schema, engine = owned_fk_postgres.schema, owned_fk_postgres.engine
    expired_start, later_start, later_end, retention_days = _recent_prune_window()
    expired_notifications = (
        f"notifications_y{expired_start.year:04}m{expired_start.month:02}"
    )
    expired_deliveries = (
        f"notification_deliveries_y{expired_start.year:04}m{expired_start.month:02}"
    )
    later_deliveries = (
        f"notification_deliveries_y{later_start.year:04}m{later_start.month:02}"
    )
    notification_id = uuid.uuid4()
    notification_created_at = expired_start + timedelta(days=1)
    same_month_delivery_id = uuid.uuid4()
    cross_month_delivery_id = uuid.uuid4()

    async with engine.begin() as connection:
        await _create_month(
            connection,
            expired_notifications,
            expired_start.isoformat(),
            later_start.isoformat(),
        )
        await _create_month(
            connection,
            expired_deliveries,
            expired_start.isoformat(),
            later_start.isoformat(),
            parent="notification_deliveries",
        )
        await _create_month(
            connection,
            later_deliveries,
            later_start.isoformat(),
            later_end.isoformat(),
            parent="notification_deliveries",
        )
        await connection.execute(
            text(
                "INSERT INTO notifications (id, created_at, marker) "
                "VALUES (:id, :created_at, 'expired-parent')"
            ),
            {"id": notification_id, "created_at": notification_created_at},
        )
        await connection.execute(
            text(
                "INSERT INTO notification_deliveries "
                "(id, notification_id, notification_created_at, attempted_at, marker) "
                "VALUES "
                "(:same_id, :notification_id, :notification_created_at, "
                ":same_attempted_at, 'same-month'), "
                "(:cross_id, :notification_id, :notification_created_at, "
                ":cross_attempted_at, 'cross-month')"
            ),
            {
                "same_id": same_month_delivery_id,
                "cross_id": cross_month_delivery_id,
                "notification_id": notification_id,
                "notification_created_at": notification_created_at,
                "same_attempted_at": expired_start + timedelta(days=2),
                "cross_attempted_at": later_start + timedelta(days=1),
            },
        )
        linked_count = (
            await connection.execute(
                text(
                    "SELECT count(*) FROM notification_deliveries "
                    "WHERE notification_id = :notification_id"
                ),
                {"notification_id": notification_id},
            )
        ).scalar_one()
        assert linked_count == 2

    monkeypatch.setattr(partition_manager, "engine", engine)
    monkeypatch.setattr(
        partition_manager,
        "PARTITIONED_TABLES",
        [
            table
            for table in partition_manager.PARTITIONED_TABLES
            if table[0] in {"notification_deliveries", "notifications"}
        ],
    )
    monkeypatch.setattr(settings, "partition_warmup_months", -1)
    monkeypatch.setattr(settings, "partition_retention_days", retention_days)
    executed_sql: list[str] = []

    def _capture_sql(
        _conn, _cursor, statement: str, _parameters, _context, _executemany
    ) -> None:
        executed_sql.append(" ".join(statement.split()).lower())

    event.listen(engine.sync_engine, "before_cursor_execute", _capture_sql)
    try:
        assert await partition_manager.ensure_partitions_exist(strict=True) is True
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", _capture_sql)

    delete_index = next(
        index
        for index, stmt in enumerate(executed_sql)
        if stmt.startswith("delete from ") and "notification_deliveries" in stmt
    )
    detach_index = next(
        index
        for index, stmt in enumerate(executed_sql)
        if stmt.startswith("alter table ")
        and "detach partition" in stmt
        and expired_notifications in stmt
    )
    drop_index = next(
        index
        for index, stmt in enumerate(executed_sql)
        if stmt.startswith("drop table ") and expired_notifications in stmt
    )
    assert delete_index < detach_index < drop_index

    async with engine.connect() as connection:
        assert not await _exists(connection, schema, expired_notifications)
        assert not await _exists(connection, schema, expired_deliveries)
        assert await _exists(connection, schema, later_deliveries)
        parent_count = (
            await connection.execute(
                text("SELECT count(*) FROM notifications WHERE id = :notification_id"),
                {"notification_id": notification_id},
            )
        ).scalar_one()
        assert parent_count == 0
        cross_month_count = (
            await connection.execute(
                text(
                    "SELECT count(*) FROM notification_deliveries "
                    "WHERE id = :delivery_id"
                ),
                {"delivery_id": cross_month_delivery_id},
            )
        ).scalar_one()
        assert cross_month_count == 0
        linked_count = (
            await connection.execute(
                text(
                    "SELECT count(*) FROM notification_deliveries "
                    "WHERE notification_id = :notification_id"
                ),
                {"notification_id": notification_id},
            )
        ).scalar_one()
        assert linked_count == 0


async def test_ensure_partitions_strict_raises_on_a_timed_out_delete_and_defers_on_a_busy_lock(
    owned_fk_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.config import settings
    from app.services import partition_manager

    schema, engine = owned_fk_postgres.schema, owned_fk_postgres.engine
    expired_start, later_start, later_end, retention_days = _recent_prune_window()
    expired_notifications = (
        f"notifications_y{expired_start.year:04}m{expired_start.month:02}"
    )
    later_deliveries = (
        f"notification_deliveries_y{later_start.year:04}m{later_start.month:02}"
    )
    notification_id = uuid.uuid4()
    notification_created_at = expired_start + timedelta(days=1)
    delivery_id = uuid.uuid4()

    async with engine.begin() as connection:
        await _create_month(
            connection,
            expired_notifications,
            expired_start.isoformat(),
            later_start.isoformat(),
        )
        await _create_month(
            connection,
            later_deliveries,
            later_start.isoformat(),
            later_end.isoformat(),
            parent="notification_deliveries",
        )
        await connection.execute(
            text(
                "INSERT INTO notifications (id, created_at, marker) "
                "VALUES (:id, :created_at, 'blocked-parent')"
            ),
            {"id": notification_id, "created_at": notification_created_at},
        )
        await connection.execute(
            text(
                "INSERT INTO notification_deliveries "
                "(id, notification_id, notification_created_at, attempted_at, marker) "
                "VALUES (:id, :notification_id, :notification_created_at, "
                ":attempted_at, 'retained-child')"
            ),
            {
                "id": delivery_id,
                "notification_id": notification_id,
                "notification_created_at": notification_created_at,
                "attempted_at": later_start + timedelta(days=1),
            },
        )

    monkeypatch.setattr(partition_manager, "engine", engine)
    monkeypatch.setattr(
        partition_manager,
        "PARTITIONED_TABLES",
        [
            table
            for table in partition_manager.PARTITIONED_TABLES
            if table[0] in {"notification_deliveries", "notifications"}
        ],
    )
    monkeypatch.setattr(settings, "partition_warmup_months", -1)
    monkeypatch.setattr(settings, "partition_retention_days", retention_days)

    # A delete that runs into the statement bound is a failure, not a busy lock.
    async with engine.begin() as connection:
        await connection.execute(
            text(
                "CREATE FUNCTION slow_delete() RETURNS trigger LANGUAGE plpgsql AS "
                "$$ BEGIN PERFORM pg_catalog.pg_sleep(8); RETURN OLD; END $$"
            )
        )
        await connection.execute(
            text(
                f"CREATE TRIGGER slow_delete BEFORE DELETE ON {later_deliveries} "
                "FOR EACH ROW EXECUTE FUNCTION slow_delete()"
            )
        )
    with pytest.raises(partition_manager.PartitionMaintenanceError, match="prune"):
        await asyncio.wait_for(
            partition_manager.ensure_partitions_exist(strict=True),
            timeout=10,
        )
    async with engine.begin() as connection:
        await connection.execute(text("DROP FUNCTION slow_delete() CASCADE"))

    # A busy partition, of the deliveries or its own, defers the prune.
    for busy_table, lock_mode in (
        (later_deliveries, "SHARE"),
        (expired_notifications, "ACCESS SHARE"),
    ):
        async with engine.connect() as blocker:
            await blocker.execute(
                text(f"LOCK TABLE ONLY {busy_table} IN {lock_mode} MODE")
            )
            assert (
                await asyncio.wait_for(
                    partition_manager.ensure_partitions_exist(strict=True),
                    timeout=10,
                )
                is True
            )
            await blocker.rollback()

    async with engine.connect() as connection:
        assert await _exists(connection, schema, expired_notifications)
        assert await _exists(connection, schema, later_deliveries)
        parent_count = (
            await connection.execute(
                text("SELECT count(*) FROM notifications WHERE id = :notification_id"),
                {"notification_id": notification_id},
            )
        ).scalar_one()
        assert parent_count == 1
        child_count = (
            await connection.execute(
                text(
                    "SELECT count(*) FROM notification_deliveries "
                    "WHERE id = :delivery_id"
                ),
                {"delivery_id": delivery_id},
            )
        ).scalar_one()
        assert child_count == 1


async def test_ensure_partitions_strict_raises_when_non_lock_fk_error_blocks_detach(
    owned_fk_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.config import settings
    from app.services import partition_manager

    schema, engine = owned_fk_postgres.schema, owned_fk_postgres.engine
    expired_start, later_start, _later_end, retention_days = _recent_prune_window()
    expired_notifications = (
        f"notifications_y{expired_start.year:04}m{expired_start.month:02}"
    )
    notification_id = uuid.uuid4()
    notification_created_at = expired_start + timedelta(days=1)
    pin_id = uuid.uuid4()

    async with engine.begin() as connection:
        await _create_month(
            connection,
            expired_notifications,
            expired_start.isoformat(),
            later_start.isoformat(),
        )
        await connection.execute(
            text(
                "CREATE TABLE notification_audit_pins ("
                "id uuid PRIMARY KEY, "
                "notification_id uuid NOT NULL, "
                "notification_created_at timestamptz NOT NULL, "
                "CONSTRAINT fk_notification_audit_pins_notification "
                "FOREIGN KEY (notification_id, notification_created_at) "
                "REFERENCES notifications(id, created_at) ON DELETE RESTRICT"
                ")"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO notifications (id, created_at, marker) "
                "VALUES (:id, :created_at, 'pinned-parent')"
            ),
            {"id": notification_id, "created_at": notification_created_at},
        )
        await connection.execute(
            text(
                "INSERT INTO notification_audit_pins "
                "(id, notification_id, notification_created_at) "
                "VALUES (:pin_id, :notification_id, :notification_created_at)"
            ),
            {
                "pin_id": pin_id,
                "notification_id": notification_id,
                "notification_created_at": notification_created_at,
            },
        )

    monkeypatch.setattr(partition_manager, "engine", engine)
    monkeypatch.setattr(
        partition_manager,
        "PARTITIONED_TABLES",
        [
            table
            for table in partition_manager.PARTITIONED_TABLES
            if table[0] in {"notification_deliveries", "notifications"}
        ],
    )
    monkeypatch.setattr(settings, "partition_warmup_months", -1)
    monkeypatch.setattr(settings, "partition_retention_days", retention_days)

    with pytest.raises(partition_manager.PartitionMaintenanceError):
        await asyncio.wait_for(
            partition_manager.ensure_partitions_exist(strict=True),
            timeout=10,
        )

    async with engine.connect() as connection:
        assert await _exists(connection, schema, expired_notifications)
        parent_count = (
            await connection.execute(
                text("SELECT count(*) FROM notifications WHERE id = :notification_id"),
                {"notification_id": notification_id},
            )
        ).scalar_one()
        assert parent_count == 1
        pin_count = (
            await connection.execute(
                text("SELECT count(*) FROM notification_audit_pins WHERE id = :pin_id"),
                {"pin_id": pin_id},
            )
        ).scalar_one()
        assert pin_count == 1


async def test_ensure_partitions_strict_defers_notifications_when_users_access_share_blocks_prune(
    owned_fk_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    import rust_ext

    from app.core.config import settings
    from app.services import partition_manager

    schema, engine = owned_fk_postgres.schema, owned_fk_postgres.engine
    expired_start, later_start, later_end, retention_days = _recent_prune_window()
    expired_notifications = (
        f"notifications_y{expired_start.year:04}m{expired_start.month:02}"
    )
    later_deliveries = (
        f"notification_deliveries_y{later_start.year:04}m{later_start.month:02}"
    )
    user_id = uuid.uuid4()
    notification_id = uuid.uuid4()
    notification_created_at = expired_start + timedelta(days=1)
    delivery_id = uuid.uuid4()

    async with engine.begin() as connection:
        await connection.execute(text("CREATE TABLE users (id uuid PRIMARY KEY)"))
        await connection.execute(
            text(
                "ALTER TABLE notifications "
                "ADD COLUMN user_id uuid, "
                "ADD CONSTRAINT fk_notifications_user "
                "FOREIGN KEY (user_id) REFERENCES users(id)"
            )
        )
        await _create_month(
            connection,
            expired_notifications,
            expired_start.isoformat(),
            later_start.isoformat(),
        )
        await _create_month(
            connection,
            later_deliveries,
            later_start.isoformat(),
            later_end.isoformat(),
            parent="notification_deliveries",
        )
        await connection.execute(
            text("INSERT INTO users (id) VALUES (:user_id)"),
            {"user_id": user_id},
        )
        await connection.execute(
            text(
                "INSERT INTO notifications (id, created_at, user_id, marker) "
                "VALUES (:id, :created_at, :user_id, 'fk-blocked-parent')"
            ),
            {
                "id": notification_id,
                "created_at": notification_created_at,
                "user_id": user_id,
            },
        )
        await connection.execute(
            text(
                "INSERT INTO notification_deliveries "
                "(id, notification_id, notification_created_at, attempted_at, marker) "
                "VALUES (:id, :notification_id, :notification_created_at, "
                ":attempted_at, 'fk-retained-child')"
            ),
            {
                "id": delivery_id,
                "notification_id": notification_id,
                "notification_created_at": notification_created_at,
                "attempted_at": later_start + timedelta(days=1),
            },
        )

    monkeypatch.setattr(partition_manager, "engine", engine)
    monkeypatch.setattr(
        partition_manager,
        "PARTITIONED_TABLES",
        [
            table
            for table in partition_manager.PARTITIONED_TABLES
            if table[0] in {"notification_deliveries", "notifications"}
        ],
    )
    monkeypatch.setattr(settings, "partition_warmup_months", -1)
    monkeypatch.setattr(settings, "partition_retention_days", retention_days)

    async with engine.connect() as blocker:
        await blocker.execute(text("LOCK TABLE users IN ACCESS SHARE MODE"))
        with captured_log_events(partition_manager) as events:
            assert (
                await asyncio.wait_for(
                    partition_manager.ensure_partitions_exist(strict=True),
                    timeout=10,
                )
                is True
            )
        warnings = [event for event in events if event["log_level"] == "warning"]
        assert len(warnings) == 1
        assert warnings[0]["event"] == "Deferring prune of busy partition %s (%s)"
        assert warnings[0]["positional_args"][0] == expired_notifications

        async with engine.connect() as worker:
            await worker.execute(text("SET LOCAL statement_timeout = '1000ms'"))
            await worker.execute(text("SET LOCAL lock_timeout = '1000ms'"))
            candidate = await _candidate(worker, expired_notifications)
            assert (
                await asyncio.wait_for(
                    partition_manager._prune_expired_partition(
                        worker,
                        "notifications",
                        "created_at",
                        retention_days,
                        rust_ext,
                        candidate,
                    ),
                    timeout=10,
                )
                is False
            )
            timeouts = (
                await worker.execute(
                    text(
                        "SELECT name, setting FROM pg_catalog.pg_settings "
                        "WHERE name IN ('statement_timeout', 'lock_timeout')"
                    )
                )
            ).all()
            assert dict(timeouts) == {
                "statement_timeout": "1000",
                "lock_timeout": "1000",
            }
            await worker.rollback()

        await blocker.rollback()

    async with engine.connect() as connection:
        assert await _exists(connection, schema, expired_notifications)
        assert await _is_attached(
            connection, schema, "notifications", expired_notifications
        )
        assert await _exists(connection, schema, later_deliveries)
        assert (
            await connection.execute(
                text("SELECT count(*) FROM notifications WHERE id = :notification_id"),
                {"notification_id": notification_id},
            )
        ).scalar_one() == 1
        assert (
            await connection.execute(
                text(
                    "SELECT count(*) FROM notification_deliveries "
                    "WHERE id = :delivery_id"
                ),
                {"delivery_id": delivery_id},
            )
        ).scalar_one() == 1

    assert (
        await asyncio.wait_for(
            partition_manager.ensure_partitions_exist(strict=True),
            timeout=10,
        )
        is True
    )

    async with engine.connect() as connection:
        assert not await _exists(connection, schema, expired_notifications)
        assert await _exists(connection, schema, later_deliveries)
        assert (
            await connection.execute(
                text("SELECT count(*) FROM notifications WHERE id = :notification_id"),
                {"notification_id": notification_id},
            )
        ).scalar_one() == 0
        assert (
            await connection.execute(
                text(
                    "SELECT count(*) FROM notification_deliveries "
                    "WHERE id = :delivery_id"
                ),
                {"delivery_id": delivery_id},
            )
        ).scalar_one() == 0


async def test_ensure_partitions_prunes_data_access_logs_without_detach_while_users_locked(
    owned_fk_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.config import settings
    from app.services import partition_manager

    schema, engine = owned_fk_postgres.schema, owned_fk_postgres.engine
    expired_start, later_start, _later_end, retention_days = _recent_prune_window()
    expired_logs = f"data_access_logs_y{expired_start.year:04}m{expired_start.month:02}"
    user_id = uuid.uuid4()
    log_id = uuid.uuid4()

    async with engine.begin() as connection:
        await connection.execute(text("CREATE TABLE users (id uuid PRIMARY KEY)"))
        await connection.execute(
            text(
                "CREATE TABLE data_access_logs ("
                "id uuid NOT NULL, "
                "user_id uuid REFERENCES users(id), "
                "created_at timestamptz NOT NULL, "
                "marker text, "
                "CONSTRAINT data_access_logs_pkey PRIMARY KEY (id, created_at)"
                ") PARTITION BY RANGE (created_at)"
            )
        )
        await _create_month(
            connection,
            expired_logs,
            expired_start.isoformat(),
            later_start.isoformat(),
            parent="data_access_logs",
        )
        await connection.execute(
            text("INSERT INTO users (id) VALUES (:user_id)"),
            {"user_id": user_id},
        )
        await connection.execute(
            text(
                "INSERT INTO data_access_logs (id, user_id, created_at, marker) "
                "VALUES (:id, :user_id, :created_at, 'fk-direct-drop-log')"
            ),
            {
                "id": log_id,
                "user_id": user_id,
                "created_at": expired_start + timedelta(days=1),
            },
        )

    monkeypatch.setattr(partition_manager, "engine", engine)
    monkeypatch.setattr(
        partition_manager,
        "PARTITIONED_TABLES",
        [("data_access_logs", "created_at")],
    )
    monkeypatch.setattr(settings, "partition_warmup_months", -1)
    monkeypatch.setattr(settings, "partition_retention_days", retention_days)

    executed_sql: list[str] = []

    def _capture_sql(
        _conn, _cursor, statement: str, _parameters, _context, _executemany
    ) -> None:
        executed_sql.append(" ".join(statement.split()).lower())

    async with engine.connect() as blocker:
        await blocker.execute(text("LOCK TABLE users IN ACCESS SHARE MODE"))
        event.listen(engine.sync_engine, "before_cursor_execute", _capture_sql)
        try:
            with captured_log_events(partition_manager) as events:
                assert (
                    await asyncio.wait_for(
                        partition_manager.ensure_partitions_exist(strict=True),
                        timeout=10,
                    )
                    is True
                )
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", _capture_sql)
        await blocker.rollback()

    assert [event for event in events if event["log_level"] == "warning"] == []
    assert not any(
        "detach partition" in stmt and expired_logs in stmt for stmt in executed_sql
    )
    async with engine.connect() as connection:
        assert not await _exists(connection, schema, expired_logs)
        assert (
            await connection.execute(
                text("SELECT count(*) FROM data_access_logs WHERE id = :log_id"),
                {"log_id": log_id},
            )
        ).scalar_one() == 0
