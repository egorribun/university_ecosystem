"""Operator command that removes event image uploads no event refers to.

The daily cleanup runs under row-level security and therefore only reports. This
command is run by hand with a database login that sees every row, for example the
migration login. It reads that login from ``DATABASE_URL`` or
``DATABASE_URL_FILE``, never from an argument, and stops unless the connection
proves that row-level security does not filter it.

Without ``--delete`` nothing is changed. With it, the number shown by such a dry
run has to be typed, or passed as ``--confirm`` when there is no terminal.
"""

from __future__ import annotations

import argparse
import asyncio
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
    EVENT_IMAGE_PREFIX,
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


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="List, and on request delete, unreferenced event images."
    )
    parser.add_argument(
        "--delete", action="store_true", help="delete (default: only report)"
    )
    parser.add_argument(
        "--confirm",
        type=int,
        help="the number of objects a dry run showed (required without a terminal)",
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


def _confirmed(expected: int, given: int | None) -> bool:
    if given is None:
        if not sys.stdin.isatty():
            print(
                f"No terminal: pass --confirm {expected} to delete these objects.",
                file=sys.stderr,
            )
            return False
        answer = input(f"Type {expected} to delete these objects: ").strip()
        given = int(answer) if answer.isdecimal() else None
    if given != expected:
        print(
            f"Confirmation does not match the {expected} object(s) found. "
            "Nothing was deleted.",
            file=sys.stderr,
        )
        return False
    return True


async def _record(db: AsyncSession, action: str, context: dict[str, int]) -> None:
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
    await _record(
        db,
        "reclaim_started",
        {"objects": len(orphans), "bytes": sum(item.size for item in orphans)},
    )
    attempted: list[str] = []
    kept = 0
    try:
        for stored in orphans:
            referenced = await is_referenced(db, stored)
            await db.commit()
            if referenced:
                kept += 1
                continue
            attempted.append(stored.key)
            await storage.delete_file(stored.key)
            logger.info("event_image_reclaimed", key=stored.key, size=stored.size)
    finally:
        # The object store may swallow a failed deletion, so look again.
        remaining = {
            item.key
            for item in await storage.list_objects(
                EVENT_IMAGE_PREFIX, limit=_LIST_LIMIT
            )
        }
        failed = sum(key in remaining for key in attempted)
        result = ReclaimResult(len(attempted) - failed, kept, failed)
        await db.rollback()
        await _record(
            db,
            "reclaim_finished",
            {
                "deleted": result.deleted,
                "kept_now_referenced": result.kept_now_referenced,
                "failed": result.failed,
            },
        )
        logger.info(
            "event_image_reclaim_finished",
            deleted=result.deleted,
            kept_now_referenced=result.kept_now_referenced,
            failed=result.failed,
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
        print("Dry run: nothing was deleted.")
        return 0
    if not orphans:
        return 0
    if not _confirmed(len(orphans), args.confirm):
        return 1
    result = await delete_orphans(db, storage, orphans)
    print(
        f"Deleted {result.deleted} object(s); kept {result.kept_now_referenced} "
        f"referenced since the report; {result.failed} could not be deleted."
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
