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
from sqlalchemy.ext.asyncio import AsyncSession

from app.repositories.audit_repository import AuditRepository


@pytest.fixture
def audit_repo(db_session: AsyncSession) -> AuditRepository:
    return AuditRepository(db_session)


@pytest.mark.asyncio
async def test_list_logs_filters_pagination_and_limit_cap(audit_repo, user_factory):
    ua = await user_factory()
    ub = await user_factory()
    base = datetime.now(UTC)
    await audit_repo.batch_create(
        [
            {
                "actor_user_id": ua.id,
                "resource_type": "user",
                "action": "a1",
                "created_at": base - timedelta(minutes=4),
            },
            {
                "actor_user_id": ua.id,
                "resource_type": "event",
                "action": "a2",
                "created_at": base - timedelta(minutes=3),
            },
            {
                "actor_user_id": ub.id,
                "resource_type": "user",
                "action": "b1",
                "created_at": base - timedelta(minutes=2),
            },
            {
                "subject_user_id": ua.id,
                "resource_type": "user",
                "action": "s1",
                "created_at": base - timedelta(minutes=1),
            },
        ]
    )

    by_actor = await audit_repo.list_logs(actor_id=ua.id)
    assert {r.action for r in by_actor} == {"a1", "a2"}

    by_subject = await audit_repo.list_logs(subject_id=ua.id)
    assert {r.action for r in by_subject} == {"s1"}

    by_type = await audit_repo.list_logs(resource_type="user")
    assert {r.action for r in by_type} == {"a1", "b1", "s1"}

    page = await audit_repo.list_logs(limit=2, offset=0)
    assert len(page) == 2
    page2 = await audit_repo.list_logs(limit=2, offset=2)
    assert len(page2) == 2

    # limit > 1000 exercises the `min(limit, 1000)` cap without error.
    capped = await audit_repo.list_logs(limit=5000)
    assert len(capped) == 4
    # The inherited reader must target audit rows, not another repository model.
    assert await audit_repo.count() == 4


@pytest.mark.asyncio
async def test_prune_logs_deletes_only_older_than_cutoff(audit_repo, user_factory):
    ua = await user_factory()
    now = datetime.now(UTC)
    # NOTE: data_access_logs is RANGE-partitioned by created_at on PostgreSQL
    # (postgresql_partition_by on the model). Inserts must land in an existing
    # partition, so keep all timestamps within a recent window (~minutes) — a
    # days-ago row would raise CheckViolationError ("no partition found") on the
    # CI integration tier even though SQLite (flat table) accepts it.
    await audit_repo.batch_create(
        [
            {
                "actor_user_id": ua.id,
                "resource_type": "user",
                "action": "old",
                "created_at": now - timedelta(minutes=90),
            },
            {
                "actor_user_id": ua.id,
                "resource_type": "user",
                "action": "new",
                "created_at": now - timedelta(minutes=10),
            },
        ]
    )

    deleted = await audit_repo.prune_logs(now - timedelta(minutes=60))
    assert deleted == 1

    remaining = await audit_repo.list_logs(actor_id=ua.id)
    assert [r.action for r in remaining] == ["new"]


async def test_list_logs_pages_newest_first(audit_repo):
    base = datetime.now(UTC)
    ages = {"c": 3, "a": 1, "d": 4, "b": 2}
    await audit_repo.batch_create(
        [
            {
                "resource_type": "user",
                "action": action,
                "created_at": base - timedelta(minutes=age),
            }
            for action, age in ages.items()
        ]
    )

    first = await audit_repo.list_logs(limit=3)
    rest = await audit_repo.list_logs(limit=3, offset=3)

    assert [row.action for row in first] == ["a", "b", "c"]
    assert [row.action for row in rest] == ["d"]


@pytest.mark.parametrize(
    ("stored", "requested", "returned"),
    [(101, {}, 100), (1001, {"limit": 5000}, 1000)],
    ids=["default", "cap"],
)
async def test_list_logs_bounds_the_page(audit_repo, stored, requested, returned):
    base = datetime.now(UTC)
    await audit_repo.batch_create(
        [
            {"resource_type": "user", "action": "read", "created_at": base}
            for _ in range(stored)
        ]
    )

    assert len(await audit_repo.list_logs(**requested)) == returned


async def test_prune_logs_keeps_the_entry_written_at_the_cutoff(audit_repo):
    cutoff = datetime.now(UTC) - timedelta(minutes=30)
    await audit_repo.batch_create(
        [
            {
                "resource_type": "user",
                "action": action,
                "created_at": cutoff + timedelta(microseconds=offset),
            }
            for action, offset in (("before", -1), ("at", 0))
        ]
    )

    assert await audit_repo.prune_logs(cutoff) == 1
    assert await audit_repo.prune_logs(cutoff) == 0
    assert [row.action for row in await audit_repo.list_logs()] == ["at"]
