"""Operator command that removes event image uploads no event refers to.

The daily cleanup runs under row-level security and therefore only reports. This
command is run by hand with a database login that sees every row, for example the
migration login. It reads that login from ``DATABASE_URL`` or
``DATABASE_URL_FILE``, never from an argument, and stops unless the connection
proves that row-level security does not filter it.

Without ``--delete`` nothing is changed. Such a dry run prints a code made from
the exact list it found. To delete, the number of objects has to be typed at a
terminal, or that code passed as ``--confirm``; a list that has changed since has
another code, and then nothing is deleted.

The audit log names every object a run was about to delete, deleted or failed
to delete. A run that cannot reach the object store stops at once.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import sys
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, cast

from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.config import settings
from app.core.logging import configure_logging, get_logger
from app.services.audit_service import get_secure_audit_service
from app.services.event_image_cleanup import (
    find_unreferenced_event_images,
    is_referenced,
    why_references_cannot_be_trusted,
)
from app.utils.files import _get_storage_backend

if TYPE_CHECKING:
    from app.services.storage import S3Storage, StaticFSStorage, StoredObject

logger = get_logger(__name__)

# Far above any real prefix: the whole of it is examined, not one batch.
_LIST_LIMIT = 10_000_000
# One object may refuse to go; several in a row mean the store is not deleting.
_FAILURES_IN_A_ROW = 3
_REFUSALS = {
    "row_security_active": (
        "row-level security filters this database login, so it cannot see every "
        "event. Use the migration (schema owner) login."
    ),
    "unsupported_dialect": "this database type cannot prove what it can see.",
    "no_visible_events": (
        "not a single event is visible. Check that this is the right database and "
        "that its restore is complete."
    ),
}


@dataclass(frozen=True, slots=True)
class ReclaimResult:
    deleted: int
    kept_now_referenced: int
    failed: int
    not_attempted: int
    # Why the run ended before the last object, if it did.
    stopped_by: str | None


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="List, and on request delete, unreferenced event images."
    )
    parser.add_argument(
        "--delete", action="store_true", help="delete (default: only report)"
    )
    parser.add_argument(
        "--confirm",
        metavar="CODE",
        help="the code a dry run printed for its list (required without a terminal)",
    )
    parser.add_argument(
        "--list", action="store_true", help="print the key of every such object"
    )
    parser.add_argument(
        "--grace-hours",
        type=int,
        default=settings.event_image_orphan_retention_hours,
        help="leave uploads younger than this alone (at least 1, default: %(default)s)",
    )
    return parser


def _report(orphans: list[StoredObject], *, grace_hours: int, listing: bool) -> None:
    size = sum(stored.size for stored in orphans)
    print(
        f"Unreferenced event images older than {grace_hours} h: {len(orphans)} "
        f"object(s), {size} bytes."
    )
    if not orphans:
        return
    oldest = min(stored.last_modified for stored in orphans)
    print(f"Oldest upload: {oldest.isoformat(timespec='seconds')}")
    if listing:
        for stored in sorted(orphans, key=lambda item: item.last_modified):
            print(f"  {stored.key}  {stored.size} bytes")


def _list_code(orphans: list[StoredObject]) -> str:
    """A short code for exactly this set of objects."""
    keys = "\n".join(sorted(stored.key for stored in orphans))
    return hashlib.sha256(keys.encode()).hexdigest()[:12]


def _confirmed(orphans: list[StoredObject], code: str | None) -> bool:
    if code is not None:
        if code == _list_code(orphans):
            return True
        refusal = "This is not the list that code was made for."
    elif not sys.stdin.isatty():
        refusal = (
            "No terminal: run without --delete first and pass the code it prints "
            "as --confirm."
        )
    else:
        expected = len(orphans)
        if input(f"Type {expected} to delete these objects: ").strip() == str(expected):
            return True
        refusal = f"Confirmation does not match the {expected} object(s) found."
    print(f"{refusal} Nothing was deleted.", file=sys.stderr)
    return False


async def _record(db: AsyncSession, action: str, context: dict[str, object]) -> None:
    await get_secure_audit_service().create_log(
        db,
        resource_type="event_image_storage",
        action=action,
        context=context,
    )
    await db.commit()


async def delete_orphans(
    db: AsyncSession,
    storage: S3Storage | StaticFSStorage,
    orphans: list[StoredObject],
) -> ReclaimResult:
    """Delete one by one, asking the database again before each deletion."""
    # The keys are recorded first: a run that is killed leaves them behind.
    await _record(
        db,
        "reclaim_started",
        {
            "objects": len(orphans),
            "bytes": sum(item.size for item in orphans),
            "keys": [item.key for item in orphans],
        },
    )
    deleted: list[str] = []
    failed: list[str] = []
    kept = failures_in_a_row = 0
    stopped_by: str | None = None
    try:
        for stored in orphans:
            referenced = await is_referenced(db, stored.key)
            await db.commit()
            if referenced:
                kept += 1
                continue
            try:
                await storage.delete_file(stored.key)
                # The store may swallow a failed deletion, so look again.
                remains = await storage.exists(stored.key)
            except Exception as error:  # RZ-22-01-JUSTIFIED: stop, keep the record
                failed.append(stored.key)
                stopped_by = type(error).__name__
                break
            if remains:
                failed.append(stored.key)
                failures_in_a_row += 1
                if failures_in_a_row == _FAILURES_IN_A_ROW:
                    stopped_by = "repeated_failure"
                    break
            else:
                failures_in_a_row = 0
                deleted.append(stored.key)
                logger.info("event_image_reclaimed", key=stored.key, size=stored.size)
    finally:
        result = ReclaimResult(
            deleted=len(deleted),
            kept_now_referenced=kept,
            failed=len(failed),
            not_attempted=len(orphans) - len(deleted) - len(failed) - kept,
            stopped_by=stopped_by,
        )
        counts = {
            "deleted": result.deleted,
            "kept_now_referenced": result.kept_now_referenced,
            "failed": result.failed,
            "not_attempted": result.not_attempted,
        }
        # Logged first: the database may be what failed.
        logger.info("event_image_reclaim_finished", stopped_by=stopped_by, **counts)
        await db.rollback()
        await _record(
            db,
            "reclaim_finished",
            {**counts, "deleted_keys": deleted, "failed_keys": failed},
        )
    return result


async def run(
    args: argparse.Namespace,
    db: AsyncSession,
    storage: S3Storage | StaticFSStorage,
    *,
    now: datetime,
) -> int:
    reason = await why_references_cannot_be_trusted(db)
    if reason is not None:
        print(f"Refused: {_REFUSALS[reason]} Nothing was changed.", file=sys.stderr)
        return 2
    orphans = await find_unreferenced_event_images(
        db,
        storage,
        cutoff=now - timedelta(hours=args.grace_hours),
        limit=_LIST_LIMIT,
    )
    await db.commit()
    _report(orphans, grace_hours=args.grace_hours, listing=args.list)
    if not args.delete:
        if orphans:
            print(
                "To delete exactly these objects without a terminal, run again with: "
                f"--grace-hours {args.grace_hours} --delete --confirm "
                f"{_list_code(orphans)}"
            )
        print("Dry run: nothing was deleted.")
        return 0
    if not orphans:
        return 0
    if not _confirmed(orphans, args.confirm):
        return 1
    result = await delete_orphans(db, storage, orphans)
    print(
        f"Deleted {result.deleted} object(s); kept {result.kept_now_referenced} "
        f"referenced since the report; {result.failed} could not be deleted."
    )
    if result.stopped_by is not None:
        print(
            f"Stopped early ({result.stopped_by}): {result.not_attempted} object(s) "
            "were not attempted.",
            file=sys.stderr,
        )
    return 1 if result.failed else 0


async def _run_cli(args: argparse.Namespace) -> int:
    try:
        engine = create_async_engine(
            settings.database_url, poolclass=NullPool, hide_parameters=True
        )
        try:
            async with engine.connect() as connection:
                async with AsyncSession(bind=connection) as db:
                    storage = cast(
                        "S3Storage | StaticFSStorage", _get_storage_backend()
                    )
                    return await run(args, db, storage, now=datetime.now(UTC))
        finally:
            await engine.dispose()
    except Exception as error:  # RZ-22-01-JUSTIFIED: fail closed, name the kind only
        # Driver and storage messages can carry connection details.
        logger.error("event_image_reclaim_failed", error_type=type(error).__name__)
        print(
            f"Stopped by {type(error).__name__}; no further object was deleted.",
            file=sys.stderr,
        )
        return 1


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.grace_hours < 1:
        parser.error("--grace-hours must be at least 1")
    configure_logging()
    return asyncio.run(_run_cli(args))


if __name__ == "__main__":
    raise SystemExit(main())
