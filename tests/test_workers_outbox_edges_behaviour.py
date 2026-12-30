"""Behaviour of outbox event claim outcomes and standalone worker startup."""

from __future__ import annotations

import asyncio
import dataclasses
import sqlite3
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import pytest
from sqlalchemy.engine import Result
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import Select
from structlog.typing import EventDict

import app.workers.outbox as outbox
from app.models.domain_events import StoredEvent
from tests.helpers.log_events import captured_log_events

_BASE_TS = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)


@pytest.fixture
def module_events() -> Iterator[list[EventDict]]:
    with captured_log_events(outbox) as events:
        yield events


def _records(
    events: list[EventDict], level: str
) -> list[tuple[tuple[object, ...], dict[str, object]]]:
    """Events of one level as ``((event, *arguments), fields)`` pairs."""
    reserved = {"event", "log_level", "positional_args"}
    return [
        (
            (item["event"], *item.get("positional_args", ())),
            {key: value for key, value in item.items() if key not in reserved},
        )
        for item in events
        if item["log_level"] == level
    ]


@dataclass(frozen=True)
class _FakeOutboxSettings:
    outbox_poll_interval_seconds: float
    outbox_batch_size: int
    outbox_max_retries: int
    outbox_worker_metrics_port: int | None = None
    outbox_worker_metrics_host: str = "127.0.0.1"


class _RecordingSession:
    """Wrap a real AsyncSession while recording SELECT queries and commits."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self.selects: list[Select[tuple[StoredEvent]]] = []
        self.commits = 0

    async def __aenter__(self) -> _RecordingSession:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        del exc_info

    async def execute(
        self, stmt: Select[tuple[StoredEvent]]
    ) -> Result[tuple[StoredEvent]]:
        self.selects.append(stmt)
        return await self._session.execute(stmt)

    async def commit(self) -> None:
        self.commits += 1
        await self._session.commit()


class _CounterChild:
    def __init__(
        self, labels: dict[str, str], calls: list[tuple[dict[str, str], int]]
    ) -> None:
        self._labels = labels
        self._calls = calls

    def inc(self) -> None:
        self._calls.append((self._labels, 1))


class _RecordingCounter:
    def __init__(self) -> None:
        self.calls: list[tuple[dict[str, str], int]] = []

    def labels(self, **kwargs: str) -> _CounterChild:
        return _CounterChild(dict(kwargs), self.calls)


class _HistogramChild:
    def __init__(
        self, labels: dict[str, str], calls: list[tuple[dict[str, str], float]]
    ) -> None:
        self._labels = labels
        self._calls = calls

    def observe(self, amount: float) -> None:
        self._calls.append((self._labels, amount))


class _RecordingHistogram:
    def __init__(self) -> None:
        self.calls: list[tuple[dict[str, str], float]] = []

    def labels(self, **kwargs: str) -> _HistogramChild:
        return _HistogramChild(dict(kwargs), self.calls)


def _patch_metrics(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[_RecordingCounter, _RecordingCounter, _RecordingHistogram]:
    processed = _RecordingCounter()
    dlq_total = _RecordingCounter()
    duration = _RecordingHistogram()
    monkeypatch.setattr(outbox, "OUTBOX_EVENTS_PROCESSED", processed)
    monkeypatch.setattr(outbox, "OUTBOX_DLQ_TOTAL", dlq_total)
    monkeypatch.setattr(outbox, "OUTBOX_PROCESSING_DURATION", duration)
    return processed, dlq_total, duration


def _make_stored_event(
    *,
    event_type: str = "test.ordinary",
    status: str = "pending",
    error_count: int = 0,
    processed_at: datetime | None = None,
) -> StoredEvent:
    return StoredEvent(
        id=uuid.uuid4(),
        event_type=event_type,
        aggregate_type="chat",
        aggregate_id="agg-1",
        payload={},
        status=status,
        error_count=error_count,
        created_at=_BASE_TS,
        processed_at=processed_at,
    )


def _assert_uses_locked_claim(recorder: _RecordingSession) -> None:
    assert len(recorder.selects) == 1
    claim_stmt = recorder.selects[0]
    assert claim_stmt.compare(claim_stmt.with_for_update(skip_locked=True))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    ["missing", "processed", "stale_higher", "stale_lower"],
)
async def test_process_claimed_event_ignores_ineligible_rows(
    db_session: AsyncSession,
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    processed, dlq_total, duration = _patch_metrics(monkeypatch)
    if case == "missing":
        stored = _make_stored_event()
        db_session.add(stored)
        await db_session.commit()
        await db_session.refresh(stored)
        claimed = dataclasses.replace(
            outbox._ClaimedEvent.from_stored_event(stored),
            id=uuid.uuid4(),
        )
        expected_status = "pending"
        expected_error_count = 0
        expected_processed = False
    elif case == "processed":
        stored = _make_stored_event(status="processed", processed_at=_BASE_TS)
        db_session.add(stored)
        await db_session.commit()
        await db_session.refresh(stored)
        claimed = outbox._ClaimedEvent.from_stored_event(stored)
        expected_status = "processed"
        expected_error_count = 0
        expected_processed = True
    elif case == "stale_higher":
        stored = _make_stored_event(error_count=2)
        db_session.add(stored)
        await db_session.commit()
        await db_session.refresh(stored)
        claimed = dataclasses.replace(
            outbox._ClaimedEvent.from_stored_event(stored),
            error_count=1,
        )
        expected_status = "pending"
        expected_error_count = 2
        expected_processed = False
    else:
        stored = _make_stored_event(error_count=0)
        db_session.add(stored)
        await db_session.commit()
        await db_session.refresh(stored)
        claimed = dataclasses.replace(
            outbox._ClaimedEvent.from_stored_event(stored),
            error_count=1,
        )
        expected_status = "pending"
        expected_error_count = 0
        expected_processed = False

    recorder = _RecordingSession(db_session)
    worker = outbox.OutboxWorker(max_retries=5)
    dispatched: list[uuid.UUID] = []

    async def record_dispatch(event: outbox._ClaimedEvent) -> None:
        dispatched.append(event.id)

    monkeypatch.setattr(outbox, "async_session", lambda: recorder)
    monkeypatch.setattr(worker, "_dispatch_event", record_dispatch)

    result = await worker._process_claimed_event(claimed)

    assert result == 0
    assert dispatched == []
    assert recorder.commits == 0
    _assert_uses_locked_claim(recorder)
    await db_session.refresh(stored)
    assert stored.status == expected_status
    assert stored.error_count == expected_error_count
    assert (stored.processed_at is not None) is expected_processed
    assert processed.calls == []
    assert dlq_total.calls == []
    assert duration.calls == []
    assert module_events == []


@pytest.mark.asyncio
async def test_process_claimed_event_redacts_chained_database_error_and_logs(
    db_session: AsyncSession,
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    processed, dlq_total, duration = _patch_metrics(monkeypatch)
    stored = _make_stored_event()
    db_session.add(stored)
    await db_session.commit()
    await db_session.refresh(stored)

    claimed = outbox._ClaimedEvent.from_stored_event(stored)
    recorder = _RecordingSession(db_session)
    worker = outbox.OutboxWorker(max_retries=5)

    async def failing_dispatch(event: outbox._ClaimedEvent) -> None:
        del event
        try:
            raise sqlite3.IntegrityError("UNIQUE constraint failed: users.email")
        except sqlite3.IntegrityError as inner:
            raise RuntimeError("marker-unique-word") from inner

    monkeypatch.setattr(outbox, "async_session", lambda: recorder)
    monkeypatch.setattr(worker, "_dispatch_event", failing_dispatch)

    token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(False)
    try:
        result = await worker._process_claimed_event(claimed)
        assert outbox._OUTBOX_BATCH_RETRY_PENDING.get() is True
    finally:
        outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)

    assert result == 0
    assert recorder.commits == 1
    _assert_uses_locked_claim(recorder)
    await db_session.refresh(stored)
    assert stored.status == "pending"
    assert stored.processed_at is None
    assert stored.error_count == 1
    assert stored.last_error is not None
    assert stored.last_error.startswith(
        "RuntimeError: IntegrityError | marker-unique-word\n"
    )
    assert "File " in stored.last_error
    assert "Traceback" not in stored.last_error
    assert "UNIQUE constraint failed" not in stored.last_error
    assert "users.email" not in stored.last_error
    assert processed.calls == [({"event_type": "test.ordinary", "status": "failed"}, 1)]
    assert dlq_total.calls == []
    assert duration.calls == []
    assert _records(module_events, "error") == [
        (
            ("Failed to process outbox event",),
            {
                "extra": {
                    "error_type": "RuntimeError",
                    "database_error": "IntegrityError",
                    "event_type": "test.ordinary",
                    "error_count": 1,
                }
            },
        )
    ]


@pytest.mark.asyncio
async def test_main_closes_broker_and_cleans_markers_when_worker_fails(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    runtime_dir = tmp_path / "crash-runtime"
    pid_path = runtime_dir / "worker.pid"
    heartbeat_path = runtime_dir / "worker.heartbeat"
    closed_calls: list[str] = []

    class _CrashingWorker:
        def __init__(
            self,
            *,
            poll_interval: float,
            batch_size: int,
            max_retries: int,
            heartbeat_path: Path | None,
        ) -> None:
            del poll_interval, batch_size, max_retries
            self.heartbeat_path = heartbeat_path

        async def run_forever(self) -> None:
            if self.heartbeat_path is not None:
                self.heartbeat_path.write_text("active-beat", encoding="ascii")
            raise RuntimeError("worker crashed")

        async def stop(self) -> None:
            return None

    async def noop_async(*args: object, **kwargs: object) -> None:
        del args, kwargs

    async def record_close() -> None:
        closed_calls.append("close")

    async def wait_forever(stop_event: asyncio.Event) -> None:
        await stop_event.wait()

    monkeypatch.setattr(outbox, "configure_logging", lambda: None)
    monkeypatch.setattr(outbox, "OutboxWorker", _CrashingWorker)
    monkeypatch.setattr(outbox, "_wait_for_signals", wait_forever)
    monkeypatch.setattr(
        "app.core.config.settings",
        _FakeOutboxSettings(
            outbox_poll_interval_seconds=1.0,
            outbox_batch_size=2,
            outbox_max_retries=3,
        ),
    )
    monkeypatch.setattr("app.core.database.init_database", lambda: None)
    monkeypatch.setattr("app.core.database.wait_db", noop_async)
    monkeypatch.setattr("app.core.events.register_event_listeners", noop_async)
    monkeypatch.setattr(
        "app.services.event_handlers.configure_event_handlers", lambda: None
    )
    monkeypatch.setattr("app.core.nats_broker.broker.connect", noop_async)
    monkeypatch.setattr("app.core.nats_broker.broker.close", record_close)
    monkeypatch.setenv("OUTBOX_WORKER_RUNTIME_DIR", str(runtime_dir))

    with pytest.raises(ExceptionGroup) as exc_info:
        await outbox.main()

    assert len(exc_info.value.exceptions) == 1
    assert isinstance(exc_info.value.exceptions[0], RuntimeError)
    assert str(exc_info.value.exceptions[0]) == "worker crashed"
    assert closed_calls == ["close"]
    assert not pid_path.exists()
    assert not heartbeat_path.exists()
    assert module_events == []


@pytest.mark.asyncio
async def test_main_closes_broker_and_cleans_markers_when_monitor_stop_fails(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    runtime_dir = tmp_path / "monitor-crash-runtime"
    pid_path = runtime_dir / "worker.pid"
    heartbeat_path = runtime_dir / "worker.heartbeat"
    closed_calls: list[str] = []

    class _ImmediateWorker:
        def __init__(self, *, heartbeat_path: Path | None, **kwargs: object) -> None:
            del kwargs
            self.heartbeat_path = heartbeat_path

        async def run_forever(self) -> None:
            if self.heartbeat_path is not None:
                self.heartbeat_path.write_text("active-beat", encoding="ascii")

        async def stop(self) -> None:
            return None

    async def noop_async(*args: object, **kwargs: object) -> None:
        del args, kwargs

    async def record_close() -> None:
        closed_calls.append("close")

    async def stop_now(stop_event: asyncio.Event) -> None:
        stop_event.set()

    async def failing_monitor_stop() -> None:
        raise RuntimeError("monitor stop failed")

    async def start_monitor(*args: object, **kwargs: object):
        del args, kwargs
        return failing_monitor_stop

    monkeypatch.setattr(outbox, "configure_logging", lambda: None)
    monkeypatch.setattr(outbox, "OutboxWorker", _ImmediateWorker)
    monkeypatch.setattr(outbox, "_wait_for_signals", stop_now)
    monkeypatch.setattr(
        "app.core.config.settings",
        _FakeOutboxSettings(
            outbox_poll_interval_seconds=1.0,
            outbox_batch_size=2,
            outbox_max_retries=3,
            outbox_worker_metrics_port=9105,
        ),
    )
    monkeypatch.setattr("app.core.database.init_database", lambda: None)
    monkeypatch.setattr("app.core.database.wait_db", noop_async)
    monkeypatch.setattr("app.core.events.register_event_listeners", noop_async)
    monkeypatch.setattr(
        "app.services.event_handlers.configure_event_handlers", lambda: None
    )
    monkeypatch.setattr("app.core.nats_broker.broker.connect", noop_async)
    monkeypatch.setattr("app.core.nats_broker.broker.close", record_close)
    monkeypatch.setattr(
        "app.core.observability.create_metrics_app", lambda **kwargs: object()
    )
    monkeypatch.setattr(
        "app.core.observability.start_worker_monitoring_server", start_monitor
    )
    monkeypatch.setenv("OUTBOX_WORKER_RUNTIME_DIR", str(runtime_dir))

    with pytest.raises(RuntimeError, match="monitor stop failed"):
        await outbox.main()

    assert closed_calls == ["close"]
    assert not pid_path.exists()
    assert not heartbeat_path.exists()
