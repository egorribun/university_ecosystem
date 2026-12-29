from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

import app.workers.dead_letter_queue as dlq_worker_module
from app.api import dlq as dlq_api
from app.core.localization import translate
from app.models import DeadLetterJob, JobStatus
from app.workers.dead_letter_queue import DeadLetterQueue, compute_job_hash
from tests.conftest import call_injected


class _FakeBroker:
    def __init__(self, *, error: Exception | None = None) -> None:
        self.calls: list[tuple[str, dict[str, object]]] = []
        self._error = error

    async def replay_dead_letter(
        self, job_type: str, payload: dict[str, object]
    ) -> None:
        if self._error is not None:
            raise self._error
        self.calls.append((job_type, payload))


async def _seed_job(
    session: AsyncSession,
    *,
    job_type: str,
    payload: dict[str, object],
    status: str = JobStatus.FAILED.value,
    retry_count: int = 0,
    max_retries: int = 3,
    next_retry_at: datetime | None = None,
    job_hash: str | None = None,
) -> int:
    now = datetime.now(UTC)
    job = DeadLetterJob(
        job_type=job_type,
        job_hash=job_hash or compute_job_hash(job_type, payload),
        payload=json.dumps(payload),
        error_message="previous error",
        retry_count=retry_count,
        max_retries=max_retries,
        status=status,
        next_retry_at=next_retry_at if next_retry_at is not None else now,
        created_at=now - timedelta(minutes=5),
        updated_at=now - timedelta(minutes=5),
    )
    session.add(job)
    await session.commit()
    return job.id


@pytest.mark.asyncio
async def test_retry_dlq_job_publishes_only_requested_job_and_completes_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", asyncio.Lock())
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'dlq_single.db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        due_at = datetime.now(UTC) - timedelta(minutes=1)
        target_payload: dict[str, object] = {"args": [1], "kwargs": {"k": "v"}}
        async with session_factory() as seed_session:
            target_id = await _seed_job(
                seed_session,
                job_type="test.single.target",
                payload=target_payload,
                status=JobStatus.FAILED.value,
                retry_count=2,
                next_retry_at=due_at,
            )
            other_id = await _seed_job(
                seed_session,
                job_type="test.single.other",
                payload={"args": [2], "kwargs": {}},
                status=JobStatus.PENDING.value,
                retry_count=0,
                next_retry_at=due_at,
            )

        broker = _FakeBroker()
        async with session_factory() as request_session:
            response = await call_injected(
                dlq_api.retry_dlq_job,
                job_id=target_id,
                locale="en",
                _=None,
                provides={
                    "AsyncDatabaseSession": request_session,
                    "NatsTaskBroker": broker,
                },
            )

        assert response == {
            "success": True,
            "message": translate(
                "success.dlq.retry_queued", locale="en", job_id=target_id
            ),
            "job_type": "test.single.target",
        }
        assert broker.calls == [("test.single.target", target_payload)]

        async with session_factory() as observer:
            target_row = await observer.get(DeadLetterJob, target_id)
            other_row = await observer.get(DeadLetterJob, other_id)
        assert target_row is not None
        assert other_row is not None
        assert target_row.status == JobStatus.COMPLETED.value
        assert target_row.retry_count == 1
        assert other_row.status == JobStatus.PENDING.value
        assert other_row.retry_count == 0
    finally:
        await engine.dispose()


@pytest.mark.parametrize("locale", ["en", "ru"])
@pytest.mark.asyncio
async def test_retry_dlq_job_returns_503_and_commits_bookkeeping_on_publish_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, locale: str
) -> None:
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", asyncio.Lock())
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'dlq_single.db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        async with session_factory() as seed_session:
            job_id = await _seed_job(
                seed_session,
                job_type="test.single.failing",
                payload={"args": [1], "kwargs": {}},
                status=JobStatus.FAILED.value,
                retry_count=2,
            )

        broker = _FakeBroker(error=ConnectionError("internal-broker-secret-42"))
        async with session_factory() as request_session:
            with pytest.raises(HTTPException) as exc_info:
                await call_injected(
                    dlq_api.retry_dlq_job,
                    job_id=job_id,
                    locale=locale,
                    _=None,
                    provides={
                        "AsyncDatabaseSession": request_session,
                        "NatsTaskBroker": broker,
                    },
                )

        assert exc_info.value.status_code == 503
        detail = str(exc_info.value.detail)
        assert detail == translate("errors.dlq.publish_failed", locale=locale)
        assert detail != "errors.dlq.publish_failed"
        assert "internal-broker-secret-42" not in detail

        async with session_factory() as observer:
            row = await observer.get(DeadLetterJob, job_id)
        assert row is not None
        assert row.status == JobStatus.PENDING.value
        assert row.retry_count == 1
        assert row.error_message == "internal-broker-secret-42"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_retry_dlq_job_returns_503_when_replay_lock_is_held(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock = asyncio.Lock()
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", lock)
    monkeypatch.setattr(dlq_worker_module, "_REPLAY_LOCK_WAIT_SECONDS", 0.01)
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'dlq_single.db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        async with session_factory() as seed_session:
            job_id = await _seed_job(
                seed_session,
                job_type="test.single.locked",
                payload={"args": [1], "kwargs": {}},
                status=JobStatus.FAILED.value,
                retry_count=2,
            )
            seeded_row = await seed_session.get(DeadLetterJob, job_id)
            assert seeded_row is not None
            seeded_next_retry_at = seeded_row.next_retry_at

        broker = _FakeBroker()
        await lock.acquire()
        try:
            async with session_factory() as request_session:
                with pytest.raises(HTTPException) as exc_info:
                    await call_injected(
                        dlq_api.retry_dlq_job,
                        job_id=job_id,
                        locale="en",
                        _=None,
                        provides={
                            "AsyncDatabaseSession": request_session,
                            "NatsTaskBroker": broker,
                        },
                    )
        finally:
            lock.release()

        assert exc_info.value.status_code == 503
        assert exc_info.value.detail == translate(
            "errors.dlq.publish_failed", locale="en"
        )
        assert broker.calls == []

        async with session_factory() as observer:
            row = await observer.get(DeadLetterJob, job_id)
        assert row is not None
        assert row.status == JobStatus.FAILED.value
        assert row.retry_count == 2
        assert row.next_retry_at == seeded_next_retry_at
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_retry_dlq_job_second_retry_of_completed_job_returns_409_without_sending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", asyncio.Lock())
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'dlq_single.db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        async with session_factory() as seed_session:
            job_id = await _seed_job(
                seed_session,
                job_type="test.single.once",
                payload={"args": [1], "kwargs": {}},
                status=JobStatus.FAILED.value,
                retry_count=2,
            )

        broker = _FakeBroker()
        async with session_factory() as first_session:
            first_response = await call_injected(
                dlq_api.retry_dlq_job,
                job_id=job_id,
                locale="en",
                _=None,
                provides={
                    "AsyncDatabaseSession": first_session,
                    "NatsTaskBroker": broker,
                },
            )
        assert first_response["success"] is True
        assert len(broker.calls) == 1

        async with session_factory() as second_session:
            with pytest.raises(HTTPException) as exc_info:
                await call_injected(
                    dlq_api.retry_dlq_job,
                    job_id=job_id,
                    locale="en",
                    _=None,
                    provides={
                        "AsyncDatabaseSession": second_session,
                        "NatsTaskBroker": broker,
                    },
                )
        assert exc_info.value.status_code == 409
        assert exc_info.value.detail == translate(
            "errors.dlq.already_resolved", locale="en"
        )
        assert len(broker.calls) == 1
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_retry_dlq_job_quarantines_unprotectable_auth_email_and_returns_503(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(DeadLetterQueue, "_replay_lock", asyncio.Lock())
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'dlq_single.db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(DeadLetterJob.__table__.create)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)

        async with session_factory() as seed_session:
            job_id = await _seed_job(
                seed_session,
                job_type="app.tasks.email.send_auth_email",
                payload={
                    "args": [
                        "student@example.test",
                        "https://portal.example.test/reset-password#token=abc",
                    ],
                    "kwargs": {},
                },
                status=JobStatus.FAILED.value,
                job_hash="0" * 64,
            )

        broker = _FakeBroker()
        async with session_factory() as request_session:
            with pytest.raises(HTTPException) as exc_info:
                await call_injected(
                    dlq_api.retry_dlq_job,
                    job_id=job_id,
                    locale="en",
                    _=None,
                    provides={
                        "AsyncDatabaseSession": request_session,
                        "NatsTaskBroker": broker,
                    },
                )

        assert exc_info.value.status_code == 503
        assert broker.calls == []

        async with session_factory() as observer:
            row = await observer.get(DeadLetterJob, job_id)
        assert row is not None
        assert row.status == JobStatus.FAILED.value
        assert row.payload == dlq_worker_module._QUARANTINED_AUTH_PAYLOAD
        assert row.next_retry_at is None
    finally:
        await engine.dispose()
