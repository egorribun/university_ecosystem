"""Presence as ws-hub records it (docs/adr/ADR-067).

Every ws-hub process keeps one entry per connected person in the cache Redis
(``presence:user:{user_id}``, member = hub process, score = expiry in ms) and
reports changes to the internal API. This module reads that record for the REST
fields and turns a report into signed events for the people who may see it.
"""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from redis.exceptions import RedisError

from app.core.logging import get_logger
from app.deps import cache as cache_deps
from app.repositories.chat_repository import ChatRepository
from app.repositories.session_repository import SessionRepository
from app.services.ws_hub_client import publish_ws_hub_presence

if TYPE_CHECKING:
    import uuid
    from collections.abc import Iterable, Sequence

    from app.core.protocols import AsyncDatabaseSession
    from app.schemas.presence import HubPresenceChange

# Shared with services/ws-hub/pkg/hub/presence.go and contracts/redis-keys.md.
PRESENCE_USER_KEY_PREFIX = "presence:user:"
# A silent Redis must not hold a chat list for the client's socket timeout.
_READ_TIMEOUT_SECONDS = 1.0

logger = get_logger(__name__)

# An outage is logged when it starts and when it ends, not once per request.
_record_available = True


async def _read_record(
    user_ids: Sequence[uuid.UUID], *, stamped: bool = False
) -> tuple[set[uuid.UUID], datetime] | None:
    """Return who has a live entry and when, or None when the record cannot be read.

    A stamped read takes the time from Redis in the same transaction as the
    counts, so of two reads the later stamp has seen the later record. Without
    it the time is this process's and orders nothing.
    """
    global _record_available
    try:
        async with asyncio.timeout(_READ_TIMEOUT_SECONDS):
            client = await cache_deps.get_cache_client()
            after = f"({int(time.time() * 1000)}"
            async with client.pipeline(transaction=stamped) as pipe:
                for user_id in user_ids:
                    pipe.zcount(f"{PRESENCE_USER_KEY_PREFIX}{user_id}", after, "+inf")
                if stamped:
                    pipe.time()
                counts = await pipe.execute()
    # RuntimeError: the configured cache backend has no Redis client.
    except (RedisError, OSError, RuntimeError) as exc:
        if _record_available:
            _record_available = False
            logger.warning("presence_record_unavailable", error_type=type(exc).__name__)
        return None
    if not _record_available:
        _record_available = True
        logger.info("presence_record_available")
    read_at = datetime.now(UTC)
    if stamped:
        seconds, microseconds = counts.pop()
        read_at = datetime.fromtimestamp(seconds, UTC).replace(microsecond=microseconds)
    online = {user_id for user_id, count in zip(user_ids, counts, strict=True) if count}
    return online, read_at


async def online_users(user_ids: Iterable[uuid.UUID]) -> set[uuid.UUID]:
    """Return who is connected, reading all of them in one round trip."""
    record = await _read_record(list(dict.fromkeys(user_ids)))
    return record[0] if record else set()


async def is_online(user_id: uuid.UUID) -> bool:
    return user_id in await online_users([user_id])


async def apply_hub_report(
    db: AsyncDatabaseSession, changes: Sequence[HubPresenceChange]
) -> None:
    """Keep last_seen current and tell the audiences what the record now says."""
    seen_at = datetime.now(UTC)
    session_ids = [jti for change in changes for jti in change.session_ids]
    if session_ids:
        await SessionRepository(db).touch_by_jtis(session_ids, seen_at)
        await db.commit()

    newly_connected: dict[uuid.UUID, bool] = {}
    for change in changes:
        newly_connected[change.user_id] = (
            newly_connected.get(change.user_id, False) or change.connected
        )
    if not newly_connected:
        return
    record = await _read_record(list(newly_connected), stamped=True)
    if record is None:
        return
    # ws-hub drops an event whose read is older than one it has already sent.
    online, read_at = record
    # Every new connection is announced, a closed one only when it was the last.
    tell = [
        user_id
        for user_id, connected in newly_connected.items()
        if connected or user_id not in online
    ]
    if not tell:
        return
    audiences = await ChatRepository(db).get_presence_audiences(tell)
    for user_id, audience in audiences.items():
        await publish_ws_hub_presence(user_id, user_id in online, read_at, audience)
