from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
import pytest_asyncio
from sqlalchemy import select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.sql import Update

import app.services.auth_service as auth_module
import app.services.password_reset_cleanup as cleanup_module
import app.tasks.email as email_tasks
import app.workers.dead_letter_queue as dlq_module
from app.models import PasswordResetToken, User
from app.models.dead_letter import DeadLetterJob
from app.services.password_reset_cleanup import cleanup_stale_password_reset_tokens
from app.workers.dead_letter_queue import (
    _QUARANTINED_AUTH_PAYLOAD,
    DeadLetterQuarantineContentionError,
    DeadLetterQueue,
)

_AUTH_TASK = "app.tasks.email.send_auth_email"
_OTHER_TASK = "app.tasks.other.noop"
_SEALING_INPUT = "synthetic-" + uuid.uuid4().hex
_MARKER = "synthetic-" + uuid.uuid4().hex
_LINK = f"https://portal.example.test/reset-password#token={_MARKER}"
_NOW = datetime(2026, 11, 29, 12, 0, tzinfo=UTC)
_CREATED = datetime(2026, 1, 1, tzinfo=UTC)


@pytest_asyncio.fixture
async def dlq_sessions() -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", hide_parameters=True)
    try:
        async with engine.begin() as connection:
            await connection.run_sync(DeadLetterJob.__table__.create)
            await connection.run_sync(User.__table__.create)
            await connection.run_sync(PasswordResetToken.__table__.create)
        yield async_sessionmaker(engine, expire_on_commit=False)
    finally:
        await engine.dispose()


@pytest.fixture(autouse=True)
def _auth_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(auth_module, "_token_hmac_secret", lambda: _SEALING_INPUT)


def _native_envelope(expires_at: datetime) -> str:
    return email_tasks.seal_auth_email_link(_LINK, expires_at, _SEALING_INPUT)


def _legacy_envelope() -> str:
    legacy = json.dumps(
        {
            "kind": "auth-email-legacy-v1",
            "link": _LINK,
            "encrypted_link_present": False,
        }
    )
    cipher = email_tasks._auth_email_cipher(_SEALING_INPUT)
    return cipher.encrypt(legacy.encode("utf-8")).decode("ascii")


def _auth_payload(envelope: str, *, sealed: bool = True) -> str:
    kwargs: dict[str, Any] = {"encrypted_link": True} if sealed else {}
    return json.dumps({"args": ["student@example.test", envelope], "kwargs": kwargs})


def _job(job_hash: str, job_type: str, payload: str) -> DeadLetterJob:
    return DeadLetterJob(
        job_type=job_type,
        job_hash=job_hash,
        payload=payload,
        error_message="Historical delivery failure",
        status="pending",
        retry_count=1,
        max_retries=4,
        next_retry_at=_NOW + timedelta(hours=1),
        created_at=_CREATED,
        updated_at=_CREATED,
    )


async def _seed(
    sessions: async_sessionmaker[AsyncSession], rows: list[DeadLetterJob]
) -> None:
    async with sessions() as session:
        session.add_all(rows)
        await session.commit()


async def _payloads(
    sessions: async_sessionmaker[AsyncSession],
) -> dict[str, str]:
    async with sessions() as session:
        result = await session.execute(
            select(DeadLetterJob.job_hash, DeadLetterJob.payload)
        )
        return {row.job_hash: row.payload for row in result}


async def _sweep(
    sessions: async_sessionmaker[AsyncSession], *, limit: int = 500
) -> int:
    async with sessions() as session:
        count = await DeadLetterQueue(session).quarantine_expired_auth_payloads(
            now=_NOW, limit=limit
        )
        await session.commit()
    return count


_UNDUE_CASES: dict[str, str] = {
    "unexpired": _auth_payload(_native_envelope(_NOW + timedelta(minutes=5))),
}

_DUE_CASES: dict[str, str] = {
    "expired": _auth_payload(_native_envelope(_NOW - timedelta(minutes=1))),
    "expires_exactly_now": _auth_payload(_native_envelope(_NOW)),
    "legacy_without_expiry": _auth_payload(_legacy_envelope()),
    "undecryptable_envelope": _auth_payload("not-a-fernet-token"),
    "plaintext_link_unsealed": _auth_payload(_LINK, sealed=False),
    "naive_expiry": _auth_payload(
        email_tasks._auth_email_cipher(_SEALING_INPUT)
        .encrypt(
            json.dumps({"link": _LINK, "expires_at": "2026-11-29T13:00:00"}).encode(
                "utf-8"
            )
        )
        .decode("ascii")
    ),
    "not_json": "{not json",
    "json_not_object": "[1]",
    "missing_link_argument": json.dumps({"args": [], "kwargs": {}}),
}


@pytest.mark.asyncio
@pytest.mark.parametrize("case", sorted(_DUE_CASES))
async def test_expired_or_unreadable_auth_payload_is_quarantined(
    dlq_sessions: async_sessionmaker[AsyncSession], case: str
) -> None:
    job_hash = "d" * 63 + "1"
    await _seed(dlq_sessions, [_job(job_hash, _AUTH_TASK, _DUE_CASES[case])])

    assert await _sweep(dlq_sessions) == 1

    stored = await _payloads(dlq_sessions)
    assert stored[job_hash] == _QUARANTINED_AUTH_PAYLOAD
    assert _MARKER not in stored[job_hash]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", sorted(_UNDUE_CASES))
async def test_unexpired_auth_payload_stays_untouched(
    dlq_sessions: async_sessionmaker[AsyncSession], case: str
) -> None:
    job_hash = "e" * 63 + "2"
    payload = _UNDUE_CASES[case]
    await _seed(dlq_sessions, [_job(job_hash, _AUTH_TASK, payload)])

    assert await _sweep(dlq_sessions) == 0

    assert (await _payloads(dlq_sessions))[job_hash] == payload


@pytest.mark.asyncio
async def test_non_auth_job_is_untouched(
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    job_hash = "f" * 63 + "3"
    payload = json.dumps({"args": [], "kwargs": {"expires_at": "2000-01-01"}})
    await _seed(dlq_sessions, [_job(job_hash, _OTHER_TASK, payload)])

    assert await _sweep(dlq_sessions) == 0

    assert (await _payloads(dlq_sessions))[job_hash] == payload


@pytest.mark.asyncio
async def test_already_quarantined_row_is_not_selected(
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    job_hash = "a" * 63 + "4"
    await _seed(dlq_sessions, [_job(job_hash, _AUTH_TASK, _QUARANTINED_AUTH_PAYLOAD)])

    assert await _sweep(dlq_sessions) == 0

    assert (await _payloads(dlq_sessions))[job_hash] == _QUARANTINED_AUTH_PAYLOAD


@pytest.mark.asyncio
async def test_limit_caps_the_rows_examined(
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    due = _DUE_CASES["expired"]
    await _seed(
        dlq_sessions,
        [_job(f"{index:064x}", _AUTH_TASK, due) for index in range(3)],
    )

    assert await _sweep(dlq_sessions, limit=2) == 2

    remaining = [
        payload
        for payload in (await _payloads(dlq_sessions)).values()
        if payload == due
    ]
    assert len(remaining) == 1


@pytest.mark.asyncio
async def test_sweep_logs_only_the_count(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    logger = MagicMock()
    monkeypatch.setattr(dlq_module, "logger", logger)
    await _seed(
        dlq_sessions,
        [_job("9" * 64, _AUTH_TASK, _DUE_CASES["expired"])],
    )

    assert await _sweep(dlq_sessions) == 1

    logger.info.assert_called_once()
    assert logger.info.call_args.args[1:] == (1,)
    logged = repr(logger.info.call_args) + repr(logger.warning.call_args_list)
    assert _MARKER not in logged
    assert "student@example.test" not in logged


@pytest.mark.asyncio
async def test_sweep_without_due_rows_logs_nothing(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    logger = MagicMock()
    monkeypatch.setattr(dlq_module, "logger", logger)

    assert await _sweep(dlq_sessions) == 0

    logger.info.assert_not_called()


@pytest.mark.asyncio
async def test_sweep_fails_closed_when_token_secret_is_missing(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    def missing_secret() -> str:
        raise RuntimeError("TOKEN_HMAC_SECRET must be set")

    monkeypatch.setattr(auth_module, "_token_hmac_secret", missing_secret)
    job_hash = "7" * 64
    await _seed(dlq_sessions, [_job(job_hash, _AUTH_TASK, _DUE_CASES["expired"])])

    with pytest.raises(RuntimeError):
        await _sweep(dlq_sessions)

    assert (await _payloads(dlq_sessions))[job_hash] == _DUE_CASES["expired"]


@pytest.mark.asyncio
async def test_cleanup_runs_dlq_step_after_token_cleanup(
    monkeypatch: pytest.MonkeyPatch,
    db_session: AsyncSession,
) -> None:
    sweep = AsyncMock(return_value=0)
    monkeypatch.setattr(DeadLetterQueue, "quarantine_expired_auth_payloads", sweep)

    deleted = await cleanup_stale_password_reset_tokens(db=db_session, now=_NOW)

    assert deleted == 0
    sweep.assert_awaited_once_with(now=_NOW)


@pytest.mark.asyncio
async def test_cleanup_quarantines_expired_rows_through_the_real_step(
    db_session: AsyncSession,
) -> None:
    job_hash = "c" * 64
    db_session.add(_job(job_hash, _AUTH_TASK, _DUE_CASES["expired"]))
    await db_session.commit()

    await cleanup_stale_password_reset_tokens(db=db_session, now=_NOW)

    row = await db_session.execute(
        select(DeadLetterJob.payload).where(DeadLetterJob.job_hash == job_hash)
    )
    assert row.scalar_one() == _QUARANTINED_AUTH_PAYLOAD


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        SQLAlchemyError("synthetic database failure"),
        DeadLetterQuarantineContentionError(),
        RuntimeError("synthetic missing secret"),
    ],
    ids=["database", "contention", "missing_secret"],
)
async def test_cleanup_survives_dlq_step_failure(
    monkeypatch: pytest.MonkeyPatch,
    db_session: AsyncSession,
    failure: Exception,
) -> None:
    logger = MagicMock()
    monkeypatch.setattr(cleanup_module, "logger", logger)
    monkeypatch.setattr(
        DeadLetterQueue,
        "quarantine_expired_auth_payloads",
        AsyncMock(side_effect=failure),
    )
    user = User(email="reset-quarantine@example.com", hashed_password="x")
    db_session.add(user)
    await db_session.flush()
    db_session.add(
        PasswordResetToken(
            user_id=user.id,
            token_hash="expired-" + uuid.uuid4().hex,
            expires_at=_NOW - timedelta(minutes=1),
            used=False,
            created_at=_NOW - timedelta(minutes=60),
        )
    )
    await db_session.commit()

    deleted = await cleanup_stale_password_reset_tokens(db=db_session, now=_NOW)

    assert deleted == 1
    logger.warning.assert_called_once()
    assert logger.warning.call_args.args[1:] == (type(failure).__name__,)


def _targets_hash(stmt: Update, target_hash: str) -> bool:
    params = stmt.compile().params.values()
    return any(
        value == target_hash
        or (isinstance(value, list | tuple) and target_hash in value)
        for value in params
    )


@pytest.mark.asyncio
async def test_partial_batch_contention_does_not_rewrite_or_recount_quarantined_row(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    job_hash_1 = "1" * 64
    job_hash_2 = "2" * 64
    due = _DUE_CASES["expired"]
    unexpired = _UNDUE_CASES["unexpired"]
    await _seed(
        dlq_sessions,
        [
            _job(job_hash_1, _AUTH_TASK, due),
            _job(job_hash_2, _AUTH_TASK, due),
        ],
    )

    updates_for_first = 0
    contended = False
    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(stmt: Any, *args: Any, **kwargs: Any) -> Any:
            nonlocal contended, updates_for_first
            if (
                getattr(stmt, "is_update", False)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                if not contended:
                    contended = True
                    # Simulate a competing writer moving the second row to an unexpired
                    # payload just before the batch UPDATE executes, so rowcount is 1.
                    await real_execute(
                        update(DeadLetterJob)
                        .where(DeadLetterJob.job_hash == job_hash_2)
                        .values(payload=unexpired)
                    )
                if _targets_hash(stmt, job_hash_1):
                    updates_for_first += 1
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        count = await DeadLetterQueue(session).quarantine_expired_auth_payloads(
            now=_NOW, limit=500
        )
        await session.commit()

    stored = await _payloads(dlq_sessions)
    assert contended is True
    assert count == 1
    assert updates_for_first == 1
    assert stored[job_hash_1] == _QUARANTINED_AUTH_PAYLOAD
    assert stored[job_hash_2] == unexpired


@pytest.mark.asyncio
async def test_final_cas_contention_returns_zero_when_row_already_quarantined(
    monkeypatch: pytest.MonkeyPatch,
    dlq_sessions: async_sessionmaker[AsyncSession],
) -> None:
    job_hash = "3" * 64
    await _seed(dlq_sessions, [_job(job_hash, _AUTH_TASK, _DUE_CASES["expired"])])

    cas_updates = 0
    async with dlq_sessions() as session:
        real_execute = session.execute

        async def _wrapped_execute(stmt: Any, *args: Any, **kwargs: Any) -> Any:
            nonlocal cas_updates
            if (
                getattr(stmt, "is_update", False)
                and str(stmt.table) == DeadLetterJob.__tablename__
            ):
                cas_updates += 1
                if cas_updates == 1:
                    # Force the batch UPDATE to return 0 rows so fallback CAS runs.
                    return SimpleNamespace(rowcount=0)
                if cas_updates == 4:
                    # Simulate a competing writer finishing quarantine on the last CAS attempt.
                    await real_execute(
                        update(DeadLetterJob)
                        .where(DeadLetterJob.job_hash == job_hash)
                        .values(payload=_QUARANTINED_AUTH_PAYLOAD)
                    )
                    return SimpleNamespace(rowcount=0)
                return SimpleNamespace(rowcount=0)
            return await real_execute(stmt, *args, **kwargs)

        monkeypatch.setattr(session, "execute", _wrapped_execute)
        count = await DeadLetterQueue(session).quarantine_expired_auth_payloads(
            now=_NOW, limit=500
        )
        await session.commit()

    assert cas_updates == 4
    assert count == 0
    assert (await _payloads(dlq_sessions))[job_hash] == _QUARANTINED_AUTH_PAYLOAD
