"""
Tests for Self-Healing Dead Letter Queue (DLQ) with Circuit Breaker Replay Pattern.
"""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.api import dlq as dlq_api
from app.api.deps import get_current_admin_user_from_dishka, get_current_user
from app.core.database import get_db, get_read_db
from app.core.ratelimit import circuit_breaker as cb_module
from app.core.ratelimit.circuit_breaker import (
    CircuitState,
    RedisCircuitBreaker,
    circuit_state_gauge,
    circuit_transitions_total,
    get_circuit_breaker,
)
from app.main import app
from app.models.dead_letter import DeadLetterJob, JobStatus
from app.workers.dead_letter_queue import (
    DeadLetterQueue as DBDeadLetterQueue,
)
from tests.conftest import call_injected
from tests.helpers.log_events import captured_log_events

# ---------------------------------------------------------------------------
# 1. DB-Backed DeadLetterJob Worker Tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_db_dlq_auto_replay_jobs_success() -> None:
    """Test automated replay of DB-backed DeadLetterJob records."""
    mock_session = AsyncMock()

    job1 = DeadLetterJob(
        id=1,
        job_type="send_email",
        job_hash="hash1",
        payload=json.dumps({"to": "user@example.com"}),
        status=JobStatus.PENDING.value,
        retry_count=0,
        max_retries=3,
        next_retry_at=datetime.now(UTC) - timedelta(minutes=1),
    )

    mock_result_jobs = MagicMock()
    mock_result_jobs.scalars.return_value.all.return_value = [job1]

    mock_result_empty = MagicMock()
    mock_result_empty.scalars.return_value.all.return_value = []

    mock_session.execute.side_effect = [mock_result_jobs, mock_result_empty]

    executed_jobs: list[tuple[str, dict[str, Any]]] = []

    async def mock_handler(job_type: str, payload: dict[str, Any]) -> None:
        executed_jobs.append((job_type, payload))

    db_dlq = DBDeadLetterQueue(mock_session)
    success, failed = await db_dlq.auto_replay_jobs(handler=mock_handler)

    assert success == 1
    assert failed == 0
    assert len(executed_jobs) == 1
    assert executed_jobs[0][0] == "send_email"
    assert job1.status == JobStatus.COMPLETED.value


@pytest.mark.asyncio
async def test_db_dlq_auto_replay_jobs_failure_and_backoff() -> None:
    """Test failure backoff update for DB-backed jobs."""
    mock_session = AsyncMock()

    job = DeadLetterJob(
        id=2,
        job_type="sync_data",
        job_hash="hash2",
        payload=json.dumps({"item_id": 42}),
        status=JobStatus.PENDING.value,
        retry_count=0,
        max_retries=3,
        next_retry_at=datetime.now(UTC) - timedelta(minutes=1),
    )

    mock_result_jobs = MagicMock()
    mock_result_jobs.scalars.return_value.all.return_value = [job]

    mock_result_empty = MagicMock()
    mock_result_empty.scalars.return_value.all.return_value = []

    mock_session.execute.side_effect = [mock_result_jobs, mock_result_empty]

    async def failing_handler(job_type: str, payload: dict[str, Any]) -> None:
        raise ValueError("Downstream service unreachable")

    db_dlq = DBDeadLetterQueue(mock_session)
    success, failed = await db_dlq.auto_replay_jobs(
        handler=failing_handler,
        base_backoff_seconds=10,
    )

    assert success == 0
    assert failed == 1
    assert job.status == JobStatus.PENDING.value
    assert job.retry_count == 1
    assert job.next_retry_at is not None
    assert "Downstream service unreachable" in (job.error_message or "")


# ---------------------------------------------------------------------------
# 2. Admin API Endpoint Tests
# ---------------------------------------------------------------------------


def test_admin_dlq_status_and_replay_api_routes() -> None:
    """Test GET /api/v1/admin/dlq/status and POST /api/v1/admin/dlq/replay endpoints."""
    client = TestClient(app)

    # Mock admin dependency and DB sessions
    mock_admin = MagicMock()
    mock_admin.role = "admin"

    mock_db = AsyncMock()
    mock_db_result = MagicMock()
    mock_db_result.__iter__.return_value = []
    mock_db.execute.return_value = mock_db_result

    # The locale dependency authenticates through get_current_user, the same
    # dependency the admin gate builds on, so both resolve to the one test admin.
    overridden_keys = (
        get_current_admin_user_from_dishka,
        get_current_user,
        get_db,
        get_read_db,
    )
    previous_overrides = {
        dep: app.dependency_overrides[dep]
        for dep in overridden_keys
        if dep in app.dependency_overrides
    }
    app.dependency_overrides[get_current_admin_user_from_dishka] = lambda: mock_admin
    app.dependency_overrides[get_current_user] = lambda: mock_admin
    app.dependency_overrides[get_db] = lambda: mock_db
    app.dependency_overrides[get_read_db] = lambda: mock_db

    async def mock_csrf_call(self: Any, scope: Any, receive: Any, send: Any) -> None:
        await self._app(scope, receive, send)

    try:
        with (
            patch(
                "app.core.internal_access.InternalAccessMiddleware._has_valid_header_from_scope",
                return_value=True,
            ),
            patch(
                "app.core.csrf.CSRFMiddleware.__call__",
                new=mock_csrf_call,
            ),
        ):
            # 1. Test GET /api/v1/admin/dlq/status
            res_status = client.get("/api/v1/admin/dlq/status")
            assert res_status.status_code == 200
            data_status = res_status.json()

            assert "in_memory_queue_depth" not in data_status
            assert "db_pending" in data_status
            assert "circuit_breaker_state" in data_status
            assert "is_replaying" in data_status

            # 2. Test POST /api/v1/admin/dlq/replay
            res_replay = client.post(
                "/api/v1/admin/dlq/replay",
                json={"batch_size": 10, "force": True, "target": "all"},
            )
            assert res_replay.status_code == 200
            data_replay = res_replay.json()

            assert data_replay["success"] is True
            assert data_replay["target"] == "all"
            assert "in_memory_replayed" not in data_replay
            assert "db_replayed" in data_replay
    finally:
        for dep in overridden_keys:
            if dep in previous_overrides:
                app.dependency_overrides[dep] = previous_overrides[dep]
            else:
                app.dependency_overrides.pop(dep, None)


@pytest.mark.asyncio
async def test_cancelled_db_dlq_probe_reopens_breaker_before_handler() -> None:
    breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=30.0)
    breaker.record_failure()
    breaker._last_failure_time = -1_000_000.0
    assert breaker.state is CircuitState.HALF_OPEN

    job = DeadLetterJob(
        id=999,
        job_type="test",
        job_hash="cancelled-probe",
        payload=json.dumps({}),
        status=JobStatus.PENDING.value,
        retry_count=0,
        max_retries=3,
        next_retry_at=datetime.now(UTC) - timedelta(minutes=1),
    )
    dlq = DBDeadLetterQueue(AsyncMock())
    entered = asyncio.Event()

    async def ready_jobs(*, limit: int):
        return [job]

    async def block_retrying(_job: DeadLetterJob) -> None:
        entered.set()
        await asyncio.Event().wait()

    dlq.get_jobs_ready_for_retry = ready_jobs
    dlq.mark_job_retrying = block_retrying

    replay = asyncio.create_task(
        dlq.auto_replay_jobs(
            handler=None,
            circuit_breaker=breaker,
            rate_limit_delay=0,
        )
    )
    await asyncio.wait_for(entered.wait(), timeout=2)
    replay.cancel()

    with pytest.raises(asyncio.CancelledError):
        await replay

    assert breaker.state is CircuitState.OPEN
    assert DBDeadLetterQueue._is_replaying is False


def _rate_limit_gauge_value() -> float:
    for metric in circuit_state_gauge.collect():
        for sample in metric.samples:
            if sample.name == "rate_limit_circuit_state":
                return float(sample.value)
    raise AssertionError("rate_limit_circuit_state sample missing")


def _rate_limit_transition_count(from_state: str, to_state: str) -> float:
    for metric in circuit_transitions_total.collect():
        for sample in metric.samples:
            if (
                sample.name == "rate_limit_circuit_transitions_total"
                and sample.labels == {"from_state": from_state, "to_state": to_state}
            ):
                return float(sample.value)
    return 0.0


@pytest.mark.asyncio
async def test_dlq_replay_failures_do_not_open_rate_limit_breaker_or_mutate_metrics(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rate_limit_breaker = get_circuit_breaker()
    rate_limit_breaker.reset_for_testing()
    gauge_before = _rate_limit_gauge_value()
    open_before = _rate_limit_transition_count("CLOSED", "OPEN")
    seen_breakers: list[Any] = []

    class _FailingDLQ:
        def __init__(self, _db: Any) -> None:
            pass

        async def get_queue_stats(self) -> dict[str, int]:
            return {}

        async def auto_replay_jobs(
            self,
            _handler: Any,
            *,
            batch_size: int,
            circuit_breaker: Any,
            force: bool,
            commit_each_batch: bool,
        ) -> tuple[int, int]:
            seen_breakers.append(circuit_breaker)
            admission = circuit_breaker.admit_request(force=force)
            if not admission.allowed and not force:
                return (0, 0)
            try:
                circuit_breaker.record_failure(admission)
                return (0, 1)
            finally:
                circuit_breaker.abandon_request(admission)

    monkeypatch.setattr(dlq_api, "DeadLetterQueue", _FailingDLQ)
    monkeypatch.setattr(
        dlq_api,
        "_count_unresolved_outbox_failures",
        AsyncMock(return_value=0),
    )
    mock_db = AsyncMock()
    mock_broker = MagicMock()
    mock_broker.replay_dead_letter = AsyncMock()

    try:
        with captured_log_events(cb_module, "_log") as events:
            for _ in range(5):
                await call_injected(
                    dlq_api.trigger_dlq_replay,
                    request=dlq_api.DLQReplayRequest(target="db", force=False),
                    locale="en",
                    _=MagicMock(role="admin"),
                    provides={
                        "AsyncDatabaseSession": mock_db,
                        "NatsTaskBroker": mock_broker,
                    },
                )

        assert seen_breakers
        assert all(breaker is not None for breaker in seen_breakers)
        assert seen_breakers[0].state is CircuitState.OPEN
        assert any(
            entry.get("event") == "dlq_circuit_breaker_transition" for entry in events
        )
        assert all(
            entry.get("event") != "rate_limit_circuit_breaker_transition"
            for entry in events
        )
        assert rate_limit_breaker.state is CircuitState.CLOSED
        assert _rate_limit_gauge_value() == gauge_before
        assert _rate_limit_transition_count("CLOSED", "OPEN") == open_before
        status = await call_injected(
            dlq_api.get_dlq_status,
            _=MagicMock(role="admin"),
            provides={"AsyncDatabaseSession": mock_db},
        )
        assert status.circuit_breaker_state == "OPEN"
    finally:
        rate_limit_breaker.reset_for_testing()
        for breaker in seen_breakers:
            if breaker is not None and breaker is not rate_limit_breaker:
                breaker.reset_for_testing()


@pytest.mark.asyncio
async def test_open_rate_limit_breaker_does_not_bypass_or_get_closed_by_dlq_replay(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rate_limit_breaker = get_circuit_breaker()
    rate_limit_breaker.reset_for_testing()
    seen_breakers: list[Any] = []

    class _RecordingDLQ:
        def __init__(self, _db: Any) -> None:
            pass

        async def get_queue_stats(self) -> dict[str, int]:
            return {}

        async def auto_replay_jobs(
            self,
            handler: Any,
            *,
            batch_size: int,
            circuit_breaker: Any,
            force: bool,
            commit_each_batch: bool,
        ) -> tuple[int, int]:
            seen_breakers.append(circuit_breaker)
            if (
                circuit_breaker is not None
                and not force
                and circuit_breaker.state is CircuitState.OPEN
            ):
                return (0, 0)
            admission = (
                circuit_breaker.admit_request(force=force)
                if circuit_breaker is not None
                else None
            )
            if admission is not None and not admission.allowed and not force:
                return (0, 0)
            try:
                await handler("test.job", {"id": 1})
                if circuit_breaker is not None:
                    circuit_breaker.record_success(admission)
                return (1, 0)
            finally:
                if circuit_breaker is not None and admission is not None:
                    circuit_breaker.abandon_request(admission)

    monkeypatch.setattr(dlq_api, "DeadLetterQueue", _RecordingDLQ)
    monkeypatch.setattr(
        dlq_api,
        "_count_unresolved_outbox_failures",
        AsyncMock(return_value=0),
    )
    mock_db = AsyncMock()
    mock_broker = MagicMock()
    mock_broker.replay_dead_letter = AsyncMock()

    try:
        for _ in range(rate_limit_breaker._failure_threshold):
            rate_limit_breaker.record_failure()
        assert rate_limit_breaker.state is CircuitState.OPEN
        status = await call_injected(
            dlq_api.get_dlq_status,
            _=MagicMock(role="admin"),
            provides={"AsyncDatabaseSession": mock_db},
        )
        assert status.circuit_breaker_state == "CLOSED"

        normal_response = await call_injected(
            dlq_api.trigger_dlq_replay,
            request=dlq_api.DLQReplayRequest(target="db", force=False),
            locale="en",
            _=MagicMock(role="admin"),
            provides={
                "AsyncDatabaseSession": mock_db,
                "NatsTaskBroker": mock_broker,
            },
        )
        assert normal_response.db_replayed == 1
        assert mock_broker.replay_dead_letter.await_count == 1
        assert seen_breakers[0] is not rate_limit_breaker

        forced_response = await call_injected(
            dlq_api.trigger_dlq_replay,
            request=dlq_api.DLQReplayRequest(target="db", force=True),
            locale="en",
            _=MagicMock(role="admin"),
            provides={
                "AsyncDatabaseSession": mock_db,
                "NatsTaskBroker": mock_broker,
            },
        )
        assert forced_response.db_replayed == 1
        assert seen_breakers[1] is not rate_limit_breaker
        assert rate_limit_breaker.state is CircuitState.OPEN
    finally:
        rate_limit_breaker.reset_for_testing()
        for breaker in seen_breakers:
            if breaker is not None and breaker is not rate_limit_breaker:
                breaker.reset_for_testing()
