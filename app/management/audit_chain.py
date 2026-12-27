"""Verify the audit hash chains and give existing chains their head mark.

``python -m app.management.audit_chain verify`` reads every chain and head mark
(ADR-064). ``--write-checkpoint`` keeps the newest record of each chain in a
signed file, and ``--checkpoint`` reports the chains that no longer hold what
such a file saw. ``mark`` marks the chains written before the marks existed; it
runs as the schema owner. The runbook is ``docs/runbooks/audit-chain.md``.

Exit status: 0 when nothing is wrong; 1 when a chain or a head mark is at fault,
or a chain could not be marked; 3 when the database agrees with itself but holds
less than the checkpoint.
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from collections import Counter
from contextlib import redirect_stdout
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import text

from app.core.database import async_session, engine
from app.core.logging import configure_logging
from app.services.audit_service import (
    AuditMarkOutcome,
    SecureAuditService,
    get_secure_audit_service,
)

EXIT_OK = 0
EXIT_FAULT = 1
EXIT_BEHIND_CHECKPOINT = 3

_OWNS_MARKS = text(
    "SELECT pg_catalog.pg_has_role(current_user, relowner, 'MEMBER') "
    "FROM pg_catalog.pg_class "
    "WHERE oid = 'public.audit_chain_heads'::pg_catalog.regclass"
)
_SKIPPED = {
    AuditMarkOutcome.BROKEN: "its records do not verify",
    AuditMarkOutcome.SUSPECT: "its head mark disagrees with its records",
    AuditMarkOutcome.MISSING: (
        "its records were written with a mark that is gone "
        "(see --accept-missing-marks in the runbook)"
    ),
}


async def _verify(
    service: SecureAuditService,
    *,
    checkpoint: str | None,
    write_checkpoint: str | None,
) -> int:
    expected = None
    if checkpoint is not None:
        try:
            expected = service.read_checkpoint(
                Path(checkpoint).read_text(encoding="utf-8")
            )
        except (OSError, ValueError) as error:
            print(f"Checkpoint {checkpoint} cannot be used: {error}")
            return EXIT_FAULT

    async with async_session() as db:
        if db.get_bind().dialect.name == "postgresql":
            # One snapshot for every page: an append in between is no gap.
            await db.connection(
                execution_options={
                    "isolation_level": "REPEATABLE READ",
                    "postgresql_readonly": True,
                }
            )
        report = await service.verify_chains(db)
        absent = [] if expected is None else await service.missing_from(db, expected)

    if report.chain_failure is not None:
        event_id, detail = report.chain_failure
        print(f"BROKEN chain at event {event_id}: {detail}")
        print("Chains after the first broken record were not read.")
    for problem in report.head_problems:
        print(f"BROKEN {'/'.join(problem.chain)} [{problem.fault}]: {problem.message}")
    if expected is not None:
        for chain in absent:
            sequence = expected.chains[chain][0]
            print(
                f"BEHIND CHECKPOINT {'/'.join(chain)}: record {sequence} of "
                f"{expected.created_at} is not there"
            )
        if absent:
            print(
                "A restore or a rollback of the database to an earlier time explains "
                "this. If none happened, records were removed."
            )
    print(
        f"Chains: {len(report.chains)}; not yet marked: {report.unmarked}; "
        f"marks behind the newest record: {report.behind}; "
        f"head faults: {len(report.head_problems)}"
    )

    if not report.is_valid:
        return EXIT_FAULT
    if absent:
        return EXIT_BEHIND_CHECKPOINT
    if write_checkpoint is not None:
        document = service.build_checkpoint(report.chains, datetime.now(UTC))
        try:
            Path(write_checkpoint).write_text(document + "\n", encoding="utf-8")
        except OSError as error:
            print(f"Checkpoint {write_checkpoint} cannot be written: {error}")
            return EXIT_FAULT
        print(f"Checkpoint written: {write_checkpoint}")
    print("OK")
    return EXIT_OK


async def _mark(service: SecureAuditService, *, accept_missing: bool) -> int:
    async with async_session() as db:
        if db.get_bind().dialect.name == "postgresql" and not await db.scalar(
            _OWNS_MARKS
        ):
            print("mark runs as the schema owner (Compose: the migrations service).")
            return EXIT_FAULT
        chains = await service.list_chains(db)

    outcomes: Counter[AuditMarkOutcome] = Counter()
    for chain in chains:
        # One chain per transaction: its writers wait for this one only.
        async with async_session() as db, db.begin():
            outcome = await service.mark_chain(db, chain, accept_missing=accept_missing)
        outcomes[outcome] += 1
        if outcome in _SKIPPED:
            print(f"SKIPPED {'/'.join(chain)}: {_SKIPPED[outcome]}")
    print(
        f"Chains: {len(chains)}; "
        + "; ".join(f"{outcome}: {outcomes[outcome]}" for outcome in AuditMarkOutcome)
    )
    return EXIT_FAULT if _SKIPPED.keys() & outcomes.keys() else EXIT_OK


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m app.management.audit_chain",
        description="Verify the audit hash chains and their head marks.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    verify = commands.add_parser("verify", help="check every chain and head mark")
    verify.add_argument("--checkpoint", help="signed file to compare the database with")
    verify.add_argument(
        "--write-checkpoint", help="signed file to write when nothing is wrong"
    )
    mark = commands.add_parser("mark", help="give existing chains their head mark")
    mark.add_argument(
        "--accept-missing-marks",
        action="store_true",
        help="also mark chains whose mark disappeared, after it was explained",
    )
    return parser


async def _run(args: argparse.Namespace) -> int:
    try:
        service = get_secure_audit_service()
        if args.command == "verify":
            return await _verify(
                service,
                checkpoint=args.checkpoint,
                write_checkpoint=args.write_checkpoint,
            )
        return await _mark(service, accept_missing=args.accept_missing_marks)
    finally:
        await engine.dispose()


def main(argv: list[str] | None = None) -> int:
    args = _build_arg_parser().parse_args(argv)
    # The report is the only thing on stdout; log records go to stderr.
    with redirect_stdout(sys.stderr):
        configure_logging()
    return asyncio.run(_run(args))


if __name__ == "__main__":
    sys.exit(main())
