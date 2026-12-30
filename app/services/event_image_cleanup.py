"""Reap abandoned event image uploads from the ``tmp/event_images`` prefix.

``POST /events/{id}/image`` stores the upload under ``tmp/event_images/`` and the
event keeps pointing at that key once it is saved, so the prefix holds both live
and abandoned images. No bucket lifecycle rule can tell them apart, which is why
this task deletes only objects that are old enough and whose random part appears
in no text or JSON column of the database. In doubt an image is kept.

An absence proves nothing unless the query could see every event, so nothing is
deleted while row-level security filters the session (ADR-055) or while no event
at all is visible. The one exception is a draft that was never published: see
:func:`cleanup_abandoned_event_drafts`.
"""

from __future__ import annotations

import asyncio
import re
import uuid
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from itertools import batched
from pathlib import PurePosixPath
from time import monotonic
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote, urlsplit

import anyio
from sqlalchemy import (
    JSON,
    Enum,
    String,
    Text,
    cast,
    delete,
    func,
    literal,
    or_,
    select,
    union_all,
)
from sqlalchemy.types import TypeDecorator

from app.core.config import settings
from app.core.database import async_session
from app.core.db.retained_table_metadata import build_migration_metadata
from app.core.logging import get_logger
from app.core.observability import get_periodic_task_metrics
from app.core.tenant import (
    bypass_rls_ctx,
    get_bypass_rls,
    get_current_tenant,
    maintenance_tenant_scope,
    set_bypass_rls,
    set_current_tenant,
    tenant_id_ctx,
)
from app.models import Event, EventAttendance, EventFile
from app.utils.files import _get_storage_backend

if TYPE_CHECKING:
    from sqlalchemy import Column, MetaData, Table
    from sqlalchemy.sql.elements import ColumnElement

    from app.core.protocols import AsyncDatabaseSession as AsyncSession
    from app.services.storage import (
        QuarantineStorageBackend,
        S3Storage,
        StaticFSStorage,
        StoredObject,
    )

logger = get_logger(__name__)

EVENT_IMAGE_PREFIX = "tmp/event_images/"
# Keys written by ``save_upload`` for an event: ``event_<uuid>_<32 hex>.<ext>``.
# Anything else under the prefix is left alone.
_RECLAIM_COMMAND = "python -m app.management.reclaim_event_images"
# Text and JSON columns that are not searched, with the reason. Every other one
# is, so that a column added later is covered without anyone remembering to.
_NOT_SEARCHED = frozenset(
    {
        # The audit log of the reclaim command names every object it deleted or
        # could not delete: searching it would keep a failed one for ever.
        "data_access_logs.context",
        # Derived from titles and descriptions, which are searched themselves.
        "events.search_vector",
        # Derived from the title and the text, which are searched themselves.
        "news.search_vector",
        # Encrypted: an address in it could not be read by anyone.
        "mfa_totp_enrollments.secret",
    }
)
# "event_<uuid>_<32 hex>.jpg": a column declared shorter cannot hold such a name.
_SHORTEST_NAME = len("event_") + 36 + len("_") + 32 + len(".jpg")
_EVENT_IMAGE_NAME = re.compile(
    r"event_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"_[0-9a-f]{32}\.(?:jpg|png|webp)",
    re.ASCII,
)
# A stored address may write the punctuation of a name as "\_", "%5F", "%20" or
# "&#95;" and still show the picture. The 32 random characters before the
# extension are never rewritten and tell one upload from every other, so only
# they are looked for. One pattern, read the same way by Python and by PostgreSQL:
# a match starts with those 32 characters.
_REFERENCE_PATTERN = r"""[0-9a-f]{32}(?![0-9a-f])[^\s"'<>/]{0,12}?(?:jpg|png|webp)"""
_REFERENCE = re.compile(_REFERENCE_PATTERN, re.ASCII)
_MAX_OBJECTS_PER_RUN = 5000
# How many values of the search the worker holds at a time.
_LOAD_BATCH = 1000
# Uploads searched for once more, together, right before they are deleted.
_DELETE_BATCH = 200
# The task that runs the job is cancelled after 30 seconds: no batch is started
# later than this, and what is left waits for the next run.
_NEW_BATCHES_WITHIN_S = 15.0
_ABANDONED_DRAFT_RETENTION = timedelta(hours=24)
_MAX_DRAFTS_PER_RUN = 500
_DRAFT_NEW_BATCHES_WITHIN_S = 5.0
_EVENT_IMAGE_OWNER_RE = re.compile(
    r"event_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"
    r"_[0-9a-f]{32}\.(?:jpg|png|webp)",
    re.ASCII,
)
_METRICS = get_periodic_task_metrics("event_image_cleanup")


def _can_hold_an_address(column: Column[Any]) -> bool:
    kind: Any = column.type
    if isinstance(kind, TypeDecorator):
        kind = kind.impl_instance
    if isinstance(kind, Enum) or not isinstance(kind, String | JSON):
        return False
    length = getattr(kind, "length", None)
    if length is not None and length < _SHORTEST_NAME:
        return False
    return f"{column.table.name}.{column.name}" not in _NOT_SEARCHED


def reference_tables(
    metadata: MetaData,
) -> tuple[tuple[Table, tuple[Column[Any], ...]], ...]:
    """Each table of ``metadata`` with its columns that could name an image."""
    found = []
    for name in sorted(metadata.tables):
        table = metadata.tables[name]
        columns = tuple(filter(_can_hold_an_address, table.columns))
        if columns:
            found.append((table, columns))
    return tuple(found)


@lru_cache
def _reference_tables(
    dialect: str,
) -> tuple[tuple[Table, tuple[Column[Any], ...]], ...]:
    metadata = Event.metadata
    if dialect == "postgresql":
        # Tables the database keeps although no model maps them any more.
        metadata = build_migration_metadata(metadata, dialect_name=dialect)
    return reference_tables(metadata)


def _row_text(columns: tuple[Column[Any], ...]) -> ColumnElement[str]:
    """The searched columns of a row as one lower-case text, read once."""
    # The cast reads JSON as text and keeps a type from rewriting a pattern.
    first, *rest = (func.coalesce(cast(column, Text), "") for column in columns)
    joined: ColumnElement[Any] = first
    for part in rest:
        joined = joined.concat(" ").concat(part)
    return func.lower(joined)


def _random_part(name: str) -> str:
    """The 32 characters that tell the upload ``name`` from every other."""
    return name.rsplit("_", 1)[-1].split(".", 1)[0]


async def why_rows_may_be_hidden(db: AsyncSession) -> str | None:
    """Name why this session may not see every row that could name an image."""
    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        filtered = await db.scalar(
            select(
                or_(
                    *(
                        func.pg_catalog.row_security_active(table.name)
                        for table, _columns in _reference_tables(dialect)
                    )
                )
            )
        )
        if filtered is not False:
            return "row_security_active"
    elif dialect != "sqlite":
        return "unsupported_dialect"
    return None


async def why_references_cannot_be_trusted(db: AsyncSession) -> str | None:
    """Name why a missing reference may only be a hidden one, if it may."""
    reason = await why_rows_may_be_hidden(db)
    if reason is not None:
        return reason
    # Stored images beside an empty event table point at the wrong database or
    # an unfinished restore rather than at thousands of abandoned uploads.
    if await db.scalar(select(Event.id).limit(1)) is None:
        return "no_visible_events"
    return None


async def find_unreferenced_event_images(
    db: AsyncSession,
    storage: S3Storage | StaticFSStorage | QuarantineStorageBackend,
    *,
    cutoff: datetime,
    limit: int,
    deadline: float | None = None,
) -> list[StoredObject]:
    """Event uploads not newer than ``cutoff`` whose name nothing mentions.

    The answer is only as complete as the session: check
    :func:`why_references_cannot_be_trusted` before deleting anything.
    """
    if limit <= 0:
        return []
    page_size = _MAX_OBJECTS_PER_RUN
    candidates: list[StoredObject] = []
    start_after: str | None = None
    while True:
        if deadline is not None:
            remaining = deadline - monotonic()
            if remaining <= 0:
                break
            try:
                async with asyncio.timeout(remaining):
                    page = await storage.list_objects(
                        EVENT_IMAGE_PREFIX,
                        limit=page_size,
                        start_after=start_after,
                    )
            except TimeoutError:
                break
        else:
            page = await storage.list_objects(
                EVENT_IMAGE_PREFIX,
                limit=page_size,
                start_after=start_after,
            )
        candidates.extend(_expired_uploads(page, cutoff))
        if len(page) < page_size or (
            start_after is not None and page[-1].key <= start_after
        ):
            break
        start_after = page[-1].key
    if not candidates:
        return []
    return (await _without_references(db, candidates))[:limit]


async def _referenced_needles(db: AsyncSession, needles: set[str]) -> set[str]:
    """Return lower-case ``needles`` found in any searchable column of any table."""
    wanted = sorted({needle.lower() for needle in needles if needle})
    if not wanted:
        return set()
    dialect = db.get_bind().dialect.name
    tables = _reference_tables(dialect)
    batch_size = max(1, min(100, 10_000 // max(1, len(tables))))
    found: set[str] = set()
    for offset in range(0, len(wanted), batch_size):
        batch = wanted[offset : offset + batch_size]
        selects = []
        for table, columns in tables:
            text = _row_text(columns)
            selects.append(
                select(text.label("reference"))
                .select_from(table)
                .where(
                    or_(*(text.contains(needle, autoescape=True) for needle in batch))
                )
            )
        query = union_all(*selects)
        batch_found: set[str] = set()
        values = await db.stream_scalars(query.execution_options(yield_per=_LOAD_BATCH))
        try:
            async for value in values:
                row_value = value or ""
                for needle in batch:
                    if needle not in batch_found and needle in row_value:
                        batch_found.add(needle)
                if len(batch_found) == len(batch):
                    break
        finally:
            with anyio.CancelScope(shield=True):
                await values.close()
        found.update(batch_found)
    return found


async def _any_table_contains(db: AsyncSession, needle: str) -> bool:
    """Return True if any searchable column in any table contains ``needle``."""
    lowered = needle.lower()
    found = await db.scalar(
        union_all(
            *(
                select(literal(1))
                .select_from(table)
                .where(_row_text(columns).contains(lowered, autoescape=True))
                for table, columns in _reference_tables(db.get_bind().dialect.name)
            )
        ).limit(1)
    )
    return found is not None


async def is_referenced(db: AsyncSession, key: str) -> bool:
    """Ask the database, now, whether anything mentions this object."""
    return await _any_table_contains(db, _random_part(key))


_ATTACHMENT_TOKEN = re.compile(r"_([0-9a-f]{32})(?:\.[a-z0-9]+)?$", re.ASCII)


def _file_url_reference_needle(file_url: str, storage: object) -> str:
    """Extract the unquoted random token (or basename) to search references to ``file_url``."""
    key: object = None
    extract_relative = getattr(storage, "_extract_relative_path", None)
    extract_key = getattr(storage, "_extract_key", None)
    if callable(extract_relative):
        key = extract_relative(file_url)
    elif callable(extract_key):
        key = extract_key(file_url)
    if key:
        raw_name = PurePosixPath(str(key).replace("\\", "/")).name
    else:
        raw_name = PurePosixPath(urlsplit(file_url).path).name or file_url.strip()
    basename = unquote(raw_name).lower()
    token_match = _ATTACHMENT_TOKEN.search(basename)
    if token_match is not None:
        return token_match.group(1)
    return basename


def _expired_uploads(
    listed: list[StoredObject], cutoff: datetime
) -> list[StoredObject]:
    return [
        stored
        for stored in listed
        if stored.last_modified <= cutoff
        and _EVENT_IMAGE_NAME.fullmatch(stored.key.removeprefix(EVENT_IMAGE_PREFIX))
    ]


async def _without_references(
    db: AsyncSession, candidates: list[StoredObject]
) -> list[StoredObject]:
    """Drop the candidates whose random part the database holds anywhere.

    One statement reads each table once, so it sees one state of the database. A
    query that fails raises, and then nothing is deleted.
    """
    wanted = [_random_part(stored.key) for stored in candidates]
    listed = set(wanted)
    dialect = db.get_bind().dialect.name
    selects = []
    for _table, columns in _reference_tables(dialect):
        text = _row_text(columns)
        found: ColumnElement[Any] = text
        if dialect == "postgresql":
            matches = func.regexp_matches(text, _REFERENCE_PATTERN, "g")
            found = func.unnest(matches, type_=Text)
        # Every address of an upload says "event" somewhere.
        selects.append(select(found.label("reference")).where(text.contains("event")))
    references = union_all(*selects).subquery()
    # Each value once, however many rows repeat it, and read in batches of which
    # only the listed uploads are kept. Their names stay out of the statement:
    # each branch would get a copy, and a parallel plan would then outgrow the
    # database's shared memory.
    query = select(references.c.reference).distinct()
    mentioned: set[str] = set()
    values = await db.stream_scalars(query.execution_options(yield_per=_LOAD_BATCH))
    try:
        async for value in values:
            mentioned.update(
                listed.intersection(match[:32] for match in _REFERENCE.findall(value))
            )
    finally:
        with anyio.CancelScope(shield=True):
            await values.close()
    return [
        stored
        for stored, part in zip(candidates, wanted, strict=True)
        if part not in mentioned
    ]


async def cleanup_orphan_event_images(
    *,
    db: AsyncSession | None = None,
    backend: S3Storage | StaticFSStorage | None = None,
    now: datetime | None = None,
    retention: timedelta | None = None,
) -> int:
    """Delete unreferenced event images older than the retention window.

    Returns the number of deleted objects. An object is kept whenever its file
    name appears anywhere in the database, and every object is kept when the
    session cannot prove that it sees all of it.
    """
    if db is None:
        # public.events uses FORCE ROW LEVEL SECURITY. This scope only selects
        # what the session reads; it never authorizes a deletion (see below).
        tenant_token = None
        bypass_token = None
        if not get_current_tenant() and not get_bypass_rls():
            if settings.mvp_tenant_id is not None:
                tenant_token = set_current_tenant(settings.mvp_tenant_id)
            else:
                bypass_token = set_bypass_rls(True)
        try:
            async with async_session() as session:
                return await cleanup_orphan_event_images(
                    db=session, backend=backend, now=now, retention=retention
                )
        finally:
            if tenant_token is not None:
                tenant_id_ctx.reset(tenant_token)
            if bypass_token is not None:
                bypass_rls_ctx.reset(bypass_token)

    started = monotonic()
    storage = backend or _get_storage_backend()
    if now is None:
        now = datetime.now(UTC)
    elif now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    window = retention or timedelta(hours=settings.event_image_orphan_retention_hours)
    cutoff = now - window

    unmentioned = await find_unreferenced_event_images(
        db,
        storage,
        cutoff=cutoff,
        limit=_MAX_OBJECTS_PER_RUN,
        deadline=started + _NEW_BATCHES_WITHIN_S,
    )
    if not unmentioned:
        return 0

    reason = await why_references_cannot_be_trusted(db)
    if reason is not None:
        _METRICS.errors_total.inc()
        logger.warning(
            "event_image_cleanup_refused",
            reason=reason,
            candidates=len(unmentioned),
            command=_RECLAIM_COMMAND,
        )
        return 0

    deleted = 0
    for number, batch in enumerate(batched(unmentioned, _DELETE_BATCH, strict=False)):
        if monotonic() - started > _NEW_BATCHES_WITHIN_S:
            logger.warning(
                "event_image_cleanup_out_of_time",
                remaining=len(unmentioned) - number * _DELETE_BATCH,
            )
            break
        # The search and the deletions before this batch took a while.
        still_unmentioned = await _without_references(db, list(batch))
        for stored in still_unmentioned:
            await storage.delete_file(stored.key)
        if still_unmentioned:
            deleted += len(still_unmentioned)
            logger.info("event_image_orphans_removed", count=len(still_unmentioned))
    return deleted


async def cleanup_abandoned_event_drafts(
    *,
    db: AsyncSession | None = None,
    backend: S3Storage | StaticFSStorage | None = None,
    now: datetime | None = None,
) -> int:
    """Remove drafts that were never published, 24 hours after they were made.

    A draft goes with its attachments and with the pictures whose name carries
    its own id. Unlike the search for unused uploads, this also runs while
    row-level security filters the session, which it does for every runtime
    login: drafts are found and deleted within the tenant of the job, and a file
    stays when a row that the job can see names it.
    """
    if db is None:
        with maintenance_tenant_scope():
            async with async_session() as session:
                return await cleanup_abandoned_event_drafts(
                    db=session, backend=backend, now=now
                )

    started = monotonic()
    if now is None:
        now = datetime.now(UTC)
    elif now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    else:
        now = now.astimezone(UTC)
    cutoff = now - _ABANDONED_DRAFT_RETENTION

    candidate_ids = list(
        (
            await db.scalars(
                select(Event.id)
                .where(
                    Event.is_active.is_(False),
                    Event.is_published.is_(False),
                    Event.created_at <= cutoff,
                    ~select(EventAttendance.id)
                    .where(EventAttendance.event_id == Event.id)
                    .exists(),
                )
                .order_by(Event.created_at, Event.id)
                .limit(_MAX_DRAFTS_PER_RUN)
            )
        ).all()
    )
    if not candidate_ids:
        return 0

    storage = backend or _get_storage_backend()
    # Close the read transaction before external storage listing.
    await db.rollback()
    target_draft_ids = set(candidate_ids)
    listed_by_event: dict[uuid.UUID, list[str]] = {}
    matched_images = 0
    start_after: str | None = None
    while matched_images < _MAX_OBJECTS_PER_RUN:
        remaining = _DRAFT_NEW_BATCHES_WITHIN_S - (monotonic() - started)
        if remaining <= 0:
            logger.warning(
                "abandoned_event_draft_listing_out_of_time",
                remaining=len(candidate_ids),
            )
            break
        try:
            async with asyncio.timeout(remaining):
                page = await storage.list_objects(
                    EVENT_IMAGE_PREFIX,
                    limit=_MAX_OBJECTS_PER_RUN,
                    start_after=start_after,
                )
        except TimeoutError:
            logger.warning(
                "abandoned_event_draft_listing_out_of_time",
                remaining=len(candidate_ids),
            )
            break
        for stored in page:
            if not stored.key.startswith(EVENT_IMAGE_PREFIX):
                continue
            match = _EVENT_IMAGE_OWNER_RE.fullmatch(
                stored.key.removeprefix(EVENT_IMAGE_PREFIX)
            )
            if match is None:
                continue
            owner_id = uuid.UUID(match.group(1))
            if owner_id not in target_draft_ids:
                continue
            listed_by_event.setdefault(owner_id, []).append(stored.key)
            matched_images += 1
            if matched_images >= _MAX_OBJECTS_PER_RUN:
                break
        if len(page) < _MAX_OBJECTS_PER_RUN or (
            start_after is not None and page[-1].key <= start_after
        ):
            break
        start_after = page[-1].key

    deleted = 0
    for index, draft_id in enumerate(candidate_ids):
        if monotonic() - started > _DRAFT_NEW_BATCHES_WITHIN_S:
            logger.warning(
                "abandoned_event_draft_cleanup_out_of_time",
                remaining=len(candidate_ids) - index,
            )
            break

        locked = await db.scalar(
            select(Event)
            .where(Event.id == draft_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if locked is None:
            await db.rollback()
            continue
        created_at = (
            locked.created_at.replace(tzinfo=UTC)
            if locked.created_at.tzinfo is None
            else locked.created_at.astimezone(UTC)
        )
        if (
            locked.is_active is not False
            or locked.is_published is not False
            or created_at > cutoff
        ):
            await db.rollback()
            continue

        has_attendance = await db.scalar(
            select(EventAttendance.id)
            .where(EventAttendance.event_id == draft_id)
            .limit(1)
        )
        if has_attendance is not None:
            await db.rollback()
            continue

        draft_keys = list(dict.fromkeys(listed_by_event.get(draft_id, ())))
        for match in _EVENT_IMAGE_OWNER_RE.finditer((locked.image_url or "").lower()):
            if uuid.UUID(match.group(1)) == draft_id:
                candidate_key = f"{EVENT_IMAGE_PREFIX}{match.group(0)}"
                if candidate_key not in draft_keys:
                    draft_keys.append(candidate_key)

        file_urls = list(
            dict.fromkeys(
                url
                for url in (
                    await db.execute(
                        delete(EventFile)
                        .where(EventFile.event_id == draft_id)
                        .returning(EventFile.file_url)
                    )
                )
                .scalars()
                .all()
                if url
            )
        )
        result = await db.execute(
            delete(Event)
            .where(
                Event.id == draft_id,
                Event.is_active.is_(False),
                Event.is_published.is_(False),
                Event.created_at <= cutoff,
            )
            .execution_options(synchronize_session=False)
        )
        if (getattr(result, "rowcount", 0) or 0) != 1:
            await db.rollback()
            continue

        await db.commit()
        if locked in db:
            db.expunge(locked)
        deleted += 1

        if draft_keys or file_urls:
            key_needles = {key: _random_part(key).lower() for key in draft_keys}
            url_needles = {
                file_url: _file_url_reference_needle(file_url, storage).lower()
                for file_url in file_urls
            }
            referenced = await _referenced_needles(
                db, set(key_needles.values()) | set(url_needles.values())
            )
            await db.rollback()
            for key in draft_keys:
                if key_needles[key] not in referenced:
                    try:
                        await storage.delete_file(key)
                    except (OSError, ValueError) as exc:  # RZ-22-01
                        logger.warning(
                            "abandoned_event_draft_image_delete_failed",
                            event_id=str(draft_id),
                            error_type=type(exc).__name__,
                        )

            for file_url in file_urls:
                needle = url_needles[file_url]
                if needle and needle not in referenced:
                    try:
                        await storage.delete_file(file_url)
                    except (OSError, ValueError) as exc:  # RZ-22-01
                        logger.warning(
                            "abandoned_event_draft_file_delete_failed",
                            event_id=str(draft_id),
                            error_type=type(exc).__name__,
                        )

    if deleted > 0:
        logger.info("abandoned_event_drafts_removed", count=deleted)
    return deleted
