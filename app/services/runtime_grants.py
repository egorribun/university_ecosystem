"""Narrow the runtime grants once the migrations have created the tables.

The role bootstrap runs before Alembic, so on a fresh server the append-only and
registry tables do not exist when it narrows them, and the default privileges then
give ``ue_app`` and ``ue_worker`` full DML on them. This applies the bootstrap's own
narrowing file again as the schema owner; partition maintenance calls it, which the
migrations one-shot runs right after ``alembic upgrade head``.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.core.logging import get_logger

logger = get_logger(__name__)

SQL_FILE = (
    Path(__file__).resolve().parents[2]
    / "infrastructure"
    / "postgres-roles"
    / "bootstrap-narrow-grants.sql"
)
# The SQLSTATE the file raises; its message names only roles and relations.
_REFUSED = "UE001"


class RuntimeGrantsError(RuntimeError):
    """A runtime login would keep a privilege that the narrowing takes away."""


async def lock_runtime_grants(conn: Any) -> None:
    """Hold the lock of the role bootstrap until the transaction ends.

    The role bootstrap, the narrowing and the audit leaf isolation take it, so
    that their REVOKE and GRANT never update one catalog row at the same time.
    """
    await conn.execute(text("SELECT pg_advisory_xact_lock(1868911986, 1)"))


async def narrow_runtime_grants(conn: Any) -> bool:
    """Apply the narrowing in one transaction and commit it.

    Narrows whichever of the two roles exists. Returns False where neither does (a
    database with a single login of another name), so there is nothing to narrow.
    Raises ``RuntimeGrantsError`` when the narrowing cannot take effect.
    """
    found = await conn.scalar(
        text(
            "SELECT count(*) FROM pg_catalog.pg_roles "
            "WHERE rolname IN ('ue_app', 'ue_worker')"
        )
    )
    if not found:
        logger.warning("Runtime grants not narrowed: no ue_app or ue_worker role")
        await conn.rollback()
        return False
    await lock_runtime_grants(conn)
    try:
        await conn.exec_driver_sql(SQL_FILE.read_text(encoding="utf-8"))
    except DBAPIError as error:
        original = error.orig
        if original is None or getattr(original, "sqlstate", None) != _REFUSED:
            raise
        raise RuntimeGrantsError(str(original.__cause__)) from None
    await conn.commit()
    logger.info("Runtime grants narrowed")
    return True
