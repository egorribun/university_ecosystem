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

from app.core.logging import get_logger

logger = get_logger(__name__)

SQL_FILE = (
    Path(__file__).resolve().parents[2]
    / "infrastructure"
    / "postgres-roles"
    / "bootstrap-narrow-grants.sql"
)
_RUNTIME_ROLES = ("ue_app", "ue_worker")


async def narrow_runtime_grants(conn: Any) -> bool:
    """Apply the narrowing in one transaction and commit it.

    Returns False where the runtime roles do not exist (a database that was not
    provisioned by the role bootstrap), so there is nothing to narrow.
    """
    found = await conn.scalar(
        text(
            "SELECT count(*) FROM pg_catalog.pg_roles "
            "WHERE rolname IN ('ue_app', 'ue_worker')"
        )
    )
    if found != len(_RUNTIME_ROLES):
        logger.warning(
            "Runtime grants not narrowed: ue_app and ue_worker do not both exist"
        )
        await conn.rollback()
        return False
    # The lock of the role bootstrap, so that its REVOKE and GRANT cannot interleave.
    await conn.execute(text("SELECT pg_advisory_xact_lock(1868911986, 1)"))
    await conn.exec_driver_sql(SQL_FILE.read_text(encoding="utf-8"))
    await conn.commit()
    logger.info("Runtime grants narrowed")
    return True
