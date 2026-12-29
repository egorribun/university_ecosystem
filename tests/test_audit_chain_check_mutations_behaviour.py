"""Additional behavioral checks for the nightly audit chain verification."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from prometheus_client import CollectorRegistry

from app.services import audit_chain_check
from app.services.audit_chain_check import (
    FAULTY_METRIC,
    METRIC,
    AuditChainCheck,
    read_from_one_snapshot,
    seconds_until_night,
)
from app.services.audit_service import AuditChainReport, AuditHeadFault
from tests.helpers.log_events import captured_log_events


class _UnexpectedFailure(Exception):
    pass


class _StopLoop(BaseException):
    pass


def _metric_samples(
    registry: CollectorRegistry, name: str, label: str
) -> dict[str, float]:
    return {
        sample.labels[label]: sample.value
        for family in registry.collect()
        for sample in family.samples
        if sample.name == name
    }


def _session_factory(
    dialect_name: str,
    *,
    on_connection: Any = None,
    on_scalar: Any = None,
    on_exit: Any = None,
) -> tuple[MagicMock, MagicMock]:
    db = MagicMock()
    db.get_bind.return_value.dialect.name = dialect_name
    db.connection = AsyncMock(side_effect=on_connection)
    db.scalar = AsyncMock(side_effect=on_scalar)

    async def exit_session(*_args: object) -> bool:
        if on_exit is not None:
            on_exit()
        return False

    sessions = MagicMock()
    sessions.return_value.__aenter__ = AsyncMock(return_value=db)
    sessions.return_value.__aexit__ = AsyncMock(side_effect=exit_session)
    return sessions, db


def _intact_report(
    *,
    chains: int = 0,
    unmarked: int = 0,
    behind: int = 0,
) -> AuditChainReport:
    return AuditChainReport(
        chain_failures=(),
        head_problems=(),
        broken_chains=0,
        head_faults={},
        chains=chains,
        unmarked=unmarked,
        behind=behind,
    )


def test_metric_families_expose_expected_types_and_descriptions() -> None:
    registry = CollectorRegistry()
    AuditChainCheck(registry=registry)

    families = {family.name: family for family in registry.collect()}

    assert families[METRIC].type == "gauge"
    assert (
        families[METRIC].documentation
        == "Unix time of the last complete check of the audit chains, by result"
    )
    assert families[FAULTY_METRIC].type == "gauge"
    assert (
        families[FAULTY_METRIC].documentation
        == "Chains with a bad record or head mark in the last complete check"
    )


async def test_read_from_one_snapshot_only_configures_postgresql() -> None:
    sqlite_db = MagicMock()
    sqlite_db.get_bind.return_value.dialect.name = "sqlite"
    sqlite_db.connection = AsyncMock()

    await read_from_one_snapshot(sqlite_db)

    sqlite_db.connection.assert_not_awaited()

    pg_db = MagicMock()
    pg_db.get_bind.return_value.dialect.name = "postgresql"
    pg_db.connection = AsyncMock()

    await read_from_one_snapshot(pg_db)

    pg_db.connection.assert_awaited_once_with(
        execution_options={
            "isolation_level": "REPEATABLE READ",
            "postgresql_readonly": True,
        }
    )


@pytest.mark.parametrize(
    ("now", "expected"),
    [
        (datetime(2026, 3, 4, 1, 0, 15, 250_000, tzinfo=UTC), 3584.75),
        (datetime(2026, 3, 4, 1, 59, 59, 999_999, tzinfo=UTC), 0.000001),
        (datetime(2026, 3, 4, 2, 0, 0, 1, tzinfo=UTC), 86399.999999),
    ],
)
def test_seconds_until_night_clears_seconds_and_microseconds(
    now: datetime, expected: float
) -> None:
    assert seconds_until_night(now) == expected


async def test_run_once_uses_exact_lock_batch_size_and_closes_session_before_publish(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    trace: list[str] = []
    connection_options: list[dict[str, object]] = []
    lock_sql: list[str] = []
    verify_calls: list[tuple[bool, int, bool]] = []

    def record_connection(*, execution_options: dict[str, object]) -> None:
        connection_options.append(execution_options)
        trace.append("snapshot")

    def record_lock(statement: object) -> bool:
        lock_sql.append(str(statement))
        trace.append("lock")
        return True

    sessions, db = _session_factory(
        "postgresql",
        on_connection=record_connection,
        on_scalar=record_lock,
        on_exit=lambda: trace.append("exit"),
    )

    class _Service:
        async def verify_chains(
            self,
            passed_db: object,
            *,
            batch_size: int,
            list_findings: bool,
        ) -> AuditChainReport:
            verify_calls.append((passed_db is db, batch_size, list_findings))
            trace.append("verify")
            return _intact_report()

    def fake_time() -> float:
        trace.append("publish")
        return 1_790_000_123.5

    monkeypatch.setattr(audit_chain_check.time, "time", fake_time)
    registry = CollectorRegistry()
    check = AuditChainCheck(registry=registry, sessions=sessions, service=_Service())

    assert await check.run_once() is True

    expected_sql = (
        "SELECT pg_catalog.pg_try_advisory_xact_lock("
        "pg_catalog.hashtext('audit-chain-check'), 0)"
    )
    assert connection_options == [
        {
            "isolation_level": "REPEATABLE READ",
            "postgresql_readonly": True,
        }
    ]
    assert lock_sql == [expected_sql]
    assert verify_calls == [(True, 5000, False)]
    assert trace == ["snapshot", "lock", "verify", "exit", "publish"]


async def test_intact_report_logs_info_with_exact_distinct_counts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions, _db = _session_factory("sqlite")
    service = MagicMock()
    service.verify_chains = AsyncMock(
        return_value=_intact_report(chains=7, unmarked=2, behind=3)
    )
    monkeypatch.setattr(audit_chain_check.time, "time", lambda: 1_790_000_200.0)
    registry = CollectorRegistry()
    check = AuditChainCheck(registry=registry, sessions=sessions, service=service)

    with captured_log_events(audit_chain_check) as events:
        assert await check.run_once() is True

    assert _metric_samples(registry, METRIC, "result") == {"intact": 1_790_000_200.0}
    assert _metric_samples(registry, FAULTY_METRIC, "part") == {
        "records": 0.0,
        "head_marks": 0.0,
    }
    (entry,) = events
    assert entry["event"] == "Audit chain check complete"
    assert entry["log_level"] == "info"
    assert entry["extra"] == {
        "result": "intact",
        "chains": 7,
        "unmarked": 2,
        "behind": 3,
        "broken_chains": 0,
        "head_faults": {},
    }


async def test_damaged_report_sums_head_faults_and_logs_plain_string_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions, _db = _session_factory("sqlite")
    service = MagicMock()
    service.verify_chains = AsyncMock(
        return_value=AuditChainReport(
            chain_failures=(),
            head_problems=(),
            broken_chains=4,
            head_faults={
                AuditHeadFault.SHORTENED: 5,
                AuditHeadFault.OUTDATED: 7,
            },
            chains=11,
            unmarked=2,
            behind=3,
        )
    )
    monkeypatch.setattr(audit_chain_check.time, "time", lambda: 1_790_000_300.0)
    registry = CollectorRegistry()
    check = AuditChainCheck(registry=registry, sessions=sessions, service=service)

    with captured_log_events(audit_chain_check) as events:
        assert await check.run_once() is True

    assert _metric_samples(registry, METRIC, "result") == {"damaged": 1_790_000_300.0}
    assert _metric_samples(registry, FAULTY_METRIC, "part") == {
        "records": 4.0,
        "head_marks": 12.0,
    }
    (entry,) = events
    assert entry["event"] == "Audit chain check complete"
    assert entry["log_level"] == "error"
    assert entry["extra"] == {
        "result": "damaged",
        "chains": 11,
        "unmarked": 2,
        "behind": 3,
        "broken_chains": 4,
        "head_faults": {"shortened": 5, "outdated": 7},
    }
    assert all(type(key) is str for key in entry["extra"]["head_faults"])


async def test_run_forever_catches_generic_exception_and_uses_utc_now(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions, _db = _session_factory("sqlite")
    service = MagicMock()
    service.verify_chains = AsyncMock(
        side_effect=[
            _UnexpectedFailure("private-chain-id"),
            _intact_report(),
        ]
    )
    slept: list[float] = []
    observed_tz: list[object] = []
    fixed_now = datetime(2026, 3, 4, 1, 15, tzinfo=UTC)

    class _Clock:
        @staticmethod
        def now(tz: object = None) -> datetime:
            observed_tz.append(tz)
            return fixed_now

    async def fake_sleep(seconds: float) -> None:
        slept.append(seconds)
        if len(slept) == 3:
            raise _StopLoop

    monkeypatch.setattr(audit_chain_check.asyncio, "sleep", fake_sleep)
    monkeypatch.setattr(audit_chain_check, "datetime", _Clock)
    registry = CollectorRegistry()
    check = AuditChainCheck(registry=registry, sessions=sessions, service=service)

    with captured_log_events(audit_chain_check) as events:
        with pytest.raises(_StopLoop):
            await check.run_forever()

    assert slept == [60, 3600, 2700.0]
    assert observed_tz == [UTC]
    failure, completion = events
    assert failure["event"] == "Audit chain check failed"
    assert failure["log_level"] == "error"
    assert failure["extra"] == {"error_type": "_UnexpectedFailure"}
    assert completion["event"] == "Audit chain check complete"
    assert completion["log_level"] == "info"
    assert "private-chain-id" not in repr(events)
