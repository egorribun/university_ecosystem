"""Keeps the Elasticsearch ``news`` and ``events`` indices in step with the DB.

Nothing reads these indices any more: ``GET /api/v1/search`` searches news and
events in PostgreSQL. The indexer goes with Elasticsearch. Until then documents
are written from the domain-event handlers (created / updated) and removed from
the delete paths, and ``reindex_all`` rebuilds both indices (the ``search
reindex`` CLI command). An empty ``ELASTICSEARCH_URL`` turns the writes off.

Elasticsearch being unavailable must never fail the write that triggered the
event, so transport errors are logged and the operation is skipped.
"""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from typing import Any

import elasticsearch
from sqlalchemy import select
from sqlalchemy.sql.elements import ColumnElement

import app.models as models
from app.core.config import settings
from app.core.database import async_session
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.tenant import (
    get_bypass_rls,
    get_current_tenant,
    require_mvp_tenant,
    tenant_id_ctx,
)
from app.services.search import (
    EVENTS_MAPPINGS,
    NEWS_MAPPINGS,
    SearchService,
)

logger = get_logger(__name__)

NEWS_INDEX = "news"
EVENTS_INDEX = "events"

# Indices this process has already created or found. A live write to a missing
# index would let Elasticsearch create it with dynamic mappings, without the
# Russian analyzers or the suggest field that only ``reindex_all`` applied.
_ENSURED_INDICES: set[str] = set()

# Everything that can go wrong talking to Elasticsearch without it being a bug.
_SEARCH_UNAVAILABLE = (
    OSError,
    ConnectionError,
    TimeoutError,
    elasticsearch.TransportError,
    elasticsearch.ApiError,
)


def build_search_service() -> SearchService:
    """Construct a client from the application settings."""
    user = settings.elasticsearch_user
    password = settings.elasticsearch_password
    return SearchService(
        hosts=settings.elasticsearch_url,
        http_auth=(user, password) if password else None,
    )


def _iso(value: Any) -> str | None:
    return value.isoformat() if value is not None else None


def news_document(news: models.News) -> dict[str, Any]:
    return {
        "id": str(news.id),
        "title": news.title,
        "title_en": news.title_en,
        "content": news.content,
        "content_en": news.content_en,
        "created_at": _iso(news.created_at),
    }


def event_document(event: models.Event) -> dict[str, Any]:
    return {
        "id": str(event.id),
        "title": event.title,
        "title_en": event.title_en,
        "description": event.description,
        "description_en": event.description_en,
        "location": event.location,
        "category": event.event_type,
        "start_time": _iso(event.starts_at),
        "end_time": _iso(event.ends_at),
    }


async def _guarded[T](
    operation: Callable[[SearchService], Awaitable[T]],
) -> T | None:
    # No server is configured: the client refuses an empty address.
    if not settings.elasticsearch_url.strip():
        return None
    service = build_search_service()
    try:
        return await operation(service)
    except _SEARCH_UNAVAILABLE as exc:
        logger.warning(
            "search_index_unavailable",
            error_type=type(exc).__name__,
            http_status=exc.status_code
            if isinstance(exc, elasticsearch.ApiError)
            else None,
        )
        return None
    finally:
        await service.close()


async def _index_document(
    service: SearchService,
    index: str,
    mappings: dict[str, Any],
    document: dict[str, Any],
) -> None:
    if index not in _ENSURED_INDICES:
        await service.ensure_index(index, mappings)
        _ENSURED_INDICES.add(index)
    await service.index_document(index, document["id"], document)


async def index_news(news_id: uuid.UUID | str | None) -> None:
    if news_id is None:
        return
    async with async_session() as db:
        news = await db.get(
            models.News, uuid.UUID(news_id) if isinstance(news_id, str) else news_id
        )
    if news is None:
        return
    document = news_document(news)
    await _guarded(
        lambda service: _index_document(service, NEWS_INDEX, NEWS_MAPPINGS, document)
    )


async def index_event(event_id: uuid.UUID | str | None) -> None:
    """Index an active event; deactivated or missing events leave the index."""
    if event_id is None:
        return
    async with async_session() as db:
        event = await db.get(
            models.Event, uuid.UUID(event_id) if isinstance(event_id, str) else event_id
        )
    if event is None or not event.is_active:
        await remove_document(EVENTS_INDEX, event_id)
        return
    document = event_document(event)
    await _guarded(
        lambda service: _index_document(
            service, EVENTS_INDEX, EVENTS_MAPPINGS, document
        )
    )


async def remove_document(index: str, document_id: uuid.UUID | int | str) -> None:
    await _guarded(lambda service: service.delete_document(index, str(document_id)))


async def reindex_all(*, batch_size: int = 200) -> dict[str, int]:
    """Build replacements and atomically publish them only after complete success.

    Run during a maintenance window with content writes and outbox delivery paused:
    this recovery operation does not replay changes made while the scan is running.
    The configured active MVP tenant is required before any index is changed.
    """
    if batch_size < 1:
        raise ValueError("batch_size must be positive")
    tenant_id = settings.mvp_tenant_id
    if tenant_id is None:
        raise ValueError("MVP_TENANT_ID is required to rebuild search indices")
    if get_bypass_rls() or get_current_tenant() not in ("", str(tenant_id)):
        raise ValueError("Search rebuild requires the configured tenant scope")

    token = tenant_id_ctx.set(str(tenant_id))
    try:
        async with async_session() as db:
            # A missing/inactive tenant must not look like a successful empty
            # scan: publishing that scan would replace the live search indices.
            await require_mvp_tenant(db)
            return await _reindex_scoped(db, batch_size=batch_size)
    finally:
        tenant_id_ctx.reset(token)


async def _reindex_scoped(
    db: AsyncDatabaseSession, *, batch_size: int
) -> dict[str, int]:
    """Build replacements in the caller's already validated tenant session."""
    counts = {NEWS_INDEX: 0, EVENTS_INDEX: 0}
    service = build_search_service()
    replacements = {name: f"{name}-rebuild-{uuid.uuid4().hex}" for name in counts}
    publication_started = False
    try:
        await service.ensure_index(replacements[NEWS_INDEX], NEWS_MAPPINGS)
        await service.ensure_index(replacements[EVENTS_INDEX], EVENTS_MAPPINGS)
        counts[NEWS_INDEX] = await _reindex_model(
            db,
            service,
            replacements[NEWS_INDEX],
            models.News,
            news_document,
            batch_size=batch_size,
        )
        counts[EVENTS_INDEX] = await _reindex_model(
            db,
            service,
            replacements[EVENTS_INDEX],
            models.Event,
            event_document,
            batch_size=batch_size,
            condition=models.Event.is_active.is_(True),
        )
        publication_started = True
        await service.publish_rebuilt_indices(replacements)
    finally:
        # A transport timeout during the alias switch has an uncertain outcome.
        # Retain replacements then: deleting them could destroy the live indices.
        if not publication_started:
            for replacement in replacements.values():
                try:
                    await service.delete_index(replacement)
                except _SEARCH_UNAVAILABLE:
                    logger.warning(
                        "Unable to clean failed search rebuild %s", replacement
                    )
        await service.close()
    return counts


async def _reindex_model[T: (models.News, models.Event)](
    db: AsyncDatabaseSession,
    service: SearchService,
    index: str,
    model: type[T],
    builder: Callable[[T], dict[str, Any]],
    *,
    batch_size: int,
    condition: ColumnElement[bool] | None = None,
) -> int:
    """Keep each model paired with its serializer while paging its rows."""
    statement = select(model).order_by(model.id)
    if condition is not None:
        statement = statement.where(condition)
    last_id = None
    count = 0
    while True:
        page = statement.limit(batch_size)
        if last_id is not None:
            page = page.where(model.id > last_id)
        rows = (await db.execute(page)).scalars().all()
        if not rows:
            break
        ok, failed = await service.bulk_index(index, [builder(row) for row in rows])
        if failed or ok != len(rows):
            raise RuntimeError(
                f"Search rebuild bulk failed for {index}: {ok} indexed, {failed} failed"
            )
        count += ok
        last_id = rows[-1].id
    return count
