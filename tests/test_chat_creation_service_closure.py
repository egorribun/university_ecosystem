from __future__ import annotations

import asyncio
import uuid
from contextlib import contextmanager
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.core.config import settings
from app.core.exceptions import BusinessRuleViolation
from app.schemas.chat import GroupChatCreate, PresenceStatus
from app.services.chat.creation_service import ChatCreationService


def _user(user_id: uuid.UUID | None = None) -> SimpleNamespace:
    return SimpleNamespace(id=user_id or uuid.uuid4())


def _participant(user_id: uuid.UUID) -> SimpleNamespace:
    return SimpleNamespace(
        id=user_id,
        email=f"user-{user_id.hex[:8]}@example.com",
        full_name="User",
        avatar_url=None,
        is_active=True,
    )


def _chat(participants: list[SimpleNamespace], *, chat_type="dm") -> SimpleNamespace:
    now = datetime.now(UTC)
    return SimpleNamespace(
        id=uuid.uuid4(),
        chat_type=chat_type,
        name=None,
        created_by=None,
        participants=participants,
        created_at=now,
        updated_at=now,
    )


def _uow() -> MagicMock:
    uow = MagicMock()
    uow.chats = MagicMock()
    uow.chats.get_message_sender_profiles = AsyncMock(return_value={})
    uow.commit = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    return uow


def _cache(*, lock: AsyncMock, wrapped: bool = False) -> SimpleNamespace:
    client = MagicMock()
    lock_object = SimpleNamespace(
        acquire=lock,
        release=AsyncMock(),
    )
    client.lock.return_value = lock_object
    backend = SimpleNamespace(
        _get_client=AsyncMock(return_value=client), _test_lock=lock_object
    )
    if wrapped:
        return SimpleNamespace(l2=backend)
    return backend


@pytest.mark.asyncio
async def test_create_chat_rejects_missing_self_and_missing_participant():
    uow = _uow()
    service = ChatCreationService(uow, AsyncMock(), MagicMock())
    user = _user()

    with pytest.raises(HTTPException) as missing:
        await service.create_chat(user, None, "en")
    assert missing.value.status_code == 400

    with pytest.raises(HTTPException) as self_chat:
        await service.create_chat(user, user.id, "en")
    assert self_chat.value.status_code == 400

    uow.chats.get_user_not_erased = AsyncMock(return_value=None)
    uow.chats.find_existing_dm = AsyncMock(return_value=None)
    with pytest.raises(HTTPException) as not_found:
        await service.create_chat(user, uuid.uuid4(), "en")
    assert not_found.value.status_code == 404


@pytest.mark.asyncio
async def test_create_chat_requires_redis_backend_and_valid_ids():
    user = _user()
    participant_id = uuid.uuid4()
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(
        return_value=_participant(participant_id or uuid.uuid4())
    )

    no_backend = ChatCreationService(uow, AsyncMock(), SimpleNamespace())
    with pytest.raises(RuntimeError, match="Redis-backed"):
        await no_backend.create_chat(user, participant_id, "en")

    invalid_user = SimpleNamespace(id=None)
    lock = AsyncMock(return_value=True)
    service = ChatCreationService(uow, AsyncMock(), _cache(lock=lock))
    with pytest.raises(BusinessRuleViolation, match="invalid_participants"):
        await service.create_chat(invalid_user, participant_id, "en")


@pytest.mark.asyncio
async def test_create_chat_lock_timeout_and_release_failure():
    user = _user()
    participant_id = uuid.uuid4()
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(
        return_value=_participant(participant_id or uuid.uuid4())
    )

    lock = AsyncMock(return_value=False)
    service = ChatCreationService(uow, AsyncMock(), _cache(lock=lock))
    with pytest.raises(HTTPException) as not_acquired:
        await service.create_chat(user, participant_id, "en")
    assert not_acquired.value.status_code == 400

    timeout_lock = AsyncMock(side_effect=TimeoutError)
    timeout_service = ChatCreationService(
        uow, AsyncMock(), _cache(lock=timeout_lock, wrapped=True)
    )
    with pytest.raises(HTTPException) as timed_out:
        await timeout_service.create_chat(user, participant_id, "en")
    assert timed_out.value.status_code == 400


@pytest.mark.asyncio
async def test_create_chat_returns_existing_chat_and_releases_lock():
    user = _user()
    participant_id = uuid.uuid4()
    participant = _participant(participant_id)
    existing = _chat([_participant(user.id), participant])
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(return_value=participant)
    uow.chats.find_existing_dm = AsyncMock(return_value=existing)
    lock = AsyncMock(return_value=True)
    cache = _cache(lock=lock)
    lock_object = cache._test_lock

    result = await ChatCreationService(uow, AsyncMock(), cache).create_chat(
        user, participant_id, "en"
    )
    assert result.id == existing.id
    lock_object.release.assert_awaited_once()
    uow.chats.create_chat.assert_not_called()


@pytest.mark.asyncio
async def test_create_chat_creates_and_hydrates_presence():
    user = _user()
    participant_id = uuid.uuid4()
    people = [_participant(user.id), _participant(participant_id)]
    created = _chat(people)
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(return_value=people[1])
    uow.chats.find_existing_dm = AsyncMock(return_value=None)
    uow.chats.create_chat = AsyncMock(return_value=created)
    lock = AsyncMock(return_value=True)
    cache = _cache(lock=lock)

    with (
        patch(
            "app.services.chat.creation_service.invalidate_chat_participants_cache",
            new_callable=AsyncMock,
        ) as invalidate_chat,
        patch(
            "app.services.chat.creation_service.invalidate_presence_audience_cache",
            new_callable=AsyncMock,
        ) as invalidate_audience,
        patch(
            "app.services.chat.creation_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={people[0].id: PresenceStatus(active=True)},
        ),
    ):
        result = await ChatCreationService(uow, "db", cache).create_chat(
            user, participant_id, "en"
        )

    assert result.presence[people[0].id].active is True
    assert result.presence[people[1].id].active is False
    invalidate_chat.assert_awaited_once_with(created.id)
    invalidate_audience.assert_awaited_once_with(user.id, participant_id)
    uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_create_group_rejects_too_many_and_missing_member():
    creator = _user()
    uow = _uow()
    service = ChatCreationService(uow, AsyncMock(), MagicMock())

    with pytest.raises(HTTPException) as too_many:
        await service.create_group(
            creator, "Team", [uuid.uuid4() for _ in range(100)], "en"
        )
    assert too_many.value.status_code == 400

    uow.chats.get_users_not_erased = AsyncMock(return_value=[])
    with pytest.raises(HTTPException) as missing:
        await service.create_group(creator, "Team", [uuid.uuid4(), uuid.uuid4()], "en")
    assert missing.value.status_code == 404


@pytest.mark.asyncio
async def test_create_group_deduplicates_creator_and_members():
    creator = _user()
    first_id, second_id = uuid.uuid4(), uuid.uuid4()
    members = [_participant(first_id), _participant(second_id)]
    created = _chat([_participant(creator.id), *members], chat_type="group")
    created.name = "Clean Team"
    created.created_by = creator.id
    uow = _uow()
    uow.chats.get_users_not_erased = AsyncMock(return_value=members)
    uow.chats.create_group = AsyncMock(return_value=created)
    service = ChatCreationService(uow, "db", MagicMock())

    with (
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
    ):
        result = await service.create_group(
            creator,
            "  Clean Team  ",
            [creator.id, first_id, first_id, second_id],
            "en",
        )

    assert result.name == "Clean Team"
    uow.chats.get_users_not_erased.assert_awaited_once_with([first_id, second_id])
    uow.chats.create_group.assert_awaited_once_with(creator, "Clean Team", members)


@contextmanager
def _quiet_fan_out(presence: dict | None = None):
    """Replace cache invalidation and presence reads; yield the three doubles."""
    module = "app.services.chat.creation_service"
    with (
        patch(f"{module}.invalidate_chat_participants_cache", AsyncMock()) as chat,
        patch(f"{module}.invalidate_presence_audience_cache", AsyncMock()) as audience,
        patch(
            f"{module}.build_presence_map", AsyncMock(return_value=presence or {})
        ) as lookup,
    ):
        yield chat, audience, lookup


def _dm_setup(user, participant_id, *, existing=None, created=None, acquire=None):
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(
        return_value=_participant(participant_id or uuid.uuid4())
    )
    uow.chats.find_existing_dm = AsyncMock(return_value=existing)
    uow.chats.create_chat = AsyncMock(return_value=created)
    cache = _cache(lock=acquire or AsyncMock(return_value=True))
    session = AsyncMock()
    return ChatCreationService(uow, session, cache), cache, session


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("other", "acquire", "status", "detail"),
    [
        ("none", None, 400, "A participant is required"),
        ("self", None, 400, "You cannot create a chat with yourself"),
        ("unknown", None, 404, "User not found"),
        (
            "known",
            AsyncMock(return_value=False),
            400,
            "The chat is being created by another request, please retry",
        ),
        (
            "known",
            AsyncMock(side_effect=TimeoutError),
            400,
            "The chat is being created by another request, please retry",
        ),
    ],
)
async def test_a_refused_direct_chat_says_why_in_the_callers_language(
    other, acquire, status, detail
):
    user = _user()
    participant_id = {"none": None, "self": user.id}.get(other, uuid.uuid4())
    service, _, _ = _dm_setup(user, participant_id, acquire=acquire)
    if other == "unknown":
        service.repository.get_user_not_erased = AsyncMock(return_value=None)

    with pytest.raises(HTTPException) as refused:
        await service.create_chat(user, participant_id, "en")

    assert (refused.value.status_code, refused.value.detail) == (status, detail)
    service.repository.create_chat.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_cache_without_redis_cannot_guard_a_direct_chat():
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(return_value=_participant(uuid.uuid4()))
    service = ChatCreationService(uow, AsyncMock(), object())

    with pytest.raises(RuntimeError) as refused:
        await service.create_chat(_user(), uuid.uuid4(), "en")

    assert str(refused.value) == (
        "ChatCreationService requires a Redis-backed cache for distributed locks."
    )


@pytest.mark.asyncio
async def test_one_bounded_lock_per_pair_guards_the_direct_chat():
    low, high = uuid.UUID(int=1), uuid.UUID(int=2)
    user = _user(high)
    existing = _chat([_participant(high), _participant(low)])
    service, cache, _ = _dm_setup(user, low, existing=existing)
    await service.create_chat(user, low, "en")

    client = await cache._get_client()
    client.lock.assert_called_once_with(
        f"chat_init:{low}:{high}", timeout=10, blocking_timeout=4
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("found", ["existing", "new"])
async def test_a_direct_chat_answer_carries_the_stored_fields(found):
    user = _user()
    participant_id = uuid.uuid4()
    stored = _chat(
        [_participant(user.id), _participant(participant_id)], chat_type="group"
    )
    stored.name, stored.created_by = "Stored name", user.id
    service, cache, session = _dm_setup(
        user,
        participant_id,
        **{"existing" if found == "existing" else "created": stored},
    )
    # A lock that cannot be released any more does not fail the request.
    cache._test_lock.release.side_effect = RuntimeError("lock expired")

    with _quiet_fan_out({participant_id: PresenceStatus(active=True)}) as doubles:
        result = await service.create_chat(user, participant_id, "en")

    assert (result.id, result.chat_type, result.name, result.created_by) == (
        stored.id,
        "group",
        "Stored name",
        user.id,
    )
    cache._test_lock.release.assert_awaited_once_with()
    if found == "new":
        chat_cache, audience_cache, lookup = doubles
        chat_cache.assert_awaited_once_with(stored.id)
        audience_cache.assert_awaited_once_with(user.id, participant_id)
        lookup.assert_awaited_once_with([user.id, participant_id], db=session)
        assert {key: value.active for key, value in result.presence.items()} == {
            user.id: False,
            participant_id: True,
        }


@pytest.mark.asyncio
async def test_a_new_group_announces_itself_and_shows_who_is_online():
    creator = _user()
    first_id, second_id = uuid.uuid4(), uuid.uuid4()
    members = [_participant(first_id), _participant(second_id)]
    created = _chat([_participant(creator.id), *members], chat_type="group")
    created.name, created.created_by = "Team", creator.id
    uow = _uow()
    uow.chats.get_users_not_erased = AsyncMock(return_value=members[::-1])
    uow.chats.create_group = AsyncMock(return_value=created)
    session = AsyncMock()
    everyone = [creator.id, first_id, second_id]

    with _quiet_fan_out({second_id: PresenceStatus(active=True)}) as doubles:
        result = await ChatCreationService(uow, session, MagicMock()).create_group(
            creator, "Team", [first_id, second_id], "en"
        )

    chat_cache, audience_cache, lookup = doubles
    chat_cache.assert_awaited_once_with(created.id)
    audience_cache.assert_awaited_once_with(*everyone)
    lookup.assert_awaited_once_with(everyone, db=session)
    uow.chats.create_group.assert_awaited_once_with(creator, "Team", members)
    assert (result.id, result.chat_type, result.name, result.created_by) == (
        created.id,
        "group",
        "Team",
        creator.id,
    )
    assert {key: value.active for key, value in result.presence.items()} == {
        creator.id: False,
        first_id: False,
        second_id: True,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "members", "found", "status", "detail"),
    [
        ("  ", 2, 2, 400, "Требуется название группы"),
        ("Team", 1, 1, 400, "Участников в группе должно быть не менее 3"),
        ("Team", 100, 100, 400, "Участников в группе не может быть более 100"),
        ("Team", 2, 1, 404, "Пользователь не найден"),
    ],
)
async def test_a_refused_group_says_why_in_the_callers_language(
    name, members, found, status, detail
):
    ids = [uuid.uuid4() for _ in range(members)]
    uow = _uow()
    uow.chats.get_users_not_erased = AsyncMock(
        return_value=[_participant(pid) for pid in ids[:found]]
    )
    service = ChatCreationService(uow, AsyncMock(), MagicMock())

    with pytest.raises(HTTPException) as refused:
        await service.create_group(_user(), name, ids, "ru")

    assert (refused.value.status_code, refused.value.detail) == (status, detail)
    uow.chats.create_group.assert_not_called()


@pytest.mark.asyncio
async def test_a_lock_that_was_never_taken_is_not_released():
    user = _user()
    participant_id = uuid.uuid4()
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(return_value=_participant(participant_id))
    cache = _cache(lock=AsyncMock(side_effect=TimeoutError))

    with pytest.raises(HTTPException) as timed_out:
        await ChatCreationService(uow, AsyncMock(), cache).create_chat(
            user, participant_id, "en"
        )

    assert timed_out.value.detail == (
        "The chat is being created by another request, please retry"
    )
    cache._test_lock.release.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_stuck_lookup_is_given_up_and_the_lock_released(monkeypatch):
    """The work under the lock is bounded, so the lock cannot be held for ever."""
    user = _user()
    participant_id = uuid.uuid4()
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(return_value=_participant(participant_id))
    cache = _cache(lock=AsyncMock(return_value=True))
    loop = asyncio.get_running_loop()
    real_time = loop.time
    skipped = [0.0]
    monkeypatch.setattr(loop, "time", lambda: real_time() + skipped[0])

    async def stuck(*_args):
        skipped[0] += 6.0
        for _ in range(3):
            await asyncio.sleep(0)
        return None

    uow.chats.find_existing_dm = stuck

    with pytest.raises(HTTPException) as timed_out:
        await ChatCreationService(uow, AsyncMock(), cache).create_chat(
            user, participant_id, "en"
        )

    assert timed_out.value.status_code == 400
    uow.chats.create_chat.assert_not_called()
    cache._test_lock.release.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_user_without_an_identifier_cannot_open_a_chat():
    participant_id = uuid.uuid4()
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(return_value=_participant(participant_id))
    service = ChatCreationService(
        uow, AsyncMock(), _cache(lock=AsyncMock(return_value=True))
    )

    with pytest.raises(BusinessRuleViolation) as refused:
        await service.create_chat(SimpleNamespace(id=None), participant_id, "en")

    assert refused.value.message == "errors.chat.invalid_participants"


@pytest.mark.asyncio
async def test_a_new_chat_is_answered_as_it_was_stored():
    user = _user()
    participant_id = uuid.uuid4()
    people = [_participant(user.id), _participant(participant_id)]
    created = _chat(people)
    created.name = "Stored name"
    created.created_by = user.id
    uow = _uow()
    uow.chats.get_user_not_erased = AsyncMock(return_value=people[1])
    uow.chats.find_existing_dm = AsyncMock(return_value=None)
    uow.chats.create_chat = AsyncMock(return_value=created)

    with (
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
    ):
        result = await ChatCreationService(
            uow, "db", _cache(lock=AsyncMock(return_value=True))
        ).create_chat(user, participant_id, "en")

    assert (result.id, result.chat_type, result.name, result.created_by) == (
        created.id,
        "dm",
        "Stored name",
        user.id,
    )
    assert (result.created_at, result.updated_at) == (
        created.created_at,
        created.updated_at,
    )
    assert [person.id for person in result.participants] == [user.id, participant_id]


def test_the_group_request_refuses_more_names_than_a_group_holds():
    names = [uuid.uuid4() for _ in range(settings.chat_group_max_members + 1)]

    GroupChatCreate(name="Team", participant_ids=names[1:])
    with pytest.raises(ValidationError, match="participant_ids"):
        GroupChatCreate(name="Team", participant_ids=names)
