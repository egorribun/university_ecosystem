"""Duplicate direct chat lookup and creation lock timeout checks."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.models import User
from app.models.chat import Chat
from app.repositories.chat_repository import ChatRepository
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.creation_service import ChatCreationService


def _fake_cache():
    lock = SimpleNamespace(acquire=AsyncMock(return_value=True), release=AsyncMock())
    client = SimpleNamespace(lock=MagicMock(return_value=lock))
    cache = SimpleNamespace(_get_client=AsyncMock(return_value=client))
    return cache, client, lock


@pytest.mark.asyncio
async def test_create_chat_returns_oldest_dm_when_duplicates_exist(
    db_session, user_factory
):
    alice = await user_factory()
    bob = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    older_ts = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    newer_ts = datetime(2026, 12, 10, 12, 5, tzinfo=UTC)

    newer_dm = Chat(
        chat_type="dm",
        participants=[alice, bob],
        created_at=newer_ts,
        updated_at=newer_ts,
    )
    db_session.add(newer_dm)
    await db_session.flush()

    older_dm = Chat(
        chat_type="dm",
        participants=[alice, bob],
        created_at=older_ts,
        updated_at=older_ts,
    )
    db_session.add(older_dm)
    await db_session.flush()
    older_id = older_dm.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None
    cache, _client, lock = _fake_cache()
    service = ChatCreationService(uow_from_session(db_session), db_session, cache)
    with (
        patch(
            "app.services.chat.creation_service.invalidate_chat_participants_cache",
            new=AsyncMock(),
        ),
        patch(
            "app.services.chat.creation_service.invalidate_presence_audience_cache",
            new=AsyncMock(),
        ),
        patch(
            "app.services.chat.creation_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
    ):
        result = await service.create_chat(alice_reloaded, bob_id, "en")

    assert result.id == older_id
    lock.release.assert_awaited_once()


@pytest.mark.asyncio
async def test_find_existing_dm_breaks_same_timestamp_tie_by_lowest_id(
    db_session, user_factory
):
    alice = await user_factory()
    bob = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    same_ts = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    low_id = uuid.UUID("019c0000-0000-7000-8000-000000000001")
    high_id = uuid.UUID("019c0000-0000-7000-8000-000000000002")

    db_session.add(
        Chat(
            id=high_id,
            chat_type="dm",
            participants=[alice, bob],
            created_at=same_ts,
            updated_at=same_ts,
        )
    )
    await db_session.flush()
    db_session.add(
        Chat(
            id=low_id,
            chat_type="dm",
            participants=[alice, bob],
            created_at=same_ts,
            updated_at=same_ts,
        )
    )
    await db_session.commit()
    db_session.expunge_all()

    found = await ChatRepository(db_session).find_existing_dm(alice_id, bob_id)

    assert found is not None and found.id == low_id


@pytest.mark.asyncio
async def test_dm_creation_lock_timeout_exceeds_async_timeout(db_session, user_factory):
    alice = await user_factory()
    bob = await user_factory()
    alice_id, bob_id = alice.id, bob.id
    await db_session.commit()
    db_session.expunge_all()

    alice_reloaded = await db_session.get(User, alice_id)
    assert alice_reloaded is not None
    cache, client, _lock = _fake_cache()
    service = ChatCreationService(uow_from_session(db_session), db_session, cache)
    with (
        patch(
            "app.services.chat.creation_service.invalidate_chat_participants_cache",
            new=AsyncMock(),
        ),
        patch(
            "app.services.chat.creation_service.invalidate_presence_audience_cache",
            new=AsyncMock(),
        ),
        patch(
            "app.services.chat.creation_service.build_presence_map",
            new=AsyncMock(return_value={}),
        ),
    ):
        await service.create_chat(alice_reloaded, bob_id, "en")

    assert client.lock.call_args.kwargs["timeout"] > 5.5
    assert client.lock.call_args.kwargs["blocking_timeout"] == 4
