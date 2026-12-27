"""Unified search endpoint.

Provides a single search API for the frontend SearchDialog (Cmd+K).
"""

from __future__ import annotations

from typing import Any

from dishka import FromDishka
from dishka.integrations.fastapi import inject
from fastapi import APIRouter, Depends, Request, Response
from fastapi import Query as QueryParam
from sqlalchemy.exc import SQLAlchemyError

from app.api.deps import get_current_user_from_dishka
from app.core.config import settings
from app.core.localization import resolve_locale
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.repositories.chat_repository import ChatSearchRow
from app.repositories.event_repository import EventRepository
from app.repositories.news_repository import NewsRepository
from app.repositories.text_search import SearchHit
from app.services.chat.query_service import ChatQueryService

logger = get_logger(__name__)

router = APIRouter(prefix="/search", tags=["search"])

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
    response: Response,
    db: FromDishka[AsyncDatabaseSession],
    chat_svc: FromDishka[ChatQueryService],
    q: str = QueryParam(..., min_length=1, max_length=256, description="Search query"),
    type: str = QueryParam(
        "all", description="Search type: news, events, chats, or all"
    ),
    limit: int = QueryParam(
        _MAX_RESULTS, ge=1, le=50, description="Max results per type"
    ),
    _user: Any = Depends(get_current_user_from_dishka),
) -> dict[str, Any]:
    """Unified search across news, events and the caller's own chats.

    News and events are matched by the words of their texts, Russian and English
    word forms included; typos are not forgiven. Chats are matched by title and
    participant names only, among the chats the caller is a member of. Results
    are grouped by type for the frontend SearchDialog. A failed news or event
    search fails the request: an empty group always means nothing was found.
    """
    # The answer names the caller's own chats: no cache may keep it.
    response.headers["Cache-Control"] = "private, no-store"
    english = resolve_locale(request=request, user=_user) == "en"
    results: dict[str, list[dict[str, Any]]] = {}
    search_types = [type] if type != "all" else ["news", "events", "chats"]

    for search_type in search_types:
        if search_type == "news":
            news = await NewsRepository(db).search(q, english=english, limit=limit)
            results["news"] = [_format_hit(hit, "news") for hit in news]

        elif search_type == "events":
            events = await EventRepository(db).search(q, english=english, limit=limit)
            results["events"] = [_format_hit(hit, "events") for hit in events]

        elif search_type == "chats":
            try:
                found = await chat_svc.search_chats(_user.id, q, limit)
                results["chats"] = [_format_chat(row) for row in found]
            except SQLAlchemyError as exc:
                # Only the class name: the message carries the bound search words.
                logger.warning(
                    "unified_search_chats_unavailable",
                    error_type=exc.__class__.__name__,
                )
                results["chats"] = []

    return {"query": q, "results": results}


def _format_chat(row: ChatSearchRow) -> dict[str, Any]:
    """Shape a matched chat like the other search hits."""
    return {
        "id": str(row.chat_id),
        "type": "chat",
        "title": row.title,
        "summary": row.matched_participant,
        "score": 3 - row.rank,
        "url": f"/messenger/{row.chat_id}",
    }


def _format_hit(hit: SearchHit, result_type: str) -> dict[str, Any]:
    """Shape a news item or an event for the SearchDialog."""
    return {
        "id": str(hit.id),
        "type": result_type,
        "title": hit.title,
        "summary": hit.summary,
        "score": hit.score,
        "url": f"/{result_type}/{hit.id}",
    }
