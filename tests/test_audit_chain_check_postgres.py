"""The nightly chain check on a migrated PostgreSQL, as the worker's login."""

from __future__ import annotations

import asyncio
import signal
import threading

import pytest
from prometheus_client import CollectorRegistry

from app.services import audit_chain_check
from app.services.audit_chain_check import METRIC, AuditChainCheck
from tests import test_audit_chain_heads_postgres as heads
from tests.test_audit_chain_heads_postgres import _SIGNER, _Stand, _write

# The migrated server of the head mark tests with its login roles, and their
# fixtures that keep the run away from the default test database.
stand = heads.stand
empty_chains = heads.empty_chains
clean_database = heads.clean_database
default_database_guard = heads.default_database_guard
initialize_database_for_tests = heads.initialize_database_for_tests
prepare_database = heads.prepare_database

pytestmark = [
    pytest.mark.integration,
    pytest.mark.timeout(
        600, method="signal" if hasattr(signal, "SIGALRM") else "thread"
    ),
]


def _check(stand: _Stand, service=_SIGNER) -> tuple[AuditChainCheck, CollectorRegistry]:
    registry = CollectorRegistry()
    return (
        AuditChainCheck(
            registry=registry,
            sessions=stand.sessions("ue_worker"),
            service=service,
        ),
        registry,
    )


def _results(registry: CollectorRegistry) -> set[str]:
    return {
        sample.labels["result"]
        for family in registry.collect()
        for sample in family.samples
        if sample.name == METRIC
    }


def test_the_worker_login_finds_a_removed_record(stand: _Stand) -> None:
    stand.commit("ue_app", lambda db: _write(db, "g-1", 3))
    check, registry = _check(stand)

    assert asyncio.run(check.run_once()) is True
    assert _results(registry) == {"intact"}

    stand.remove_record("g-1", 3)

    assert asyncio.run(check.run_once()) is True
    assert _results(registry) == {"damaged"}


def test_a_second_replica_leaves_a_running_check_alone(stand: _Stand) -> None:
    stand.commit("ue_app", lambda db: _write(db, "g-1", 1))

    async def run() -> None:
        holding, release = asyncio.Event(), asyncio.Event()

        class _Held:
            async def verify_chains(self, db, **options):
                holding.set()
                await release.wait()
                return await _SIGNER.verify_chains(db, **options)

        first, first_registry = _check(stand, _Held())
        second, second_registry = _check(stand)
        running = asyncio.create_task(first.run_once())
        await asyncio.wait_for(holding.wait(), timeout=30)

        assert await second.run_once() is False
        assert _results(second_registry) == set()

        release.set()
        assert await running is True
        assert _results(first_registry) == {"intact"}
        # The lock left with the transaction.
        assert await second.run_once() is True

    asyncio.run(run())


def test_records_appended_during_the_check_are_no_damage(
    stand: _Stand, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every page reads the snapshot of the first one."""
    stand.commit("ue_app", lambda db: _write(db, "g-1", 3))
    monkeypatch.setattr(audit_chain_check, "_BATCH_SIZE", 1)
    appended: list[int] = []

    def append() -> None:
        stand.commit("ue_app", lambda db: _write(db, "g-2", 2))

    class _Writing:
        async def verify_chains(self, db, **options):
            execute = db.execute

            async def execute_and_append(statement, *args, **kwargs):
                result = await execute(statement, *args, **kwargs)
                if not appended:
                    appended.append(1)
                    writer = threading.Thread(target=append)
                    writer.start()
                    writer.join(timeout=30)
                return result

            db.execute = execute_and_append
            report = await _SIGNER.verify_chains(db, **options)
            assert report.chains == 1
            return report

    check, registry = _check(stand, _Writing())

    assert asyncio.run(check.run_once()) is True
    assert appended == [1]
    assert _results(registry) == {"intact"}
    assert stand.marks() == {"g-1": 3, "g-2": 2}
