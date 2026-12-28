"""Membership cache invalidation and the presence fields of REST answers."""

from __future__ import annotations

import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import pytest


class _RecordingCache:
    def __init__(self, *, enabled: bool = True, scope: str = "shared") -> None:
        self.enabled = enabled
        self.scope = scope
        self.invalidated: list[tuple[str, ...]] = []

    async def invalidate(self, *keys: str) -> None:
        self.invalidated.append(keys)

    async def invalidate_strict(self, *keys: str) -> str:
        self.invalidated.append(keys)
        return self.scope


@pytest.mark.asyncio
async def test_membership_changes_drop_exactly_the_keys_of_the_people_concerned(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence
    from app.deps.cache import versioned_key

    cache = _RecordingCache()
    monkeypatch.setattr(presence, "get_cache", lambda: cache)
    first, second, chat = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()

    await presence.invalidate_presence_audience_cache(first, second)
    await presence.invalidate_chat_participants_cache(chat)
    await presence.invalidate_presence_audience_cache()

    assert cache.invalidated == [
        (
            versioned_key(f"user:{first}:presence_audience"),
            versioned_key(f"user:{second}:presence_audience"),
        ),
        (versioned_key(f"chat:{chat}:participants"),),
    ]


@pytest.mark.asyncio
async def test_a_disabled_cache_is_not_asked_to_drop_anything(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache(enabled=False)
    monkeypatch.setattr(presence, "get_cache", lambda: cache)

    await presence.invalidate_presence_audience_cache(uuid.uuid4())
    await presence.invalidate_chat_participants_cache(uuid.uuid4())

    assert cache.invalidated == []


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["shared", "process_only", "disabled"])
async def test_strict_invalidation_uses_the_recorded_namespace_and_tells_its_reach(
    monkeypatch: pytest.MonkeyPatch, scope: str
) -> None:
    from app.api.ws import presence
    from app.deps.cache import versioned_key_at

    cache = _RecordingCache(scope=scope)
    monkeypatch.setattr(presence, "get_cache", lambda: cache)
    chat = uuid.uuid4()
    people = [str(uuid.uuid4()) for _ in range(128)]

    reached = await presence.invalidate_participant_caches_strict(str(chat), people, 3)

    assert reached == scope
    assert cache.invalidated == [
        (
            versioned_key_at(f"chat:{chat}:participants", 3),
            *(versioned_key_at(f"user:{p}:presence_audience", 3) for p in people),
        )
    ]


_CHAT = "6f1c2f55-9a43-4f57-9a0e-0d8c4c1b7a10"
_PERSON = "b0b4a1d2-3c55-4d1c-8f53-2f7a9a0d6e21"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("chat_id", "people", "version", "message"),
    [
        (_CHAT, [_PERSON], None, "Invalid cache key version"),
        (_CHAT, [_PERSON], True, "Invalid cache key version"),
        (_CHAT, [_PERSON], "3", "Invalid cache key version"),
        (_CHAT, [], 3, "Invalid participant cache batch"),
        (_CHAT, (_PERSON,), 3, "Invalid participant cache batch"),
        (
            _CHAT,
            [str(uuid.UUID(int=n)) for n in range(1, 130)],
            3,
            "Invalid participant cache batch",
        ),
        (None, [_PERSON], 3, "Invalid participant cache identifier"),
        (_CHAT, ["somebody"], 3, "Invalid participant cache identifier"),
        (_CHAT.upper(), [_PERSON], 3, "Non-canonical participant cache identifier"),
        (_CHAT, [_PERSON, _PERSON], 3, "Duplicate participant cache identifier"),
    ],
)
async def test_strict_invalidation_refuses_a_batch_it_cannot_trust(
    monkeypatch: pytest.MonkeyPatch, chat_id, people, version, message: str
) -> None:
    from app.api.ws import presence

    cache = _RecordingCache()
    monkeypatch.setattr(presence, "get_cache", lambda: cache)

    with pytest.raises(ValueError) as refused:
        await presence.invalidate_participant_caches_strict(chat_id, people, version)

    assert str(refused.value) == message
    assert cache.invalidated == []


@pytest.mark.asyncio
async def test_strict_invalidation_refuses_a_reach_it_does_not_know(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws import presence
    from app.deps.cache import StrictCacheInvalidationError

    cache = _RecordingCache(scope="somewhere")
    monkeypatch.setattr(presence, "get_cache", lambda: cache)

    with pytest.raises(StrictCacheInvalidationError) as refused:
        await presence.invalidate_participant_caches_strict(_CHAT, [_PERSON], 3)

    assert str(refused.value) == "Unknown strict cache invalidation scope"


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["own-session", "given-session"])
async def test_the_presence_map_reads_through_the_session_it_has(
    monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    from app.api.ws import presence
    from app.services import presence_service

    online, away = uuid.uuid4(), uuid.uuid4()
    seen_at = datetime(2026, 5, 4, 10, 0, tzinfo=UTC)
    opened, given = object(), object()
    asked: list[tuple[object, set[uuid.UUID]]] = []

    @asynccontextmanager
    async def own_session():
        yield opened

    class _Repository:
        def __init__(self, session: object) -> None:
            self.session = session

        async def get_last_seen_map(self, ids: list[uuid.UUID]) -> dict:
            asked.append((self.session, set(ids)))
            return {away: seen_at}

    monkeypatch.setattr(presence, "async_session", own_session)
    monkeypatch.setattr(
        "app.repositories.session_repository.SessionRepository", _Repository
    )

    async def online_users(ids: set[uuid.UUID]) -> set[uuid.UUID]:
        return ids & {online}

    monkeypatch.setattr(presence_service, "online_users", online_users)

    session = given if source == "given-session" else None

    statuses = await presence.build_presence_map([online, away, None], session)

    assert asked == [(session or opened, {online, away})]
    assert {uid: (s.active, s.last_seen_at) for uid, s in statuses.items()} == {
        online: (True, None),
        away: (False, seen_at),
    }
