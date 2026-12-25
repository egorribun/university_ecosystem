"""Closure tests for empty cleanup batches and safe reindex guards."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from sqlalchemy import bindparam, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings as app_settings
from app.management import weekly_cleanup


@pytest.mark.asyncio
async def test_subscription_cleanup_returns_zero_without_commits_for_empty_batches():
    session = AsyncMock()
    session.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )
    result = MagicMock()
    result.scalars.return_value.fetchmany.return_value = []
    session.execute.return_value = result

    assert await weekly_cleanup._delete_orphaned_subscriptions(session) == 0
    assert await weekly_cleanup._delete_stale_subscriptions(session) == 0
    session.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_subscription_cleanup_commits_each_orphan_batch_and_logs_total():
    session = AsyncMock()
    session.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )
    result = MagicMock()
    result.scalars.return_value.fetchmany.side_effect = [["orphan-1", "orphan-2"], []]
    session.execute.return_value = result

    with patch.object(weekly_cleanup.logger, "info") as info:
        removed = await weekly_cleanup._delete_orphaned_subscriptions(session)

    assert removed == 2
    assert session.execute.await_count == 2
    session.commit.assert_awaited_once_with()
    info.assert_called_once_with(
        "weekly_cleanup.deleted_orphaned_subscriptions", extra={"count": 2}
    )


@pytest.mark.asyncio
async def test_subscription_cleanup_commits_each_stale_batch_and_logs_total():
    session = AsyncMock()
    session.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )
    result = MagicMock()
    result.scalars.return_value.fetchmany.side_effect = [["stale-1"], []]
    session.execute.return_value = result

    with patch.object(weekly_cleanup.logger, "info") as info:
        removed = await weekly_cleanup._delete_stale_subscriptions(session)

    assert removed == 1
    assert session.execute.await_count == 2
    session.commit.assert_awaited_once_with()
    info.assert_called_once_with(
        "weekly_cleanup.deleted_stale_subscriptions", extra={"count": 1}
    )


@pytest.mark.asyncio
async def test_run_weekly_cleanup_aggregates_subscription_deletions():
    session_context = MagicMock()
    session_context.__aenter__ = AsyncMock(return_value=MagicMock())
    session_context.__aexit__ = AsyncMock(return_value=False)

    with (
        patch.object(weekly_cleanup, "async_session", return_value=session_context),
        patch.object(
            weekly_cleanup,
            "_delete_orphaned_subscriptions",
            new=AsyncMock(return_value=4),
        ) as orphaned,
        patch.object(
            weekly_cleanup,
            "_delete_stale_subscriptions",
            new=AsyncMock(return_value=6),
        ) as stale,
        patch.object(weekly_cleanup.logger, "info") as info,
    ):
        stats = await weekly_cleanup.run_weekly_cleanup()

    orphaned.assert_awaited_once_with(session_context.__aenter__.return_value)
    stale.assert_awaited_once_with(session_context.__aenter__.return_value)
    assert stats == {
        "subscriptions_removed": 10,
        "subscriptions_orphaned": 4,
        "subscriptions_stale": 6,
    }
    info.assert_called_once_with("weekly_cleanup.completed", extra=stats)


@pytest.mark.asyncio
async def test_run_weekly_cleanup_never_reindexes_the_whole_database():
    """The weekly job must not take database-wide exclusive locks."""
    connection = MagicMock()
    connection.dialect.identifier_preparer.quote.return_value = '"university_db"'
    connection.execution_options = AsyncMock(return_value=connection)
    connection.exec_driver_sql = AsyncMock()
    engine_context = MagicMock()
    engine_context.__aenter__ = AsyncMock(return_value=connection)
    engine_context.__aexit__ = AsyncMock(return_value=False)
    engine_stub = MagicMock()
    engine_stub.connect.return_value = engine_context
    session_context = MagicMock()
    session_context.__aenter__ = AsyncMock(return_value=MagicMock())
    session_context.__aexit__ = AsyncMock(return_value=False)

    with (
        patch.object(
            app_settings,
            "database_url",
            "postgresql://user@localhost/university_db",
        ),
        patch("app.core.database.engine", engine_stub),
        patch.object(weekly_cleanup, "async_session", return_value=session_context),
        patch.object(
            weekly_cleanup,
            "_delete_orphaned_subscriptions",
            new=AsyncMock(return_value=0),
        ),
        patch.object(
            weekly_cleanup,
            "_delete_stale_subscriptions",
            new=AsyncMock(return_value=0),
        ),
    ):
        await weekly_cleanup.run_weekly_cleanup()

    engine_stub.connect.assert_not_called()
    connection.exec_driver_sql.assert_not_awaited()


_NOW = datetime(2026, 9, 30, 12, tzinfo=UTC)


class _FrozenClock(datetime):
    @classmethod
    def now(cls, tz=None):
        # A caller that asks for local time gets a clock that is a day ahead.
        return _NOW if tz is UTC else _NOW.replace(tzinfo=None) + timedelta(days=1)


@pytest.mark.asyncio
async def test_cleanup_removes_every_dead_subscription_batch_by_batch(monkeypatch):
    """One run deletes more than a batch; the age limit itself is not stale."""
    monkeypatch.setattr(weekly_cleanup, "datetime", _FrozenClock)
    cutoff = _NOW - timedelta(days=weekly_cleanup.STALE_SUBSCRIPTION_DAYS)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    parent = uuid4().hex
    table = weekly_cleanup.PushSubscription.__table__
    try:
        async with engine.begin() as connection:
            await connection.execute(text("CREATE TABLE users (id TEXT PRIMARY KEY)"))
            await connection.execute(
                text(
                    "CREATE TABLE push_subscriptions "
                    "(id TEXT PRIMARY KEY, user_id TEXT, last_seen_at TEXT)"
                )
            )
            await connection.execute(
                text("INSERT INTO users VALUES (:id)"), {"id": parent}
            )
        rows = [
            {"id": uuid4(), "user_id": uuid4(), "last_seen_at": _NOW}
            for _ in range(1001)
        ]
        stale = [
            {"id": uuid4(), "user_id": UUID(parent), "last_seen_at": None}
            for _ in range(1000)
        ]
        stale.append(
            {
                "id": uuid4(),
                "user_id": UUID(parent),
                "last_seen_at": cutoff - timedelta(seconds=1),
            }
        )
        kept = [
            {"id": uuid4(), "user_id": UUID(parent), "last_seen_at": moment}
            for moment in (cutoff, _NOW)
        ]
        columns = (table.c.id, table.c.user_id, table.c.last_seen_at)
        async with engine.begin() as connection:
            for row in [*rows, *stale, *kept]:
                await connection.execute(
                    text(
                        "INSERT INTO push_subscriptions "
                        "VALUES (:id, :user_id, :last_seen_at)"
                    ).bindparams(
                        *(
                            bindparam(column.name, row[column.name], column.type)
                            for column in columns
                        )
                    )
                )
        async with async_sessionmaker(engine)() as db:
            commits = AsyncMock(wraps=db.commit)
            monkeypatch.setattr(db, "commit", commits)

            assert await weekly_cleanup._delete_orphaned_subscriptions(db) == 1001
            assert commits.await_count == 2
            assert await weekly_cleanup._delete_stale_subscriptions(db) == 1001
            assert commits.await_count == 4

            left = await db.execute(text("SELECT count(*) FROM push_subscriptions"))
            assert left.scalar_one() == len(kept)
    finally:
        await engine.dispose()
