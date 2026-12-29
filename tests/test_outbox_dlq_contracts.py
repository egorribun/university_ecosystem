"""Focused contracts for terminal outbox event handling."""

from __future__ import annotations

from datetime import UTC
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models.domain_events import StoredEvent
from app.workers import outbox


@pytest.mark.asyncio
async def test_dlq_records_utc_failure_time_for_non_mfa_events() -> None:
    """DLQ timestamps remain timezone-aware instead of silently becoming local."""

    event = SimpleNamespace(
        id=uuid4(),
        event_type="system.release",
        aggregate_type="Release",
        aggregate_id="release-1",
        payload={"version": "1.0.0"},
        error_count=5,
        processed_at=None,
    )
    db = MagicMock()

    await outbox.OutboxWorker(max_retries=5)._move_to_dlq(
        db, event, "RuntimeError: publication failed"
    )

    failed = db.add.call_args.args[0]
    assert failed.payload == {"version": "1.0.0"}
    assert failed.failed_at.tzinfo is UTC
    assert event.processed_at.tzinfo is UTC


@pytest.mark.asyncio
async def test_invalid_mfa_dlq_payload_logs_stable_event_id_field() -> None:
    """Malformed terminal MFA events are auditable without changing log keys."""

    event = SimpleNamespace(
        id=uuid4(),
        event_type="auth.mfa_email.requested",
        payload={"delivery_id": "not-a-uuid"},
        error_count=5,
        processed_at=None,
    )
    db = MagicMock()

    with patch.object(outbox.logger, "error") as log_error:
        with pytest.raises(RuntimeError, match="invalid MFA delivery id"):
            await outbox.OutboxWorker(max_retries=5)._move_to_dlq(
                db, event, "MfaDeliveryError: delivery failed"
            )

    log_error.assert_called_once_with(
        "OutboxWorker: terminal MFA event has invalid delivery id",
        extra={"event_id": str(event.id)},
    )


@pytest.mark.asyncio
async def test_terminal_mfa_dlq_clears_the_delivery_lease() -> None:
    delivery_id = uuid4()
    event = SimpleNamespace(
        id=uuid4(),
        event_type="auth.mfa_email.requested",
        aggregate_type="MfaChallenge",
        aggregate_id=str(uuid4()),
        payload={"delivery_id": str(delivery_id)},
        error_count=5,
        processed_at=None,
    )
    db = MagicMock()
    db.execute = AsyncMock()

    await outbox.OutboxWorker(max_retries=5)._move_to_dlq(
        db, event, "MfaDeliveryError: delivery failed"
    )

    statement = db.execute.await_args.args[0]
    params = statement.compile().params
    assert "mfa_email_deliveries.id =" in str(statement.compile()).lower()
    assert params["status"] == "cancelled"
    assert params["lease_token"] is None
    assert params["lease_expires_at"] is None
    status_sets = {
        tuple(value) for value in params.values() if isinstance(value, (list, tuple))
    }
    assert ("pending", "sending") in status_sets


@pytest.mark.asyncio
async def test_malformed_terminal_mfa_event_fails_without_blocking_successor(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A malformed terminal MFA row is marked failed so later events progress."""

    challenge_id = str(uuid4())
    first_id = uuid4()
    second_id = uuid4()
    db_session.add_all(
        [
            StoredEvent(
                id=first_id,
                event_type="auth.mfa_email.requested",
                aggregate_type="MfaChallenge",
                aggregate_id=challenge_id,
                payload={"delivery_id": "not-a-uuid"},
                sequence_number=1,
                error_count=4,
                status="pending",
                processed_at=None,
            ),
            StoredEvent(
                id=second_id,
                event_type="auth.mfa_email.requested",
                aggregate_type="MfaChallenge",
                aggregate_id=challenge_id,
                payload={"delivery_id": str(uuid4())},
                sequence_number=2,
                error_count=0,
                status="pending",
                processed_at=None,
            ),
        ]
    )
    await db_session.commit()

    bind = db_session.bind
    assert bind is not None
    session_factory = async_sessionmaker(bind=bind, expire_on_commit=False)
    monkeypatch.setattr(outbox, "async_session", session_factory)

    worker = outbox.OutboxWorker(max_retries=5)

    async def fake_dispatch(event: outbox._ClaimedEvent | StoredEvent) -> None:
        if event.id == first_id:
            raise ValueError("bad delivery")

    monkeypatch.setattr(worker, "_dispatch_event", fake_dispatch)

    await worker.process_batch()
    await worker.process_batch()

    async with session_factory() as verify_db:
        first_row = await verify_db.get(StoredEvent, first_id)
        second_row = await verify_db.get(StoredEvent, second_id)
        unprocessed_count = (
            await verify_db.execute(
                select(func.count())
                .select_from(StoredEvent)
                .where(StoredEvent.processed_at.is_(None))
            )
        ).scalar_one()

    assert first_row is not None
    assert first_row.status == "failed"
    assert first_row.processed_at is not None
    assert second_row is not None
    assert second_row.status == "processed"
    assert second_row.processed_at is not None
    assert unprocessed_count == 0


@pytest.mark.asyncio
async def test_unrelated_runtime_error_in_move_to_dlq_propagates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Unexpected RuntimeError during DLQ persistence must not be swallowed."""

    worker = outbox.OutboxWorker(max_retries=5)
    db = MagicMock()
    db.commit = AsyncMock()
    row = SimpleNamespace(
        id=uuid4(),
        event_type="auth.mfa_email.requested",
        aggregate_type="MfaChallenge",
        aggregate_id=str(uuid4()),
        payload={"delivery_id": str(uuid4())},
        error_count=4,
        last_error=None,
        status="pending",
        processed_at=None,
    )

    async def fail_move_to_dlq(_db: object, _event: object, _error_text: str) -> None:
        raise RuntimeError("unexpected storage error")

    monkeypatch.setattr(worker, "_move_to_dlq", fail_move_to_dlq)

    with pytest.raises(RuntimeError, match="unexpected storage error"):
        await worker._persist_event_outcome(
            db,
            row,
            outcome_kind="failed",
            elapsed=0.1,
            dispatch_exc=ValueError("delivery failed"),
            last_error="ValueError: delivery failed",
        )

    db.commit.assert_not_awaited()
