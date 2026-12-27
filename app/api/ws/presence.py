"""Presence pub/sub, audience cache, and online-status helpers.

Extracted from the monolithic
app/api/websocket.py to enforce SRP.  This module owns:
  - Authoritative presence-audience resolution
  - Redis pub/sub bridge (PresencePubSub)
  - Public cache-invalidation helpers
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import uuid
from typing import TYPE_CHECKING, Any

from app.core.logging import get_logger

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

    from app.core.protocols import AsyncDatabaseSession
    from app.schemas.chat import PresenceStatus

from redis.asyncio import Redis
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import RedisError
from redis.exceptions import TimeoutError as RedisTimeoutError

from app.core.config import settings
from app.core.database import async_session
from app.deps.cache import (
    StrictCacheInvalidationError,
    StrictInvalidationScope,
    get_cache,
    versioned_key,
    versioned_key_at,
)
from app.repositories.chat_repository import ChatRepository

logger = get_logger(__name__)

# ── Constants ─────────────────────────────────────────────────────────────────

PRESENCE_SOURCE_CONNECT = "connect"
PRESENCE_SOURCE_DISCONNECT = "disconnect"
PRESENCE_SOURCE_PING = "ping"
PRESENCE_SOURCE_PUBSUB = "pubsub"

_PRESENCE_INSTANCE_ID = uuid.uuid4().hex

# ── Audience resolution ───────────────────────────────────────────────────────


async def _get_presence_audience(user_id: uuid.UUID) -> set[uuid.UUID]:
    """Read membership from the primary for each authorization decision.

    An older in-flight lookup can otherwise repopulate a cache after member
    removal. A database failure therefore propagates instead of using stale data.
    """
    async with async_session() as session:
        return await ChatRepository(session).get_presence_audience(user_id)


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


# ── PresencePubSub ────────────────────────────────────────────────────────────


class PresencePubSub:
    """Optional Redis pub/sub bridge for presence events."""

    def __init__(self) -> None:
        self._redis: Redis[Any] | None = None
        self._owns_redis: bool = False
        self._pubsub_task: asyncio.Task[Any] | None = None

    async def initialize(self, redis: Redis[Any] | None = None) -> None:
        if self._redis or not settings.presence_pubsub_enabled:
            return
        if redis is not None:
            self._redis = redis
            self._owns_redis = False
        elif settings.cache_redis_url:
            from app.deps.cache import get_cache_client

            try:
                self._redis = await get_cache_client()
                self._owns_redis = False
            except (
                ConnectionError,
                TimeoutError,
                OSError,
                RedisConnectionError,
                RedisTimeoutError,
            ) as exc:  # RZ-22-01: narrowed — Redis connection errors
                logger.warning(
                    "Failed to share Redis client for presence pub/sub: %s",
                    type(exc).__name__,
                )
                self._redis = Redis.from_url(
                    settings.cache_redis_url,
                    decode_responses=True,
                    max_connections=getattr(settings, "redis_pool_size", 20),
                )
                self._owns_redis = True
        if self._redis:
            self._pubsub_task = asyncio.create_task(self._listen_for_updates())

    async def shutdown(self) -> None:
        if self._pubsub_task:
            self._pubsub_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._pubsub_task
        self._pubsub_task = None
        redis_client = self._redis
        owns_redis = self._owns_redis
        self._owns_redis = False
        if owns_redis and redis_client is not None:
            self._redis = None
            try:
                if hasattr(redis_client, "aclose"):
                    await redis_client.aclose()
                elif hasattr(redis_client, "close"):
                    res = redis_client.close()
                    if inspect.isawaitable(res):
                        await res
            except (
                RedisError,
                ConnectionError,
                TimeoutError,
                OSError,
            ) as exc:  # RZ-22-01: narrowed — Redis close error
                logger.debug(
                    "Failed closing presence fallback Redis client: %s",
                    type(exc).__name__,
                )

    async def publish(self, payload: dict[str, Any]) -> None:
        if not self._redis or not settings.presence_pubsub_enabled:
            return
        envelope = dict(payload)
        envelope["instance_id"] = _PRESENCE_INSTANCE_ID
        try:
            await self._redis.publish(
                settings.presence_pubsub_channel, json.dumps(envelope, default=str)
            )
        except (
            RedisError,
            ConnectionError,
            TimeoutError,
            OSError,
        ) as exc:  # RZ-22-01: narrowed — Redis publish failure must not abort WS lifecycle
            logger.warning(
                "Presence pub/sub publish failed: %s",
                type(exc).__name__,
            )

    async def _listen_for_updates(self) -> None:
        # Use the locally moved _handle_presence_pubsub
        # (manager is imported lazily inside it)

        if not self._redis:
            return
        ps = self._redis.pubsub()
        try:
            await ps.subscribe(settings.presence_pubsub_channel)
            async for message in ps.listen():
                if message.get("type") != "message":
                    continue
                raw = message.get("data")
                try:
                    payload = json.loads(raw) if raw else {}
                except json.JSONDecodeError:
                    logger.warning("Invalid presence payload received from pubsub")
                    continue
                if not isinstance(payload, dict):
                    logger.warning("Invalid presence payload received from pubsub")
                    continue
                if payload.get("instance_id") == _PRESENCE_INSTANCE_ID:
                    continue
                await _handle_presence_pubsub(payload)
        except asyncio.CancelledError:
            if ps:
                await ps.unsubscribe(settings.presence_pubsub_channel)
                await ps.close()
        except (
            ConnectionError,
            TimeoutError,
            OSError,
            RedisConnectionError,
            RedisTimeoutError,
        ) as exc:  # RZ-22-01: narrowed — Redis pub/sub errors
            logger.error("Presence Pub/Sub listener error: %s", type(exc).__name__)
            if ps:
                close_result = ps.close()
                if inspect.isawaitable(close_result):
                    await close_result


async def _handle_presence_pubsub(payload: dict[str, Any]) -> None:
    """Handle a presence update received from Redis pub/sub.

    Validate the user_id from the payload before
    broadcasting.  A misconfigured or compromised Redis channel could inject
    arbitrary user_ids, spoofing presence for any user's contacts.
    Only forward updates for users who already have an active connection on
    this pod.
    """
    from datetime import datetime

    from app.api.ws.connection_manager import manager

    try:
        raw_user_id = payload.get("user_id")
        if not raw_user_id:
            return
        user_id = uuid.UUID(str(raw_user_id))
    except (ValueError, AttributeError):
        logger.warning("presence pubsub: invalid user_id in payload")
        return

    if not manager.is_online(user_id):
        return

    active = bool(payload.get("active"))
    last_seen_raw = payload.get("last_seen")
    try:
        last_seen = datetime.fromisoformat(last_seen_raw) if last_seen_raw else None
    except (TypeError, ValueError):
        last_seen = None

    await manager.broadcast_presence(
        user_id,
        active,
        last_seen,
        source=PRESENCE_SOURCE_PUBSUB,
        force=True,
        publish=False,
    )


presence_pubsub = PresencePubSub()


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


async def start_presence_pubsub() -> None:
    """Initialize the presence pub/sub bridge."""
    await presence_pubsub.initialize()


async def stop_presence_pubsub() -> None:
    """Shut down the presence pub/sub bridge."""
    await presence_pubsub.shutdown()
