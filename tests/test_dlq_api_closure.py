"""Closure tests for DLQ replay target routing and defensive branches."""

import uuid
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.api import dlq
from app.models.failed_outbox_events import FailedOutboxEvent
from tests.conftest import call_injected


async def test_trigger_dlq_replay_rejects_unknown_target():
    with pytest.raises(HTTPException) as exc_info:
        await call_injected(
            dlq.trigger_dlq_replay,
            request=dlq.DLQReplayRequest(target="unknown"),
            locale="en",
            _=MagicMock(),
            provides={
                "AsyncDatabaseSession": AsyncMock(),
                "NatsTaskBroker": MagicMock(),
            },
        )

    assert exc_info.value.status_code == 400


async def test_trigger_dlq_replay_rejects_removed_in_memory_target():
    with pytest.raises(HTTPException) as exc_info:
        await call_injected(
            dlq.trigger_dlq_replay,
            request=dlq.DLQReplayRequest(target="in_memory", batch_size=4, force=True),
            locale="en",
            _=MagicMock(),
            provides={
                "AsyncDatabaseSession": AsyncMock(),
                "NatsTaskBroker": MagicMock(),
            },
        )

    assert exc_info.value.status_code == 400


async def test_trigger_dlq_replay_can_run_database_target_only():
    db = AsyncMock()
    db_dlq = MagicMock()
    db_dlq.auto_replay_jobs = AsyncMock(return_value=(2, 0))
    circuit_breaker = MagicMock()

    with (
        patch.object(dlq, "DeadLetterQueue", return_value=db_dlq),
        patch.object(dlq, "get_circuit_breaker", return_value=circuit_breaker),
    ):
        response = await call_injected(
            dlq.trigger_dlq_replay,
            request=dlq.DLQReplayRequest(target="db", batch_size=5),
            locale="en",
            _=MagicMock(),
            provides={"AsyncDatabaseSession": db, "NatsTaskBroker": MagicMock()},
        )

    assert response.success is True
    assert response.db_replayed == 2
    db.commit.assert_awaited_once()


async def test_retry_dlq_job_rejects_missing_job():
    db = AsyncMock()
    result = MagicMock()
    result.scalar_one_or_none.return_value = None
    db.execute.return_value = result

    with pytest.raises(HTTPException) as exc_info:
        await call_injected(
            dlq.retry_dlq_job,
            job_id=42,
            locale="en",
            _=MagicMock(),
            provides={"AsyncDatabaseSession": db, "NatsTaskBroker": MagicMock()},
        )

    assert exc_info.value.status_code == 404


async def test_only_unresolved_outbox_failures_are_counted() -> None:
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(FailedOutboxEvent.__table__.create)
        async with AsyncSession(engine) as db:
            assert await dlq._count_unresolved_outbox_failures(db) == 0

            for resolved_at in (None, None, datetime(2026, 1, 1, tzinfo=UTC)):
                db.add(
                    FailedOutboxEvent(
                        original_event_id=uuid.uuid4(),
                        event_type="news.created",
                        aggregate_type="news",
                        aggregate_id=str(uuid.uuid4()),
                        payload={},
                        error_message="refused",
                        resolved_at=resolved_at,
                    )
                )
            await db.commit()

            assert await dlq._count_unresolved_outbox_failures(db) == 2
    finally:
        await engine.dispose()
