from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import Select, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.engine import Result
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api import dlq as dlq_api
from app.api.dlq import DLQReplayRequest, DLQReplayResponse
from app.core.ratelimit.circuit_breaker import RedisCircuitBreaker
from app.models import DeadLetterJob, JobStatus
from app.workers.dead_letter_queue import DeadLetterQueue, compute_job_hash
from tests.conftest import call_injected


class _FakeBroker:
    def __init__(self, *, fail_on_call: int | None = None) -> None:
        self.published: list[tuple[str, dict[str, object]]] = []
        self._fail_on_call = fail_on_call

    async def replay_dead_letter(
        self, job_type: str, payload: dict[str, object]
    ) -> None:
        if (
            self._fail_on_call is not None
            and len(self.published) + 1 == self._fail_on_call
        ):
            raise asyncio.CancelledError()
        self.published.append((job_type, payload))


class _RecordingSession:
    def __init__(self, inner: AsyncSession) -> None:
        self._inner = inner
        self.statements: list[Select[tuple[DeadLetterJob]]] = []

    async def execute(
        self, statement: Select[tuple[DeadLetterJob]]
    ) -> Result[tuple[DeadLetterJob]]:
        self.statements.append(statement)
        return await self._inner.execute(statement)


async def _seed_due_jobs(session: AsyncSession, count: int) -> list[int]:
    now = datetime.now(UTC)
    jobs: list[DeadLetterJob] = []
    for idx in range(count):
        job_type = "test.batch.job"
        payload: dict[str, object] = {"args": [idx], "kwargs": {}}
        jobs.append(
            DeadLetterJob(
                job_type=job_type,
                job_hash=compute_job_hash(job_type, payload),
                payload=json.dumps(payload),
                error_message="temporary failure",
                retry_count=0,
                max_retries=3,
                status=JobStatus.PENDING.value,
                next_retry_at=now - timedelta(minutes=1) + timedelta(seconds=idx),
                created_at=now - timedelta(minutes=2),
                updated_at=now - timedelta(minutes=2),
            )
        )
    session.add_all(jobs)
    await session.commit()
    return [job.id for job in jobs]


@pytest.mark.asyncio
async def test_trigger_dlq_replay_commits_first_batch_before_second_batch_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    breaker = RedisCircuitBreaker()
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", asyncio.Lock())
    monkeypatch.setattr(dlq_api, "get_dlq_circuit_breaker", lambda: breaker)

    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'dlq_batch.db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        async with session_factory() as seed_session:
            job_ids = await _seed_due_jobs(seed_session, 3)

        broker = _FakeBroker(fail_on_call=3)
        async with session_factory() as request_session:
            with pytest.raises(asyncio.CancelledError):
                await call_injected(
                    dlq_api.trigger_dlq_replay,
                    request=DLQReplayRequest(batch_size=2, force=True, target="db"),
                    locale="en",
                    _=None,
                    provides={
                        "AsyncDatabaseSession": request_session,
                        "NatsTaskBroker": broker,
                    },
                )
            await request_session.rollback()

        async with session_factory() as observer:
            rows = (
                (
                    await observer.execute(
                        select(DeadLetterJob).order_by(DeadLetterJob.id)
                    )
                )
                .scalars()
                .all()
            )

        assert [row.id for row in rows] == job_ids
        assert len(broker.published) == 2
        assert rows[0].status == JobStatus.COMPLETED.value
        assert rows[1].status == JobStatus.COMPLETED.value
        assert rows[2].status == JobStatus.PENDING.value
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_trigger_dlq_replay_preserves_skip_locked_and_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    breaker = RedisCircuitBreaker()
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", asyncio.Lock())
    monkeypatch.setattr(dlq_api, "get_dlq_circuit_breaker", lambda: breaker)

    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'dlq_batch.db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        async with session_factory() as seed_session:
            job_ids = await _seed_due_jobs(seed_session, 3)

        broker = _FakeBroker()
        async with session_factory() as request_session:
            response = await call_injected(
                dlq_api.trigger_dlq_replay,
                request=DLQReplayRequest(batch_size=2, force=True, target="db"),
                locale="en",
                _=None,
                provides={
                    "AsyncDatabaseSession": request_session,
                    "NatsTaskBroker": broker,
                },
            )

        assert response == DLQReplayResponse(
            success=True,
            target="db",
            in_memory_replayed=0,
            in_memory_failed=0,
            db_replayed=3,
            db_failed=0,
            message="Replayed 3 items (0 failures)",
        )
        assert len(broker.published) == 3

        async with session_factory() as observer:
            rows = (
                (
                    await observer.execute(
                        select(DeadLetterJob).order_by(DeadLetterJob.id)
                    )
                )
                .scalars()
                .all()
            )
            assert [row.id for row in rows] == job_ids
            assert [row.status for row in rows] == [JobStatus.COMPLETED.value] * 3

            recorder = _RecordingSession(observer)
            await DeadLetterQueue(recorder).get_jobs_ready_for_retry(limit=2)

        assert len(recorder.statements) == 1
        compiled_sql = str(recorder.statements[0].compile(dialect=postgresql.dialect()))
        assert "FOR UPDATE SKIP LOCKED" in compiled_sql.upper()
    finally:
        await engine.dispose()
