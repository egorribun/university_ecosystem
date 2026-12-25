"""Behavioral tests for app/workers/dead_letter_queue.py.

Covers DeadLetterQueue, compute_job_hash, check_duplicate_job,
mark_job_retrying, mark_job_completed, mark_job_failed, get_queue_stats,
cleanup_completed_jobs.
"""

from __future__ import annotations

import hashlib
import json
import secrets
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import pytest_asyncio
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

import app.workers.dead_letter_queue as dlq_module
from app.models.dead_letter import DeadLetterJob, JobStatus
from app.services import auth_service
from app.tasks.email import seal_auth_email_link
from app.workers.dead_letter_queue import (
    DeadLetterPlaintextLinkError,
    DeadLetterQueue,
    compute_job_hash,
)
from tests.helpers.log_events import captured_log_events

# ---------------------------------------------------------------------------
# compute_job_hash
# ---------------------------------------------------------------------------


def test_compute_job_hash_is_stable():
    h1 = compute_job_hash("SendEmail", {"to": "a@b.com", "subject": "Hi"})
    h2 = compute_job_hash("SendEmail", {"subject": "Hi", "to": "a@b.com"})
    assert h1 == h2  # keys sorted, so same hash


def test_compute_job_hash_differs_on_type():
    h1 = compute_job_hash("SendEmail", {"x": 1})
    h2 = compute_job_hash("SendSMS", {"x": 1})
    assert h1 != h2


def test_compute_job_hash_differs_on_payload():
    h1 = compute_job_hash("Foo", {"a": 1})
    h2 = compute_job_hash("Foo", {"a": 2})
    assert h1 != h2


def test_compute_job_hash_returns_64_hex_chars():
    h = compute_job_hash("T", {})
    assert len(h) == 64
    assert all(c in "0123456789abcdef" for c in h)


# ---------------------------------------------------------------------------
# check_duplicate_job
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# DeadLetterQueue.add_failed_job
# ---------------------------------------------------------------------------


def make_dlq(session: AsyncMock | None = None) -> DeadLetterQueue:
    if session is None:
        session = AsyncMock()
    return DeadLetterQueue(session)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "unsafe_name",
    [
        "https://portal.example.test/reset#token=plaintext-value",
        "https://portal.example.test/reset%3Ftoken%3Dplaintext-value",
        "https://portal.example.test/reset?x=1&amp;ToKeN&#61;plaintext-value",
    ],
)
@pytest.mark.parametrize("reopen_existing", [False, True])
async def test_auth_failed_job_rejects_plaintext_links_in_other_fields(
    monkeypatch: pytest.MonkeyPatch, unsafe_name: str, reopen_existing: bool
) -> None:
    from app.services import auth_service
    from app.tasks.email import _read_auth_email_link

    secret = secrets.token_hex(32)
    monkeypatch.setattr(auth_service, "_token_hmac_secret", lambda: secret)
    job_type = "app.tasks.email.send_auth_email"
    link = "https://portal.example.test/reset#token=sealed-value"

    # A normal auth job is accepted and its link remains decryptable after sealing.
    control_session = AsyncMock()
    control_session.execute.return_value = MagicMock(
        scalar_one_or_none=MagicMock(return_value=None)
    )
    control_session.add = MagicMock()
    control = await make_dlq(control_session).add_failed_job(
        job_type,
        {"args": ["student@example.test", link, "Student"], "kwargs": {}},
        "failed",
    )
    assert control is not None
    protected = json.loads(control.payload)
    assert link not in control.payload
    assert protected["kwargs"]["encrypted_link"] is True
    assert _read_auth_email_link(protected["args"][1], secret)[0] == link
    assert control.status == JobStatus.PENDING.value
    control_session.add.assert_called_once_with(control)
    control_session.flush.assert_awaited_once()

    payload = {"args": ["student@example.test", link, unsafe_name], "kwargs": {}}
    previous = (
        DeadLetterJob(
            job_type=job_type,
            job_hash=compute_job_hash(job_type, payload),
            payload='{"previous": "safe"}',
            status=JobStatus.COMPLETED.value,
            retry_count=2,
            max_retries=3,
            error_message="previous failure",
        )
        if reopen_existing
        else None
    )
    session = AsyncMock()
    session.execute.return_value = MagicMock(
        scalar_one_or_none=MagicMock(return_value=previous)
    )
    session.add = MagicMock()

    with pytest.raises(DeadLetterPlaintextLinkError) as exc_info:
        await make_dlq(session).add_failed_job(job_type, payload, "failed")

    assert str(exc_info.value) == "Dead-letter payload carries a plaintext token link"
    assert "plaintext-value" not in str(exc_info.value)
    session.execute.assert_awaited_once()
    session.add.assert_not_called()
    session.flush.assert_not_awaited()
    session.commit.assert_not_awaited()
    if previous is not None:
        assert previous.status == JobStatus.COMPLETED.value
        assert previous.payload == '{"previous": "safe"}'
        assert previous.retry_count == 2
        assert previous.max_retries == 3
        assert previous.error_message == "previous failure"


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [JobStatus.PENDING.value, JobStatus.RETRYING.value])
async def test_add_failed_job_returns_none_on_active_duplicate(status: str):
    session = AsyncMock()
    existing_result = MagicMock()
    duplicate = MagicMock(status=status, error_message=None)
    existing_result.scalar_one_or_none.return_value = duplicate
    session.execute.return_value = existing_result
    session.add = MagicMock()
    session.flush = AsyncMock()
    session.commit = AsyncMock()
    session.rollback = AsyncMock()

    dlq = make_dlq(session)
    result = await dlq.add_failed_job("MyJob", {"k": "v"}, "error!")

    assert result is None
    session.execute.assert_awaited_once()
    session.add.assert_not_called()
    session.flush.assert_not_awaited()
    session.commit.assert_not_awaited()
    session.rollback.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [JobStatus.COMPLETED.value, JobStatus.FAILED.value])
async def test_add_failed_job_reopens_terminal_duplicate(status: str):
    session = AsyncMock()
    existing_result = MagicMock()
    previous_job = MagicMock(
        status=status,
        retry_count=3,
        max_retries=3,
    )
    existing_result.scalar_one_or_none.return_value = previous_job
    session.execute.return_value = existing_result
    session.add = MagicMock()
    session.flush = AsyncMock()

    result = await make_dlq(session).add_failed_job(
        "MyJob", {"k": "v"}, "new error", max_retries=5
    )

    assert result is previous_job
    assert previous_job.status == JobStatus.PENDING.value
    assert previous_job.retry_count == 0
    assert previous_job.max_retries == 5
    assert previous_job.payload == '{"k": "v"}'
    assert previous_job.error_message == "new error"
    assert previous_job.next_retry_at is not None
    session.add.assert_not_called()
    session.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_add_failed_job_creates_new_job():
    session = AsyncMock()
    existing_result = MagicMock()
    existing_result.scalar_one_or_none.return_value = None  # no duplicate
    session.execute.return_value = existing_result
    session.add = MagicMock()
    session.flush = AsyncMock()

    dlq = make_dlq(session)

    # `select(DeadLetterJob)` calls SQLAlchemy column validation before the mock
    # is used.  Patch both `select` (a module-level import) and `DeadLetterJob`
    # so neither touches real SQLAlchemy coercion machinery.
    with (
        patch("app.workers.dead_letter_queue.select") as mock_select,
        patch("app.workers.dead_letter_queue.DeadLetterJob") as mock_job_cls,
    ):
        mock_select.return_value = MagicMock()  # select(...) → plain mock chain
        mock_instance = MagicMock()
        mock_job_cls.return_value = mock_instance
        await dlq.add_failed_job("MyJob", {"k": "v"}, "bad error", max_retries=5)

    session.add.assert_called_once()
    session.flush.assert_called_once()


# ---------------------------------------------------------------------------
# DeadLetterQueue.get_jobs_ready_for_retry
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_jobs_ready_for_retry_returns_list():
    session = AsyncMock()
    job1 = MagicMock()
    job2 = MagicMock()
    result = MagicMock()
    result.scalars.return_value.all.return_value = [job1, job2]
    session.execute.return_value = result

    dlq = make_dlq(session)
    jobs = await dlq.get_jobs_ready_for_retry(limit=5)
    assert jobs == [job1, job2]


@pytest.mark.asyncio
async def test_get_jobs_ready_for_retry_empty():
    session = AsyncMock()
    result = MagicMock()
    result.scalars.return_value.all.return_value = []
    session.execute.return_value = result

    dlq = make_dlq(session)
    jobs = await dlq.get_jobs_ready_for_retry()
    assert jobs == []


# ---------------------------------------------------------------------------
# DeadLetterQueue.mark_job_retrying
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_mark_job_retrying_increments_count_and_flushes():
    session = AsyncMock()
    session.flush = AsyncMock()
    dlq = make_dlq(session)

    job = MagicMock()
    job.retry_count = 0

    await dlq.mark_job_retrying(job)

    assert job.status == JobStatus.RETRYING.value
    assert job.retry_count == 1
    session.flush.assert_called_once()


# ---------------------------------------------------------------------------
# DeadLetterQueue.mark_job_completed
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_mark_job_completed_sets_status_and_flushes():
    session = AsyncMock()
    session.flush = AsyncMock()
    dlq = make_dlq(session)

    job = MagicMock()
    job.job_type = "MyJob"
    job.job_hash = "a" * 16
    job.retry_count = 2

    await dlq.mark_job_completed(job)

    assert job.status == JobStatus.COMPLETED.value
    session.flush.assert_called_once()


# ---------------------------------------------------------------------------
# DeadLetterQueue.mark_job_failed
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# DeadLetterQueue.get_queue_stats
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_queue_stats_aggregates_correctly():
    session = AsyncMock()

    row1 = MagicMock()
    row1.status = JobStatus.PENDING.value
    row1.count = 5

    row2 = MagicMock()
    row2.status = JobStatus.FAILED.value
    row2.count = 2

    result = MagicMock()
    result.__iter__ = MagicMock(return_value=iter([row1, row2]))
    session.execute.return_value = result

    dlq = make_dlq(session)
    stats = await dlq.get_queue_stats()

    assert stats[JobStatus.PENDING.value] == 5
    assert stats[JobStatus.FAILED.value] == 2
    assert stats[JobStatus.RETRYING.value] == 0
    assert stats[JobStatus.COMPLETED.value] == 0


# ---------------------------------------------------------------------------
# DeadLetterQueue.cleanup_completed_jobs
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cleanup_completed_jobs_returns_deleted_count():
    session = AsyncMock()
    session.flush = AsyncMock()

    delete_result = MagicMock()
    delete_result.rowcount = 7
    session.execute.return_value = delete_result

    dlq = make_dlq(session)
    deleted = await dlq.cleanup_completed_jobs(older_than_days=7)

    assert deleted == 7
    session.flush.assert_called_once()


@pytest.mark.asyncio
async def test_cleanup_completed_jobs_returns_zero_when_nothing_deleted():
    session = AsyncMock()
    session.flush = AsyncMock()

    delete_result = MagicMock()
    delete_result.rowcount = 0
    session.execute.return_value = delete_result

    dlq = make_dlq(session)
    deleted = await dlq.cleanup_completed_jobs()
    assert deleted == 0


# ---------------------------------------------------------------------------
# Behaviour against a real database, with a fixed clock
# ---------------------------------------------------------------------------

_NOW = datetime(2026, 5, 4, 12, 0, tzinfo=UTC)
_AUTH_TASK = "app.tasks.email.send_auth_email"
_SEALING_INPUT = "synthetic-" + secrets.token_hex(16)


class _Clock(datetime):
    """A fixed clock on a host whose local time is five hours ahead of UTC."""

    @classmethod
    def now(cls, tz=None):
        if tz is None:
            return (_NOW + timedelta(hours=5)).replace(tzinfo=None)
        return _NOW.astimezone(tz)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dlq_module, "datetime", _Clock)


@pytest.fixture
def sealing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(auth_service, "_token_hmac_secret", lambda: _SEALING_INPUT)


@pytest_asyncio.fixture
async def sessions(tmp_path) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{tmp_path / 'dlq.db'}", hide_parameters=True
    )
    try:
        async with engine.begin() as connection:
            await connection.run_sync(DeadLetterJob.__table__.create)
        yield async_sessionmaker(engine, expire_on_commit=False)
    finally:
        await engine.dispose()


def _row(job_hash: str, **values) -> DeadLetterJob:
    fields = {
        "job_type": "demo",
        "job_hash": job_hash,
        "payload": "{}",
        "status": JobStatus.PENDING.value,
        "next_retry_at": _NOW,
        "created_at": _NOW,
        "updated_at": _NOW,
    }
    return DeadLetterJob(**{**fields, **values})


async def _store(sessions, *rows: DeadLetterJob) -> None:
    async with sessions() as session:
        session.add_all(rows)
        await session.commit()


async def _rows(sessions) -> dict[str, DeadLetterJob]:
    async with sessions() as session:
        found = (await session.execute(select(DeadLetterJob))).scalars().all()
        return {row.job_hash: row for row in found}


async def test_new_failure_is_stored_ready_for_one_retry_a_minute_later(
    clock: None, sessions
) -> None:
    job_hash = hashlib.sha256(b'{"payload": {"a": 1}, "type": "demo"}').hexdigest()

    with captured_log_events(dlq_module) as events:
        async with sessions() as session:
            job = await DeadLetterQueue(session).add_failed_job(
                "demo", {"a": 1}, "broker unavailable"
            )
            await session.commit()
        assert job is not None
        assert job.next_retry_at == _NOW + timedelta(seconds=60)
        async with sessions() as session:
            again = await DeadLetterQueue(session).add_failed_job(
                "demo", {"a": 1}, "broker unavailable"
            )

    assert again is None
    (stored,) = (await _rows(sessions)).values()
    assert (stored.job_type, stored.job_hash) == ("demo", job_hash)
    assert json.loads(stored.payload) == {"a": 1}
    assert stored.error_message == "broker unavailable"
    assert (stored.status, stored.retry_count, stored.max_retries) == ("pending", 0, 3)
    assert stored.next_retry_at == (_NOW + timedelta(seconds=60)).replace(tzinfo=None)
    assert events == [
        {
            "event": "Added job to DLQ: type=%s, hash=%s, next_retry=%s",
            "positional_args": (
                "demo",
                job_hash[:8],
                (_NOW + timedelta(seconds=60)).isoformat(),
            ),
            "log_level": "info",
        },
        {
            "event": "Duplicate job detected, skipping: type=%s, hash=%s",
            "positional_args": ("demo", job_hash[:8]),
            "log_level": "debug",
        },
    ]


async def test_plaintext_link_of_another_task_is_reported_by_task_name(
    sessions,
) -> None:
    payload = {
        "link": f"https://portal.example.test/reset#token={secrets.token_hex(8)}"
    }

    with captured_log_events(dlq_module) as events:
        async with sessions() as session:
            job = await DeadLetterQueue(session).add_failed_job("demo", payload, "x")
            await session.commit()

    assert job is not None
    assert (job.status, job.next_retry_at) == ("failed", None)
    assert events[0] == {
        "event": "dlq_plaintext_link_quarantined: task=%s",
        "positional_args": ("demo",),
        "log_level": "warning",
    }


@pytest.mark.parametrize("link_token", ["XXXX", "opaque-value"])
async def test_error_repeating_the_link_token_on_its_own_is_not_stored(
    sealing: None, sessions, link_token: str
) -> None:
    link = f"https://portal.example.test/reset#token={link_token}"
    payload = {"args": ["student@example.test", link, "Student"], "kwargs": {}}

    async with sessions() as session:
        job = await DeadLetterQueue(session).add_failed_job(
            _AUTH_TASK, payload, f"rejected value {link_token}"
        )
        await session.commit()

    assert job is not None
    assert job.error_message == dlq_module._QUARANTINED_AUTH_PAYLOAD


async def test_auth_failure_is_judged_on_the_current_row_not_a_stale_copy(
    sealing: None, sessions
) -> None:
    link = "https://portal.example.test/reset#token=opaque-value"
    payload = {"args": ["student@example.test", link, "Student"], "kwargs": {}}
    async with sessions() as session:
        await DeadLetterQueue(session).add_failed_job(_AUTH_TASK, payload, "first")
        await session.commit()

    async with sessions() as worker:
        loaded = (await worker.execute(select(DeadLetterJob))).scalar_one()
        await worker.commit()
        async with sessions() as other:
            row = (await other.execute(select(DeadLetterJob))).scalar_one()
            row.status = JobStatus.COMPLETED.value
            await other.commit()

        job = await DeadLetterQueue(worker).add_failed_job(
            _AUTH_TASK, payload, "second"
        )
        await worker.commit()

    assert job is loaded
    (stored,) = (await _rows(sessions)).values()
    assert (stored.status, stored.error_message) == ("pending", "second")


@pytest.mark.parametrize(("layers", "status"), [(8, "pending"), (9, "failed")])
async def test_text_is_refused_only_when_eight_decoding_passes_are_not_enough(
    sessions, layers: int, status: str
) -> None:
    value = "%3B"
    for _ in range(layers - 1):
        value = value.replace("%", "%25")

    async with sessions() as session:
        job = await DeadLetterQueue(session).add_failed_job(
            "demo", {"note": value}, "boom"
        )
        await session.commit()

    assert job is not None
    assert job.status == status


async def test_due_jobs_come_oldest_first_and_only_ten_at_a_time(
    clock: None, sessions
) -> None:
    await _store(
        sessions,
        *(
            _row(f"due-{age:02d}", next_retry_at=_NOW - timedelta(minutes=age))
            for age in range(12)
        ),
        _row("later", next_retry_at=_NOW + timedelta(seconds=1)),
        _row("done", status=JobStatus.COMPLETED.value),
        _row("dead", status=JobStatus.FAILED.value),
    )

    async with sessions() as session:
        queue = DeadLetterQueue(session)
        ready = [job.job_hash for job in await queue.get_jobs_ready_for_retry()]
        every = await queue.get_jobs_ready_for_retry(limit=50)

    assert ready == [f"due-{age:02d}" for age in range(11, 1, -1)]
    assert [job.job_hash for job in every][-1] == "due-00"
    assert len(every) == 12


async def test_queue_statistics_count_every_status(sessions) -> None:
    await _store(
        sessions,
        _row("a"),
        _row("b"),
        _row("c", status=JobStatus.FAILED.value),
    )

    async with sessions() as session:
        stats = await DeadLetterQueue(session).get_queue_stats()

    assert stats == {"pending": 2, "retrying": 0, "failed": 1, "completed": 0}


async def _cleanup(sessions, **options) -> tuple[int, list[int]]:
    """Run the cleanup and report how many rows each statement removed."""
    batches: list[int] = []
    async with sessions() as session:
        execute = session.execute

        async def recording(statement):
            result = await execute(statement)
            batches.append(result.rowcount)
            return result

        session.execute = recording
        removed = await DeadLetterQueue(session).cleanup_completed_jobs(**options)
        await session.commit()
    return removed, batches


async def test_cleanup_removes_only_completed_jobs_older_than_a_week(
    clock: None, sessions
) -> None:
    week = timedelta(days=7)
    done = JobStatus.COMPLETED.value
    old = _NOW - week - timedelta(seconds=1)
    await _store(
        sessions,
        _row("old", status=done, updated_at=old),
        _row("boundary", status=done, updated_at=_NOW - week),
        _row("waiting", updated_at=old),
    )

    removed, _ = await _cleanup(sessions)

    assert removed == 1
    assert set(await _rows(sessions)) == {"boundary", "waiting"}


@pytest.mark.parametrize(
    ("batch_size", "batches"), [(2, [2, 2, 1]), (1, [1, 1, 1, 1, 1, 0])]
)
async def test_cleanup_deletes_in_bounded_statements(
    clock: None, sessions, batch_size: int, batches: list[int]
) -> None:
    await _store(
        sessions,
        *(
            _row(
                f"done-{index}",
                status=JobStatus.COMPLETED.value,
                updated_at=_NOW - timedelta(seconds=1),
            )
            for index in range(5)
        ),
    )

    assert await _cleanup(sessions, older_than_days=0, batch_size=batch_size) == (
        5,
        batches,
    )


async def test_cleanup_checks_its_limits(clock: None, sessions) -> None:
    async with sessions() as session:
        queue = DeadLetterQueue(session)
        assert await queue.cleanup_completed_jobs(older_than_days=36_500) == 0
        with pytest.raises(ValueError, match=r"^batch_size must be at least 1$"):
            await queue.cleanup_completed_jobs(batch_size=0)


async def test_retry_and_completion_are_stamped_and_reported(clock: None) -> None:
    job = _row("abcdefghij", retry_count=1, updated_at=None)
    queue = DeadLetterQueue(AsyncMock())

    await queue.mark_job_retrying(job)
    assert (job.retry_count, job.updated_at) == (2, _NOW)

    job.updated_at = None
    with captured_log_events(dlq_module) as events:
        await queue.mark_job_completed(job)

    assert job.updated_at == _NOW
    assert events == [
        {
            "event": "DLQ job completed: type=%s, hash=%s, retries=%d",
            "positional_args": ("demo", "abcdefgh", 2),
            "log_level": "info",
        }
    ]


async def _sweep(sessions, *, concurrent=None, **options) -> tuple[int, list[int]]:
    """Run the expiry sweep; report the rows matched by every update.

    ``concurrent`` runs before the second update, as another writer would.
    """
    updates: list[int] = []
    async with sessions() as session:
        execute = session.execute
        attempts = 0

        async def recording(statement):
            nonlocal attempts
            if not statement.is_update:
                return await execute(statement)
            attempts += 1
            if attempts == 2 and concurrent is not None:
                replacement = await concurrent(execute)
                if replacement is not None:
                    return replacement
            result = await execute(statement)
            updates.append(result.rowcount)
            return result

        session.execute = recording
        swept = await DeadLetterQueue(session).quarantine_expired_auth_payloads(
            now=_NOW, **options
        )
        await session.commit()
    return swept, updates


def _unsealed(index: int, **values) -> DeadLetterJob:
    return _row(
        f"auth-{index:04d}",
        job_type=_AUTH_TASK,
        payload=json.dumps({"args": [index], "kwargs": {}}),
        **values,
    )


async def test_sweep_takes_five_hundred_rows_in_statements_of_fifty(
    sealing: None, sessions
) -> None:
    await _store(sessions, *(_unsealed(index) for index in range(501)))

    with captured_log_events(dlq_module) as events:
        assert await _sweep(sessions) == (500, [50] * 10)

    assert events == [
        {
            "event": "Quarantined %d expired or unreadable auth payloads",
            "positional_args": (500,),
            "log_level": "info",
        }
    ]


async def test_sweep_window_holds_the_oldest_auth_rows_only(
    sealing: None, sessions
) -> None:
    await _store(
        sessions,
        _row("other", created_at=_NOW - timedelta(days=9)),
        _unsealed(1, created_at=_NOW - timedelta(days=1)),
        _unsealed(2, created_at=_NOW - timedelta(days=2)),
    )

    assert await _sweep(sessions, limit=1) == (1, [1])

    rows = await _rows(sessions)
    assert rows["auth-0002"].status == "failed"
    assert rows["auth-0001"].status == "pending"
    assert rows["other"].payload == "{}"


async def test_sweep_retries_row_by_row_when_a_chunk_update_misses(
    sealing: None, sessions
) -> None:
    await _store(sessions, *(_unsealed(index) for index in range(51)))

    async def lose_the_write(_execute):
        return SimpleNamespace(rowcount=0)

    swept, _ = await _sweep(sessions, concurrent=lose_the_write)

    assert swept == 51
    assert {row.status for row in (await _rows(sessions)).values()} == {"failed"}


async def test_sweep_does_not_count_a_row_that_was_repaired_meanwhile(
    sealing: None, sessions
) -> None:
    await _store(sessions, *(_unsealed(index) for index in range(51)))
    link = "https://portal.example.test/reset#token=opaque-value"
    sealed = seal_auth_email_link(link, _NOW + timedelta(hours=1), _SEALING_INPUT)
    repaired = json.dumps(
        {"args": ["student@example.test", sealed], "kwargs": {"encrypted_link": True}}
    )

    async def repair_the_last_row(execute):
        await execute(
            update(DeadLetterJob)
            .where(DeadLetterJob.job_hash == "auth-0050")
            .values(payload=repaired)
        )

    swept, updates = await _sweep(sessions, concurrent=repair_the_last_row)

    assert (swept, updates) == (50, [50, 0])
    assert (await _rows(sessions))["auth-0050"].payload == repaired


async def test_new_row_keeps_the_retry_budget_of_its_caller(sessions) -> None:
    async with sessions() as session:
        await DeadLetterQueue(session).add_failed_job("demo", {}, "x", max_retries=5)
        await session.commit()

    (stored,) = (await _rows(sessions)).values()
    assert stored.max_retries == 5
