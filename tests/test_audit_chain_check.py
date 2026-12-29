"""The nightly check of the audit chains in the notifications worker (ADR-068)."""

from __future__ import annotations

import asyncio
import weakref
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from prometheus_client import CollectorRegistry, generate_latest
from sqlalchemy import create_engine, delete
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.models.domain_events import AuditChainHead, StoredEvent
from app.services import audit_chain_check
from app.services.audit_chain_check import (
    FAULTY_METRIC,
    METRIC,
    AuditChainCheck,
)
from app.services.audit_service import SecureAuditService
from app.workers import notifications as notifications_worker
from tests.helpers.log_events import captured_log_events

_AT = datetime(2026, 3, 4, 5, 6, 7, tzinfo=UTC)
# A user's chain is named by the user's id, which no log line may repeat.
_CHAIN = "chain-of-one-person"


class _Stand:
    """The check over a database of its own."""

    def __init__(self, path: Path) -> None:
        schema = create_engine(f"sqlite:///{path.as_posix()}")
        StoredEvent.__table__.create(schema)
        AuditChainHead.__table__.create(schema)
        schema.dispose()
        engine = create_async_engine(
            f"sqlite+aiosqlite:///{path.as_posix()}", poolclass=NullPool
        )
        self.sessions = async_sessionmaker(engine, expire_on_commit=False)
        self.signer = SecureAuditService(signing_key=b"nightly-check-key")
        self.registry = CollectorRegistry()
        self.check = AuditChainCheck(
            registry=self.registry, sessions=self.sessions, service=self.signer
        )

    async def write(self, count: int, chain: str = _CHAIN) -> None:
        async with self.sessions() as db, db.begin():
            for number in range(count):
                await self.signer.record_domain_event(
                    db,
                    event_type="GRADE_ASSIGNED",
                    aggregate_type="grade",
                    aggregate_id=chain,
                    payload={"score": number},
                    created_at=_AT,
                )

    async def remove_record(self, sequence: int, chain: str = _CHAIN) -> None:
        async with self.sessions() as db, db.begin():
            await db.execute(
                delete(StoredEvent).where(
                    StoredEvent.aggregate_id == chain,
                    StoredEvent.sequence_number == sequence,
                )
            )

    def faulty(self) -> dict[str, float]:
        return {
            sample.labels["part"]: sample.value
            for family in self.registry.collect()
            for sample in family.samples
            if sample.name == FAULTY_METRIC
        }

    def results(self) -> dict[str, float]:
        return {
            sample.labels["result"]: sample.value
            for family in self.registry.collect()
            for sample in family.samples
            if sample.name == METRIC
        }


@pytest.fixture
def stand(tmp_path: Path) -> _Stand:
    return _Stand(tmp_path / "chains.sqlite")


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    now = [1_790_000_000.0]
    monkeypatch.setattr(audit_chain_check.time, "time", lambda: now[0])
    return now


async def test_nothing_is_published_before_a_complete_check(stand: _Stand) -> None:
    assert stand.results() == {}
    # No zero either: it would look like a repair to the alert on new damage.
    assert stand.faulty() == {}
    assert METRIC.encode() in generate_latest(stand.registry)


async def test_intact_chains_publish_the_time_of_the_check(
    stand: _Stand, clock: list[float]
) -> None:
    await stand.write(2)

    assert await stand.check.run_once() is True

    assert stand.results() == {"intact": clock[0]}


async def test_damage_replaces_the_intact_result_and_logs_counts_only(
    stand: _Stand, clock: list[float]
) -> None:
    await stand.write(3)
    assert await stand.check.run_once() is True
    await stand.remove_record(3)
    clock[0] += 86_400

    with captured_log_events(audit_chain_check) as events:
        assert await stand.check.run_once() is True

    assert stand.results() == {"damaged": clock[0]}
    (entry,) = events
    assert entry["log_level"] == "error"
    assert entry["extra"]["head_faults"] == {"shortened": 1}
    assert entry["extra"]["broken_chains"] == 0
    assert entry["extra"]["chains"] == 1
    assert _CHAIN not in repr(events)


async def test_a_broken_record_is_damage_without_its_id_in_the_log(
    stand: _Stand,
) -> None:
    await stand.write(3)
    await stand.remove_record(2)

    with captured_log_events(audit_chain_check) as events:
        await stand.check.run_once()

    assert set(stand.results()) == {"damaged"}
    assert events[0]["extra"]["broken_chains"] == 1
    assert _CHAIN not in repr(events)


async def test_a_repaired_chain_replaces_the_damaged_result(stand: _Stand) -> None:
    await stand.write(2)
    async with stand.sessions() as db, db.begin():
        head = await db.get(AuditChainHead, ("grade", _CHAIN))
        signature, head.signature = head.signature, "h1:other"
    await stand.check.run_once()
    assert set(stand.results()) == {"damaged"}

    async with stand.sessions() as db, db.begin():
        (await db.get(AuditChainHead, ("grade", _CHAIN))).signature = signature
    await stand.check.run_once()

    assert set(stand.results()) == {"intact"}


async def test_more_damage_raises_the_count_while_old_damage_stays(
    stand: _Stand,
) -> None:
    await stand.write(3)
    await stand.write(2, chain="another")
    await stand.check.run_once()
    assert stand.faulty() == {"records": 0, "head_marks": 0}

    await stand.remove_record(2)
    await stand.check.run_once()
    assert stand.faulty() == {"records": 1, "head_marks": 0}

    # The result was "damaged" already; only the count says that more is wrong.
    await stand.remove_record(2, chain="another")
    await stand.check.run_once()

    assert set(stand.results()) == {"damaged"}
    assert stand.faulty() == {"records": 1, "head_marks": 1}


async def test_a_check_that_fails_publishes_nothing_new(
    stand: _Stand, clock: list[float]
) -> None:
    await stand.write(1)
    await stand.check.run_once()
    before = stand.results()
    clock[0] += 86_400
    stand.signer.verify_chains = AsyncMock(side_effect=TimeoutError(_CHAIN))

    with pytest.raises(TimeoutError):
        await stand.check.run_once()

    assert stand.results() == before


def _postgres_sessions(lock: bool) -> tuple[MagicMock, list[str]]:
    calls: list[str] = []
    db = MagicMock()
    db.get_bind.return_value.dialect.name = "postgresql"
    db.connection = AsyncMock(side_effect=lambda **_: calls.append("snapshot"))

    async def scalar(statement) -> bool:
        assert "pg_try_advisory_xact_lock" in str(statement)
        calls.append("lock")
        return lock

    db.scalar = scalar
    sessions = MagicMock()
    sessions.return_value.__aenter__ = AsyncMock(return_value=db)
    sessions.return_value.__aexit__ = AsyncMock(return_value=False)
    return sessions, calls


def _report(valid: bool = True) -> SimpleNamespace:
    return SimpleNamespace(
        broken_chains=0,
        head_faults={},
        chains=0,
        unmarked=0,
        behind=0,
        is_valid=valid,
    )


@pytest.mark.parametrize("lock", [True, False])
async def test_only_the_replica_that_holds_the_lock_checks(lock: bool) -> None:
    sessions, calls = _postgres_sessions(lock)

    async def verify_chains(db, *, batch_size: int, list_findings: bool):
        calls.append("read")
        return _report()

    registry = CollectorRegistry()
    check = AuditChainCheck(
        registry=registry,
        sessions=sessions,
        service=SimpleNamespace(verify_chains=verify_chains),
    )

    assert await check.run_once() is lock

    assert calls == ["snapshot", "lock", "read"][: 3 if lock else 2]
    assert (b'result="intact"' in generate_latest(registry)) is lock


async def test_the_check_uses_the_application_sessions_and_signer(
    stand: _Stand, monkeypatch: pytest.MonkeyPatch
) -> None:
    await stand.write(1)
    monkeypatch.setattr(audit_chain_check, "async_session", stand.sessions)
    monkeypatch.setattr(
        audit_chain_check, "get_secure_audit_service", lambda: stand.signer
    )
    registry = CollectorRegistry()

    assert await AuditChainCheck(registry=registry).run_once() is True

    assert b'result="intact"' in generate_latest(registry)


@pytest.mark.parametrize(
    ("now", "seconds"),
    [
        (datetime(2026, 3, 4, 1, 0, tzinfo=UTC), 3600),
        (datetime(2026, 3, 4, 2, 0, tzinfo=UTC), 86_400),
        (datetime(2026, 3, 4, 14, 30, tzinfo=UTC), 41_400),
        (datetime(2026, 12, 31, 23, 0, tzinfo=UTC), 10_800),
    ],
)
def test_the_next_check_is_at_two_utc(now: datetime, seconds: int) -> None:
    assert audit_chain_check.seconds_until_night(now) == seconds


class _Stopped(Exception):
    pass


async def _run_forever(
    check: AuditChainCheck, monkeypatch: pytest.MonkeyPatch, sleeps: int
) -> list[float]:
    slept: list[float] = []

    async def sleep(seconds: float) -> None:
        slept.append(seconds)
        if len(slept) == sleeps:
            raise _Stopped

    monkeypatch.setattr(audit_chain_check.asyncio, "sleep", sleep)
    monkeypatch.setattr(audit_chain_check, "seconds_until_night", lambda _now: 5000)
    with pytest.raises(_Stopped):
        await check.run_forever()
    return slept


async def test_the_first_check_follows_the_start_and_the_next_waits_for_night(
    stand: _Stand, monkeypatch: pytest.MonkeyPatch
) -> None:
    stand.check.run_once = AsyncMock(side_effect=[True, False])

    assert await _run_forever(stand.check, monkeypatch, 3) == [60, 5000, 5000]


async def test_a_failed_check_is_logged_and_repeated_after_an_hour(
    stand: _Stand, monkeypatch: pytest.MonkeyPatch
) -> None:
    stand.check.run_once = AsyncMock(side_effect=[RuntimeError(_CHAIN), True])

    with captured_log_events(audit_chain_check) as events:
        assert await _run_forever(stand.check, monkeypatch, 3) == [60, 3600, 5000]

    assert [(entry["log_level"], entry["extra"]) for entry in events] == [
        ("error", {"error_type": "RuntimeError"})
    ]
    assert _CHAIN not in repr(events)


async def test_stopping_the_worker_cancels_a_running_check(stand: _Stand) -> None:
    stand.check.run_once = AsyncMock(side_effect=asyncio.CancelledError)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(audit_chain_check.asyncio, "sleep", AsyncMock())
        with pytest.raises(asyncio.CancelledError):
            await stand.check.run_forever()


async def test_the_notifications_worker_runs_the_check_until_it_stops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events: list[str] = []
    registries: list[CollectorRegistry] = []
    started = asyncio.Event()

    class _Check:
        def __init__(self, *, registry: CollectorRegistry) -> None:
            registries.append(registry)

        async def run_forever(self) -> None:
            events.append("check started")
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                events.append("check stopped")

    async def stop_once_started(stop_event: asyncio.Event) -> None:
        await started.wait()
        stop_event.set()

    registry = CollectorRegistry()
    monkeypatch.setattr(notifications_worker, "AuditChainCheck", _Check)
    monkeypatch.setattr(
        notifications_worker,
        "create_worker_metrics",
        lambda _name: SimpleNamespace(registry=registry),
    )
    monkeypatch.setattr(
        notifications_worker,
        "configure_worker_observability",
        lambda **_kwargs: None,
    )
    monkeypatch.setattr(
        notifications_worker,
        "settings",
        SimpleNamespace(
            notifications_worker_metrics_port=0,
            notifications_scheduler_poll_seconds=1,
            notifications_scheduler_window_minutes=5,
            notifications_scheduler_max_backoff_seconds=10,
        ),
    )
    monkeypatch.setattr(notifications_worker, "wait_db", AsyncMock())
    monkeypatch.setattr(
        notifications_worker.NotificationsScheduler, "run_forever", AsyncMock()
    )
    monkeypatch.setattr(notifications_worker, "_wait_for_signals", stop_once_started)
    monkeypatch.setattr(notifications_worker.webpush, "cleanup", lambda: None)

    await asyncio.wait_for(notifications_worker.run_worker(), timeout=5)

    assert registries == [registry]
    assert events == ["check started", "check stopped"]


class _Finding(str):
    """An error message that a weak reference can watch."""


async def _most_findings_kept(
    path: Path, chains: int, monkeypatch: pytest.MonkeyPatch
) -> int:
    """Run the nightly check with a replaced key and every second chain's records
    gone; return how many findings were alive at once, at most."""
    stand = _Stand(path)
    for number in range(chains):
        await stand.write(1, chain=f"chain-{number}")
    lost = [f"chain-{number}" for number in range(0, chains, 2)]
    async with stand.sessions() as db, db.begin():
        await db.execute(delete(StoredEvent).where(StoredEvent.aggregate_id.in_(lost)))
    replaced = SecureAuditService(signing_key=b"the-key-that-replaced-it")
    watched: list[weakref.ref] = []
    alive = [0]

    def watch(finding):
        watched.append(weakref.ref(finding))
        alive.append(sum(one() is not None for one in watched))
        return finding

    verify, judge = replaced._verify_events_batch, replaced._head_problem

    def verify_watched(*args):
        valid, event_id, error = verify(*args)
        return valid, event_id, None if error is None else watch(_Finding(error))

    def judge_watched(*args):
        problem = judge(*args)
        return None if problem is None else watch(problem)

    monkeypatch.setattr(replaced, "_verify_events_batch", verify_watched)
    monkeypatch.setattr(replaced, "_head_problem", judge_watched)
    stand.registry = CollectorRegistry()
    check = AuditChainCheck(
        registry=stand.registry, sessions=stand.sessions, service=replaced
    )

    assert await check.run_once() is True

    assert stand.faulty() == {"records": chains // 2, "head_marks": chains}
    return max(alive)


async def test_the_nightly_check_keeps_nothing_per_faulty_chain(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A replaced key makes every chain faulty, and the worker has 384 MiB."""
    monkeypatch.setattr(audit_chain_check, "_BATCH_SIZE", 1)

    few = await _most_findings_kept(tmp_path / "few.sqlite", 6, monkeypatch)
    many = await _most_findings_kept(tmp_path / "many.sqlite", 18, monkeypatch)

    assert many == few
