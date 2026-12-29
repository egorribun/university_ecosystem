"""Edge-case behavioural tests for AuditRepository.prune_logs."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.logs import DataAccessLog
from app.repositories.audit_repository import AuditRepository


class _StaticExecuteSession:
    """Minimal database session double returning a fixed execute result."""

    def __init__(self, result: object) -> None:
        self._result = result
        self.execute_calls = 0

    async def execute(self, statement: object) -> object:
        self.execute_calls += 1
        return self._result


@pytest.mark.parametrize(
    ("execute_result", "expected_deleted"),
    [
        (SimpleNamespace(), 0),
        (SimpleNamespace(rowcount=None), 0),
        (SimpleNamespace(rowcount=0), 0),
        (SimpleNamespace(rowcount=7), 7),
    ],
    ids=["missing-rowcount", "none-rowcount", "zero-rowcount", "positive-rowcount"],
)
async def test_prune_logs_normalizes_execute_result_rowcount(
    execute_result: object,
    expected_deleted: int,
) -> None:
    session = _StaticExecuteSession(execute_result)
    repo = AuditRepository(session)
    cutoff = datetime.now(UTC) - timedelta(minutes=30)

    deleted = await repo.prune_logs(cutoff)

    assert deleted == expected_deleted
    assert type(deleted) is int
    assert session.execute_calls == 1


async def test_prune_logs_removes_multiple_entries_before_cutoff_only(
    db_session: AsyncSession,
) -> None:
    repo = AuditRepository(db_session)
    cutoff = datetime.now(UTC) - timedelta(minutes=30)
    db_session.add_all(
        [
            DataAccessLog(
                resource_type="user",
                action="older_first",
                created_at=cutoff - timedelta(minutes=10),
            ),
            DataAccessLog(
                resource_type="event",
                action="older_second",
                created_at=cutoff - timedelta(microseconds=1),
            ),
            DataAccessLog(
                resource_type="user",
                action="at_cutoff",
                created_at=cutoff,
            ),
            DataAccessLog(
                resource_type="user",
                action="after_cutoff",
                created_at=cutoff + timedelta(minutes=5),
            ),
        ]
    )
    await db_session.flush()

    deleted = await repo.prune_logs(cutoff)
    remaining = (
        (
            await db_session.execute(
                select(DataAccessLog).order_by(DataAccessLog.created_at.desc())
            )
        )
        .scalars()
        .all()
    )

    assert deleted == 2
    assert type(deleted) is int
    assert [row.action for row in remaining] == ["after_cutoff", "at_cutoff"]
