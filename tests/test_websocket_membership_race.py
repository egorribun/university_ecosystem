"""The published audience must not come from a stale participants cache."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest

from app.api.ws import connection_manager, presence
from app.core import nats_broker
from app.deps import cache as cache_module
from app.deps.cache import MemoryCache, versioned_key


@pytest.mark.asyncio
async def test_inflight_old_roster_cannot_poison_next_broadcast(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat_id, owner_id, removed_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    current = [owner_id, removed_id]
    db_read_started, resume_db_read = asyncio.Event(), asyncio.Event()
    cache = MemoryCache(default_ttl=120)
    reads = 0

    class Repository:
        def __init__(self, _session: object) -> None:
            pass

        async def get_participants(self, _chat_id: uuid.UUID) -> list[uuid.UUID]:
            nonlocal reads
            reads += 1
            snapshot = list(current)
            if reads == 1:
                db_read_started.set()
                await resume_db_read.wait()
            return snapshot

    @asynccontextmanager
    async def open_session() -> AsyncIterator[object]:
        yield object()

    monkeypatch.setattr(cache_module, "_cache_backend", cache)
    assert cache_module.get_cache() is cache
    assert presence.get_cache() is cache
    monkeypatch.setattr(connection_manager, "ChatRepository", Repository)
    publish = AsyncMock()
    monkeypatch.setattr(nats_broker.broker, "publish_core", publish)
    manager = connection_manager.ConnectionManager(session_factory=open_session)

    first = asyncio.create_task(manager.broadcast_to_chat(chat_id, {"type": "first"}))
    try:
        await asyncio.wait_for(db_read_started.wait(), timeout=2)
        current.remove(removed_id)  # committed removal
        await presence.invalidate_chat_participants_cache(chat_id)
    finally:
        resume_db_read.set()
        await asyncio.wait_for(first, timeout=2)

    await manager.broadcast_to_chat(chat_id, {"type": "after-removal"})
    assert publish.await_args.args[1]["audience"] == [str(owner_id)]
    assert reads == 2


@pytest.mark.asyncio
async def test_existing_stale_cache_cannot_authorize_chat_fanout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat_id, owner_id, removed_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    cache = MemoryCache(default_ttl=120)
    monkeypatch.setattr(cache_module, "_cache_backend", cache)
    assert cache_module.get_cache() is cache
    assert presence.get_cache() is cache
    cache_key = versioned_key(f"chat:{chat_id}:participants")
    stale_participants = [str(owner_id), str(removed_id)]
    await cache.set(cache_key, stale_participants, ttl=3600)
    cached = await cache.get(cache_key)
    assert cached is not None
    assert cached.payload == stale_participants
    lookups: list[uuid.UUID] = []

    class Repository:
        def __init__(self, _session: object) -> None:
            pass

        async def get_participants(self, _chat_id: uuid.UUID) -> list[uuid.UUID]:
            lookups.append(_chat_id)
            return [owner_id]

    @asynccontextmanager
    async def open_session() -> AsyncIterator[object]:
        yield object()

    monkeypatch.setattr(connection_manager, "ChatRepository", Repository)
    publish = AsyncMock()
    monkeypatch.setattr(nats_broker.broker, "publish_core", publish)
    manager = connection_manager.ConnectionManager(session_factory=open_session)

    await manager.broadcast_to_chat(chat_id, {"type": "after-removal"})

    publish.assert_awaited_once()
    assert publish.await_args.args[1]["audience"] == [str(owner_id)]
    assert lookups == [chat_id]
    cached_after = await cache.get(cache_key)
    assert cached_after is not None
    assert cached_after.payload == stale_participants


@pytest.mark.asyncio
async def test_roster_storage_failure_stops_the_publish(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat_id = uuid.uuid4()

    class Repository:
        def __init__(self, _session: object) -> None:
            pass

        async def get_participants(self, _chat_id: uuid.UUID) -> list[uuid.UUID]:
            raise OSError("roster storage unavailable")

    @asynccontextmanager
    async def open_session() -> AsyncIterator[object]:
        yield object()

    monkeypatch.setattr(connection_manager, "ChatRepository", Repository)
    publish = AsyncMock()
    monkeypatch.setattr(nats_broker.broker, "publish_core", publish)
    manager = connection_manager.ConnectionManager(session_factory=open_session)

    with pytest.raises(OSError, match="roster storage unavailable"):
        await manager.broadcast_to_chat(chat_id, {"type": "message"})

    publish.assert_not_awaited()
