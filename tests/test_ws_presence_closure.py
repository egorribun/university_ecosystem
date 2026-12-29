"""Presence fields of REST answers."""

from __future__ import annotations

import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import pytest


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
