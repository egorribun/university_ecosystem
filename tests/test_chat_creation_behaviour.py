"""Behavioural tests for group chat creation, bounds validation, and hydration."""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import fakeredis.aioredis
import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api.ws import presence
from app.core.config import settings
from app.core.localization import translate
from app.deps.cache import RedisCache
from app.models import ActiveSession, Chat, User, UserProfile
from app.models.enums import UserRole
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.creation_service import ChatCreationService
from tests.fixtures.database.database import create_sqlite_schema


@pytest.fixture
async def _isolated_session() -> AsyncIterator[AsyncSession]:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    await create_sqlite_schema(engine)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as session:
        yield session
    await engine.dispose()


async def _add_user(
    session: AsyncSession,
    *,
    full_name: str,
    avatar_url: str | None = None,
) -> User:
    user_id = uuid4()
    placeholder_hash = "placeholder-hash-value"
    user = User(
        id=user_id,
        email=f"chat-{user_id.hex[:8]}@example.edu",
        hashed_password=placeholder_hash,
        role=UserRole.STUDENT,
        is_active=True,
    )
    profile = UserProfile(
        user_id=user_id,
        full_name=full_name,
        avatar_url=avatar_url,
    )
    session.add(user)
    session.add(profile)
    await session.commit()
    await session.refresh(user)
    return user


def _make_cache() -> tuple[RedisCache, fakeredis.aioredis.FakeRedis]:
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    cache = RedisCache(url="redis://chat-test.invalid", default_ttl=60)
    cache._client = redis_client
    return cache, redis_client


@pytest.mark.asyncio
async def test_create_group_rejects_blank_name_in_requested_locale(
    _isolated_session: AsyncSession,
) -> None:
    creator = await _add_user(_isolated_session, full_name="Creator")
    member_one = await _add_user(_isolated_session, full_name="Member One")
    member_two = await _add_user(_isolated_session, full_name="Member Two")
    cache, _redis = _make_cache()
    service = ChatCreationService(
        uow_from_session(_isolated_session), _isolated_session, cache
    )

    with pytest.raises(HTTPException) as err_ru:
        await service.create_group(
            creator, "   ", [member_one.id, member_two.id], locale="ru"
        )
    assert err_ru.value.status_code == 400
    assert err_ru.value.detail == "Требуется название группы"

    with pytest.raises(HTTPException) as err_en:
        await service.create_group(
            creator, "", [member_one.id, member_two.id], locale="en"
        )
    assert err_en.value.status_code == 400
    assert err_en.value.detail == "Group name is required"


@pytest.mark.asyncio
async def test_create_group_deduplicates_members_and_enforces_size_bounds(
    _isolated_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    creator = await _add_user(_isolated_session, full_name="Creator")
    member_one = await _add_user(_isolated_session, full_name="Member One")
    member_two = await _add_user(_isolated_session, full_name="Member Two")
    member_three = await _add_user(_isolated_session, full_name="Member Three")
    member_four = await _add_user(_isolated_session, full_name="Member Four")
    cache, _redis = _make_cache()
    service = ChatCreationService(
        uow_from_session(_isolated_session), _isolated_session, cache
    )

    with pytest.raises(HTTPException) as too_few_ru:
        await service.create_group(
            creator,
            "Study",
            [creator.id, member_one.id, member_one.id],
            locale="ru",
        )
    assert too_few_ru.value.status_code == 400
    assert too_few_ru.value.detail == "В группе должно быть не менее 3 участников"

    with pytest.raises(HTTPException) as too_few_en:
        await service.create_group(
            creator, "Study", [creator.id, member_one.id], locale="en"
        )
    assert too_few_en.value.status_code == 400
    assert too_few_en.value.detail == "A group needs at least 3 members"

    # The stored text names the default limit, not the configured one, so only
    # the message key and its language are checked for the upper bound.
    monkeypatch.setattr(settings, "chat_group_max_members", 4)
    with pytest.raises(HTTPException) as too_many_ru:
        await service.create_group(
            creator,
            "Large",
            [member_one.id, member_two.id, member_three.id, member_four.id],
            locale="ru",
        )
    assert too_many_ru.value.status_code == 400
    assert too_many_ru.value.detail == translate(
        "errors.chat.group_too_many_members", locale="ru"
    )

    with pytest.raises(HTTPException) as too_many_en:
        await service.create_group(
            creator,
            "Large",
            [member_one.id, member_two.id, member_three.id, member_four.id],
            locale="en",
        )
    assert too_many_en.value.status_code == 400
    assert too_many_en.value.detail == translate(
        "errors.chat.group_too_many_members", locale="en"
    )

    exact_max = await service.create_group(
        creator,
        "Exact Max",
        [member_one.id, member_two.id, member_three.id],
        locale="en",
    )
    assert len(exact_max.participants) == 4


@pytest.mark.asyncio
async def test_create_group_rejects_missing_member_without_persisting_chat(
    _isolated_session: AsyncSession,
) -> None:
    creator = await _add_user(_isolated_session, full_name="Creator")
    member_one = await _add_user(_isolated_session, full_name="Member One")
    missing_id = uuid4()
    cache, _redis = _make_cache()
    service = ChatCreationService(
        uow_from_session(_isolated_session), _isolated_session, cache
    )

    with pytest.raises(HTTPException) as missing_ru:
        await service.create_group(
            creator, "Team", [member_one.id, missing_id], locale="ru"
        )
    assert missing_ru.value.status_code == 404
    assert missing_ru.value.detail == "Пользователь не найден"

    with pytest.raises(HTTPException) as missing_en:
        await service.create_group(
            creator, "Team", [member_one.id, missing_id], locale="en"
        )
    assert missing_en.value.status_code == 404
    assert missing_en.value.detail == "User not found"

    chats = (await _isolated_session.execute(select(Chat))).scalars().all()
    assert chats == []


@pytest.mark.asyncio
async def test_create_group_persists_projects_profiles_hydrates_presence_and_invalidates_cache(
    _isolated_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    creator = await _add_user(
        _isolated_session, full_name="Alice Creator", avatar_url="/static/alice.png"
    )
    member_one = await _add_user(
        _isolated_session, full_name="Bob Member", avatar_url="/static/bob.png"
    )
    member_two = await _add_user(
        _isolated_session, full_name="Carol Member", avatar_url=None
    )
    last_seen = datetime(2026, 6, 15, 10, 30, 0, tzinfo=UTC)
    _isolated_session.add(
        ActiveSession(
            user_id=member_one.id,
            jti=f"jti-{uuid4().hex}",
            expires_at=last_seen + timedelta(hours=2),
            last_seen_at=last_seen,
        )
    )
    await _isolated_session.commit()

    cache, redis_client = _make_cache()
    monkeypatch.setattr(presence, "get_cache", lambda: cache)
    stale_keys: list[str] = [
        f"user:{uid}:presence_audience"
        for uid in (creator.id, member_one.id, member_two.id)
    ]
    for uid in (creator.id, member_one.id, member_two.id):
        await redis_client.set(
            presence.versioned_key(f"user:{uid}:presence_audience"), "cached"
        )
    invalidated_chats: list[UUID] = []
    real_invalidate_chat = presence.invalidate_chat_participants_cache

    async def _track_invalidate_chat(chat_id: UUID) -> None:
        invalidated_chats.append(chat_id)
        await real_invalidate_chat(chat_id)

    monkeypatch.setattr(
        "app.services.chat.creation_service.invalidate_chat_participants_cache",
        _track_invalidate_chat,
    )

    service = ChatCreationService(
        uow_from_session(_isolated_session), _isolated_session, cache
    )
    result = await service.create_group(
        creator,
        "  Study Group  ",
        [creator.id, member_one.id, member_one.id, member_two.id],
        locale="en",
    )

    stored = (
        await _isolated_session.execute(select(Chat).where(Chat.id == result.id))
    ).scalar_one()
    assert stored.chat_type == "group"
    assert stored.name == "Study Group"
    assert stored.created_by == creator.id

    assert result.chat_type == "group"
    assert result.name == "Study Group"
    assert result.created_by == creator.id
    assert {p.id: (p.full_name, p.avatar_url) for p in result.participants} == {
        creator.id: ("Alice Creator", "/static/alice.png"),
        member_one.id: ("Bob Member", "/static/bob.png"),
        member_two.id: ("Carol Member", None),
    }
    assert result.presence[member_one.id].last_seen_at is not None
    assert result.presence[member_one.id].last_seen_at.replace(tzinfo=UTC) == last_seen
    assert result.presence[member_two.id].last_seen_at is None
    assert invalidated_chats == [result.id]
    for raw_key in stale_keys:
        assert await redis_client.get(presence.versioned_key(raw_key)) is None
