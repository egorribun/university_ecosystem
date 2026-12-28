"""The nightly check of the audit hash chains and their head marks (ADR-068).

It runs in the notifications worker, reads what ``python -m
app.management.audit_chain verify`` reads and publishes the time of the last
complete check, labelled with its result, and how many chains it found faulty. A
check that fails or does not finish publishes nothing, so the time grows old and
the alert fires.
"""

from __future__ import annotations

import asyncio
import time
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from prometheus_client import Gauge
from sqlalchemy import text

from app.core.database import async_session
from app.core.logging import get_logger
from app.services.audit_service import get_secure_audit_service

if TYPE_CHECKING:
    from prometheus_client import CollectorRegistry
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

    from app.services.audit_service import AuditChainReport, SecureAuditService

logger = get_logger(__name__)

__all__ = [
    "FAULTY_METRIC",
    "METRIC",
    "AuditChainCheck",
    "read_from_one_snapshot",
    "seconds_until_night",
]

METRIC = "ue_audit_chain_check_timestamp_seconds"
FAULTY_METRIC = "ue_audit_chain_faulty_chains"
_NIGHT_HOUR_UTC = 2
_START_DELAY_SECONDS = 60
_RETRY_SECONDS = 3600
# A page is one range of the chain index and is held in memory as a whole.
_BATCH_SIZE = 5000
_TRY_LOCK = text(
    "SELECT pg_catalog.pg_try_advisory_xact_lock("
    "pg_catalog.hashtext('audit-chain-check'), 0)"
)


async def read_from_one_snapshot(db: AsyncSession) -> None:
    """Give every page of a verification the same view: an append is no gap."""
    if db.get_bind().dialect.name == "postgresql":
        await db.connection(
            execution_options={
                "isolation_level": "REPEATABLE READ",
                "postgresql_readonly": True,
            }
        )


def seconds_until_night(now: datetime) -> float:
    """Seconds from ``now`` to the next check at night (UTC)."""
    night = now.replace(hour=_NIGHT_HOUR_UTC, minute=0, second=0, microsecond=0)
    if night <= now:
        night += timedelta(days=1)
    return (night - now).total_seconds()


class AuditChainCheck:
    """Verify the chains after the start of the worker and then every night."""

    def __init__(
        self,
        *,
        registry: CollectorRegistry,
        sessions: async_sessionmaker[AsyncSession] | None = None,
        service: SecureAuditService | None = None,
    ) -> None:
        self._sessions = sessions
        self._service = service
        self._checked = Gauge(
            METRIC,
            "Unix time of the last complete check of the audit chains, by result",
            ["result"],
            registry=registry,
        )
        # Damage that stays keeps the result "damaged"; more of it shows here.
        self._faulty = Gauge(
            FAULTY_METRIC,
            "Chains with a bad record or head mark in the last complete check",
            ["part"],
            registry=registry,
        )

    async def run_once(self) -> bool:
        """Check every chain; False when another replica is doing it."""
        service = self._service or get_secure_audit_service()
        async with (self._sessions or async_session)() as db:
            await read_from_one_snapshot(db)
            # The lock lasts as long as the transaction that reads the chains.
            if db.get_bind().dialect.name == "postgresql" and not await db.scalar(
                _TRY_LOCK
            ):
                return False
            # Counts only: the worker has little memory, and every chain can be
            # faulty at once.
            report = await service.verify_chains(
                db, batch_size=_BATCH_SIZE, list_findings=False
            )
        self._publish(report)
        return True

    def _publish(self, report: AuditChainReport) -> None:
        result, other = ("intact", "damaged")
        log = logger.info
        if not report.is_valid:
            result, other = other, result
            log = logger.error
        self._checked.labels(result=result).set(time.time())
        with suppress(KeyError):
            self._checked.remove(other)
        self._faulty.labels(part="records").set(report.broken_chains)
        self._faulty.labels(part="head_marks").set(sum(report.head_faults.values()))
        # Counts only: the name of a chain can be the id of a person.
        log(
            "Audit chain check complete",
            extra={
                "result": result,
                "chains": report.chains,
                "unmarked": report.unmarked,
                "behind": report.behind,
                "broken_chains": report.broken_chains,
                "head_faults": {
                    str(fault): count for fault, count in report.head_faults.items()
                },
            },
        )

    async def run_forever(self) -> None:
        delay: float = _START_DELAY_SECONDS
        while True:
            await asyncio.sleep(delay)
            try:
                await self.run_once()
            except Exception as exc:  # RZ-22-01-JUSTIFIED: handler-nak — a failed check is retried and must not stop the reminders of the same worker
                logger.error(
                    "Audit chain check failed",
                    extra={"error_type": type(exc).__name__},
                )
                delay = _RETRY_SECONDS
            else:
                delay = seconds_until_night(datetime.now(UTC))
