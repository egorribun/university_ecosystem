from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import dlq as dlq_api
from app.models import DeadLetterJob, JobStatus
from app.models.failed_outbox_events import FailedOutboxEvent
from app.workers.dead_letter_queue import compute_job_hash
from tests.conftest import call_injected


@pytest.mark.asyncio
async def test_list_dlq_jobs_pages_equal_timestamps_deterministically_by_id_desc() -> (
    None
):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
            await conn.run_sync(FailedOutboxEvent.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        same_time = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
        async with session_factory() as session:
            jobs: list[DeadLetterJob] = []
            for idx in range(4):
                job_type = "test.order.job"
                payload: dict[str, object] = {"args": [idx], "kwargs": {}}
                job = DeadLetterJob(
                    job_type=job_type,
                    job_hash=compute_job_hash(job_type, payload),
                    payload=json.dumps(payload),
                    error_message="boom",
                    retry_count=0,
                    max_retries=3,
                    status=JobStatus.PENDING.value,
                    next_retry_at=same_time,
                    created_at=same_time,
                    updated_at=same_time,
                )
                session.add(job)
                await session.flush()
                jobs.append(job)
            await session.commit()

            j1, j2, j3, j4 = jobs
            assert j1.id < j2.id < j3.id < j4.id

            page1 = await call_injected(
                dlq_api.list_dlq_jobs,
                status=None,
                limit=2,
                offset=0,
                locale="en",
                _=None,
                provides={"AsyncDatabaseSession": session},
            )
            page2 = await call_injected(
                dlq_api.list_dlq_jobs,
                status=None,
                limit=2,
                offset=2,
                locale="en",
                _=None,
                provides={"AsyncDatabaseSession": session},
            )

        page1_ids = [item.id for item in page1.jobs]
        page2_ids = [item.id for item in page2.jobs]
        assert page1_ids == [j4.id, j3.id]
        assert page2_ids == [j2.id, j1.id]
        assert set(page1_ids).isdisjoint(page2_ids)
        assert page1_ids + page2_ids == [j4.id, j3.id, j2.id, j1.id]
        assert page1.total == 4
        assert page2.total == 4
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_list_outbox_failures_pages_equal_timestamps_deterministically_by_id_desc() -> (
    None
):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
            await conn.run_sync(FailedOutboxEvent.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        same_time = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
        u1 = uuid.UUID("00000000-0000-0000-0000-000000000001")
        u2 = uuid.UUID("00000000-0000-0000-0000-000000000002")
        u3 = uuid.UUID("00000000-0000-0000-0000-000000000003")
        u4 = uuid.UUID("00000000-0000-0000-0000-000000000004")

        async with session_factory() as session:
            for idx, failure_id in enumerate((u2, u4, u1, u3)):
                session.add(
                    FailedOutboxEvent(
                        id=failure_id,
                        original_event_id=uuid.uuid4(),
                        event_type="news.created",
                        aggregate_type="News",
                        aggregate_id=f"news-{idx}",
                        payload={"idx": idx},
                        error_message="boom",
                        retry_count=5,
                        failed_at=same_time,
                        resolved_at=None,
                    )
                )
                await session.flush()
            await session.commit()

            page1 = await call_injected(
                dlq_api.list_outbox_failures,
                include_resolved=False,
                limit=2,
                offset=0,
                _=None,
                provides={"AsyncDatabaseSession": session},
            )
            page2 = await call_injected(
                dlq_api.list_outbox_failures,
                include_resolved=False,
                limit=2,
                offset=2,
                _=None,
                provides={"AsyncDatabaseSession": session},
            )

        page1_ids = [item.id for item in page1.failures]
        page2_ids = [item.id for item in page2.failures]
        assert page1_ids == [str(u4), str(u3)]
        assert page2_ids == [str(u2), str(u1)]
        assert set(page1_ids).isdisjoint(page2_ids)
        assert page1_ids + page2_ids == [str(u4), str(u3), str(u2), str(u1)]
        assert page1.total == 4
        assert page2.total == 4
    finally:
        await engine.dispose()
