"""Unit tests for AuditRepository (app/repositories/audit_repository.py).

Hermetic against the SQLite test DB. ``data_access_logs`` is created via a hand-written
DDL (excluded from create_all) — tests stay within those columns. Real users come from
``user_factory`` so the actor/subject FK values are valid. ``created_at`` is set
explicitly on every entry (deterministic ``ORDER BY`` + avoids the async server-default
lazy-load trap).
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.logs import DataAccessLog
from app.repositories.audit_repository import AuditRepository


@pytest.fixture
def audit_repo(db_session: AsyncSession) -> AuditRepository:
    return AuditRepository(db_session)


@pytest.mark.asyncio
async def test_audit_repo_count_targets_data_access_logs(audit_repo, user_factory):
    ua = await user_factory()
    base = datetime.now(UTC)
    audit_repo.db.add_all(
        [
            DataAccessLog(
                actor_user_id=ua.id,
                resource_type="user",
                action="a1",
                created_at=base - timedelta(minutes=2),
            ),
            DataAccessLog(
                actor_user_id=ua.id,
                resource_type="event",
                action="a2",
                created_at=base - timedelta(minutes=1),
            ),
        ]
    )
    await audit_repo.db.flush()

    assert await audit_repo.count() == 2


@pytest.mark.asyncio
async def test_prune_logs_deletes_only_older_than_cutoff(audit_repo, user_factory):
    ua = await user_factory()
    now = datetime.now(UTC)
    # NOTE: data_access_logs is RANGE-partitioned by created_at on PostgreSQL
    # (postgresql_partition_by on the model). Inserts must land in an existing
    # partition, so keep all timestamps within a recent window (~minutes) — a
    # days-ago row would raise CheckViolationError ("no partition found") on the
    # CI integration tier even though SQLite (flat table) accepts it.
    audit_repo.db.add_all(
        [
            DataAccessLog(
                actor_user_id=ua.id,
                resource_type="user",
                action="old",
                created_at=now - timedelta(minutes=90),
            ),
            DataAccessLog(
                actor_user_id=ua.id,
                resource_type="user",
                action="new",
                created_at=now - timedelta(minutes=10),
            ),
        ]
    )
    await audit_repo.db.flush()

    deleted = await audit_repo.prune_logs(now - timedelta(minutes=60))
    assert deleted == 1

    remaining = (
        (
            await audit_repo.db.execute(
                select(DataAccessLog)
                .where(DataAccessLog.actor_user_id == ua.id)
                .order_by(DataAccessLog.created_at.desc())
            )
        )
        .scalars()
        .all()
    )
    assert [r.action for r in remaining] == ["new"]


async def test_prune_logs_keeps_the_entry_written_at_the_cutoff(audit_repo):
    cutoff = datetime.now(UTC) - timedelta(minutes=30)
    audit_repo.db.add_all(
        [
            DataAccessLog(
                resource_type="user",
                action=action,
                created_at=cutoff + timedelta(microseconds=offset),
            )
            for action, offset in (("before", -1), ("at", 0))
        ]
    )
    await audit_repo.db.flush()

    assert await audit_repo.prune_logs(cutoff) == 1
    assert await audit_repo.prune_logs(cutoff) == 0
    remaining = (await audit_repo.db.execute(select(DataAccessLog))).scalars().all()
    assert [row.action for row in remaining] == ["at"]
