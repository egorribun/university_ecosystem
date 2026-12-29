"""Behaviour of outbox event claim outcomes and standalone worker startup."""

from __future__ import annotations

import asyncio
import dataclasses
import os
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
async def test_process_claimed_event_marks_only_target_row_processed(
    db_session: AsyncSession,
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    processed, dlq_total, duration = _patch_metrics(monkeypatch)
    target = _make_stored_event()
    other = _make_stored_event()
    db_session.add_all([target, other])
    await db_session.commit()
    await db_session.refresh(target)
    await db_session.refresh(other)

    claimed = outbox._ClaimedEvent.from_stored_event(target)
    recorder = _RecordingSession(db_session)
    worker = outbox.OutboxWorker(max_retries=5)
    dispatched: list[uuid.UUID] = []

    async def succeed_dispatch(event: outbox._ClaimedEvent) -> None:
        dispatched.append(event.id)

    monkeypatch.setattr(outbox, "async_session", lambda: recorder)
    monkeypatch.setattr(worker, "_dispatch_event", succeed_dispatch)

    token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(False)
    try:
        result = await worker._process_claimed_event(claimed)
        assert outbox._OUTBOX_BATCH_RETRY_PENDING.get() is False
    finally:
        outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)

    assert result == 0
    assert dispatched == [target.id]
    assert recorder.commits == 1
    _assert_uses_locked_claim(recorder)
    await db_session.refresh(target)
    await db_session.refresh(other)
    assert target.status == "processed"
    assert target.processed_at is not None
    assert target.error_count == 0
    assert target.last_error is None
    assert other.status == "pending"
    assert other.processed_at is None
    assert other.error_count == 0
    assert processed.calls == [
        ({"event_type": "test.ordinary", "status": "success"}, 1)
    ]
    assert len(duration.calls) == 1
    assert duration.calls[0][0] == {"event_type": "test.ordinary"}
    assert duration.calls[0][1] >= 0.0
    assert dlq_total.calls == []
    assert module_events == []


@pytest.mark.asyncio
async def test_process_claimed_event_defers_row_without_burning_retries(
    db_session: AsyncSession,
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

    async def defer_dispatch(event: outbox._ClaimedEvent) -> None:
        del event
        raise outbox.DurableEventDeferred()

    monkeypatch.setattr(outbox, "async_session", lambda: recorder)
    monkeypatch.setattr(worker, "_dispatch_event", defer_dispatch)

    with captured_log_events(outbox, name="_deferred_logger") as deferred_events:
        token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(False)
        try:
            result = await worker._process_claimed_event(claimed)
            assert outbox._OUTBOX_BATCH_RETRY_PENDING.get() is True
        finally:
            outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)

    assert result == 1
    assert recorder.commits == 0
    _assert_uses_locked_claim(recorder)
    await db_session.refresh(stored)
    assert stored.status == "pending"
    assert stored.processed_at is None
    assert stored.error_count == 0
    assert stored.last_error is None
    assert processed.calls == []
    assert dlq_total.calls == []
    assert duration.calls == []
    assert _records(deferred_events, "info") == [
        (("outbox_event_deferred",), {"stored_event_id": str(stored.id)})
    ]


@pytest.mark.asyncio
async def test_process_claimed_event_records_plain_error_traceback_and_logs(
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
        raise RuntimeError("dispatch boom")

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
    assert stored.last_error.splitlines()[:2] == [
        "RuntimeError: dispatch boom",
        "Traceback (most recent call last):",
    ]
    assert "RuntimeError: dispatch boom" in stored.last_error
    assert "Traceback (most recent call last):" in stored.last_error
    assert processed.calls == [({"event_type": "test.ordinary", "status": "failed"}, 1)]
    assert dlq_total.calls == []
    assert duration.calls == []
    assert _records(module_events, "error") == [
        (
            ("Failed to process outbox event",),
            {
                "extra": {
                    "error_type": "RuntimeError",
                    "event_type": "test.ordinary",
                    "error_count": 1,
                }
            },
        )
    ]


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
async def test_main_uses_configured_runtime_dir_and_manages_lifecycle(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    runtime_dir = tmp_path / "nested" / "runtime"
    runtime_dir.mkdir(parents=True)
    pid_path = runtime_dir / "worker.pid"
    heartbeat_path = runtime_dir / "worker.heartbeat"
    unrelated_path = runtime_dir / "keep.txt"
    pid_path.write_text("stale-pid", encoding="ascii")
    heartbeat_path.write_text("stale-beat", encoding="ascii")
    unrelated_path.write_text("keep", encoding="utf-8")

    current_pid = str(os.getpid())
    calls: list[str] = []
    wait_db_kwargs: list[dict[str, object]] = []
    observed_pids: list[str | None] = []
    stale_heartbeat_present: list[bool] = []
    captured_workers: list[_FakeWorker] = []

    class _FakeWorker:
        def __init__(
            self,
            *,
            poll_interval: float,
            batch_size: int,
            max_retries: int,
            heartbeat_path: Path | None,
        ) -> None:
            self.poll_interval = poll_interval
            self.batch_size = batch_size
            self.max_retries = max_retries
            self.heartbeat_path = heartbeat_path
            captured_workers.append(self)

        async def run_forever(self) -> None:
            calls.append("worker.run_forever")
            observed_pids.append(
                pid_path.read_text(encoding="ascii") if pid_path.exists() else None
            )
            stale_heartbeat_present.append(heartbeat_path.exists())
            heartbeat_path.write_text("current-beat", encoding="ascii")

        async def stop(self) -> None:
            calls.append("worker.stop")

    def fake_configure_logging() -> None:
        calls.append("configure_logging")

    def fake_init_database() -> None:
        calls.append("init_database")

    async def fake_wait_db(**kwargs: object) -> None:
        calls.append("wait_db")
        wait_db_kwargs.append(dict(kwargs))

    async def fake_register_listeners() -> None:
        calls.append("register_event_listeners")

    def fake_configure_handlers() -> None:
        calls.append("configure_event_handlers")

    async def fake_connect() -> None:
        calls.append("nats.connect")

    async def fake_close() -> None:
        calls.append("nats.close")

    async def trigger_stop(stop_event: asyncio.Event) -> None:
        stop_event.set()

    monkeypatch.setattr(outbox, "configure_logging", fake_configure_logging)
    monkeypatch.setattr(outbox, "OutboxWorker", _FakeWorker)
    monkeypatch.setattr(outbox, "_wait_for_signals", trigger_stop)
    monkeypatch.setattr(
        "app.core.config.settings",
        _FakeOutboxSettings(
            outbox_poll_interval_seconds=1.5,
            outbox_batch_size=4,
            outbox_max_retries=2,
        ),
    )
    monkeypatch.setattr("app.core.database.init_database", fake_init_database)
    monkeypatch.setattr("app.core.database.wait_db", fake_wait_db)
    monkeypatch.setattr(
        "app.core.events.register_event_listeners", fake_register_listeners
    )
    monkeypatch.setattr(
        "app.services.event_handlers.configure_event_handlers",
        fake_configure_handlers,
    )
    monkeypatch.setattr("app.core.nats_broker.broker.connect", fake_connect)
    monkeypatch.setattr("app.core.nats_broker.broker.close", fake_close)
    monkeypatch.setattr(
        outbox.os,
        "environ",
        {"OUTBOX_WORKER_RUNTIME_DIR": str(runtime_dir)},
    )

    await outbox.main()

    assert len(captured_workers) == 1
    worker = captured_workers[0]
    assert worker.poll_interval == 1.5
    assert worker.batch_size == 4
    assert worker.max_retries == 2
    assert worker.heartbeat_path == heartbeat_path
    assert observed_pids == [current_pid]
    assert stale_heartbeat_present == [False]
    assert not pid_path.exists()
    assert not heartbeat_path.exists()
    assert unrelated_path.read_text(encoding="utf-8") == "keep"
    assert wait_db_kwargs == [{"max_attempts": 10}]
    assert calls == [
        "configure_logging",
        "init_database",
        "wait_db",
        "register_event_listeners",
        "configure_event_handlers",
        "nats.connect",
        "worker.run_forever",
        "worker.stop",
        "nats.close",
    ]
    assert _records(module_events, "info") == [(("Outbox worker stopped",), {})]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "env_kind",
    ["missing", "empty", "wrong_case"],
)
async def test_main_falls_back_to_tempdir_when_runtime_dir_not_set(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    env_kind: str,
) -> None:
    fallback_dir = tmp_path / "fallback"
    wrong_case_dir = tmp_path / "wrong-case"
    env_map: dict[str, str]
    if env_kind == "missing":
        env_map = {}
    elif env_kind == "empty":
        env_map = {"OUTBOX_WORKER_RUNTIME_DIR": ""}
    else:
        env_map = {"outbox_worker_runtime_dir": str(wrong_case_dir)}

    captured_workers: list[_FakeWorker] = []

    class _FakeWorker:
        def __init__(
            self,
            *,
            poll_interval: float,
            batch_size: int,
            max_retries: int,
            heartbeat_path: Path | None,
        ) -> None:
            self.poll_interval = poll_interval
            self.batch_size = batch_size
            self.max_retries = max_retries
            self.heartbeat_path = heartbeat_path
            captured_workers.append(self)

        async def run_forever(self) -> None:
            if self.heartbeat_path is not None:
                self.heartbeat_path.write_text("active-beat", encoding="ascii")

        async def stop(self) -> None:
            return None

    async def noop_async(*args: object, **kwargs: object) -> None:
        del args, kwargs

    async def trigger_stop(stop_event: asyncio.Event) -> None:
        stop_event.set()

    monkeypatch.setattr(outbox, "configure_logging", lambda: None)
    monkeypatch.setattr(outbox, "OutboxWorker", _FakeWorker)
    monkeypatch.setattr(outbox, "_wait_for_signals", trigger_stop)
    monkeypatch.setattr(outbox.tempfile, "gettempdir", lambda: str(fallback_dir))
    monkeypatch.setattr(
        "app.core.config.settings",
        _FakeOutboxSettings(
            outbox_poll_interval_seconds=2.0,
            outbox_batch_size=3,
            outbox_max_retries=4,
        ),
    )
    monkeypatch.setattr("app.core.database.init_database", lambda: None)
    monkeypatch.setattr("app.core.database.wait_db", noop_async)
    monkeypatch.setattr("app.core.events.register_event_listeners", noop_async)
    monkeypatch.setattr(
        "app.services.event_handlers.configure_event_handlers", lambda: None
    )
    monkeypatch.setattr("app.core.nats_broker.broker.connect", noop_async)
    monkeypatch.setattr("app.core.nats_broker.broker.close", noop_async)
    monkeypatch.setattr(outbox.os, "environ", env_map)

    await outbox.main()

    assert len(captured_workers) == 1
    assert captured_workers[0].heartbeat_path == fallback_dir / "worker.heartbeat"
    assert not (fallback_dir / "worker.pid").exists()
    assert not (fallback_dir / "worker.heartbeat").exists()
    assert not wrong_case_dir.exists()
    assert _records(module_events, "info") == [(("Outbox worker stopped",), {})]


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
    monkeypatch.setattr(
        outbox.os,
        "environ",
        {"OUTBOX_WORKER_RUNTIME_DIR": str(runtime_dir)},
    )

    with pytest.raises(ExceptionGroup) as exc_info:
        await outbox.main()

    assert len(exc_info.value.exceptions) == 1
    assert isinstance(exc_info.value.exceptions[0], RuntimeError)
    assert str(exc_info.value.exceptions[0]) == "worker crashed"
    assert closed_calls == ["close"]
    assert not pid_path.exists()
    assert not heartbeat_path.exists()
    assert module_events == []
