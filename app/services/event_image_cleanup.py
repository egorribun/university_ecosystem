"""Reap abandoned event image uploads from the ``tmp/event_images`` prefix.

``POST /events/{id}/image`` stores the upload under ``tmp/event_images/`` and the
event keeps pointing at that key once it is saved, so the prefix holds both live
and abandoned images. No bucket lifecycle rule can tell them apart, which is why
this task deletes only objects that are old enough and are referenced by no
event.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from sqlalchemy import select

from app.core.config import settings
from app.core.database import async_session
from app.core.logging import get_logger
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
    from app.core.protocols import AsyncDatabaseSession as AsyncSession
    from app.services.storage import S3Storage, StaticFSStorage

logger = get_logger(__name__)

EVENT_IMAGE_PREFIX = "tmp/event_images/"
# Keys written by ``save_upload`` for an event: ``event_<uuid>_<32 hex>.<ext>``.
# Anything else under the prefix is left alone.
_EVENT_IMAGE_NAME = re.compile(
    r"event_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"_[0-9a-f]{32}\.(?:jpg|png|webp)",
    re.ASCII,
)
_MAX_OBJECTS_PER_RUN = 5000


async def cleanup_orphan_event_images(
    *,
    db: AsyncSession | None = None,
    backend: S3Storage | StaticFSStorage | None = None,
    now: datetime | None = None,
    retention: timedelta | None = None,
) -> int:
    """Delete unreferenced event images older than the retention window.

    Returns the number of deleted objects. An object is kept whenever its file
    name appears in any event's ``image_url``, so a live image is never removed.
    """
    if db is None:
        # public.events uses FORCE ROW LEVEL SECURITY: without the MVP tenant (or
        # an explicit bypass) every reference would be invisible and live images
        # would look unreferenced.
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

    candidates = [
        stored
        for stored in await storage.list_objects(
            EVENT_IMAGE_PREFIX, limit=_MAX_OBJECTS_PER_RUN
        )
        if stored.last_modified <= cutoff
        and _EVENT_IMAGE_NAME.fullmatch(stored.key.removeprefix(EVENT_IMAGE_PREFIX))
    ]
    if not candidates:
        return 0

    # Read the references only after listing, so an image attached while the
    # listing ran is seen as referenced.
    rows = await db.execute(select(Event.image_url).where(Event.image_url.is_not(None)))
    references = "\n".join(str(url).lower() for url in rows.scalars())

    deleted = 0
    for stored in candidates:
        name = stored.key.removeprefix(EVENT_IMAGE_PREFIX)
        if name in references:
            continue
        await storage.delete_file(stored.key)
        deleted += 1
    if deleted:
        logger.info("event_image_orphans_removed", count=deleted)
    return deleted
