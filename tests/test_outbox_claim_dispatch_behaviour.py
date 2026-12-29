"""Outbox worker: claiming order, retries, dead letters, dispatch and shutdown."""

from __future__ import annotations

import asyncio
import contextlib
import signal
import sqlite3
import uuid
from collections.abc import Callable, Coroutine, Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import ClassVar, Literal, cast
from unittest.mock import AsyncMock

import asyncpg
import pytest
from sqlalchemy.engine import Result
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import Select
from structlog.typing import EventDict

import app.core.events as events_module
import app.workers.outbox as outbox
from app.core.events import DomainEvent, EventMetadata
from app.core.tenant import bypass_rls_ctx, tenant_id_ctx
from app.models.auth import MfaChallenge, MfaEmailDelivery
from app.models.domain_events import StoredEvent
from app.models.failed_outbox_events import FailedOutboxEvent
from app.models.users import User
from tests.helpers.log_events import captured_log_events

_BASE_TS = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
_CRITICAL_REMOVED = outbox.ChatParticipantRemoved.EVENT_TYPE
_CRITICAL_INVALIDATE = outbox.ChatParticipantCacheInvalidation.EVENT_TYPE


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


@dataclass(frozen=True)
class _FakeSettings:
    database_url: str


class _FakeListenConn:
    def __init__(
        self, *, execute_error: Exception | None = None, closed: bool = False
    ) -> None:
        self.listeners: list[str] = []
        self.executed: list[str] = []
        self.close_calls = 0
        self._execute_error = execute_error
        self._closed = closed

    async def add_listener(self, channel: str, callback: object) -> None:
        del callback
        self.listeners.append(channel)

    async def execute(self, query: str) -> None:
        self.executed.append(query)
        if self._execute_error is not None:
            raise self._execute_error

    def is_closed(self) -> bool:
        return self._closed

    async def close(self) -> None:
        self.close_calls += 1


class _FakeScalarResult:
    def __init__(self, row: object) -> None:
        self._row = row

    def scalar_one_or_none(self) -> object:
        return self._row


class _FakeSession:
    def __init__(self, row: object) -> None:
        self._row = row
        self.statements: list[object] = []

    async def __aenter__(self) -> _FakeSession:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        del exc_info

    async def execute(self, stmt: object) -> _FakeScalarResult:
        self.statements.append(stmt)
        return _FakeScalarResult(self._row)


class _FakeDb:
    def __init__(self) -> None:
        self.added: list[object] = []
        self.executed: list[object] = []
        self.commit_calls = 0

    def add(self, obj: object) -> None:
        self.added.append(obj)

    async def execute(self, statement: object) -> None:
        self.executed.append(statement)

    async def commit(self) -> None:
        self.commit_calls += 1


@dataclass
class _FakeStoredEventRow:
    processed_at: datetime | None = None
    error_count: int = 0


@dataclass(frozen=True)
class _PersistCall:
    outcome_kind: str | None
    elapsed: float
    dispatch_exc: Exception | None
    last_error: str | None


class _RecordingSpan:
    def __init__(self) -> None:
        self.attributes: list[tuple[str, object]] = []

    def set_attribute(self, key: str, value: object) -> None:
        self.attributes.append((key, value))


class _RecordingTracer:
    def __init__(self) -> None:
        self.spans: list[tuple[str, _RecordingSpan]] = []

    @contextlib.contextmanager
    def start_as_current_span(self, name: str) -> Iterator[_RecordingSpan]:
        span = _RecordingSpan()
        self.spans.append((name, span))
        yield span


class _CounterChild:
    def __init__(
        self,
        labels: dict[str, str],
        records: list[tuple[dict[str, str], int]],
    ) -> None:
        self._labels = labels
        self._records = records

    def inc(self) -> None:
        self._records.append((self._labels, 1))


class _RecordingCounter:
    def __init__(self) -> None:
        self.calls: list[tuple[dict[str, str], int]] = []

    def labels(self, **kwargs: str) -> _CounterChild:
        return _CounterChild(dict(kwargs), self.calls)


class _HistogramChild:
    def __init__(
        self,
        labels: dict[str, str],
        records: list[tuple[dict[str, str], float]],
    ) -> None:
        self._labels = labels
        self._records = records

    def observe(self, amount: float) -> None:
        self._records.append((self._labels, amount))


class _RecordingHistogram:
    def __init__(self) -> None:
        self.calls: list[tuple[dict[str, str], float]] = []

    def labels(self, **kwargs: str) -> _HistogramChild:
        return _HistogramChild(dict(kwargs), self.calls)


class _FakeBus:
    def __init__(self, *, error: Exception | None = None) -> None:
        self._error = error
        self.published: list[tuple[DomainEvent, bool]] = []

    async def publish(self, event: DomainEvent, *, durable: bool = False) -> None:
        self.published.append((event, durable))
        if self._error is not None:
            raise self._error


@dataclass
class _CheckedMetaEvent:
    EVENT_TYPE: ClassVar[str] = "checked.meta"
    event_id: str = "checked-id"
    metadata: object = field(default="default")

    def __post_init__(self) -> None:
        if self.metadata != "default":
            raise AssertionError("payload metadata leaked into constructor")

    @property
    def event_type(self) -> str:
        return self.EVENT_TYPE


class _SharedSessionContext:
    """Hand the test's own session to the worker and keep it open."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def __aenter__(self) -> _SharedSessionContext:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        del exc_info

    async def execute(
        self, stmt: Select[tuple[object, ...]]
    ) -> Result[tuple[object, ...]]:
        return await self._session.execute(stmt)

    async def commit(self) -> None:
        await self._session.commit()


def _make_claimed(
    *,
    event_type: str = "test.ordinary",
    error_count: int = 0,
    created_at: datetime | None = None,
) -> outbox._ClaimedEvent:
    ts = created_at or _BASE_TS
    return outbox._ClaimedEvent(
        id=uuid.uuid4(),
        event_type=event_type,
        aggregate_type="chat",
        aggregate_id="agg-1",
        aggregate_id_uuid=None,
        sequence_number=1,
        payload={},
        metadata_=None,
        error_count=error_count,
        created_at=ts,
    )


def _make_stored_event(
    *,
    event_type: str = "event.updated",
    payload: dict[str, object] | None = None,
    error_count: int = 0,
) -> StoredEvent:
    return StoredEvent(
        id=uuid.uuid4(),
        event_type=event_type,
        aggregate_type="User",
        aggregate_id="agg-1",
        payload={} if payload is None else payload,
        error_count=error_count,
    )


def _event(
    event_id: int,
    *,
    event_type: str = "test.ordinary",
    aggregate_type: str = "chat",
    aggregate_id: str | None = None,
    error_count: int = 0,
    created_offset_s: int = 0,
    processed_at: datetime | None = None,
    sequence_number: int | None = None,
) -> StoredEvent:
    return StoredEvent(
        id=uuid.UUID(int=event_id),
        event_type=event_type,
        aggregate_type=aggregate_type,
        aggregate_id=aggregate_id or f"agg-{event_id}",
        payload={},
        error_count=error_count,
        created_at=_BASE_TS + timedelta(seconds=created_offset_s),
        processed_at=processed_at,
        sequence_number=sequence_number,
    )


async def _run_fetch(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    worker: outbox.OutboxWorker,
    rows: list[StoredEvent],
    *,
    in_flight: set[uuid.UUID] | None = None,
) -> list[outbox._ClaimedEvent]:
    db_session.add_all(rows)
    await db_session.flush()
    prev_in_flight = set(outbox._IN_FLIGHT_EVENT_IDS)
    outbox._IN_FLIGHT_EVENT_IDS.clear()
    if in_flight:
        outbox._IN_FLIGHT_EVENT_IDS.update(in_flight)
    monkeypatch.setattr(
        outbox,
        "async_session",
        lambda: _SharedSessionContext(db_session),
    )
    try:
        claimed, _ = await worker._fetch_batch()
    finally:
        outbox._IN_FLIGHT_EVENT_IDS.clear()
        outbox._IN_FLIGHT_EVENT_IDS.update(prev_in_flight)
    return claimed


def test_claimed_event_from_stored_event_copies_all_fields() -> None:
    event_id = uuid.uuid4()
    agg_uuid = uuid.uuid4()
    created_at = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)
    payload: dict[str, object] = {"event_id_entity": "u-1"}
    metadata: dict[str, object] = {"correlation_id": "corr-1"}
    stored = StoredEvent(
        id=event_id,
        event_type="event.updated",
        aggregate_type="User",
        aggregate_id="agg-123",
        aggregate_id_uuid=agg_uuid,
        sequence_number=7,
        payload=payload,
        metadata_=metadata,
        error_count=2,
        created_at=created_at,
    )

    claimed = outbox._ClaimedEvent.from_stored_event(stored)
    assert claimed.id == event_id
    assert claimed.event_type == "event.updated"
    assert claimed.aggregate_type == "User"
    assert claimed.aggregate_id == "agg-123"
    assert claimed.aggregate_id_uuid == agg_uuid
    assert claimed.sequence_number == 7
    assert claimed.payload == payload
    assert claimed.metadata_ == metadata
    assert claimed.error_count == 2
    assert claimed.created_at == created_at


@pytest.mark.asyncio
async def test_run_forever_waits_with_poll_interval_after_zero_batch(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = outbox.OutboxWorker(poll_interval=2.5, batch_size=5)
    process_calls = 0
    observed_flags: list[bool | None] = []
    wait_timeouts: list[float | None] = []

    async def noop_listen() -> None:
        return None

    async def fake_process_batch() -> int:
        nonlocal process_calls
        process_calls += 1
        observed_flags.append(outbox._OUTBOX_BATCH_RETRY_PENDING.get())
        if process_calls > 1:
            worker._is_running = False
        return 0

    async def fake_wait_for(
        awaitable: Coroutine[object, object, object], *, timeout: float | None
    ) -> None:
        awaitable.close()
        wait_timeouts.append(timeout)
        worker._is_running = False

    monkeypatch.setattr(worker, "_listen_loop", noop_listen)
    monkeypatch.setattr(worker, "_push_loop", AsyncMock())
    monkeypatch.setattr(worker, "process_batch", fake_process_batch)
    monkeypatch.setattr(outbox.asyncio, "wait_for", fake_wait_for)

    token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(True)
    try:
        await worker.run_forever()
        assert outbox._OUTBOX_BATCH_RETRY_PENDING.get() is True
    finally:
        outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)

    assert process_calls == 1
    assert observed_flags == [False]
    assert wait_timeouts == [2.5]
    assert _records(module_events, "info") == [
        (("OutboxWorker started (Reactive Mode)",), {})
    ]


@pytest.mark.asyncio
async def test_run_forever_does_not_wait_after_processed_one_without_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = outbox.OutboxWorker(poll_interval=2.5, batch_size=5)
    process_calls = 0
    observed_flags: list[bool | None] = []
    wait_timeouts: list[float | None] = []

    async def noop_listen() -> None:
        return None

    async def fake_process_batch() -> int:
        nonlocal process_calls
        process_calls += 1
        observed_flags.append(outbox._OUTBOX_BATCH_RETRY_PENDING.get())
        if process_calls == 2:
            worker._is_running = False
        return 1

    async def fail_wait_for(
        awaitable: Coroutine[object, object, object], *, timeout: float | None
    ) -> None:
        awaitable.close()
        wait_timeouts.append(timeout)
        worker._is_running = False

    monkeypatch.setattr(worker, "_listen_loop", noop_listen)
    monkeypatch.setattr(worker, "_push_loop", AsyncMock())
    monkeypatch.setattr(worker, "process_batch", fake_process_batch)
    monkeypatch.setattr(outbox.asyncio, "wait_for", fail_wait_for)

    await worker.run_forever()
    assert process_calls == 2
    assert observed_flags == [False, False]
    assert wait_timeouts == []


@pytest.mark.asyncio
async def test_run_forever_logs_exact_exception_and_delays_poll_interval(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = outbox.OutboxWorker(poll_interval=3.5)
    delays: list[float] = []

    async def noop_listen() -> None:
        return None

    async def boom_batch() -> int:
        raise RuntimeError("boom")

    async def record_delay(seconds: float) -> None:
        delays.append(seconds)
        worker._is_running = False

    monkeypatch.setattr(worker, "_listen_loop", noop_listen)
    monkeypatch.setattr(worker, "_push_loop", AsyncMock())
    monkeypatch.setattr(worker, "process_batch", boom_batch)
    monkeypatch.setattr(outbox.asyncio, "sleep", record_delay)

    await worker.run_forever()
    assert delays == [3.5]
    assert _records(module_events, "error") == [
        (("Error in OutboxWorker loop",), {"exc_info": True})
    ]


@pytest.mark.asyncio
async def test_listen_loop_normalizes_dsn_logs_channel_and_classifies_close(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    iface_exc = asyncpg.InterfaceError("socket closed")
    conn = _FakeListenConn(execute_error=iface_exc, closed=True)
    connect_calls: list[str | None] = []
    sleep_calls: list[float] = []
    worker = outbox.OutboxWorker()
    worker._is_running = True

    async def fake_connect(dsn: str | None) -> _FakeListenConn:
        connect_calls.append(dsn)
        return conn

    async def fake_sleep(seconds: float) -> None:
        sleep_calls.append(seconds)
        # Any pause other than the 30 s keepalive is the reconnect pause.
        if seconds != 30:
            worker._is_running = False

    monkeypatch.setattr(
        outbox,
        "settings",
        _FakeSettings(
            database_url="postgresql+asyncpg://db.example.test:5432/outbox+asyncpg"
        ),
    )
    monkeypatch.setattr(outbox.asyncpg, "connect", fake_connect)
    monkeypatch.setattr(outbox.asyncio, "sleep", fake_sleep)

    await worker._listen_loop()

    assert connect_calls == ["postgresql://db.example.test:5432/outbox+asyncpg"]
    assert conn.listeners == ["outbox_events"]
    assert conn.close_calls == 1
    assert sleep_calls == [30, 5]
    assert (("Listening for notifications on channel: %s", "outbox_events"), {}) in (
        _records(module_events, "info")
    )
    assert len(_records(module_events, "warning")) == 1
    warn_args, warn_kwargs = _records(module_events, "warning")[0]
    assert warn_kwargs == {}
    assert warn_args[0] == "OutboxWorker listen connection lost (%s), retrying: %s"
    assert len(warn_args) == 3
    assert warn_args[1] == "ConnectionError"
    assert isinstance(warn_args[2], ConnectionError)
    assert str(warn_args[2]) == "Outbox listener connection closed"
    assert warn_args[2].__cause__ is iface_exc


@pytest.mark.asyncio
async def test_fetch_batch_filters_processed_and_exhausted_rows(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    processed_critical = _event(
        1,
        event_type=_CRITICAL_REMOVED,
        error_count=1,
        processed_at=_BASE_TS,
    )
    exhausted_ordinary = _event(2, event_type="test.ordinary", error_count=3)
    eligible = _event(3, event_type="test.ordinary", error_count=0)
    worker = outbox.OutboxWorker(batch_size=5, max_retries=3)

    claimed = await _run_fetch(
        db_session,
        monkeypatch,
        worker,
        [processed_critical, exhausted_ordinary, eligible],
    )

    assert [ev.id for ev in claimed] == [eligible.id]


@pytest.mark.asyncio
async def test_fetch_batch_priority_tiers_and_batch_size_two(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    c1 = _event(1, event_type=_CRITICAL_REMOVED, error_count=1, created_offset_s=3)
    c2 = _event(2, event_type=_CRITICAL_INVALIDATE, error_count=2, created_offset_s=1)
    ord1 = _event(3, event_type="test.ordinary", error_count=0, created_offset_s=2)
    worker = outbox.OutboxWorker(batch_size=3, max_retries=5)

    claimed = await _run_fetch(db_session, monkeypatch, worker, [c1, c2, ord1])

    assert [ev.id for ev in claimed] == [c1.id, ord1.id, c2.id]

    worker2 = outbox.OutboxWorker(batch_size=2, max_retries=5)
    worker2._prefer_membership_retry_next = False
    claimed2 = await _run_fetch(db_session, monkeypatch, worker2, [])
    assert [ev.id for ev in claimed2] == [c1.id, ord1.id]


@pytest.mark.asyncio
async def test_fetch_batch_retry_candidate_in_flight_and_ordering(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    c_in_flight = _event(
        10, event_type=_CRITICAL_REMOVED, error_count=1, created_offset_s=1
    )
    c_high_err = _event(
        11, event_type=_CRITICAL_REMOVED, error_count=3, created_offset_s=0
    )
    c_low_err = _event(
        12, event_type=_CRITICAL_REMOVED, error_count=2, created_offset_s=5
    )
    ord1 = _event(13, event_type="test.ordinary", error_count=0, created_offset_s=4)
    worker = outbox.OutboxWorker(batch_size=2, max_retries=5)

    claimed = await _run_fetch(
        db_session,
        monkeypatch,
        worker,
        [c_in_flight, c_high_err, c_low_err, ord1],
        in_flight={c_in_flight.id},
    )
    assert [ev.id for ev in claimed] == [c_low_err.id, ord1.id]


@pytest.mark.asyncio
async def test_fetch_batch_retry_candidate_created_at_and_id_tiebreaks(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    c_older_big_id = _event(
        20, event_type=_CRITICAL_REMOVED, error_count=2, created_offset_s=1
    )
    c_newer_small_id = _event(
        10, event_type=_CRITICAL_REMOVED, error_count=2, created_offset_s=2
    )
    ord1 = _event(30, event_type="test.ordinary", error_count=0, created_offset_s=0)
    worker = outbox.OutboxWorker(batch_size=2, max_retries=5)

    claimed = await _run_fetch(
        db_session, monkeypatch, worker, [c_newer_small_id, c_older_big_id, ord1]
    )
    assert [ev.id for ev in claimed] == [c_older_big_id.id, ord1.id]

    c_same_ts_big = _event(
        50, event_type=_CRITICAL_REMOVED, error_count=2, created_offset_s=1
    )
    c_same_ts_small = _event(
        40, event_type=_CRITICAL_REMOVED, error_count=2, created_offset_s=1
    )
    ord2 = _event(60, event_type="test.ordinary", error_count=0, created_offset_s=0)
    claimed2 = await _run_fetch(
        db_session,
        monkeypatch,
        outbox.OutboxWorker(batch_size=2, max_retries=5),
        [c_same_ts_big, c_same_ts_small, ord2],
        in_flight={c_older_big_id.id, c_newer_small_id.id, ord1.id},
    )
    assert [ev.id for ev in claimed2] == [c_same_ts_small.id, ord2.id]


@pytest.mark.asyncio
async def test_fetch_batch_size_one_lock_and_retry_age_guard(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    c1 = _event(1, event_type=_CRITICAL_REMOVED, error_count=1, created_offset_s=5)
    ord1 = _event(2, event_type="test.ordinary", error_count=0, created_offset_s=1)
    w_retry = outbox.OutboxWorker(batch_size=1, max_retries=5)
    w_retry._prefer_membership_retry_next = True

    claimed_retry = await _run_fetch(db_session, monkeypatch, w_retry, [c1, ord1])
    assert [ev.id for ev in claimed_retry] == [c1.id]
    assert w_retry._prefer_membership_retry_next is False

    w_norm = outbox.OutboxWorker(batch_size=1, max_retries=5)
    w_norm._prefer_membership_retry_next = False
    claimed_norm = await _run_fetch(db_session, monkeypatch, w_norm, [])
    assert [ev.id for ev in claimed_norm] == [ord1.id]

    c_before = _event(
        3, event_type=_CRITICAL_REMOVED, error_count=2, created_offset_s=0
    )
    c_after = _event(4, event_type=_CRITICAL_REMOVED, error_count=3, created_offset_s=3)
    w_rot = outbox.OutboxWorker(batch_size=2, max_retries=5)
    w_rot._ordinary_cursor = (_BASE_TS + timedelta(seconds=2), uuid.UUID(int=1))
    claimed_rot = await _run_fetch(
        db_session, monkeypatch, w_rot, [c_before, c_after], in_flight={ord1.id}
    )
    assert [ev.id for ev in claimed_rot] == [c1.id, c_after.id]


@pytest.mark.asyncio
async def test_fetch_batch_blocked_retry_does_not_starve_eligible_retry(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    e0 = _event(201, aggregate_id="C1", sequence_number=1, created_offset_s=0)
    e1 = _event(
        202,
        event_type=_CRITICAL_REMOVED,
        aggregate_id="C1",
        sequence_number=2,
        error_count=1,
        created_offset_s=1,
    )
    e2 = _event(
        206,
        event_type=_CRITICAL_REMOVED,
        aggregate_id="C2",
        sequence_number=1,
        error_count=2,
        created_offset_s=5,
    )
    ord1 = _event(
        203,
        event_type="test.ordinary",
        aggregate_id="C3",
        sequence_number=1,
        error_count=0,
        created_offset_s=2,
    )
    ord2 = _event(
        204,
        event_type="test.ordinary",
        aggregate_id="C4",
        sequence_number=1,
        error_count=0,
        created_offset_s=3,
    )
    ord3 = _event(
        205,
        event_type="test.ordinary",
        aggregate_id="C5",
        sequence_number=1,
        error_count=0,
        created_offset_s=4,
    )
    worker = outbox.OutboxWorker(batch_size=2, max_retries=5)
    worker._prefer_membership_retry_next = True

    claimed = await _run_fetch(
        db_session,
        monkeypatch,
        worker,
        [e0, e1, e2, ord1, ord2, ord3],
        in_flight={e0.id},
    )

    assert [ev.id for ev in claimed] == [e2.id, ord1.id]


@pytest.mark.asyncio
async def test_fetch_batch_size_one_blocked_retry_falls_through_to_ordinary(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    e0 = _event(211, aggregate_id="C1", sequence_number=1, created_offset_s=0)
    e1 = _event(
        212,
        event_type=_CRITICAL_REMOVED,
        aggregate_id="C1",
        sequence_number=2,
        error_count=1,
        created_offset_s=1,
    )
    ord1 = _event(
        213,
        event_type="test.ordinary",
        aggregate_id="C3",
        sequence_number=1,
        error_count=0,
        created_offset_s=2,
    )
    worker = outbox.OutboxWorker(batch_size=1, max_retries=5)
    worker._prefer_membership_retry_next = True

    claimed = await _run_fetch(
        db_session,
        monkeypatch,
        worker,
        [e0, e1, ord1],
        in_flight={e0.id},
    )

    assert [ev.id for ev in claimed] == [ord1.id]


@pytest.mark.asyncio
async def test_fetch_batch_size_one_blocked_retry_clears_retry_preference(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    e0 = _event(221, aggregate_id="C1", sequence_number=1, created_offset_s=0)
    e1 = _event(
        222,
        event_type=_CRITICAL_REMOVED,
        aggregate_id="C1",
        sequence_number=2,
        error_count=1,
        created_offset_s=1,
    )
    fresh_crit = _event(
        223,
        event_type=_CRITICAL_REMOVED,
        aggregate_id="C3",
        sequence_number=1,
        error_count=0,
        created_offset_s=2,
    )
    worker = outbox.OutboxWorker(batch_size=1, max_retries=5)
    worker._prefer_membership_retry_next = True

    claimed = await _run_fetch(
        db_session,
        monkeypatch,
        worker,
        [e0, e1, fresh_crit],
        in_flight={e0.id},
    )

    assert [ev.id for ev in claimed] == [fresh_crit.id]
    assert worker._prefer_membership_retry_next is False


@pytest.mark.asyncio
async def test_fetch_batch_size_one_blocked_retry_does_not_starve_eligible_retry(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    e0 = _event(231, aggregate_id="C1", sequence_number=1, created_offset_s=0)
    e1 = _event(
        232,
        event_type=_CRITICAL_REMOVED,
        aggregate_id="C1",
        sequence_number=2,
        error_count=1,
        created_offset_s=1,
    )
    e2 = _event(
        233,
        event_type=_CRITICAL_REMOVED,
        aggregate_id="C2",
        sequence_number=1,
        error_count=2,
        created_offset_s=5,
    )
    ord1 = _event(
        234,
        event_type="test.ordinary",
        aggregate_id="C3",
        sequence_number=1,
        error_count=0,
        created_offset_s=2,
    )
    worker = outbox.OutboxWorker(batch_size=1, max_retries=5)
    worker._prefer_membership_retry_next = True

    claimed = await _run_fetch(
        db_session,
        monkeypatch,
        worker,
        [e0, e1, e2, ord1],
        in_flight={e0.id},
    )

    assert [ev.id for ev in claimed] == [e2.id]
    assert worker._prefer_membership_retry_next is False


@pytest.mark.asyncio
async def test_fetch_batch_predecessor_ordering_matrix(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    seq_row = _event(101, aggregate_id="a-null", sequence_number=1, created_offset_s=2)
    null_row = _event(
        102, aggregate_id="a-null", sequence_number=None, created_offset_s=1
    )
    solo_null = _event(
        103, aggregate_id="a-solo-null", sequence_number=None, created_offset_s=1
    )
    eq_seq_old = _event(
        105, aggregate_id="a-eq-seq", sequence_number=5, created_offset_s=1
    )
    eq_seq_new = _event(
        104, aggregate_id="a-eq-seq", sequence_number=5, created_offset_s=2
    )
    eq_null_old = _event(
        107, aggregate_id="a-eq-null", sequence_number=None, created_offset_s=1
    )
    eq_null_new = _event(
        106, aggregate_id="a-eq-null", sequence_number=None, created_offset_s=2
    )
    tie_big = _event(109, aggregate_id="a-tie", sequence_number=5, created_offset_s=1)
    tie_small = _event(108, aggregate_id="a-tie", sequence_number=5, created_offset_s=1)
    diff_ts_early_big = _event(
        111, aggregate_id="a-diff-ts", sequence_number=5, created_offset_s=1
    )
    diff_ts_late_small = _event(
        110, aggregate_id="a-diff-ts", sequence_number=5, created_offset_s=2
    )
    early_null = _event(
        112, aggregate_id="a-null-vs-seq", sequence_number=None, created_offset_s=1
    )
    later_seq = _event(
        113, aggregate_id="a-null-vs-seq", sequence_number=1, created_offset_s=2
    )
    type_chat = _event(
        114, aggregate_type="chat", aggregate_id="shared", sequence_number=1
    )
    type_user = _event(
        115, aggregate_type="user", aggregate_id="shared", sequence_number=2
    )

    claimed = await _run_fetch(
        db_session,
        monkeypatch,
        outbox.OutboxWorker(batch_size=20),
        [
            seq_row,
            null_row,
            solo_null,
            eq_seq_old,
            eq_seq_new,
            eq_null_old,
            eq_null_new,
            tie_big,
            tie_small,
            diff_ts_early_big,
            diff_ts_late_small,
            early_null,
            later_seq,
            type_chat,
            type_user,
        ],
    )
    assert {ev.id for ev in claimed} == {
        seq_row.id,
        solo_null.id,
        eq_seq_old.id,
        eq_null_old.id,
        tie_small.id,
        diff_ts_early_big.id,
        later_seq.id,
        type_chat.id,
        type_user.id,
    }


@pytest.mark.asyncio
async def test_fetch_batch_cursor_rotation_and_tiebreaks(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    cursor = (_BASE_TS + timedelta(seconds=2), uuid.UUID(int=20))
    before = _event(30, created_offset_s=1)
    at_cursor = _event(20, created_offset_s=2)
    after_ts = _event(10, created_offset_s=3)
    w1 = outbox.OutboxWorker(batch_size=3)
    w1._ordinary_cursor = cursor

    claimed1 = await _run_fetch(
        db_session, monkeypatch, w1, [before, at_cursor, after_ts]
    )
    assert [ev.id for ev in claimed1] == [after_ts.id, before.id, at_cursor.id]

    early_big_id = _event(40, created_offset_s=1)
    same_before = _event(15, created_offset_s=2)
    same_after = _event(30_000, created_offset_s=2)
    w2 = outbox.OutboxWorker(batch_size=3)
    w2._ordinary_cursor = cursor

    claimed2 = await _run_fetch(
        db_session,
        monkeypatch,
        w2,
        [early_big_id, same_before, same_after],
        in_flight={before.id, at_cursor.id, after_ts.id},
    )
    assert [ev.id for ev in claimed2] == [
        same_after.id,
        early_big_id.id,
        same_before.id,
    ]


@pytest.mark.asyncio
async def test_process_claimed_event_locks_row_and_handles_deferred(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    claimed = _make_claimed(error_count=0)
    session = _FakeSession(_FakeStoredEventRow(error_count=0))
    worker = outbox.OutboxWorker()

    def session_factory() -> _FakeSession:
        return session

    async def fake_dispatch(se: object) -> None:
        del se
        raise outbox.DurableEventDeferred()

    monkeypatch.setattr(outbox, "async_session", session_factory)
    monkeypatch.setattr(worker, "_dispatch_event", fake_dispatch)

    token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(False)
    try:
        result = await worker._process_claimed_event(claimed)
        assert result == 1
        assert outbox._OUTBOX_BATCH_RETRY_PENDING.get() is True
    finally:
        outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)


class _FakeClock:
    def __init__(
        self,
        *,
        monotonic_values: tuple[float, ...] = (),
        perf_values: tuple[float, ...] = (),
    ) -> None:
        self._monotonic = iter(monotonic_values)
        self._perf = iter(perf_values)

    def monotonic(self) -> float:
        return next(self._monotonic)

    def perf_counter(self) -> float:
        return next(self._perf)


@pytest.mark.asyncio
async def test_process_claimed_event_records_failure_details_and_elapsed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    claimed = _make_claimed(error_count=0)
    session = _FakeSession(_FakeStoredEventRow(error_count=0))
    boom = ValueError("dispatch exploded")
    persisted: list[_PersistCall] = []
    worker = outbox.OutboxWorker()

    def session_factory() -> _FakeSession:
        return session

    async def fake_dispatch(se: object) -> None:
        del se
        raise boom

    async def fake_persist(
        db: object,
        row: object,
        *,
        outcome_kind: Literal["success", "failed"],
        elapsed: float,
        dispatch_exc: Exception | None,
        last_error: str | None,
    ) -> int:
        del db, row
        persisted.append(
            _PersistCall(
                outcome_kind=outcome_kind,
                elapsed=elapsed,
                dispatch_exc=dispatch_exc,
                last_error=last_error,
            )
        )
        return 1

    monkeypatch.setattr(outbox, "async_session", session_factory)
    monkeypatch.setattr(worker, "_dispatch_event", fake_dispatch)
    monkeypatch.setattr(worker, "_persist_event_outcome", fake_persist)
    monkeypatch.setattr(outbox, "time", _FakeClock(perf_values=(10.0, 12.5)))

    result = await worker._process_claimed_event(claimed)

    assert result == 1
    assert len(persisted) == 1
    call = persisted[0]
    assert call.outcome_kind == "failed"
    assert call.dispatch_exc is boom
    assert call.elapsed == 2.5
    assert call.last_error is not None
    assert call.last_error.startswith("ValueError: dispatch exploded\n")


@pytest.mark.asyncio
async def test_persist_event_outcome_success_sets_utc_and_metrics(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    duration = _RecordingHistogram()
    processed = _RecordingCounter()
    dlq_total = _RecordingCounter()
    monkeypatch.setattr(outbox, "OUTBOX_PROCESSING_DURATION", duration)
    monkeypatch.setattr(outbox, "OUTBOX_EVENTS_PROCESSED", processed)
    monkeypatch.setattr(outbox, "OUTBOX_DLQ_TOTAL", dlq_total)
    db = _FakeDb()
    row = _make_stored_event()

    deferred = await outbox.OutboxWorker()._persist_event_outcome(
        cast(AsyncSession, db),
        row,
        outcome_kind="success",
        elapsed=0.25,
        dispatch_exc=None,
        last_error=None,
    )

    assert deferred == 0
    assert db.commit_calls == 1
    assert row.processed_at is not None
    assert row.processed_at.tzinfo is UTC
    assert row.status == "processed"
    assert duration.calls == [({"event_type": "event.updated"}, 0.25)]
    assert processed.calls == [
        ({"event_type": "event.updated", "status": "success"}, 1)
    ]
    assert dlq_total.calls == []


@pytest.mark.asyncio
async def test_persist_event_outcome_retry_defaults_truncates_logs_and_counts(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    processed = _RecordingCounter()
    dlq_total = _RecordingCounter()
    monkeypatch.setattr(outbox, "OUTBOX_EVENTS_PROCESSED", processed)
    monkeypatch.setattr(outbox, "OUTBOX_DLQ_TOTAL", dlq_total)
    worker = outbox.OutboxWorker(max_retries=5)

    db_none = _FakeDb()
    row_none = _make_stored_event(error_count=0)
    token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(False)
    try:
        deferred_none = await worker._persist_event_outcome(
            cast(AsyncSession, db_none),
            row_none,
            outcome_kind="failed",
            elapsed=0.1,
            dispatch_exc=ValueError("bad"),
            last_error=None,
        )
        assert outbox._OUTBOX_BATCH_RETRY_PENDING.get() is True
    finally:
        outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)

    assert deferred_none == 0
    assert row_none.last_error == ""
    assert row_none.error_count == 1
    assert db_none.commit_calls == 1

    db_long = _FakeDb()
    row_long = _make_stored_event(error_count=0)
    token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(False)
    try:
        await worker._persist_event_outcome(
            cast(AsyncSession, db_long),
            row_long,
            outcome_kind="failed",
            elapsed=0.1,
            dispatch_exc=RuntimeError("long"),
            last_error="x" * 600,
        )
    finally:
        outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)

    assert row_long.last_error == "x" * 500
    assert dlq_total.calls == []
    assert processed.calls == [
        ({"event_type": "event.updated", "status": "failed"}, 1),
        ({"event_type": "event.updated", "status": "failed"}, 1),
    ]
    assert _records(module_events, "error") == [
        (
            ("Failed to process outbox event",),
            {
                "extra": {
                    "error_type": "ValueError",
                    "event_type": "event.updated",
                    "error_count": 1,
                }
            },
        ),
        (
            ("Failed to process outbox event",),
            {
                "extra": {
                    "error_type": "RuntimeError",
                    "event_type": "event.updated",
                    "error_count": 1,
                }
            },
        ),
    ]


@pytest.mark.asyncio
async def test_persist_event_outcome_dlq_success_and_poison_pill_metrics(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    processed = _RecordingCounter()
    dlq_total = _RecordingCounter()
    monkeypatch.setattr(outbox, "OUTBOX_EVENTS_PROCESSED", processed)
    monkeypatch.setattr(outbox, "OUTBOX_DLQ_TOTAL", dlq_total)
    worker = outbox.OutboxWorker(max_retries=5)

    db_dlq = _FakeDb()
    row_dlq = _make_stored_event(error_count=4)
    deferred_dlq = await worker._persist_event_outcome(
        cast(AsyncSession, db_dlq),
        row_dlq,
        outcome_kind="failed",
        elapsed=0.1,
        dispatch_exc=ValueError("terminal"),
        last_error="terminal error",
    )
    assert deferred_dlq == 0
    assert db_dlq.commit_calls == 1
    assert len(db_dlq.added) == 1
    assert dlq_total.calls == [({"event_type": "event.updated"}, 1)]
    assert processed.calls == [
        ({"event_type": "event.updated", "status": "dead_lettered"}, 1)
    ]

    processed.calls.clear()
    dlq_total.calls.clear()
    db_poison = _FakeDb()
    row_poison = _make_stored_event(
        event_type="auth.mfa_email.requested",
        payload={"delivery_id": "not-a-uuid"},
        error_count=0,
    )
    token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(False)
    try:
        deferred_poison = await worker._persist_event_outcome(
            cast(AsyncSession, db_poison),
            row_poison,
            outcome_kind="failed",
            elapsed=0.1,
            dispatch_exc=outbox.PermanentOutboxError("bad"),
            last_error="bad",
        )
        assert outbox._OUTBOX_BATCH_RETRY_PENDING.get() is False
    finally:
        outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)

    assert deferred_poison == 0
    assert db_poison.commit_calls == 1
    assert row_poison.error_count == 5
    assert row_poison.status == "failed"
    assert row_poison.processed_at is not None
    assert row_poison.processed_at.tzinfo is UTC
    assert dlq_total.calls == []
    assert processed.calls == [
        ({"event_type": "auth.mfa_email.requested", "status": "failed"}, 1)
    ]


@pytest.mark.asyncio
async def test_process_batch_empty_resets_retry_flag_and_traces_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tracer = _RecordingTracer()
    observed_flag: list[bool] = []
    worker = outbox.OutboxWorker()

    async def fake_fetch() -> tuple[list[outbox._ClaimedEvent], int]:
        observed_flag.append(outbox._OUTBOX_BATCH_RETRY_PENDING.get())
        return [], 0

    monkeypatch.setattr(outbox, "tracer", tracer)
    monkeypatch.setattr(worker, "_fetch_batch", fake_fetch)

    token = outbox._OUTBOX_BATCH_RETRY_PENDING.set(True)
    try:
        processed = await worker.process_batch()
        assert outbox._OUTBOX_BATCH_RETRY_PENDING.get() is False
    finally:
        outbox._OUTBOX_BATCH_RETRY_PENDING.reset(token)

    assert processed == 0
    assert observed_flag == [False]
    assert len(tracer.spans) == 1
    span_name, span = tracer.spans[0]
    assert span_name == "outbox.process_batch"
    assert span.attributes == [("outbox.events_count", 0)]


@pytest.mark.asyncio
async def test_process_batch_ordinary_filtering_and_cursor_boundaries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tracer = _RecordingTracer()
    base = _BASE_TS
    fresh_critical = _make_claimed(
        event_type=outbox.ChatParticipantRemoved.EVENT_TYPE,
        error_count=0,
        created_at=base,
    )
    non_critical_retry = _make_claimed(
        event_type="test.ordinary",
        error_count=1,
        created_at=base + timedelta(seconds=1),
    )
    critical_retry = _make_claimed(
        event_type=outbox.ChatParticipantRemoved.EVENT_TYPE,
        error_count=1,
        created_at=base + timedelta(seconds=2),
    )
    batch = [fresh_critical, non_critical_retry, critical_retry]
    worker = outbox.OutboxWorker()

    async def fake_fetch() -> tuple[list[outbox._ClaimedEvent], int]:
        outbox._IN_FLIGHT_EVENT_IDS.update(ev.id for ev in batch)
        return batch, 3

    async def fake_process(claimed: outbox._ClaimedEvent) -> int:
        del claimed
        return 0

    monkeypatch.setattr(outbox, "tracer", tracer)
    monkeypatch.setattr(worker, "_fetch_batch", fake_fetch)
    monkeypatch.setattr(worker, "_process_claimed_event", fake_process)

    try:
        processed = await worker.process_batch()
        assert processed == 3
        assert worker._ordinary_cursor == (
            non_critical_retry.created_at,
            non_critical_retry.id,
        )
        assert worker._ordinary_sweep_remaining == 1
        assert all(ev.id not in outbox._IN_FLIGHT_EVENT_IDS for ev in batch)
    finally:
        outbox._IN_FLIGHT_EVENT_IDS.difference_update(ev.id for ev in batch)

    assert len(tracer.spans) == 1
    span_name, span = tracer.spans[0]
    assert span_name == "outbox.process_batch"
    assert span.attributes == [("outbox.events_count", 3)]

    e1 = _make_claimed(event_type="test.ordinary", created_at=base)
    e2 = _make_claimed(
        event_type="test.ordinary", created_at=base + timedelta(seconds=1)
    )

    async def fake_fetch_existing() -> tuple[list[outbox._ClaimedEvent], int]:
        outbox._IN_FLIGHT_EVENT_IDS.update((e1.id, e2.id))
        return [e1, e2], 10

    monkeypatch.setattr(worker, "_fetch_batch", fake_fetch_existing)
    worker._ordinary_sweep_remaining = 5
    try:
        assert await worker.process_batch() == 2
        assert worker._ordinary_sweep_remaining == 3
        assert worker._ordinary_cursor == (e2.created_at, e2.id)
    finally:
        outbox._IN_FLIGHT_EVENT_IDS.difference_update((e1.id, e2.id))


@pytest.mark.asyncio
async def test_process_batch_finally_preserves_concurrently_readded_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tracer = _RecordingTracer()
    e1 = _make_claimed(event_type="test.ordinary")
    e2 = _make_claimed(event_type="test.ordinary")
    worker = outbox.OutboxWorker()

    async def fake_fetch() -> tuple[list[outbox._ClaimedEvent], int]:
        outbox._IN_FLIGHT_EVENT_IDS.update((e1.id, e2.id))
        return [e1, e2], 2

    async def fake_process(claimed: outbox._ClaimedEvent) -> int:
        if claimed.id == e2.id:
            outbox._IN_FLIGHT_EVENT_IDS.add(e1.id)
            raise RuntimeError("mid-batch crash")
        return 0

    monkeypatch.setattr(outbox, "tracer", tracer)
    monkeypatch.setattr(worker, "_fetch_batch", fake_fetch)
    monkeypatch.setattr(worker, "_process_claimed_event", fake_process)

    try:
        with pytest.raises(RuntimeError, match="mid-batch crash"):
            await worker.process_batch()
        assert e1.id in outbox._IN_FLIGHT_EVENT_IDS
        assert e2.id not in outbox._IN_FLIGHT_EVENT_IDS
    finally:
        outbox._IN_FLIGHT_EVENT_IDS.difference_update((e1.id, e2.id))


@pytest.mark.asyncio
async def test_move_to_dlq_invalid_mfa_error_message_and_truncation_log(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = outbox.OutboxWorker(max_retries=5)

    invalid_db = _FakeDb()
    invalid_row = _make_stored_event(
        event_type="auth.mfa_email.requested",
        payload={"delivery_id": "not-a-uuid"},
        error_count=5,
    )
    with pytest.raises(RuntimeError) as exc_info:
        await worker._move_to_dlq(
            cast(AsyncSession, invalid_db),
            invalid_row,
            "mfa failed",
        )
    assert str(exc_info.value) == "invalid MFA delivery id"
    assert invalid_db.added == []
    assert invalid_db.executed == []

    module_events.clear()
    db = _FakeDb()
    row = _make_stored_event(event_type="event.updated", error_count=3)
    await worker._move_to_dlq(cast(AsyncSession, db), row, "e" * 2500)

    assert len(db.added) == 1
    dlq_entry = db.added[0]
    assert isinstance(dlq_entry, FailedOutboxEvent)
    assert dlq_entry.error_message == "e" * 2000
    assert row.status == "failed"
    assert row.processed_at == dlq_entry.failed_at
    assert row.processed_at.tzinfo is UTC
    assert _records(module_events, "error") == [
        (
            ("OutboxWorker: event moved to DLQ after %d retries", 3),
            {
                "extra": {
                    "event_id": str(row.id),
                    "event_type": "event.updated",
                    "dlq_entry_id": str(dlq_entry.id),
                }
            },
        )
    ]


@pytest.mark.asyncio
async def test_dispatch_event_exact_permanent_error_messages(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = _FakeBus()
    monkeypatch.setattr(outbox, "event_bus", bus)
    worker = outbox.OutboxWorker()

    unknown = StoredEvent(
        id=uuid.uuid4(),
        event_type="NoSuchEvent",
        aggregate_type="User",
        aggregate_id="agg-1",
        payload={},
    )
    with pytest.raises(outbox.PermanentOutboxError) as unknown_exc:
        await worker._dispatch_event(unknown)
    assert str(unknown_exc.value) == "Unknown outbox event type"

    invalid_tenant = StoredEvent(
        id=uuid.uuid4(),
        event_type="EventUpdated",
        aggregate_type="User",
        aggregate_id="agg-1",
        payload={"event_id_entity": "u-1", "title": "a@example.test"},
        metadata_={"tenant_id": "not-a-uuid"},
    )
    with pytest.raises(outbox.PermanentOutboxError) as tenant_exc:
        await worker._dispatch_event(invalid_tenant)
    assert str(tenant_exc.value) == "Invalid outbox tenant metadata"
    assert bus.published == []


@pytest.mark.asyncio
async def test_dispatch_event_filters_metadata_and_sets_span_attributes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorder_tracer = _RecordingTracer()
    bus = _FakeBus()
    monkeypatch.setattr(outbox, "tracer", recorder_tracer)
    monkeypatch.setattr(outbox, "event_bus", bus)
    monkeypatch.setitem(
        events_module._EVENT_REGISTRY,
        "CheckedMetaEvent",
        cast(type[DomainEvent], _CheckedMetaEvent),
    )
    worker = outbox.OutboxWorker()
    event_id = uuid.uuid4()
    agg_uuid = uuid.uuid4()
    tenant_id = str(uuid.UUID("11111111-1111-4111-8111-111111111111"))
    caller_tenant = str(uuid.UUID("22222222-2222-4222-8222-222222222222"))

    full_event = StoredEvent(
        id=event_id,
        event_type="CheckedMetaEvent",
        aggregate_type="User",
        aggregate_id=str(agg_uuid),
        aggregate_id_uuid=agg_uuid,
        sequence_number=7,
        payload={"metadata": {"poison": True}},
        metadata_={
            "correlation_id": "corr-1",
            "user_id": "user-1",
            "tenant_id": tenant_id,
        },
    )
    minimal_id = uuid.uuid4()
    minimal_event = StoredEvent(
        id=minimal_id,
        event_type="CheckedMetaEvent",
        aggregate_type="",
        aggregate_id="agg-min",
        aggregate_id_uuid=None,
        sequence_number=None,
        payload={},
        metadata_={},
    )

    tenant_token = tenant_id_ctx.set(caller_tenant)
    bypass_token = bypass_rls_ctx.set(True)
    try:
        await worker._dispatch_event(full_event)
        await worker._dispatch_event(minimal_event)
        assert (tenant_id_ctx.get(), bypass_rls_ctx.get()) == (caller_tenant, True)
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)

    assert len(bus.published) == 2
    first_published, first_durable = bus.published[0]
    second_published, second_durable = bus.published[1]
    assert first_durable is True
    assert second_durable is True
    assert isinstance(first_published.metadata, EventMetadata)
    assert first_published.metadata.correlation_id == "corr-1"
    assert first_published.metadata.user_id == "user-1"
    assert first_published.metadata.tenant_id == tenant_id
    assert second_published.metadata.tenant_id is None

    assert len(recorder_tracer.spans) == 2
    full_name, full_span = recorder_tracer.spans[0]
    min_name, min_span = recorder_tracer.spans[1]
    assert full_name == "outbox.dispatch_event"
    assert full_span.attributes == [
        ("outbox.event_type", "CheckedMetaEvent"),
        ("outbox.stored_event_id", str(event_id)),
        ("outbox.aggregate_id", str(agg_uuid)),
        ("outbox.sequence_number", 7),
        ("outbox.aggregate_type", "User"),
    ]
    assert min_name == "outbox.dispatch_event"
    assert min_span.attributes == [
        ("outbox.event_type", "CheckedMetaEvent"),
        ("outbox.stored_event_id", str(minimal_id)),
        ("outbox.aggregate_type", ""),
    ]


@pytest.mark.asyncio
async def test_dispatch_event_logs_exact_reconstruct_error_and_restores_scope(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = _FakeBus(error=ValueError("publish failed"))
    monkeypatch.setattr(outbox, "event_bus", bus)
    monkeypatch.setattr(outbox, "tracer", _RecordingTracer())
    worker = outbox.OutboxWorker()
    caller_tenant = str(uuid.UUID("22222222-2222-4222-8222-222222222222"))
    stored = StoredEvent(
        id=uuid.uuid4(),
        event_type="EventUpdated",
        aggregate_type="User",
        aggregate_id="agg-err",
        payload={"event_id_entity": "u-1", "title": "a@example.test"},
        metadata_={"tenant_id": str(uuid.UUID("11111111-1111-4111-8111-111111111111"))},
    )

    tenant_token = tenant_id_ctx.set(caller_tenant)
    bypass_token = bypass_rls_ctx.set(True)
    try:
        with pytest.raises(ValueError, match="publish failed"):
            await worker._dispatch_event(stored)
        assert (tenant_id_ctx.get(), bypass_rls_ctx.get()) == (caller_tenant, True)
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)

    assert _records(module_events, "error") == [
        (
            ("Failed to reconstruct event",),
            {"event_type": "EventUpdated", "error_type": "ValueError"},
        )
    ]


@pytest.mark.asyncio
async def test_wait_for_signals_registers_sigint_and_sigterm(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    registered: list[tuple[object, Callable[[], None]]] = []

    def fake_add_signal_handler(sig: object, callback: Callable[[], None]) -> None:
        registered.append((sig, callback))

    monkeypatch.setattr(loop, "add_signal_handler", fake_add_signal_handler)
    stop_event.set()
    await outbox._wait_for_signals(stop_event)

    assert [sig for sig, _ in registered] == [signal.SIGINT, signal.SIGTERM]
    for _, handler in registered:
        stop_event.clear()
        handler()
        assert stop_event.is_set() is True


@pytest.mark.asyncio
async def test_main_uses_runtime_dir_and_logs_exact_stop_message(
    module_events: list[EventDict], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    runtime_dir = tmp_path / "rt"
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
            return None

        async def stop(self) -> None:
            return None

    async def noop_async(*args: object, **kwargs: object) -> None:
        del args, kwargs

    async def trigger_stop(stop_event: asyncio.Event) -> None:
        stop_event.set()

    monkeypatch.setenv("OUTBOX_WORKER_RUNTIME_DIR", str(runtime_dir))
    monkeypatch.setattr(outbox, "configure_logging", lambda: None)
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
    monkeypatch.setattr("app.core.database.init_database", lambda: None)
    monkeypatch.setattr("app.core.database.wait_db", noop_async)
    monkeypatch.setattr("app.core.events.register_event_listeners", noop_async)
    monkeypatch.setattr(
        "app.services.event_handlers.configure_event_handlers", lambda: None
    )
    monkeypatch.setattr("app.core.nats_broker.broker.connect", noop_async)
    monkeypatch.setattr("app.core.nats_broker.broker.close", noop_async)

    await outbox.main()

    assert len(captured_workers) == 1
    assert captured_workers[0].heartbeat_path == runtime_dir / "worker.heartbeat"
    assert not (runtime_dir / "worker.pid").exists()
    assert not (runtime_dir / "worker.heartbeat").exists()
    assert _records(module_events, "info") == [(("Outbox worker stopped",), {})]


class _RecordingGauge:
    def __init__(self) -> None:
        self.values: list[float] = []

    def set(self, value: float) -> None:
        self.values.append(value)


@pytest.mark.asyncio
async def test_fetch_batch_outer_id_tiebreak_and_retry_age_order(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Insert larger UUID first so insertion order differs from StoredEvent.id tie-break.
    ord_big = _event(200, created_offset_s=1)
    ord_small = _event(199, created_offset_s=1)
    claimed_tie = await _run_fetch(
        db_session,
        monkeypatch,
        outbox.OutboxWorker(batch_size=2),
        [ord_big, ord_small],
    )
    assert [ev.id for ev in claimed_tie] == [ord_small.id, ord_big.id]

    # For batch_size=1, oldest membership retry wins over cursor rotation order.
    c_before = _event(
        210, event_type=_CRITICAL_REMOVED, error_count=1, created_offset_s=0
    )
    c_after = _event(
        205, event_type=_CRITICAL_REMOVED, error_count=1, created_offset_s=5
    )
    worker = outbox.OutboxWorker(batch_size=1, max_retries=5)
    worker._prefer_membership_retry_next = True
    worker._ordinary_cursor = (_BASE_TS + timedelta(seconds=2), uuid.UUID(int=1))
    claimed_age = await _run_fetch(
        db_session,
        monkeypatch,
        worker,
        [c_after, c_before],
        in_flight={ord_big.id, ord_small.id},
    )
    assert [ev.id for ev in claimed_age] == [c_before.id]


@pytest.mark.asyncio
async def test_fetch_batch_backlog_count_refresh_and_caching(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    gauge = _RecordingGauge()
    monkeypatch.setattr(
        outbox, "time", _FakeClock(monotonic_values=(100.0, 110.0, 115.0))
    )
    monkeypatch.setattr(outbox, "OUTBOX_PENDING_EVENTS", gauge)
    monkeypatch.setattr(
        outbox, "async_session", lambda: _SharedSessionContext(db_session)
    )

    worker = outbox.OutboxWorker(batch_size=5, backlog_count_interval=10.0)
    prev_in_flight = set(outbox._IN_FLIGHT_EVENT_IDS)
    outbox._IN_FLIGHT_EVENT_IDS.clear()
    try:
        empty_claimed, empty_pending = await worker._fetch_batch()
        assert empty_claimed == []
        assert empty_pending == 0
        assert gauge.values == [0]
        assert worker._last_backlog_count_at == 100.0
        assert worker._last_pending_count == 0

        processed = _event(301, processed_at=_BASE_TS)
        unprocessed = _event(302)
        db_session.add_all([processed, unprocessed])
        await db_session.flush()

        # Exactly at backlog_count_interval (110.0 - 100.0 == 10.0) must re-query.
        worker._ordinary_sweep_remaining = 5
        claimed_refresh, pending_refresh = await worker._fetch_batch()
        assert [ev.id for ev in claimed_refresh] == [unprocessed.id]
        assert pending_refresh == 1
        assert gauge.values == [0, 1]
        assert worker._last_pending_count == 1
        assert worker._last_backlog_count_at == 110.0

        # Within interval (115.0 - 110.0 < 10.0) reuses cached _last_pending_count.
        claimed_cached, pending_cached = await worker._fetch_batch()
        assert [ev.id for ev in claimed_cached] == [unprocessed.id]
        assert pending_cached == 1
        assert gauge.values == [0, 1]
    finally:
        outbox._IN_FLIGHT_EVENT_IDS.clear()
        outbox._IN_FLIGHT_EVENT_IDS.update(prev_in_flight)


def test_new_metric_is_created_with_its_labels(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(outbox, "REGISTRY", None)

    def constructor(name: str, documentation: str, **options: object) -> object:
        return name, documentation, options

    metric = outbox._get_or_create_metric(
        constructor, "probe_total", "Probe", labelnames=["status"]
    )

    assert metric == ("probe_total", "Probe", {"labelnames": ["status"]})


@pytest.mark.asyncio
async def test_default_worker_records_a_heartbeat_every_five_seconds(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    worker = outbox.OutboxWorker(heartbeat_path=tmp_path / "worker.heartbeat")
    worker._is_running = True
    pauses: list[float] = []

    async def stop_after_one_beat(seconds: float) -> None:
        pauses.append(seconds)
        worker._is_running = False

    monkeypatch.setattr(outbox.asyncio, "sleep", stop_after_one_beat)

    await worker._heartbeat_loop()

    assert pauses == [5.0]


@pytest.mark.asyncio
async def test_default_worker_counts_the_backlog_again_after_thirty_seconds(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    gauge = _RecordingGauge()
    monkeypatch.setattr(
        outbox, "time", _FakeClock(monotonic_values=(100.0, 129.9, 130.0))
    )
    monkeypatch.setattr(outbox, "OUTBOX_PENDING_EVENTS", gauge)
    monkeypatch.setattr(
        outbox, "async_session", lambda: _SharedSessionContext(db_session)
    )
    worker = outbox.OutboxWorker()

    for _ in range(3):
        await worker._fetch_batch()

    assert gauge.values == [0, 0]


@pytest.mark.asyncio
async def test_new_single_slot_worker_serves_fresh_work_before_a_membership_retry(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    retry = _event(1, event_type=_CRITICAL_REMOVED, error_count=1, created_offset_s=1)
    fresh = _event(2, created_offset_s=2)

    claimed = await _run_fetch(
        db_session, monkeypatch, outbox.OutboxWorker(batch_size=1), [retry, fresh]
    )

    assert [event.id for event in claimed] == [fresh.id]


@pytest.mark.asyncio
async def test_unknown_event_type_tells_the_operator_which_stored_event(
    module_events: list[EventDict],
) -> None:
    stored = _make_stored_event(event_type="NoSuchEvent")

    with pytest.raises(outbox.PermanentOutboxError):
        await outbox.OutboxWorker()._dispatch_event(stored)

    assert _records(module_events, "error") == [
        (
            (
                "OutboxWorker: unknown event_type %r in stored event %s"
                " — failing closed",
                "NoSuchEvent",
                stored.id,
            ),
            {},
        )
    ]


@pytest.mark.asyncio
async def test_event_without_identity_metadata_keeps_the_id_from_its_payload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = _FakeBus()
    monkeypatch.setattr(outbox, "event_bus", bus)
    stored = _make_stored_event(
        event_type="event.updated", payload={"event_id": "evt-from-payload"}
    )

    await outbox.OutboxWorker()._dispatch_event(stored)

    assert [event.event_id for event, _ in bus.published] == ["evt-from-payload"]


class _SqliteListenConn(_FakeListenConn):
    """A listener connection whose statements really run, on an in-memory SQLite."""

    def __init__(self) -> None:
        super().__init__()
        self.database = sqlite3.connect(":memory:")
        self.rows: list[list[tuple[object, ...]]] = []

    async def execute(self, query: str) -> None:
        self.rows.append(self.database.execute(query).fetchall())

    async def close(self) -> None:
        self.database.close()
        await super().close()


@pytest.mark.asyncio
async def test_listener_keepalive_is_a_statement_the_database_accepts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    conn = _SqliteListenConn()
    worker = outbox.OutboxWorker()
    worker._is_running = True

    async def connect(dsn: str) -> _SqliteListenConn:
        del dsn
        return conn

    async def stop_after_first_pause(seconds: float) -> None:
        del seconds
        worker._is_running = False

    monkeypatch.setattr(outbox.asyncpg, "connect", connect)
    monkeypatch.setattr(outbox.asyncio, "sleep", stop_after_first_pause)

    try:
        await worker._listen_loop()
    finally:
        conn.database.close()

    assert len(conn.rows) == 1
    assert conn.close_calls == 1


@pytest.mark.asyncio
async def test_dead_lettered_mfa_mail_is_cancelled_and_shredded(
    db_session: AsyncSession, test_user: User
) -> None:
    challenge = MfaChallenge(
        id=uuid.uuid4(),
        user_id=test_user.id,
        challenge_type="login",
        flow="login",
        session_identifier=f"session-{uuid.uuid4()}",
        client_fingerprint="f" * 64,
        method="email",
        token_digest=uuid.uuid4().hex,
        token_key_id="unit",
        expires_at=_BASE_TS,
    )
    db_session.add(challenge)
    await db_session.flush()
    delivery = MfaEmailDelivery(
        id=uuid.uuid4(),
        challenge_id=challenge.id,
        revision=1,
        message_id=f"message-{uuid.uuid4()}",
        template="login",
        locale="en",
        kek_id="unit",
        envelope_nonce=b"n" * 12,
        envelope_ciphertext=b"body",
        wrap_nonce=b"w" * 12,
        wrapped_dek=b"key",
        status="pending",
    )
    db_session.add(delivery)
    await db_session.flush()
    stored = _make_stored_event(
        event_type="auth.mfa_email.requested",
        payload={"delivery_id": str(delivery.id)},
        error_count=5,
    )

    await outbox.OutboxWorker()._move_to_dlq(db_session, stored, "mail failed")
    await db_session.refresh(delivery)

    assert delivery.status == "cancelled"
    assert delivery.shredded_at is not None
    assert stored.processed_at is not None
    assert delivery.shredded_at.replace(tzinfo=UTC) == stored.processed_at
    assert (
        delivery.envelope_nonce,
        delivery.envelope_ciphertext,
        delivery.wrap_nonce,
        delivery.wrapped_dek,
    ) == (None, None, None, None)


async def _stored_error_of(monkeypatch: pytest.MonkeyPatch, error: Exception) -> str:
    """Let one claimed event fail with ``error`` and return the stored error text."""
    row = _make_stored_event()
    claimed = _make_claimed()
    worker = outbox.OutboxWorker()

    async def failing_dispatch(event: object) -> None:
        del event
        raise error

    async def keep_row(db: object, stored: StoredEvent, **outcome: object) -> int:
        del db
        stored.last_error = cast(str, outcome["last_error"])
        return 0

    row.processed_at = None
    row.error_count = 0
    monkeypatch.setattr(outbox, "async_session", lambda: _FakeSession(row))
    monkeypatch.setattr(worker, "_dispatch_event", failing_dispatch)
    monkeypatch.setattr(worker, "_persist_event_outcome", keep_row)
    await worker._process_claimed_event(claimed)
    return cast(str, row.last_error)


@pytest.mark.asyncio
async def test_stored_error_of_a_failed_dispatch_shows_where_it_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stored_error = await _stored_error_of(monkeypatch, ValueError("broker refused"))

    lines = stored_error.splitlines()
    assert lines[:2] == [
        "ValueError: broker refused",
        "Traceback (most recent call last):",
    ]
    assert lines[-1] == "ValueError: broker refused"
    assert any(line.endswith("in failing_dispatch") for line in lines)


@pytest.mark.asyncio
async def test_stored_error_of_a_database_failure_keeps_frames_without_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    error = IntegrityError(
        "INSERT INTO accounts",
        {},
        sqlite3.IntegrityError(
            "duplicate key\nDETAIL:  Key (email)=(reader@example.test) already exists."
        ),
    )

    stored_error = await _stored_error_of(monkeypatch, error)

    lines = stored_error.splitlines()
    assert lines[0].startswith("IntegrityError: ")
    frames = [line for line in lines if 'File "' in line]
    assert len(frames) >= 2
    assert all(line.startswith('  File "') for line in frames)
    assert frames[-1].endswith("in failing_dispatch")
    assert "reader@example.test" not in stored_error


_PUSH_BUTTON = {"action": "open-schedule", "title": "Open schedule"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("added_keys", "expected"),
    [
        # Stored by the previous release: no buttons.
        ({}, None),
        # A key this worker does not know is left out, which is also what the
        # previous release does with the buttons.
        ({"actions": [_PUSH_BUTTON], "added_later": True}, [_PUSH_BUTTON]),
    ],
)
async def test_stored_push_request_crosses_a_rolling_update(
    monkeypatch: pytest.MonkeyPatch,
    added_keys: dict[str, object],
    expected: list[dict[str, str]] | None,
) -> None:
    bus = _FakeBus()
    monkeypatch.setattr(outbox, "event_bus", bus)
    stored = StoredEvent(
        id=uuid.uuid4(),
        event_type=events_module.NotificationsRequested.EVENT_TYPE,
        aggregate_type="NotificationBatch",
        aggregate_id=str(uuid.uuid4()),
        payload={
            "_schema_version": 1,
            "notification_ids": [str(uuid.uuid4())],
            "channel": "push",
            **added_keys,
        },
        metadata_={},
    )

    await outbox.OutboxWorker()._dispatch_event(stored)

    [(event, durable)] = bus.published
    assert durable
    assert isinstance(event, events_module.NotificationsRequested)
    assert event.actions == expected
    assert not hasattr(event, "added_later")
