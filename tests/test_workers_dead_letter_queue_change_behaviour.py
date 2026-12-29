from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
import pytest_asyncio
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.sql import Update

import app.tasks.email as email_tasks
from app.models.dead_letter import DeadLetterJob, JobStatus
from app.workers.dead_letter_queue import (
    _AUTH_EMAIL_JOB_TYPE,
    _QUARANTINED_AUTH_PAYLOAD,
    DeadLetterQuarantineContentionError,
    DeadLetterQueue,
    _expired_or_unreadable_auth_payload,
)

_OTHER_TASK = "app.tasks.other.send_notice"
_EXPECTED_QUARANTINED = '{"kind": "auth-email-quarantined-v1"}'
_EXPECTED_CONTENTION_MESSAGE = (
    "Auth payload quarantine did not converge after bounded retries"
)
_SEALING_INPUT = "sample-input-" + uuid.uuid4().hex
_LINK_VALUE = "sample-value-" + uuid.uuid4().hex
_LINK = f"https://portal.example.test/reset#token={_LINK_VALUE}"
_NOW = datetime(2026, 11, 29, 12, 0, tzinfo=UTC)
_CREATED = datetime(2026, 1, 1, tzinfo=UTC)
_NEXT_RETRY = datetime(2026, 11, 29, 13, 0, tzinfo=UTC)


@pytest_asyncio.fixture
async def dlq_sessions() -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", hide_parameters=True)
    try:
        async with engine.begin() as connection:
            await connection.run_sync(DeadLetterJob.__table__.create)
        yield async_sessionmaker(engine, expire_on_commit=False)
    finally:
        await engine.dispose()


def _auth_payload(expires_at: datetime) -> str:
    envelope = email_tasks.seal_auth_email_link(_LINK, expires_at, _SEALING_INPUT)
    return json.dumps(
        {
            "args": ["student@example.test", envelope],
            "kwargs": {"encrypted_link": True},
        }
    )


def _make_job(
    job_hash: str,
    job_type: str,
    payload: str,
    *,
    error_message: str = "Historical delivery failure",
    status: str = JobStatus.PENDING.value,
    retry_count: int = 1,
    max_retries: int = 4,
    next_retry_at: datetime | None = _NEXT_RETRY,
) -> DeadLetterJob:
    return DeadLetterJob(
        job_type=job_type,
        job_hash=job_hash,
        payload=payload,
        error_message=error_message,
        status=status,
        retry_count=retry_count,
        max_retries=max_retries,
        next_retry_at=next_retry_at,
        created_at=_CREATED,
        updated_at=_CREATED,
    )


async def _seed(
    sessions: async_sessionmaker[AsyncSession], rows: list[DeadLetterJob]
) -> None:
    async with sessions() as session:
        session.add_all(rows)
        await session.commit()


async def _load_jobs(
    sessions: async_sessionmaker[AsyncSession],
) -> dict[str, DeadLetterJob]:
    async with sessions() as session:
        rows = (await session.execute(select(DeadLetterJob))).scalars().all()
        return {row.job_hash: row for row in rows}


def _assert_same_instant(actual: datetime | None, expected: datetime) -> None:
    assert actual is not None
    normalized = (
        actual.astimezone(UTC)
        if actual.tzinfo is not None
        else actual.replace(tzinfo=UTC)
    )
    assert normalized == expected


def _tracking_predicate() -> tuple[list[str], Callable[[str], bool]]:
    observed: list[str] = []
    inner = _expired_or_unreadable_auth_payload(_NOW, _SEALING_INPUT)

    def should_quarantine(payload: str) -> bool:
        observed.append(payload)
        return inner(payload)

    return observed, should_quarantine


@pytest.mark.asyncio
async def test_compare_and_quarantine_isolates_matching_auth_row(
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    target_hash = "1" * 64
    other_auth_hash = "2" * 64
    other_type_hash = "3" * 64
    expired = _auth_payload(_NOW - timedelta(minutes=2))
    await _seed(
        dlq_sessions,
        [
            _make_job(
                target_hash,
                _AUTH_EMAIL_JOB_TYPE,
                expired,
                error_message="Target failure",
                status="pending",
                retry_count=1,
                max_retries=4,
            ),
            _make_job(
                other_auth_hash,
                _AUTH_EMAIL_JOB_TYPE,
                expired,
                error_message="Other auth failure",
                status="retrying",
                retry_count=2,
                max_retries=5,
            ),
            _make_job(
                other_type_hash,
                _OTHER_TASK,
                expired,
                error_message="Notice failure",
                status="pending",
                retry_count=0,
                max_retries=3,
            ),
        ],
    )
    observed, should_quarantine = _tracking_predicate()

    async with dlq_sessions() as session:
        changed = await DeadLetterQueue(session)._compare_and_quarantine(
            target_hash, should_quarantine
        )
        await session.commit()

    assert changed is True
    assert observed == [expired]

    jobs = await _load_jobs(dlq_sessions)
    target = jobs[target_hash]
    assert target.job_type == _AUTH_EMAIL_JOB_TYPE
    assert target.payload == _EXPECTED_QUARANTINED
    assert target.error_message == _EXPECTED_QUARANTINED
    assert target.status == "failed"
    assert target.next_retry_at is None
    assert target.retry_count == 1
    assert target.max_retries == 4

    other_auth = jobs[other_auth_hash]
    assert other_auth.payload == expired
    assert other_auth.error_message == "Other auth failure"
    assert other_auth.status == "retrying"
    assert other_auth.retry_count == 2
    assert other_auth.max_retries == 5
    _assert_same_instant(other_auth.next_retry_at, _NEXT_RETRY)

    other_type = jobs[other_type_hash]
    assert other_type.payload == expired
    assert other_type.error_message == "Notice failure"
    assert other_type.status == "pending"
    assert other_type.retry_count == 0
    assert other_type.max_retries == 3
    _assert_same_instant(other_type.next_retry_at, _NEXT_RETRY)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["missing", "non_auth", "already_quarantined"])
async def test_compare_and_quarantine_exits_early_without_updating(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
    case: str,
) -> None:
    target_hash = "4" * 64
    seeded_payload = _auth_payload(_NOW - timedelta(minutes=2))
    if case == "non_auth":
        await _seed(
            dlq_sessions,
            [
                _make_job(
                    target_hash,
                    _OTHER_TASK,
                    seeded_payload,
                    error_message="Non-auth failure",
                )
            ],
        )
    elif case == "already_quarantined":
        await _seed(
            dlq_sessions,
            [
                _make_job(
                    target_hash,
                    _AUTH_EMAIL_JOB_TYPE,
                    _QUARANTINED_AUTH_PAYLOAD,
                    error_message="Already tombstoned",
                )
            ],
        )

    observed, should_quarantine = _tracking_predicate()
    update_attempts = 0
    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(
            stmt: object, *args: object, **kwargs: object
        ) -> object:
            nonlocal update_attempts
            if (
                isinstance(stmt, Update)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                update_attempts += 1
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        changed = await DeadLetterQueue(session)._compare_and_quarantine(
            target_hash, should_quarantine
        )
        await session.commit()

    assert changed is False
    assert observed == []
    assert update_attempts == 0

    jobs = await _load_jobs(dlq_sessions)
    if case == "missing":
        assert jobs == {}
    elif case == "non_auth":
        row = jobs[target_hash]
        assert row.job_type == _OTHER_TASK
        assert row.payload == seeded_payload
        assert row.error_message == "Non-auth failure"
        assert row.status == "pending"
        _assert_same_instant(row.next_retry_at, _NEXT_RETRY)
    else:
        row = jobs[target_hash]
        assert row.payload == _EXPECTED_QUARANTINED
        assert row.error_message == "Already tombstoned"
        assert row.status == "pending"
        _assert_same_instant(row.next_retry_at, _NEXT_RETRY)


@pytest.mark.asyncio
async def test_compare_and_quarantine_leaves_unexpired_auth_row_untouched(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    target_hash = "5" * 64
    unexpired = _auth_payload(_NOW + timedelta(minutes=10))
    await _seed(dlq_sessions, [_make_job(target_hash, _AUTH_EMAIL_JOB_TYPE, unexpired)])
    observed, should_quarantine = _tracking_predicate()
    update_attempts = 0

    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(
            stmt: object, *args: object, **kwargs: object
        ) -> object:
            nonlocal update_attempts
            if (
                isinstance(stmt, Update)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                update_attempts += 1
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        changed = await DeadLetterQueue(session)._compare_and_quarantine(
            target_hash, should_quarantine
        )
        await session.commit()

    assert changed is False
    assert observed == [unexpired]
    assert update_attempts == 0

    row = (await _load_jobs(dlq_sessions))[target_hash]
    assert row.payload == unexpired
    assert row.error_message == "Historical delivery failure"
    assert row.status == "pending"
    _assert_same_instant(row.next_retry_at, _NEXT_RETRY)


@pytest.mark.asyncio
async def test_compare_and_quarantine_retries_when_payload_changes_to_qualifying_value(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    target_hash = "6" * 64
    expired_first = _auth_payload(_NOW - timedelta(minutes=5))
    expired_second = _auth_payload(_NOW - timedelta(minutes=1))
    await _seed(
        dlq_sessions,
        [
            _make_job(
                target_hash,
                _AUTH_EMAIL_JOB_TYPE,
                expired_first,
                error_message="First failure",
            )
        ],
    )
    observed, should_quarantine = _tracking_predicate()
    update_attempts = 0

    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(
            stmt: object, *args: object, **kwargs: object
        ) -> object:
            nonlocal update_attempts
            if (
                isinstance(stmt, Update)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                update_attempts += 1
                if update_attempts == 1:
                    await real_execute(
                        update(DeadLetterJob)
                        .where(DeadLetterJob.job_hash == target_hash)
                        .values(
                            payload=expired_second,
                            error_message="Second failure",
                        )
                    )
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        changed = await DeadLetterQueue(session)._compare_and_quarantine(
            target_hash, should_quarantine
        )
        await session.commit()

    assert changed is True
    assert update_attempts == 2
    assert observed == [expired_first, expired_second]

    row = (await _load_jobs(dlq_sessions))[target_hash]
    assert row.payload == _EXPECTED_QUARANTINED
    assert row.error_message == _EXPECTED_QUARANTINED
    assert row.status == "failed"
    assert row.next_retry_at is None
    assert row.retry_count == 1
    assert row.max_retries == 4


@pytest.mark.asyncio
async def test_compare_and_quarantine_stops_when_payload_changes_to_unexpired_value(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    target_hash = "7" * 64
    expired = _auth_payload(_NOW - timedelta(minutes=3))
    unexpired = _auth_payload(_NOW + timedelta(minutes=15))
    await _seed(
        dlq_sessions,
        [
            _make_job(
                target_hash,
                _AUTH_EMAIL_JOB_TYPE,
                expired,
                error_message="Expired failure",
            )
        ],
    )
    observed, should_quarantine = _tracking_predicate()
    update_attempts = 0

    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(
            stmt: object, *args: object, **kwargs: object
        ) -> object:
            nonlocal update_attempts
            if (
                isinstance(stmt, Update)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                update_attempts += 1
                if update_attempts == 1:
                    await real_execute(
                        update(DeadLetterJob)
                        .where(DeadLetterJob.job_hash == target_hash)
                        .values(payload=unexpired)
                    )
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        changed = await DeadLetterQueue(session)._compare_and_quarantine(
            target_hash, should_quarantine
        )
        await session.commit()

    assert changed is False
    assert update_attempts == 1
    assert observed == [expired, unexpired]

    row = (await _load_jobs(dlq_sessions))[target_hash]
    assert row.payload == unexpired
    assert row.error_message == "Expired failure"
    assert row.status == "pending"
    _assert_same_instant(row.next_retry_at, _NEXT_RETRY)


@pytest.mark.asyncio
async def test_compare_and_quarantine_stops_when_job_type_changes_before_update(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    target_hash = "8" * 64
    expired = _auth_payload(_NOW - timedelta(minutes=3))
    await _seed(
        dlq_sessions,
        [
            _make_job(
                target_hash,
                _AUTH_EMAIL_JOB_TYPE,
                expired,
                error_message="Initial failure",
            )
        ],
    )
    observed, should_quarantine = _tracking_predicate()
    update_attempts = 0

    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(
            stmt: object, *args: object, **kwargs: object
        ) -> object:
            nonlocal update_attempts
            if (
                isinstance(stmt, Update)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                update_attempts += 1
                if update_attempts == 1:
                    await real_execute(
                        update(DeadLetterJob)
                        .where(DeadLetterJob.job_hash == target_hash)
                        .values(job_type=_OTHER_TASK)
                    )
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        changed = await DeadLetterQueue(session)._compare_and_quarantine(
            target_hash, should_quarantine
        )
        await session.commit()

    assert changed is False
    assert update_attempts == 1
    assert observed == [expired]

    row = (await _load_jobs(dlq_sessions))[target_hash]
    assert row.job_type == _OTHER_TASK
    assert row.payload == expired
    assert row.error_message == "Initial failure"
    assert row.status == "pending"
    _assert_same_instant(row.next_retry_at, _NEXT_RETRY)


@pytest.mark.asyncio
async def test_compare_and_quarantine_raises_when_row_still_qualifies_after_retries(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    target_hash = "9" * 64
    expired = _auth_payload(_NOW - timedelta(minutes=4))
    await _seed(
        dlq_sessions,
        [
            _make_job(
                target_hash,
                _AUTH_EMAIL_JOB_TYPE,
                expired,
                error_message="Still failing",
            )
        ],
    )
    observed, should_quarantine = _tracking_predicate()
    update_attempts = 0

    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(
            stmt: object, *args: object, **kwargs: object
        ) -> object:
            nonlocal update_attempts
            if (
                isinstance(stmt, Update)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                update_attempts += 1
                return SimpleNamespace(rowcount=0)
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        with pytest.raises(DeadLetterQuarantineContentionError) as exc_info:
            await DeadLetterQueue(session)._compare_and_quarantine(
                target_hash, should_quarantine
            )

    assert str(exc_info.value) == _EXPECTED_CONTENTION_MESSAGE
    assert update_attempts == 3
    assert observed == [expired, expired, expired, expired]

    row = (await _load_jobs(dlq_sessions))[target_hash]
    assert row.payload == expired
    assert row.error_message == "Still failing"
    assert row.status == "pending"
    _assert_same_instant(row.next_retry_at, _NEXT_RETRY)


@pytest.mark.asyncio
@pytest.mark.parametrize("resolution", ["deleted", "already_quarantined", "unexpired"])
async def test_compare_and_quarantine_returns_false_when_row_resolves_after_retries(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
    resolution: str,
) -> None:
    target_hash = "a" * 64
    expired = _auth_payload(_NOW - timedelta(minutes=4))
    unexpired = _auth_payload(_NOW + timedelta(minutes=20))
    await _seed(
        dlq_sessions,
        [
            _make_job(
                target_hash,
                _AUTH_EMAIL_JOB_TYPE,
                expired,
                error_message="Original failure",
            )
        ],
    )
    observed, should_quarantine = _tracking_predicate()
    update_attempts = 0

    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(
            stmt: object, *args: object, **kwargs: object
        ) -> object:
            nonlocal update_attempts
            if (
                isinstance(stmt, Update)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                update_attempts += 1
                if update_attempts == 3:
                    if resolution == "deleted":
                        await real_execute(
                            delete(DeadLetterJob).where(
                                DeadLetterJob.job_hash == target_hash
                            )
                        )
                    elif resolution == "already_quarantined":
                        await real_execute(
                            update(DeadLetterJob)
                            .where(DeadLetterJob.job_hash == target_hash)
                            .values(
                                payload=_QUARANTINED_AUTH_PAYLOAD,
                                error_message="Peer quarantined",
                                status="failed",
                                next_retry_at=None,
                            )
                        )
                    else:
                        await real_execute(
                            update(DeadLetterJob)
                            .where(DeadLetterJob.job_hash == target_hash)
                            .values(payload=unexpired)
                        )
                return SimpleNamespace(rowcount=0)
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        changed = await DeadLetterQueue(session)._compare_and_quarantine(
            target_hash, should_quarantine
        )
        await session.commit()

    assert changed is False
    assert update_attempts == 3

    jobs = await _load_jobs(dlq_sessions)
    if resolution == "deleted":
        assert observed == [expired, expired, expired]
        assert jobs == {}
    elif resolution == "already_quarantined":
        assert observed == [expired, expired, expired]
        row = jobs[target_hash]
        assert row.payload == _EXPECTED_QUARANTINED
        assert row.error_message == "Peer quarantined"
        assert row.status == "failed"
        assert row.next_retry_at is None
    else:
        assert observed == [expired, expired, expired, unexpired]
        row = jobs[target_hash]
        assert row.payload == unexpired
        assert row.error_message == "Original failure"
        assert row.status == "pending"
        _assert_same_instant(row.next_retry_at, _NEXT_RETRY)


@pytest.mark.asyncio
async def test_compare_and_quarantine_treats_missing_rowcount_as_zero(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    target_hash = "b" * 64
    expired = _auth_payload(_NOW - timedelta(minutes=6))
    await _seed(
        dlq_sessions,
        [
            _make_job(
                target_hash,
                _AUTH_EMAIL_JOB_TYPE,
                expired,
                error_message="Unconfirmed failure",
            )
        ],
    )
    observed, should_quarantine = _tracking_predicate()
    update_attempts = 0

    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(
            stmt: object, *args: object, **kwargs: object
        ) -> object:
            nonlocal update_attempts
            if (
                isinstance(stmt, Update)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                update_attempts += 1
                return SimpleNamespace()
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        with pytest.raises(DeadLetterQuarantineContentionError) as exc_info:
            await DeadLetterQueue(session)._compare_and_quarantine(
                target_hash, should_quarantine
            )

    assert str(exc_info.value) == _EXPECTED_CONTENTION_MESSAGE
    assert update_attempts == 3
    assert observed == [expired, expired, expired, expired]

    row = (await _load_jobs(dlq_sessions))[target_hash]
    assert row.payload == expired
    assert row.error_message == "Unconfirmed failure"
    assert row.status == "pending"
    _assert_same_instant(row.next_retry_at, _NEXT_RETRY)
