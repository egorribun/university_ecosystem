"""Chat detail and creation responses project participant profiles.

Display names and avatars live on UserProfile, not on the User rows that the
chat DTO participants map from, so the services must read them explicitly.
"""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import delete

from app.models import UserProfile
from app.models.chat import Chat
from app.repositories.chat_repository import ChatRepository
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.creation_service import ChatCreationService
from app.services.chat.query_service import ChatQueryService

_NOW = datetime(2026, 10, 1, 9, 0, tzinfo=UTC)


async def _owner_peer_and_no_profile(user_factory, db_session):
    owner = await user_factory(full_name="Owner Name", avatar_url="/static/owner.png")
    peer = await user_factory(full_name="Peer Name", avatar_url="/static/peer.png")
    no_profile = await user_factory()
    await db_session.execute(
        delete(UserProfile).where(UserProfile.user_id == no_profile.id)
    )
    return owner, peer, no_profile


def _creation_service(db_session) -> tuple[ChatCreationService, SimpleNamespace]:
    lock = SimpleNamespace(acquire=AsyncMock(return_value=True), release=AsyncMock())
    client = SimpleNamespace(lock=MagicMock(return_value=lock))
    cache = SimpleNamespace(_get_client=AsyncMock(return_value=client))
    service = ChatCreationService(uow_from_session(db_session), db_session, cache)
    return service, lock


def _side_effect_patches():
    return (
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
    )


@pytest.mark.asyncio
async def test_chat_details_project_persisted_participant_avatars(
    db_session, user_factory
):
    owner, peer, no_profile = await _owner_peer_and_no_profile(user_factory, db_session)
    group = Chat(
        chat_type="group",
        name="Project team",
        created_by=owner.id,
        participants=[owner, peer, no_profile],
        created_at=_NOW,
        updated_at=_NOW,
    )
    db_session.add(group)
    await db_session.commit()
    group_id = group.id
    expected = {
        owner.id: "/static/owner.png",
        peer.id: "/static/peer.png",
        no_profile.id: None,
    }
    db_session.expunge_all()
    service = ChatQueryService(db_session, ChatRepository(db_session))
    with patch(
        "app.services.chat.query_service.build_presence_map",
        new=AsyncMock(return_value={}),
    ):
        response = await service.get_chat_details(group_id, owner, "en")

    assert {
        participant.id: participant.avatar_url for participant in response.participants
    } == expected
    assert all(
        participant.model_dump()["email"] == "" for participant in response.participants
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [False, True], ids=["new", "existing"])
async def test_create_chat_projects_participant_profiles(
    db_session, user_factory, existing
):
    owner = await user_factory(full_name="Owner Name", avatar_url="/static/owner.png")
    peer = await user_factory(full_name="Peer Name", avatar_url="/static/peer.png")
    if existing:
        db_session.add(Chat(participants=[owner, peer]))
        await db_session.commit()
    service, lock = _creation_service(db_session)
    invalidate_chat, invalidate_audience, presence = _side_effect_patches()
    with invalidate_chat, invalidate_audience, presence:
        response = await service.create_chat(owner, peer.id, "en")

    assert {
        participant.id: (participant.full_name, participant.avatar_url)
        for participant in response.participants
    } == {
        owner.id: ("Owner Name", "/static/owner.png"),
        peer.id: ("Peer Name", "/static/peer.png"),
    }
    assert all(
        participant.model_dump()["email"] == "" for participant in response.participants
    )
    lock.release.assert_awaited_once()


@pytest.mark.asyncio
async def test_create_group_projects_participant_profiles(db_session, user_factory):
    owner, peer, no_profile = await _owner_peer_and_no_profile(user_factory, db_session)
    await db_session.commit()
    service, _ = _creation_service(db_session)
    invalidate_chat, invalidate_audience, presence = _side_effect_patches()
    with invalidate_chat, invalidate_audience, presence:
        response = await service.create_group(
            owner, "Project team", [peer.id, no_profile.id], "en"
        )

    assert {
        participant.id: (participant.full_name, participant.avatar_url)
        for participant in response.participants
    } == {
        owner.id: ("Owner Name", "/static/owner.png"),
        peer.id: ("Peer Name", "/static/peer.png"),
        no_profile.id: (None, None),
    }
    assert all(
        participant.model_dump()["email"] == "" for participant in response.participants
    )
