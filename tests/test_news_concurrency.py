import asyncio
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import IntegrityError

from app.repositories.news_repository import NewsRepository


class _ExecuteResult:
    def __init__(self, rowcount: int) -> None:
        self.rowcount = rowcount


@pytest.mark.asyncio
async def test_toggle_like_concurrency():
    """Verify toggle_like enforces ON CONFLICT DO NOTHING and handles conflicts cleanly."""
    mock_db = AsyncMock()
    mock_db.add = MagicMock()
    repo = NewsRepository(mock_db)
    news_id = uuid.uuid4()
    user_id = uuid.uuid4()

    rows: set[tuple[uuid.UUID, uuid.UUID]] = set()
    insert_rowcounts: list[int] = []
    delete_rowcounts: list[int] = []
    max_rows = 0
    lock = asyncio.Lock()

    async def mock_execute(stmt):
        nonlocal max_rows
        compiled = stmt.compile(dialect=postgresql.dialect())
        sql = " ".join(str(compiled).split()).lower()
        params = compiled.params
        key = (
            next(v for k, v in params.items() if k.startswith("user_id")),
            next(v for k, v in params.items() if k.startswith("news_id")),
        )

        async with lock:
            if getattr(stmt, "is_insert", False):
                has_on_conflict = "on conflict (user_id, news_id) do nothing" in sql
                if key in rows:
                    if not has_on_conflict:
                        raise IntegrityError(
                            sql, params, Exception("duplicate key violation")
                        )
                    insert_rowcounts.append(0)
                    return _ExecuteResult(rowcount=0)
                if not has_on_conflict:
                    raise AssertionError(
                        "toggle_like insert must use ON CONFLICT (user_id, news_id) DO NOTHING"
                    )
                rows.add(key)
                max_rows = max(max_rows, len(rows))
                insert_rowcounts.append(1)
                return _ExecuteResult(rowcount=1)

            if getattr(stmt, "is_delete", False):
                if key in rows:
                    rows.remove(key)
                    delete_rowcounts.append(1)
                    return _ExecuteResult(rowcount=1)
                delete_rowcounts.append(0)
                return _ExecuteResult(rowcount=0)

            raise AssertionError(f"Unexpected statement in toggle_like: {sql}")

    mock_db.execute.side_effect = mock_execute

    results = await asyncio.gather(
        *(repo.toggle_like(news_id, user_id) for _ in range(10))
    )

    created_count = insert_rowcounts.count(1)
    conflict_count = insert_rowcounts.count(0)
    assert created_count + conflict_count == 10
    assert created_count >= 1
    assert conflict_count >= 1
    assert results.count(True) == created_count
    assert results.count(False) == conflict_count
    assert len(delete_rowcounts) == conflict_count
    assert len(rows) == created_count - sum(delete_rowcounts)
    assert len(rows) in {0, 1}
    assert max_rows == 1

    # Confirm deterministic single-creation then conflict-driven removal.
    rows.clear()
    insert_rowcounts.clear()
    delete_rowcounts.clear()
    assert await repo.toggle_like(news_id, user_id) is True
    assert insert_rowcounts == [1]
    assert delete_rowcounts == []
    assert rows == {(user_id, news_id)}

    assert await repo.toggle_like(news_id, user_id) is False
    assert insert_rowcounts == [1, 0]
    assert delete_rowcounts == [1]
    assert rows == set()
