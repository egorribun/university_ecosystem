"""Presence in the REST fields and the invalidation of chat membership caches.

Who is connected is recorded by ws-hub (app/services/presence_service.py).
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

    from app.core.protocols import AsyncDatabaseSession
    from app.schemas.chat import PresenceStatus

from app.core.database import async_session
from app.deps.cache import (
    StrictCacheInvalidationError,
    StrictInvalidationScope,
    get_cache,
    versioned_key,
    versioned_key_at,
)


async def invalidate_presence_audience_cache(*user_ids: uuid.UUID) -> None:
    """Invalidate presence audience cache for one or more users."""
    cache = get_cache()
    if not cache.enabled or not user_ids:
        return
    keys = [versioned_key(f"user:{uid}:presence_audience") for uid in user_ids]
    await cache.invalidate(*keys)


async def invalidate_chat_participants_cache(chat_id: uuid.UUID) -> None:
    """Invalidate participants cache for a specific chat."""
    cache = get_cache()
    if not cache.enabled:
        return
    await cache.invalidate(versioned_key(f"chat:{chat_id}:participants"))


async def invalidate_participant_caches_strict(
    chat_id: uuid.UUID | str | None,
    participant_ids: Sequence[uuid.UUID | str],
    cache_key_version: int | None,
) -> StrictInvalidationScope:
    """Invalidate a validated, bounded historical namespace without suppression."""
    if not isinstance(cache_key_version, int) or isinstance(cache_key_version, bool):
        raise ValueError("Invalid cache key version")
    if not isinstance(participant_ids, list) or not 1 <= len(participant_ids) <= 128:
        raise ValueError("Invalid participant cache batch")

    def parse_id(value: uuid.UUID | str | None) -> uuid.UUID:
        try:
            parsed = uuid.UUID(str(value))
        except (ValueError, TypeError, AttributeError):
            raise ValueError("Invalid participant cache identifier") from None
        if str(parsed) != str(value):
            raise ValueError("Non-canonical participant cache identifier")
        return parsed

    parsed_chat = parse_id(chat_id)
    parsed_participants = [parse_id(value) for value in participant_ids]
    if len(set(parsed_participants)) != len(parsed_participants):
        raise ValueError("Duplicate participant cache identifier")
    keys = [versioned_key_at(f"chat:{parsed_chat}:participants", cache_key_version)]
    keys.extend(
        versioned_key_at(f"user:{user_id}:presence_audience", cache_key_version)
        for user_id in parsed_participants
    )
    scope = await get_cache().invalidate_strict(*keys)
    if scope not in ("shared", "process_only", "disabled"):
        raise StrictCacheInvalidationError("Unknown strict cache invalidation scope")
    return scope


async def build_presence_map(
    user_ids: Iterable[uuid.UUID],
    db: AsyncDatabaseSession | None = None,
) -> dict[uuid.UUID, PresenceStatus]:
    """Return presence info for a set of users.

    ``active`` comes from the record ws-hub keeps (app/services/
    presence_service.py).  Accepts an optional open DB session (request-scoped
    callers) or opens its own session (background tasks / non-request contexts).
    """
    ids = {uid for uid in user_ids if uid is not None}
    if not ids:
        return {}

    # Lazy imports avoid a cycle through the repositories.
    from app.repositories.session_repository import SessionRepository
    from app.schemas.chat import PresenceStatus
    from app.services.presence_service import online_users

    if db:
        repo = SessionRepository(db)
        last_seen_map = await repo.get_last_seen_map(list(ids))
    else:
        async with async_session() as new_session:
            repo = SessionRepository(new_session)
            last_seen_map = await repo.get_last_seen_map(list(ids))

    online = await online_users(ids)
    return {
        uid: PresenceStatus(
            active=uid in online,
            last_seen_at=last_seen_map.get(uid),
        )
        for uid in ids
    }
