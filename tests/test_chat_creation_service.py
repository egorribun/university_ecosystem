"""ChatCreationService.create_group (mocked repo/uow/cache).

Validation + happy-path orchestration. The repository's create_group is mocked
here (it is real-DB-tested in test_chat_repository_groups); presence hydration +
cache invalidation are patched. The real `settings` supply the 3..100 bound.
"""

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, func, select, update

from app.core.config import settings
from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.localization import translate
from app.models import User, UserProfile
from app.models.chat import Chat
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.creation_service import ChatCreationService


def _mock_user(uid: uuid.UUID | None = None):
    user = MagicMock()
    user.id = uid or uuid.uuid4()
    return user


def _mock_uow():
    uow = MagicMock()
    uow.chats = MagicMock()
    uow.chats.get_message_sender_profiles = AsyncMock(return_value={})
    uow.commit = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    return uow


def _mock_group_dto(creator_id: uuid.UUID, member_ids, name="Team"):
    dto = MagicMock()
    dto.id = uuid.uuid4()
    dto.chat_type = "group"
    dto.name = name
    dto.created_by = creator_id
    dto.created_at = datetime.now(UTC)
    dto.updated_at = datetime.now(UTC)
    parts = []
    for pid in (creator_id, *member_ids):
        p = MagicMock()
        p.id = pid
        p.email = f"user-{pid.hex[:6]}@example.com"
        p.full_name = "User"
        p.avatar_url = None
        p.is_active = True
        parts.append(p)
    dto.participants = parts
    return dto


def _svc(uow):
    # ChatCreationService(uow, session, cache) — cache unused by create_group.
    return ChatCreationService(uow, AsyncMock(), MagicMock())


def _patched_side_effects():
    return (
        patch(
            "app.services.chat.creation_service.invalidate_chat_participants_cache",
            new_callable=AsyncMock,
        ),
        patch(
            "app.services.chat.creation_service.invalidate_presence_audience_cache",
            new_callable=AsyncMock,
        ),
        patch(
            "app.services.chat.creation_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={},
        ),
    )


async def _create_group_with_total(total: int):
    """Create a group whose total size (creator included) is ``total``.

    ``create_group`` counts the creator plus the distinct other participant ids
    (the creator's own id and duplicates are dropped first), so ``total - 1``
    other ids are passed in.
    """
    creator = _mock_user()
    other_ids = [uuid.uuid4() for _ in range(total - 1)]
    uow = _mock_uow()
    uow.chats.get_active_users_by_ids = AsyncMock(
        side_effect=lambda ids: [_mock_user(pid) for pid in ids]
    )
    dto = _mock_group_dto(creator.id, other_ids, name="Team")
    uow.chats.create_group = AsyncMock(return_value=dto)
    svc = _svc(uow)

    first, second, third = _patched_side_effects()
    with first, second, third:
        result = await svc.create_group(creator, "Team", other_ids, "en")
    return uow, result


@pytest.mark.asyncio
async def test_create_group_total_counts_creator_and_rejects_two_total_below_minimum():
    """Creator + 1 other = 2 total, below the minimum of 3: HTTP 400."""
    assert settings.chat_group_min_members == 3
    creator = _mock_user()
    uow = _mock_uow()
    svc = _svc(uow)

    # One other member → total 2 < min 3 → rejected before the repo is touched.
    with pytest.raises(HTTPException) as exc:
        await svc.create_group(creator, "Team", [uuid.uuid4()], "en")

    assert exc.value.status_code == 400
    assert exc.value.detail == translate(
        "errors.chat.group_too_few_members", locale="en", min_members=3
    )
    uow.chats.create_group.assert_not_called()


@pytest.mark.asyncio
async def test_create_group_total_counts_creator_and_accepts_exactly_three_total():
    """Creator + 2 others = 3 total, exactly the minimum: accepted."""
    uow, result = await _create_group_with_total(3)

    assert len(result.participants) == 3
    create_call = uow.chats.create_group.await_args
    assert create_call is not None
    assert len(create_call.args[2]) == 2  # other members, creator excluded
    uow.chats.create_group.assert_awaited_once()
    uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_create_group_total_counts_creator_and_accepts_exactly_100_total():
    """Creator + 99 others = 100 total, exactly the maximum: accepted."""
    assert settings.chat_group_max_members == 100
    uow, result = await _create_group_with_total(100)

    assert len(result.participants) == 100
    create_call = uow.chats.create_group.await_args
    assert create_call is not None
    assert len(create_call.args[2]) == 99  # other members, creator excluded
    uow.chats.create_group.assert_awaited_once()
    uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_create_group_total_counts_creator_and_rejects_101_total_above_maximum():
    """Creator + 100 others = 101 total, above the maximum of 100: HTTP 400."""
    creator = _mock_user()
    uow = _mock_uow()
    svc = _svc(uow)

    with pytest.raises(HTTPException) as exc:
        await svc.create_group(
            creator, "Team", [uuid.uuid4() for _ in range(100)], "en"
        )

    assert exc.value.status_code == 400
    assert exc.value.detail == translate(
        "errors.chat.group_too_many_members", locale="en", max_members=100
    )
    uow.chats.create_group.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "total", "detail"),
    [
        ("ru", 4, "Участников в группе должно быть не менее 5"),
        ("en", 4, "A group needs at least 5 members"),
        ("ru", 8, "Участников в группе не может быть более 7"),
        ("en", 8, "A group cannot exceed 7 members"),
    ],
)
async def test_a_group_size_refusal_names_the_configured_limit(
    monkeypatch: pytest.MonkeyPatch, locale: str, total: int, detail: str
) -> None:
    monkeypatch.setattr(settings, "chat_group_min_members", 5)
    monkeypatch.setattr(settings, "chat_group_max_members", 7)
    uow = _mock_uow()

    with pytest.raises(HTTPException) as exc:
        await _svc(uow).create_group(
            _mock_user(), "Team", [uuid.uuid4() for _ in range(total - 1)], locale
        )

    assert (exc.value.status_code, exc.value.detail) == (400, detail)
    uow.chats.create_group.assert_not_called()


@pytest.mark.asyncio
async def test_create_group_rejects_blank_name():
    creator = _mock_user()
    uow = _mock_uow()
    svc = _svc(uow)

    with pytest.raises(HTTPException) as exc:
        await svc.create_group(creator, "   ", [uuid.uuid4(), uuid.uuid4()], "en")

    assert exc.value.status_code == 400
    assert exc.value.detail == translate("errors.chat.group_name_required", locale="en")
    uow.chats.create_group.assert_not_called()


@pytest.mark.asyncio
async def test_create_group_happy_path():
    creator = _mock_user()
    m1, m2 = uuid.uuid4(), uuid.uuid4()
    uow = _mock_uow()
    uow.chats.get_active_users_by_ids = AsyncMock(
        side_effect=lambda ids: [_mock_user(pid) for pid in ids]
    )
    dto = _mock_group_dto(creator.id, [m1, m2], name="Team Chat")
    uow.chats.create_group = AsyncMock(return_value=dto)
    svc = _svc(uow)

    first, second, third = _patched_side_effects()
    with first, second, third:
        result = await svc.create_group(creator, "Team Chat", [m1, m2], "en")

    assert result.chat_type == "group"
    assert result.name == "Team Chat"
    assert result.created_by == creator.id
    assert len(result.participants) == 3
    uow.chats.create_group.assert_awaited_once()
    uow.commit.assert_awaited_once()


def _fake_lock_cache():
    lock = SimpleNamespace(
        acquire=AsyncMock(return_value=True),
        release=AsyncMock(),
    )
    client = SimpleNamespace(lock=MagicMock(return_value=lock))
    return SimpleNamespace(_get_client=AsyncMock(return_value=client))


def _db_svc(db_session):
    return ChatCreationService(
        uow_from_session(db_session), db_session, _fake_lock_cache()
    )


async def _set_account_state(db_session, user: User, account_state: str) -> None:
    values: dict[str, object] = {"is_active": False}
    if account_state == "erased":
        values["hashed_password"] = ANONYMIZED_USER_CREDENTIAL
    await db_session.execute(update(User).where(User.id == user.id).values(**values))
    await db_session.commit()
    await db_session.refresh(user)


@pytest.mark.asyncio
@pytest.mark.parametrize("account_state", ["deactivated", "erased"])
async def test_create_chat_rejects_inactive_or_erased_target_user(
    db_session, user_factory, account_state
):
    creator = await user_factory()
    target = await user_factory()
    await _set_account_state(db_session, target, account_state)
    await db_session.refresh(creator)
    svc = _db_svc(db_session)

    first, second, third = _patched_side_effects()
    with first, second, third, pytest.raises(HTTPException) as exc:
        await svc.create_chat(creator, target.id, "en")

    assert exc.value.status_code == 404
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 0


@pytest.mark.asyncio
async def test_create_chat_accepts_active_user_without_profile(
    db_session, user_factory
):
    creator = await user_factory(full_name="Creator")
    peer = await user_factory()
    await db_session.execute(delete(UserProfile).where(UserProfile.user_id == peer.id))
    await db_session.commit()
    await db_session.refresh(creator)
    await db_session.refresh(peer)
    svc = _db_svc(db_session)

    first, second, third = _patched_side_effects()
    with first, second, third:
        result = await svc.create_chat(creator, peer.id, "en")

    by_id = {participant.id: participant for participant in result.participants}
    assert result.chat_type == "dm"
    assert set(by_id) == {creator.id, peer.id}
    assert by_id[peer.id].full_name is None
    assert by_id[peer.id].is_active is True
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("account_state", ["deactivated", "erased"])
async def test_create_group_rejects_inactive_or_erased_member(
    db_session, user_factory, account_state
):
    creator = await user_factory()
    active_member = await user_factory()
    target = await user_factory()
    await _set_account_state(db_session, target, account_state)
    await db_session.refresh(creator)
    await db_session.refresh(active_member)
    svc = _db_svc(db_session)

    first, second, third = _patched_side_effects()
    with first, second, third, pytest.raises(HTTPException) as exc:
        await svc.create_group(creator, "Team", [active_member.id, target.id], "en")

    assert exc.value.status_code == 404
    assert await db_session.scalar(select(func.count()).select_from(Chat)) == 0


@pytest.mark.asyncio
async def test_create_group_accepts_active_user_without_profile(
    db_session, user_factory
):
    creator = await user_factory(full_name="Creator")
    with_profile = await user_factory(full_name="Active Member")
    profileless = await user_factory()
    await db_session.execute(
        delete(UserProfile).where(UserProfile.user_id == profileless.id)
    )
    await db_session.commit()
    await db_session.refresh(creator)
    await db_session.refresh(with_profile)
    await db_session.refresh(profileless)
    svc = _db_svc(db_session)

    first, second, third = _patched_side_effects()
    with first, second, third:
        result = await svc.create_group(
            creator, "Team", [with_profile.id, profileless.id], "en"
        )

    by_id = {participant.id: participant for participant in result.participants}
    assert result.chat_type == "group"
    assert set(by_id) == {creator.id, with_profile.id, profileless.id}
    assert by_id[profileless.id].full_name is None
    assert by_id[profileless.id].is_active is True
    assert by_id[with_profile.id].full_name == "Active Member"
