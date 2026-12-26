"""Reap abandoned event image uploads from the ``tmp/event_images`` prefix.

``POST /events/{id}/image`` stores the upload under ``tmp/event_images/`` and the
event keeps pointing at that key once it is saved, so the prefix holds both live
and abandoned images. No bucket lifecycle rule can tell them apart, which is why
this task deletes only objects that are old enough and are referenced by no
event, news item or story.

An absence proves nothing unless the query could see every event, so nothing is
deleted while row-level security filters the session (ADR-055) or while no event
at all is visible.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

from sqlalchemy import func, or_, select, union_all

from app.core.config import settings
from app.core.database import async_session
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
from app.models import Event, EventFile, News, NewsMediaAsset, Story
from app.utils.files import _get_storage_backend

if TYPE_CHECKING:
    from sqlalchemy.orm import InstrumentedAttribute
    from sqlalchemy.sql.selectable import CompoundSelect

    from app.core.protocols import AsyncDatabaseSession as AsyncSession
    from app.services.storage import S3Storage, StaticFSStorage, StoredObject

logger = get_logger(__name__)

EVENT_IMAGE_PREFIX = "tmp/event_images/"
# Keys written by ``save_upload`` for an event: ``event_<uuid>_<32 hex>.<ext>``.
# Anything else under the prefix is left alone.
_RECLAIM_COMMAND = "python -m app.management.reclaim_event_images"
# Every place that can hold the address of an upload: address columns and the
# rich text of news, events and stories.
_REFERENCE_COLUMNS: tuple[InstrumentedAttribute[Any], ...] = (
    Event.image_url,
    Event.description,
    Event.description_en,
    Event.about,
    Event.about_en,
    EventFile.file_url,
    News.image_url,
    News.content,
    News.content_en,
    NewsMediaAsset.storage_url,
    Story.cover_url,
    Story.cta_url,
    Story.short_text,
    Story.short_text_en,
)
_EVENT_IMAGE_NAME = re.compile(
    r"event_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"_[0-9a-f]{32}\.(?:jpg|png|webp)",
    re.ASCII,
)
_MAX_OBJECTS_PER_RUN = 5000
_METRICS = get_periodic_task_metrics("event_image_cleanup")


async def why_references_cannot_be_trusted(db: AsyncSession) -> str | None:
    """Name why a missing reference may only be a hidden one, if it may."""
    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        tables = {column.class_.__tablename__ for column in _REFERENCE_COLUMNS}
        filtered = await db.scalar(
            select(
                or_(*(func.pg_catalog.row_security_active(t) for t in sorted(tables)))
            )
        )
        if filtered is not False:
            return "row_security_active"
    elif dialect != "sqlite":
        return "unsupported_dialect"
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


async def is_referenced(db: AsyncSession, stored: StoredObject) -> bool:
    """Ask the database, now, whether anything mentions this object."""
    name = stored.key.removeprefix(EVENT_IMAGE_PREFIX)
    found = await db.scalar(_references_to(name).limit(1))
    return found is not None


def _references_to(fragment: str) -> CompoundSelect[Any]:
    """Every stored text, anywhere in ``_REFERENCE_COLUMNS``, with ``fragment``."""
    return union_all(
        *(
            select(column.label("reference")).where(
                func.lower(column).contains(fragment, autoescape=True)
            )
            for column in _REFERENCE_COLUMNS
        )
    )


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
    rows = await db.execute(_references_to("event_"))
    references = "\n".join(str(url).lower() for url in rows.scalars())
    return [
        stored
        for stored in candidates
        if stored.key.removeprefix(EVENT_IMAGE_PREFIX) not in references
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
    name appears in any event's ``image_url``, and every object is kept when the
    session cannot prove that it sees all events.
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
    if reason is not None:
        _METRICS.errors_total.inc()
        logger.warning(
            "event_image_cleanup_refused",
            reason=reason,
            candidates=len(candidates),
            command=_RECLAIM_COMMAND,
        )
        return 0

    # Read the references only after listing, so an image attached while the
    # listing ran is seen as referenced.
    deleted = 0
    for stored in await _without_references(db, candidates):
        await storage.delete_file(stored.key)
        deleted += 1
    if deleted:
        logger.info("event_image_orphans_removed", count=deleted)
    return deleted
