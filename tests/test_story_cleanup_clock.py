"""Expiry handling of the story cleanup job."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy.sql.dml import Delete

from app.services.story_cleanup import cleanup_expired_stories


class _RecordingSession:
    def __init__(self, result: object) -> None:
        self._result = result
        self.statements: list[Delete] = []
        self.committed = False

    async def execute(self, statement: Delete) -> object:
        self.statements.append(statement)
        return self._result

    async def commit(self) -> None:
        self.committed = True

    async def __aenter__(self) -> _RecordingSession:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> None:
        return None


@pytest.mark.asyncio
async def test_cleanup_normalizes_naive_now_to_utc() -> None:
    session = _RecordingSession(SimpleNamespace(rowcount=2))
    naive_now = datetime(2026, 6, 1, 12, 0)

    deleted = await cleanup_expired_stories(db=session, now=naive_now)

    assert deleted == 2
    assert session.committed is True
    assert len(session.statements) == 1
    stmt = session.statements[0]
    assert stmt.get_execution_options()["synchronize_session"] is False
    compiled = stmt.compile()
    bound_values = list(compiled.params.values())
    assert len(bound_values) == 1
    bound_now = bound_values[0]
    assert isinstance(bound_now, datetime)
    assert bound_now.tzinfo is UTC
    assert bound_now == datetime(2026, 6, 1, 12, 0, tzinfo=UTC)


@pytest.mark.asyncio
async def test_cleanup_converts_non_utc_aware_now_to_utc() -> None:
    session = _RecordingSession(SimpleNamespace(rowcount=1))
    aware_plus_three = datetime(2026, 6, 1, 15, 0, tzinfo=timezone(timedelta(hours=3)))

    deleted = await cleanup_expired_stories(db=session, now=aware_plus_three)

    assert deleted == 1
    compiled = session.statements[0].compile()
    bound_now = next(iter(compiled.params.values()))
    assert isinstance(bound_now, datetime)
    assert bound_now.tzinfo is UTC
    assert bound_now == datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
