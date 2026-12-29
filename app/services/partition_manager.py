import asyncio
import re
import sys
from collections.abc import AsyncIterator, Callable, Coroutine
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import DateTime, bindparam, column, delete, text
from sqlalchemy import table as sql_table
from sqlalchemy.exc import OperationalError as SAOperationalError
from sqlalchemy.exc import ProgrammingError as SAProgrammingError
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.sql.elements import quoted_name

from app.core.database import engine
from app.core.logging import get_logger
from app.services.runtime_grants import (
    RuntimeGrantsError,
    lock_runtime_grants,
    narrow_runtime_grants,
)

logger = get_logger(__name__)

# Whitelist for partition/table identifiers.
# Prevents DDL injection through crafted names returned by rust_ext.
_SAFE_IDENTIFIER_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")
_RANGE_PARTITION_BOUND_RE = re.compile(
    r"^FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\)$"
)

PARTITIONED_TABLES = [
    ("notification_deliveries", "attempted_at"),
    ("notifications", "created_at"),
    ("data_access_logs", "created_at"),
    ("failed_login_attempts", "attempted_at"),
]

# Audit leaves must never be directly DML-able by the runtime role. The grant is
# withheld in the same transaction that creates each leaf, and every attached
# leaf is swept after each privileged maintenance run.
_AUDIT_PARTITION_TABLE = "data_access_logs"
_RUNTIME_ROLE = "ue_app"
_PARTITION_PRUNE_LOCK_TIMEOUT_MS = 250


class PartitionMaintenanceError(RuntimeError):
    """Privileged partition maintenance could not complete its creation or isolation."""


def _normalise_partition_timestamp(value: object) -> datetime | None:
    """Return a comparable, zone-aware timestamp from PostgreSQL/Rust text values."""

    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.strip())
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _partition_bound_matches(
    bound: object,
    start_date_iso: object,
    end_date_iso: object,
) -> bool:
    """Whether one catalog RANGE bound covers exactly the requested month."""

    if not isinstance(bound, str):
        return False
    match = _RANGE_PARTITION_BOUND_RE.fullmatch(bound.strip())
    if match is None:
        return False

    existing_start = _normalise_partition_timestamp(match.group(1))
    existing_end = _normalise_partition_timestamp(match.group(2))
    requested_start = _normalise_partition_timestamp(start_date_iso)
    requested_end = _normalise_partition_timestamp(end_date_iso)
    return (
        existing_start is not None
        and existing_end is not None
        and requested_start is not None
        and requested_end is not None
        and existing_start == requested_start
        and existing_end == requested_end
    )


async def _range_partition_exists(
    conn: Any,
    table: str,
    start_date_iso: object,
    end_date_iso: object,
) -> bool:
    """Detect a monthly partition by bounds instead of its implementation name.

    Historical migrations use ``notifications_YYYY_MM`` while the runtime
    partition worker uses ``notifications_yYYYYmMM``. PostgreSQL rejects a
    second name for the same range, so catalog bounds—not a generated name—are
    the idempotency contract.
    """

    result = await conn.execute(
        text(
            """
            SELECT pg_get_expr(child.relpartbound, child.oid)
            FROM pg_inherits
            JOIN pg_class AS child ON pg_inherits.inhrelid = child.oid
            JOIN pg_class AS parent ON pg_inherits.inhparent = parent.oid
            JOIN pg_namespace AS parent_ns ON parent.relnamespace = parent_ns.oid
            WHERE parent.relname = :table_name
              AND parent_ns.nspname = current_schema()
              AND child.relispartition
            """
        ),
        {"table_name": table},
    )
    return any(
        _partition_bound_matches(bound, start_date_iso, end_date_iso)
        for bound in result.scalars().all()
    )


async def _lock_partition_ddl(conn: Any, table: str) -> None:
    """Serialize range creation per parent table across application nodes."""

    await conn.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:table_name))"),
        {"table_name": table},
    )


async def _has_partition_ddl_authority(conn: Any) -> bool:
    """Whether this login may create tables in the current schema.

    The bootstrap guard keeps CREATE on schema public away from ue_app and
    ue_worker, so partition DDL can only run under the migrator login.
    """

    result = await conn.execute(
        text(
            "SELECT pg_catalog.has_schema_privilege("
            "current_user, pg_catalog.current_schema(), 'CREATE')"
        )
    )
    return bool(result.scalar_one())


async def _role_exists(conn: Any, role_name: str) -> bool:
    result = await conn.execute(
        text(
            "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles "
            "WHERE rolname = :role_name)"
        ),
        {"role_name": role_name},
    )
    return bool(result.scalar_one())


async def _revoke_runtime_access(conn: Any, relation_sql: str) -> None:
    """Remove the runtime role's direct grants on one audit leaf.

    Default privileges grant ue_app DML on every table the migrator creates,
    and a statement that names a leaf is checked against that leaf's own grant.
    The caller owns the transaction, so this REVOKE commits with the CREATE.
    """

    if not await _role_exists(conn, _RUNTIME_ROLE):
        return
    await conn.exec_driver_sql(f"REVOKE ALL ON {relation_sql} FROM {_RUNTIME_ROLE}")


async def _isolate_audit_partitions(conn: Any) -> None:
    """Revoke runtime grants from every attached audit leaf, however it was created."""

    preparer = conn.dialect.identifier_preparer
    result = await conn.execute(
        text(
            """
            SELECT child_ns.nspname AS child_schema, child.relname AS partition_name
            FROM pg_catalog.pg_inherits AS inheritance
            JOIN pg_catalog.pg_class AS parent ON parent.oid = inheritance.inhparent
            JOIN pg_catalog.pg_namespace AS parent_ns ON parent_ns.oid = parent.relnamespace
            JOIN pg_catalog.pg_class AS child ON child.oid = inheritance.inhrelid
            JOIN pg_catalog.pg_namespace AS child_ns ON child_ns.oid = child.relnamespace
            WHERE parent.relname = :table_name
              AND parent_ns.nspname = pg_catalog.current_schema()
            """
        ),
        {"table_name": _AUDIT_PARTITION_TABLE},
    )
    rows = result.all()
    if not rows:
        return
    # Two replicas revoking on one leaf fail with 'tuple concurrently updated'.
    await lock_runtime_grants(conn)
    for row in rows:
        relation = (
            f"{preparer.quote_identifier(row.child_schema)}."
            f"{preparer.quote_identifier(row.partition_name)}"
        )
        await _revoke_runtime_access(conn, relation)
    await conn.commit()


@dataclass(frozen=True, slots=True)
class _PartitionCandidate:
    parent_oid: int
    parent_schema: str
    child_oid: int
    child_schema: str
    partition_name: str
    partition_bound: str


@asynccontextmanager
async def _bounded_partition_statement(
    conn: Any,
    *,
    lock_timeout_ms: int | None = None,
) -> AsyncIterator[None]:
    """Bound catalog/DDL waits without changing the caller's timeout or transaction."""
    async with conn.begin_nested():
        timeout_result = await conn.execute(
            text(
                "SELECT setting FROM pg_catalog.pg_settings "
                "WHERE name = 'statement_timeout'"
            )
        )
        previous_timeout_ms = int(timeout_result.scalar_one())
        bounded_timeout_ms = min(previous_timeout_ms or 5000, 5000)
        await conn.execute(
            text("SELECT pg_catalog.set_config('statement_timeout', :timeout, true)"),
            {"timeout": f"{bounded_timeout_ms}ms"},
        )
        previous_lock_timeout_ms: int | None = None
        if lock_timeout_ms is not None:
            lock_timeout_result = await conn.execute(
                text(
                    "SELECT setting FROM pg_catalog.pg_settings "
                    "WHERE name = 'lock_timeout'"
                )
            )
            previous_lock_timeout_ms = int(lock_timeout_result.scalar_one())
            bounded_lock_timeout_ms = min(
                previous_lock_timeout_ms or lock_timeout_ms,
                lock_timeout_ms,
            )
            await conn.execute(
                text("SELECT pg_catalog.set_config('lock_timeout', :timeout, true)"),
                {"timeout": f"{bounded_lock_timeout_ms}ms"},
            )
        yield
        if previous_lock_timeout_ms is not None:
            await conn.execute(
                text("SELECT pg_catalog.set_config('lock_timeout', :timeout, true)"),
                {"timeout": f"{previous_lock_timeout_ms}ms"},
            )
        await conn.execute(
            text("SELECT pg_catalog.set_config('statement_timeout', :timeout, true)"),
            {"timeout": f"{previous_timeout_ms}ms"},
        )


async def _list_prunable_partitions(
    conn: Any,
    table: str,
    partition_key: str,
    *,
    candidate: _PartitionCandidate | None = None,
) -> list[_PartitionCandidate]:
    """List leaf partitions attached to the expected parent in this schema."""
    parameters: dict[str, Any] = {
        "table_name": table,
        "partition_key": partition_key,
        "parent_oid": candidate.parent_oid if candidate is not None else None,
        "child_oid": candidate.child_oid if candidate is not None else None,
    }
    async with _bounded_partition_statement(conn):
        result = await conn.execute(
            text(
                """
            SELECT parent.oid AS parent_oid, parent_ns.nspname AS parent_schema,
                   child.oid AS child_oid, child_ns.nspname AS child_schema,
                   child.relname AS partition_name,
                   pg_catalog.pg_get_expr(child.relpartbound, child.oid) AS partition_bound
            FROM pg_catalog.pg_inherits AS inheritance
            JOIN pg_catalog.pg_class AS parent ON parent.oid = inheritance.inhparent
            JOIN pg_catalog.pg_namespace AS parent_ns ON parent_ns.oid = parent.relnamespace
            JOIN pg_catalog.pg_class AS child ON child.oid = inheritance.inhrelid
            JOIN pg_catalog.pg_namespace AS child_ns ON child_ns.oid = child.relnamespace
            JOIN pg_catalog.pg_partitioned_table AS partitioning ON partitioning.partrelid = parent.oid
            JOIN pg_catalog.pg_attribute AS partition_column
              ON partition_column.attrelid = parent.oid
             AND partition_column.attnum = partitioning.partattrs[0]
            WHERE parent.relname = :table_name
              AND parent_ns.nspname = pg_catalog.current_schema()
              AND child_ns.nspname = parent_ns.nspname
              AND parent.relkind = 'p' AND child.relkind = 'r' AND child.relispartition
              AND partitioning.partstrat = 'r' AND partitioning.partnatts = 1
              AND partition_column.attname = :partition_key
              AND partition_column.atttypid = CAST('pg_catalog.timestamptz' AS pg_catalog.regtype)
              AND (CAST(:parent_oid AS pg_catalog.oid) IS NULL OR parent.oid = CAST(:parent_oid AS pg_catalog.oid))
              AND (CAST(:child_oid AS pg_catalog.oid) IS NULL OR child.oid = CAST(:child_oid AS pg_catalog.oid))
                """
            ),
            parameters,
        )
        rows = result.all()
    return [
        _PartitionCandidate(
            parent_oid=row.parent_oid,
            parent_schema=row.parent_schema,
            child_oid=row.child_oid,
            child_schema=row.child_schema,
            partition_name=row.partition_name,
            partition_bound=row.partition_bound,
        )
        for row in rows
    ]


def _expired_partition_has_matching_bounds(
    table: str, candidate: _PartitionCandidate, retention_days: int
) -> bool:
    """Refuse to infer data retention from a name that disagrees with its bounds."""
    match = re.fullmatch(
        rf"{re.escape(table)}_(?:y([0-9]{{4}})m([0-9]{{2}})|([0-9]{{4}})_([0-9]{{2}}))",
        candidate.partition_name,
    )
    if match is None or retention_days <= 0:
        return False
    # Each alternative contains both year and month; the successful match
    # guarantees exactly one pair of capturing groups is populated.
    year = int(match.group(1) or match.group(3))
    month = int(match.group(2) or match.group(4))
    try:
        start = datetime(year, month, 1, tzinfo=UTC)
        end = datetime(year + (month == 12), month % 12 + 1, 1, tzinfo=UTC)
        cutoff = datetime.now(UTC) - timedelta(days=retention_days)
    except (OverflowError, ValueError):
        return False
    return end < cutoff and _partition_bound_matches(
        candidate.partition_bound, start.isoformat(), end.isoformat()
    )


async def _prune_expired_partition(
    conn: Any,
    table: str,
    partition_key: str,
    retention_days: int,
    rust: Any,
    candidate: _PartitionCandidate,
    *,
    failed_prunes: list[str] | None = None,
) -> bool:
    """Drop only a still-attached, expired monthly leaf; caller owns the transaction."""
    if not _expired_partition_has_matching_bounds(table, candidate, retention_days):
        return False
    if not rust.is_partition_expired(candidate.partition_name, table, retention_days):
        return False
    if not _SAFE_IDENTIFIER_RE.fullmatch(table) or len(candidate.partition_name) > 63:
        return False

    preparer = conn.dialect.identifier_preparer
    parent = (
        f"{preparer.quote_identifier(candidate.parent_schema)}."
        f"{preparer.quote_identifier(table)}"
    )
    child = (
        f"{preparer.quote_identifier(candidate.child_schema)}."
        f"{preparer.quote_identifier(candidate.partition_name)}"
    )
    try:
        # The savepoint lets a missing relation or NOWAIT conflict fail safely
        # without rolling back a transaction owned by the caller.
        async with _bounded_partition_statement(
            conn, lock_timeout_ms=_PARTITION_PRUNE_LOCK_TIMEOUT_MS
        ):
            isolation_result = await conn.execute(
                text("SELECT pg_catalog.current_setting('transaction_isolation')")
            )
            isolation = isolation_result.scalar_one()
            if not isinstance(isolation, str) or isolation.lower() not in {
                "read committed",
                "read uncommitted",
            }:
                # A fixed MVCC snapshot could re-read obsolete catalog bounds
                # even after the current relation has been locked.
                return False
            lock = await conn.execute(
                text(
                    "SELECT pg_catalog.pg_try_advisory_xact_lock("
                    "pg_catalog.hashtext(:table_name))"
                ),
                {"table_name": table},
            )
            if not lock.scalar_one():
                return False
            await conn.exec_driver_sql(
                f"LOCK TABLE ONLY {parent} IN ACCESS EXCLUSIVE MODE NOWAIT"
            )
            await conn.exec_driver_sql(
                f"LOCK TABLE ONLY {child} IN ACCESS EXCLUSIVE MODE NOWAIT"
            )
            current = await _list_prunable_partitions(
                conn, table, partition_key, candidate=candidate
            )
            valid = current == [candidate] and _expired_partition_has_matching_bounds(
                table, candidate, retention_days
            )
            if valid:
                if table == "notifications":
                    for start_bound, end_bound in _RANGE_PARTITION_BOUND_RE.findall(
                        candidate.partition_bound.strip()
                    ):
                        deliveries_table = sql_table(
                            quoted_name("notification_deliveries", True),
                            schema=quoted_name(candidate.parent_schema, True),
                        )
                        notification_created_at: Any = column(
                            "notification_created_at", DateTime(timezone=True)
                        )
                        await conn.execute(
                            delete(deliveries_table).where(
                                notification_created_at
                                >= bindparam(
                                    "start_bound",
                                    _normalise_partition_timestamp(start_bound),
                                    type_=DateTime(timezone=True),
                                ),
                                notification_created_at
                                < bindparam(
                                    "end_bound",
                                    _normalise_partition_timestamp(end_bound),
                                    type_=DateTime(timezone=True),
                                ),
                            )
                        )
                    await conn.exec_driver_sql(
                        f"ALTER TABLE {parent} DETACH PARTITION {child}"
                    )
                await conn.exec_driver_sql(f"DROP TABLE {child}")
    except (OSError, ConnectionError, SQLAlchemyError, TypeError, ValueError) as exc:
        orig = getattr(exc, "orig", None)
        if any(
            getattr(err, "sqlstate", None) == "55P03"
            or getattr(err, "pgcode", None) == "55P03"
            for err in (exc, orig, getattr(orig, "__cause__", None))
        ):
            logger.warning(
                "Deferring prune of busy partition %s (%s)",
                candidate.partition_name,
                type(exc).__name__,
            )
            return False
        logger.warning(
            "Could not safely prune partition %s (%s)",
            candidate.partition_name,
            type(exc).__name__,
        )
        if failed_prunes is not None:
            failed_prunes.append(candidate.partition_name)
        return False
    if valid:
        logger.info("Pruned old partition %s", candidate.partition_name)
    return valid


async def ensure_partitions_exist(*, strict: bool = False) -> bool:
    """
    Ensures that PostgreSQL partitions exist for the current and next few months,
    prunes old partitions based on retention settings, and revokes the runtime
    role's direct grants on every audit leaf.

    Returns False, without any DDL, when this login cannot create tables: the
    runtime role is refused and the migrator maintenance step does the work.
    With ``strict``, a failed partition creation or prune raises
    PartitionMaintenanceError after isolation has run, instead of only being
    logged.
    """
    from app.core.config import settings

    async with engine.connect() as conn:
        if conn.dialect.name != "postgresql":
            logger.debug("Partition management skipped: not a PostgreSQL database")
            return True
        if not await _has_partition_ddl_authority(conn):
            logger.info(
                "Partition management skipped: this database role cannot create "
                "tables; the migrator maintenance step owns partition DDL"
            )
            return False

        failed_creations = 0

        # 1a. Ensure DEFAULT partition exists for notification tables.
        # The MVP baseline creates these tables with postgresql_partition_by
        # but no DEFAULT partition; without one, rows whose date falls outside
        # `partition_warmup_months` (e.g. older test data) fail with
        # "no partition of relation X found for row". Self-heal here so the fix
        # also covers DBs whose partitions were created without a DEFAULT.
        # Note: data_access_logs intentionally has no DEFAULT partition
        # (the squashed chain dropped it as an "autogenerate artefact").
        _DEFAULT_PARTITION_TABLES = ("notifications", "notification_deliveries")
        for table in _DEFAULT_PARTITION_TABLES:
            if not _SAFE_IDENTIFIER_RE.match(table):
                logger.error(
                    "Table name %r failed identifier validation — skipping default partition",
                    table,
                )
                continue
            preparer = conn.dialect.identifier_preparer
            safe_table = preparer.quote(table)
            safe_default = preparer.quote(f"{table}_default")
            try:
                await _lock_partition_ddl(conn, table)
                await conn.exec_driver_sql(
                    f"CREATE TABLE IF NOT EXISTS {safe_default} "
                    f"PARTITION OF {safe_table} DEFAULT"
                )
                await conn.commit()
            except (
                OSError,
                ConnectionError,
                SAOperationalError,
                SAProgrammingError,
            ) as exc:
                await conn.rollback()
                failed_creations += 1
                logger.error(
                    "Failed to ensure default partition",
                    table=table,
                    exception_type=type(exc).__name__,
                )

        # 1b. Ensure future partitions exist
        import rust_ext

        for table, _ in PARTITIONED_TABLES:
            for i in range(settings.partition_warmup_months + 1):
                try:
                    info = rust_ext.get_partition_info(table, i)
                    partition_name = info.name
                    start_date_iso = info.start_date
                    end_date_iso = info.end_date

                    logger.debug(  # Lazy logging
                        "Ensuring partition %s exists for table %s",
                        partition_name,
                        table,
                    )

                    # Defence-in-depth for DDL identifiers.
                    # 1. Whitelist-validate names from rust_ext before quoting.
                    # 2. Use identifier_preparer.quote() for dialect-safe quoting.
                    # 3. Use text() bind parameters for date literals (CWE-89).
                    if not _SAFE_IDENTIFIER_RE.match(partition_name):
                        logger.error(
                            "Partition name %r failed identifier validation — skipping",
                            partition_name,
                        )
                        continue
                    if not _SAFE_IDENTIFIER_RE.match(table):
                        logger.error(
                            "Table name %r failed identifier validation — skipping",
                            table,
                        )
                        continue

                    preparer = conn.dialect.identifier_preparer
                    safe_partition = preparer.quote(partition_name)
                    safe_table = preparer.quote(table)

                    # Strict ISO-8601 validation to prevent date injection.
                    datetime.fromisoformat(str(start_date_iso))
                    datetime.fromisoformat(str(end_date_iso))

                    # Date literals are pre-validated via
                    # datetime.fromisoformat() above — safe to interpolate.
                    # DDL statements (CREATE TABLE) do not support bind
                    # parameters in PostgreSQL; asyncpg rejects them with
                    # "the server expects 0 arguments".
                    safe_start = str(start_date_iso).replace("'", "''")
                    safe_end = str(end_date_iso).replace("'", "''")
                    await _lock_partition_ddl(conn, table)
                    if await _range_partition_exists(
                        conn,
                        table,
                        start_date_iso,
                        end_date_iso,
                    ):
                        await conn.commit()
                        continue
                    await conn.exec_driver_sql(
                        f"CREATE TABLE {safe_partition} "
                        f"PARTITION OF {safe_table} "
                        f"FOR VALUES FROM ('{safe_start}') TO ('{safe_end}')"
                    )
                    if table == _AUDIT_PARTITION_TABLE:
                        # Same transaction as the CREATE: no committed leaf exists
                        # while ue_app holds the default-privilege grants.
                        await _revoke_runtime_access(conn, safe_partition)
                    await conn.commit()
                except (
                    OSError,
                    ConnectionError,
                    SAOperationalError,
                    SAProgrammingError,
                    RuntimeError,
                    ImportError,
                ) as exc:
                    await conn.rollback()
                    failed_creations += 1
                    # Broadened — DDL errors, rust_ext import,
                    # and asyncpg interface errors.
                    logger.error(
                        "Failed to create partition",
                        table=table,
                        month_offset=i,
                        exception_type=type(exc).__name__,
                    )

        failed_prunes: list[str] = []

        # 2. Prune old partitions
        retention_days = settings.partition_retention_days
        if retention_days > 0:
            for table, partition_key in PARTITIONED_TABLES:
                try:
                    partitions = await _list_prunable_partitions(
                        conn, table, partition_key
                    )
                    await conn.commit()
                except (
                    OSError,
                    ConnectionError,
                    SQLAlchemyError,
                    TypeError,
                    ValueError,
                ) as exc:
                    await conn.rollback()
                    logger.warning(
                        "Could not inspect partitions for %s (%s)",
                        table,
                        type(exc).__name__,
                    )
                    continue
                for candidate in partitions:
                    try:
                        await _prune_expired_partition(
                            conn,
                            table,
                            partition_key,
                            retention_days,
                            rust_ext,
                            candidate,
                            failed_prunes=failed_prunes,
                        )
                        # Release parent/child locks before examining the next candidate.
                        await conn.commit()
                    except (OSError, ConnectionError, SQLAlchemyError):
                        await conn.rollback()
                        raise

        # 3. Isolate audit leaves that predate this code, such as baseline leaves
        # that were created while ue_app still held the default-privilege grants.
        await _isolate_audit_partitions(conn)
        if strict and (failed_creations or failed_prunes):
            if failed_creations and not failed_prunes:
                raise PartitionMaintenanceError(
                    f"{failed_creations} partition creation(s) failed"
                )
            if failed_prunes and not failed_creations:
                raise PartitionMaintenanceError(
                    f"{len(failed_prunes)} partition prune(s) failed"
                )
            raise PartitionMaintenanceError(
                f"{failed_creations} partition creation(s) and "
                f"{len(failed_prunes)} partition prune(s) failed"
            )
        return True


async def start_partition_management_scheduler(
    interval_seconds: int = 86400,
) -> Callable[[], Coroutine[Any, Any, None]]:
    """
    Simplistic scheduler for partition management.
    In a real production environment, this might be a Celery Beat task or a cron job.
    """
    if interval_seconds <= 0:
        raise ValueError("interval_seconds must be greater than zero")

    from app.core.task_registry import TaskRegistry

    registry = TaskRegistry()

    async def run_periodically() -> None:
        while True:
            try:
                await ensure_partitions_exist()
            except asyncio.CancelledError:
                raise
            except (OSError, SQLAlchemyError, RuntimeError) as exc:
                # Recoverable database, system, and Rust FFI failures must not
                # terminate the lifecycle-managed scheduler. Avoid logging error
                # text, which may contain SQL or connection details.
                logger.error(
                    "Partition management cycle failed (%s)",
                    type(exc).__name__,
                )
            await asyncio.sleep(interval_seconds)

    registry.create_task(run_periodically(), name="partition_manager")

    async def stop() -> None:
        await registry.shutdown(timeout=10.0)

    return stop


async def run_maintenance() -> int:
    """Create, prune and isolate partitions and narrow the runtime grants.

    Returns the process exit status.

    Run by the migrations service as ``python -m app.services.partition_manager``
    immediately after ``alembic upgrade head``, under the migrator login. Any
    other login is refused without DDL, and any failure exits non-zero so the
    deployment stops instead of leaving partitions unmanaged.
    """
    try:
        if not await ensure_partitions_exist(strict=True):
            logger.error("Partition maintenance refused: run it as the migrator role")
            return 1
        async with engine.connect() as conn:
            if conn.dialect.name == "postgresql":
                # The tables of a first migration still carry the default grants.
                await narrow_runtime_grants(conn)
        logger.info("Partition maintenance completed")
        return 0
    except RuntimeGrantsError as exc:
        # Its message names only roles and relations, and says what to change.
        logger.error("Partition maintenance failed: %s", exc)
        return 1
    except Exception as exc:  # RZ-22-01-JUSTIFIED: domain exception conversion
        # Every maintenance failure maps to exit status 1. Only the class name is
        # logged: avoid error text, which may contain SQL or connection details.
        logger.error("Partition maintenance failed (%s)", type(exc).__name__)
        return 1
    finally:
        await engine.dispose()


def main() -> int:
    return asyncio.run(run_maintenance())


if __name__ == "__main__":
    sys.exit(main())
