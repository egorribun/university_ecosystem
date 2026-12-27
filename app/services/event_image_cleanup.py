"""Reap abandoned event image uploads from the ``tmp/event_images`` prefix.

``POST /events/{id}/image`` stores the upload under ``tmp/event_images/`` and the
event keeps pointing at that key once it is saved, so the prefix holds both live
and abandoned images. No bucket lifecycle rule can tell them apart, which is why
this task deletes only objects that are old enough and whose name appears in no
text or JSON column of the database. In doubt an image is kept.

An absence proves nothing unless the query could see every event, so nothing is
deleted while row-level security filters the session (ADR-055) or while no event
at all is visible.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from typing import TYPE_CHECKING, Any

from sqlalchemy import (
    ARRAY,
    JSON,
    Enum,
    String,
    Text,
    any_,
    bindparam,
    cast,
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
    set_bypass_rls,
    set_current_tenant,
    tenant_id_ctx,
)
from app.models import Event
from app.utils.files import _get_storage_backend

if TYPE_CHECKING:
    from sqlalchemy import Column, Executable, MetaData, Table
    from sqlalchemy.sql.elements import ColumnElement

    from app.core.protocols import AsyncDatabaseSession as AsyncSession
    from app.services.storage import S3Storage, StaticFSStorage, StoredObject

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
        # Lists of numbers.
        "events.embedding",
        "news.embedding",
        # Encrypted: an address in it could not be read by anyone.
        "mfa_totp_enrollments.secret",
    }
)
# "event_<uuid>_<32 hex>.jpg": a column declared shorter cannot hold such a name.
_SHORTEST_NAME = len("event_") + 36 + len("_") + 32 + len(".jpg")
# One pattern, read the same way by Python and by PostgreSQL.
_NAME_PATTERN = (
    r"event_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"_[0-9a-f]{32}\.(?:jpg|png|webp)"
)
_EVENT_IMAGE_NAME = re.compile(_NAME_PATTERN, re.ASCII)
# The outline of such a name for LIKE ("/" escapes). It passes over the
# "event_id" that every stored event carries, so those rows are not read further.
_NAME_OUTLINE = "%event/_" + "_" * 36 + "/_" + "_" * 32 + ".%"
_MAX_OBJECTS_PER_RUN = 5000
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


def _mentions(column: Column[Any], fragment: str) -> ColumnElement[bool]:
    # The cast reads JSON as text and keeps a type from rewriting the pattern.
    return func.lower(cast(column, Text)).contains(fragment, autoescape=True)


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
    storage: S3Storage | StaticFSStorage,
    *,
    cutoff: datetime,
    limit: int,
) -> list[StoredObject]:
    """Event uploads not newer than ``cutoff`` whose name nothing mentions.

    The answer is only as complete as the session: check
    :func:`why_references_cannot_be_trusted` before deleting anything.
    """
    candidates = _expired_uploads(
        await storage.list_objects(EVENT_IMAGE_PREFIX, limit=limit), cutoff
    )
    if not candidates:
        return []
    return await _without_references(db, candidates)


async def is_referenced(db: AsyncSession, key: str) -> bool:
    """Ask the database, now, whether anything mentions this object."""
    name = key.removeprefix(EVENT_IMAGE_PREFIX)
    found = await db.scalar(
        union_all(
            *(
                select(literal(1))
                .select_from(table)
                .where(or_(*(_mentions(column, name) for column in columns)))
                for table, columns in _reference_tables(db.get_bind().dialect.name)
            )
        ).limit(1)
    )
    return found is not None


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
    """Drop the candidates whose name the database holds anywhere.

    One statement reads all columns, so it sees one state of the database. A
    query that fails raises, and then nothing is deleted.
    """
    names = [stored.key.removeprefix(EVENT_IMAGE_PREFIX) for stored in candidates]
    dialect = db.get_bind().dialect.name
    postgresql = dialect == "postgresql"
    selects = []
    for _table, columns in _reference_tables(dialect):
        for column in columns:
            text = func.lower(cast(column, Text))
            found: ColumnElement[Any] = text
            if postgresql:
                matches = func.regexp_matches(text, _NAME_PATTERN, "g")
                found = func.unnest(matches, type_=Text)
            selects.append(
                select(found.label("reference")).where(
                    text.like(_NAME_OUTLINE, escape="/")
                )
            )
    everything = union_all(*selects)
    query: Executable = everything
    if postgresql:
        # The database cuts the names out itself and answers with each listed one
        # at most once: what is loaded never outgrows the list of uploads.
        references = everything.subquery()
        listed = any_(bindparam("names", names, type_=ARRAY(Text)))
        query = (
            select(references.c.reference)
            .where(references.c.reference == listed)
            .distinct()
        )
    mentioned: set[str] = set()
    for value in (await db.execute(query)).scalars():
        mentioned.update(_EVENT_IMAGE_NAME.findall(value))
    return [
        stored
        for stored, name in zip(candidates, names, strict=True)
        if name not in mentioned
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

    storage = backend or _get_storage_backend()
    if now is None:
        now = datetime.now(UTC)
    elif now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    window = retention or timedelta(hours=settings.event_image_orphan_retention_hours)
    cutoff = now - window

    candidates = _expired_uploads(
        await storage.list_objects(EVENT_IMAGE_PREFIX, limit=_MAX_OBJECTS_PER_RUN),
        cutoff,
    )
    if not candidates:
        return 0

    reason = await why_references_cannot_be_trusted(db)
    # Read the references only after listing, so an image attached while the
    # listing ran is seen as referenced. A session that does not see everything
    # still proves that what it does see is used.
    unmentioned = await _without_references(db, candidates)
    if reason is not None:
        if unmentioned:
            _METRICS.errors_total.inc()
            logger.warning(
                "event_image_cleanup_refused",
                reason=reason,
                candidates=len(unmentioned),
                command=_RECLAIM_COMMAND,
            )
        return 0

    deleted = 0
    for stored in unmentioned:
        await storage.delete_file(stored.key)
        deleted += 1
    if deleted:
        logger.info("event_image_orphans_removed", count=deleted)
    return deleted
