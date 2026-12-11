"""Unified search endpoint combining full-text (Elasticsearch) and semantic (pgvector) search.

Wave 38: Provides a single search API for the frontend SearchDialog (Cmd+K).
"""

from __future__ import annotations

from typing import Any

from dishka import FromDishka
from dishka.integrations.fastapi import inject
from elasticsearch import ApiError, TransportError
from fastapi import APIRouter, Depends, Request
from fastapi import Query as QueryParam

from app.api.deps import get_current_user_from_dishka
from app.core.config import settings
from app.core.localization import resolve_locale
from app.core.logging import get_logger
from app.core.ratelimit import sensitive_route_limit
from app.services.search import SearchService

logger = get_logger(__name__)

# Elasticsearch SDK failures (TransportError, ApiError) do not subclass the builtins,
# so the search fallback names them explicitly.
_SEARCH_UNAVAILABLE = (OSError, ConnectionError, TimeoutError, TransportError, ApiError)

router = APIRouter(prefix="/search", tags=["search"])

_NEWS_FIELDS = [
    "title",
    "title_en",
    "content",
    "content_en",
    "summary",
    "author_name",
    "tags",
]
_EVENTS_FIELDS = [
    "title",
    "title_en",
    "description",
    "description_en",
    "location",
    "organizer_name",
    "category",
]
_MAX_RESULTS = 10


@router.get(
    "",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_search))
    ],
)
@inject
async def unified_search(
    request: Request,
    search_svc: FromDishka[SearchService],
    q: str = QueryParam(..., min_length=1, max_length=256, description="Search query"),
    type: str = QueryParam("all", description="Search type: news, events, or all"),
    limit: int = QueryParam(
        _MAX_RESULTS, ge=1, le=50, description="Max results per type"
    ),
    _user: Any = Depends(get_current_user_from_dishka),
) -> dict[str, Any]:
    """Unified search across news and events.

    Combines Elasticsearch full-text search.
    Results are grouped by type for the frontend SearchDialog.
    """
    locale = resolve_locale(request=request, user=_user)
    results: dict[str, list[dict[str, Any]]] = {}
    search_types = [type] if type != "all" else ["news", "events"]

    for search_type in search_types:
        if search_type == "news":
            try:
                raw = await search_svc.search(
                    index="news",
                    query=q,
                    fields=_NEWS_FIELDS,
                    size=limit,
                    highlight=True,
                )
                results["news"] = _format_hits(raw, "news", locale=locale)
            except _SEARCH_UNAVAILABLE as exc:
                logger.warning(
                    "unified_search_es_unavailable",
                    search_type="news",
                    error_type=exc.__class__.__name__,
                )
                results["news"] = []

        elif search_type == "events":
            try:
                raw = await search_svc.search(
                    index="events",
                    query=q,
                    fields=_EVENTS_FIELDS,
                    size=limit,
                    highlight=True,
                )
                results["events"] = _format_hits(raw, "events", locale=locale)
            except _SEARCH_UNAVAILABLE as exc:
                logger.warning(
                    "unified_search_es_unavailable",
                    search_type="events",
                    error_type=exc.__class__.__name__,
                )
                results["events"] = []

    return {"query": q, "results": results}


def _format_hits(
    raw: dict[str, Any], result_type: str, *, locale: str = "ru"
) -> list[dict[str, Any]]:
    """Format Elasticsearch hits into a clean frontend-friendly structure."""
    hits = raw.get("hits", [])
    formatted: list[dict[str, Any]] = []
    base_summary_field = "content" if result_type == "news" else "description"
    prefer_en = locale == "en"

    for hit in hits:
        source = hit.get("source", {})
        highlight = hit.get("highlights", {})
        title = (
            (source.get("title_en") or source.get("title", ""))
            if prefer_en
            else source.get("title", "")
        )
        summary_field = (
            f"{base_summary_field}_en"
            if prefer_en
            and (
                highlight.get(f"{base_summary_field}_en")
                or source.get(f"{base_summary_field}_en")
            )
            else base_summary_field
        )
        formatted.append(
            {
                "id": hit.get("id", ""),
                "type": result_type,
                "title": title,
                "summary": _get_highlight_or_field(highlight, source, summary_field),
                "score": hit.get("score", 0),
                "url": f"/{result_type}/{hit.get('id', '')}",
            }
        )

    return formatted


def _get_highlight_or_field(
    highlight: dict[str, Any],
    source: dict[str, Any],
    field: str,
) -> str:
    """Return highlighted snippet if available, else first 200 chars of field."""
    fragments = highlight.get(field, [])
    if fragments:
        return str(fragments[0])[:200]
    value = source.get(field, "")
    if isinstance(value, str):
        return value[:200]
    return ""
