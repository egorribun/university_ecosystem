"""Comprehensive tests for app/services/chat/query_service.py.

Covers: get_chats, get_chat_details, get_messages — validation,
presence enrichment, pagination, and edge cases.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.core.localization import translate
from app.schemas.chat import ChatParticipant, MessageResponse, PresenceStatus
from app.services.chat.query_service import ChatQueryService

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _mock_user(role: str = "student") -> MagicMock:
    user = MagicMock()
    user.id = uuid.uuid4()
    user.email = "test@example.com"
    user.role = role
    return user


def _mock_chat(
    *participant_ids: uuid.UUID,
    chat_type: str = "dm",
    name: str | None = None,
    created_by: uuid.UUID | None = None,
):
    chat = MagicMock()
    chat.id = uuid.uuid4()
    chat.created_at = datetime.now(UTC)
    chat.updated_at = datetime.now(UTC)
    # Explicit so the MagicMock auto-attr isn't fed into the
    # ChatResponse str/UUID fields (the / replied_to trap → 500).
    chat.chat_type = chat_type
    chat.name = name
    chat.created_by = created_by
    participants = []
    for pid in participant_ids:
        p = MagicMock()
        p.id = pid
        p.email = f"user-{pid.hex[:6]}@example.com"
        p.full_name = f"User {pid.hex[:6]}"
        p.avatar_url = None
        p.is_active = True
        participants.append(p)
    chat.participants = participants
    return chat


def _mock_message(chat_id: uuid.UUID, sender_id: uuid.UUID):
    msg = MagicMock()
    msg.id = uuid.uuid4()
    msg.chat_id = chat_id
    msg.sender_id = sender_id
    msg.content = "Test message"
    msg.created_at = datetime.now(UTC)
    msg.read_status = False
    msg.read_at = None  # Explicit so MagicMock auto-attr doesn't break MessageResponse
    # Explicit so the MagicMock auto-attr isn't a non-str stand-in that
    # MessageResponse.forwarded_from_name (str | None) rejects.
    msg.forwarded_from_name = None
    msg.sender = None
    msg.attachments = []
    # Explicit so the auto-MagicMock attr isn't a truthy stand-in that
    # ReplyPreview.from_message would try to build a quote preview from.
    msg.replied_to = None
    return msg


# ---------------------------------------------------------------------------
# get_chats
# ---------------------------------------------------------------------------


class TestGetChats:
    @pytest.mark.asyncio
    async def test_empty_chats(self):
        repo = MagicMock()
        repo.get_chats_for_user = AsyncMock(return_value=([], False, None))
        repo.get_last_messages = AsyncMock(return_value={})

        session = AsyncMock()
        svc = ChatQueryService(session, repo)
        user = _mock_user()

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={},
        ):
            result = await svc.get_chats(user, None, 20)

        assert result.items == []
        assert result.has_more is False

    @pytest.mark.asyncio
    async def test_with_chats_and_messages(self):
        from app.schemas.chat import MessageResponse

        user = _mock_user()
        chat = _mock_chat(user.id)
        msg_id = uuid.uuid4()

        row = (chat, 2, msg_id)  # (chat, unread_count, last_message_id)
        repo = MagicMock()
        repo.get_chats_for_user = AsyncMock(return_value=([row], False, None))
        repo.get_user_display_names = AsyncMock(return_value={})

        last_msg = MessageResponse(
            id=msg_id,
            chat_id=chat.id,
            sender_id=user.id,
            content="Last",
            created_at=datetime.now(UTC),
            read_status=False,
            sender=None,
            attachments=[],
        )
        repo.get_last_messages = AsyncMock(return_value={msg_id: last_msg})

        session = AsyncMock()
        svc = ChatQueryService(session, repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={user.id: PresenceStatus(active=True)},
        ):
            result = await svc.get_chats(user, None, 20)

        assert len(result.items) == 1
        assert result.items[0].unread_count == 2
        repo.get_last_messages.assert_awaited_once_with([msg_id], user_id=user.id)

    @pytest.mark.asyncio
    async def test_chat_list_resolves_profile_names_for_participants(self):
        user = _mock_user()
        peer_id = uuid.uuid4()
        chat = _mock_chat(user.id, peer_id)
        repo = MagicMock()
        repo.get_chats_for_user = AsyncMock(
            return_value=([(chat, 0, None)], False, None)
        )
        repo.get_last_messages = AsyncMock(return_value={})
        repo.get_user_display_names = AsyncMock(
            return_value={user.id: "Student Example", peer_id: "Peer Example"}
        )

        svc = ChatQueryService(AsyncMock(), repo)
        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={},
        ):
            result = await svc.get_chats(user, None, 20)

        participants = {
            participant.id: participant for participant in result.items[0].participants
        }
        assert participants[peer_id].full_name == "Peer Example"
        repo.get_user_display_names.assert_awaited_once()
        assert set(repo.get_user_display_names.await_args.args[0]) == {user.id, peer_id}

    @pytest.mark.asyncio
    async def test_with_no_last_message(self):
        user = _mock_user()
        chat = _mock_chat(user.id)
        row = (chat, 0, None)  # no last message

        repo = MagicMock()
        repo.get_chats_for_user = AsyncMock(return_value=([row], False, None))
        repo.get_last_messages = AsyncMock(return_value={})
        repo.get_user_display_names = AsyncMock(return_value={})

        session = AsyncMock()
        svc = ChatQueryService(session, repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={user.id: PresenceStatus(active=False)},
        ):
            result = await svc.get_chats(user, None, 20)

        assert len(result.items) == 1
        assert result.items[0].last_message is None


# ---------------------------------------------------------------------------
# get_chat_details
# ---------------------------------------------------------------------------


class TestGetChatDetails:
    @pytest.mark.asyncio
    async def test_success(self):
        user = _mock_user()
        chat = _mock_chat(user.id)

        repo = MagicMock()
        repo.get_message_sender_profiles = AsyncMock(
            return_value={user.id: ("Profile Name", "/static/avatar.png")}
        )
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_unread_count = AsyncMock(return_value=3)
        repo.get_last_message = AsyncMock(return_value=None)
        repo.get_user_display_names = AsyncMock()

        session = AsyncMock()
        svc = ChatQueryService(session, repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={user.id: PresenceStatus(active=True)},
        ):
            result = await svc.get_chat_details(chat.id, user, "en")

        assert result.id == chat.id
        assert result.unread_count == 3
        repo.get_message_sender_profiles.assert_awaited_once_with([user.id])
        assert [p.avatar_url for p in result.participants] == ["/static/avatar.png"]
        repo.get_unread_count.assert_awaited_once_with(chat.id, user.id, chat.chat_type)
        repo.get_last_message.assert_awaited_once_with(chat.id, user_id=user.id)
        # Names and avatars come from the one profile query.
        repo.get_user_display_names.assert_not_awaited()
        assert [p.full_name for p in result.participants] == ["Profile Name"]

    @pytest.mark.asyncio
    async def test_returns_group_identity(self):
        # Get_chat_details must surface chat_type/name/created_by
        # (the 5-site fan-out: a missed site silently renders a group as
        # a nameless DM with no error).
        user = _mock_user()
        created_by = uuid.uuid4()
        chat = _mock_chat(
            user.id, chat_type="group", name="Team Chat", created_by=created_by
        )

        repo = MagicMock()
        repo.get_message_sender_profiles = AsyncMock(return_value={})
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_unread_count = AsyncMock(return_value=0)
        repo.get_last_message = AsyncMock(return_value=None)
        # A group detail-fetch queries per-member read receipts.
        repo.get_read_receipts = AsyncMock(return_value=[])

        svc = ChatQueryService(AsyncMock(), repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={},
        ):
            result = await svc.get_chat_details(chat.id, user, "en")

        assert result.chat_type == "group"
        assert result.name == "Team Chat"
        assert result.created_by == created_by
        assert result.read_receipts == []

    @pytest.mark.asyncio
    async def test_group_populates_read_receipts(self):
        # Get_chat_details folds the repo's per-member read receipts
        # into ChatResponse.read_receipts (the FE "seen by N" source).
        user = _mock_user()
        reader = uuid.uuid4()
        read_at = datetime.now(UTC)
        chat = _mock_chat(user.id, chat_type="group", name="Team", created_by=user.id)

        repo = MagicMock()
        repo.get_message_sender_profiles = AsyncMock(return_value={})
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_unread_count = AsyncMock(return_value=0)
        repo.get_last_message = AsyncMock(return_value=None)
        repo.get_read_receipts = AsyncMock(return_value=[(reader, read_at)])

        svc = ChatQueryService(AsyncMock(), repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={},
        ):
            result = await svc.get_chat_details(chat.id, user, "en")

        repo.get_read_receipts.assert_awaited_once_with(chat.id)
        assert len(result.read_receipts) == 1
        assert result.read_receipts[0].user_id == reader
        assert result.read_receipts[0].last_read_at == read_at

    @pytest.mark.asyncio
    async def test_not_found(self):
        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=None)

        svc = ChatQueryService(AsyncMock(), repo)
        user = _mock_user()

        with pytest.raises(Exception):  # noqa: B017
            await svc.get_chat_details(uuid.uuid4(), user, "en")

    @pytest.mark.asyncio
    async def test_not_participant(self):
        user = _mock_user()
        other = _mock_user()
        chat = _mock_chat(other.id)  # user is NOT participant

        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=chat)

        svc = ChatQueryService(AsyncMock(), repo)

        with pytest.raises(Exception):  # noqa: B017
            await svc.get_chat_details(chat.id, user, "en")


# ---------------------------------------------------------------------------
# get_messages
# ---------------------------------------------------------------------------


class TestGetMessages:
    @pytest.mark.asyncio
    async def test_success(self):
        user = _mock_user()
        chat = _mock_chat(user.id)
        msg = _mock_message(chat.id, user.id)

        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_messages = AsyncMock(return_value=([msg], False, None))
        repo.get_message_sender_profiles = AsyncMock(
            return_value={user.id: ("Test author", "/static/test-author.png")}
        )

        session = AsyncMock()
        svc = ChatQueryService(session, repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={user.id: PresenceStatus(active=True)},
        ) as presence_mock:
            result = await svc.get_messages(chat.id, user, None, 20, "en")

        assert len(result.items) == 1
        assert result.has_more is False
        repo.get_messages.assert_awaited_once_with(chat.id, None, 20, user_id=user.id)
        repo.get_message_sender_profiles.assert_awaited_once_with([user.id])
        presence_mock.assert_awaited_once_with({user.id}, db=session)
        assert result.items[0].sender is not None
        assert result.items[0].sender.model_dump() == {
            "id": user.id,
            "full_name": "Test author",
            "avatar_url": "/static/test-author.png",
        }

    @pytest.mark.asyncio
    async def test_empty_messages(self):
        user = _mock_user()
        chat = _mock_chat(user.id)

        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_messages = AsyncMock(return_value=([], False, None))
        repo.get_message_sender_profiles = AsyncMock(return_value={})

        session = AsyncMock()
        svc = ChatQueryService(session, repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={},
        ):
            result = await svc.get_messages(chat.id, user, None, 20, "en")

        assert result.items == []
        repo.get_message_sender_profiles.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_not_participant(self):
        user = _mock_user()
        other = _mock_user()
        chat = _mock_chat(other.id)

        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_messages = AsyncMock(return_value=([], False, None))
        repo.get_message_sender_profiles = AsyncMock(return_value={})

        svc = ChatQueryService(AsyncMock(), repo)

        with pytest.raises(Exception):  # noqa: B017
            await svc.get_messages(chat.id, user, None, 20, "en")
        repo.get_messages.assert_not_awaited()
        repo.get_message_sender_profiles.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_chat_not_found(self):
        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=None)

        svc = ChatQueryService(AsyncMock(), repo)
        user = _mock_user()

        with pytest.raises(Exception):  # noqa: B017
            await svc.get_messages(uuid.uuid4(), user, None, 20, "en")

    @pytest.mark.asyncio
    async def test_with_pagination(self):
        user = _mock_user()
        chat = _mock_chat(user.id)
        msgs = [_mock_message(chat.id, user.id) for _ in range(3)]

        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_messages = AsyncMock(return_value=(msgs, True, "cursor-abc"))
        repo.get_message_sender_profiles = AsyncMock(return_value={})

        session = AsyncMock()
        svc = ChatQueryService(session, repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={user.id: PresenceStatus()},
        ):
            result = await svc.get_messages(chat.id, user, None, 3, "en")

        assert len(result.items) == 3
        assert result.has_more is True
        assert result.next_cursor == "cursor-abc"

    @pytest.mark.asyncio
    async def test_get_messages_surfaces_read_at(self):
        # Regression — get_messages constructs MessageResponse
        # field-by-field and originally OMITTED read_at, so it defaulted to None
        # even when the DB row had a timestamp (the seen-marker never showed on
        # refetch). This asserts read_at now flows through.
        user = _mock_user()
        chat = _mock_chat(user.id)
        msg = _mock_message(chat.id, user.id)
        read_at = datetime(2026, 5, 30, 14, 32, tzinfo=UTC)
        msg.read_status = True
        msg.read_at = read_at

        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_messages = AsyncMock(return_value=([msg], False, None))
        repo.get_message_sender_profiles = AsyncMock(return_value={})

        svc = ChatQueryService(AsyncMock(), repo)
        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={},
        ):
            result = await svc.get_messages(chat.id, user, None, 20, "en")

        assert result.items[0].read_at == read_at

    @pytest.mark.asyncio
    async def test_sender_profiles_are_batched_for_unique_page_senders(self):
        user = _mock_user()
        first_sender = _mock_user()
        second_sender = _mock_user()
        chat = _mock_chat(user.id, first_sender.id, second_sender.id)
        messages = [
            _mock_message(chat.id, first_sender.id),
            _mock_message(chat.id, second_sender.id),
            _mock_message(chat.id, first_sender.id),
        ]
        repo = MagicMock()
        repo.get_by_id = AsyncMock(return_value=chat)
        repo.get_messages = AsyncMock(return_value=(messages, False, None))
        repo.get_message_sender_profiles = AsyncMock(
            return_value={
                first_sender.id: ("First sender", "/first.png"),
                second_sender.id: (None, None),
            }
        )
        svc = ChatQueryService(AsyncMock(), repo)

        with patch(
            "app.services.chat.query_service.build_presence_map",
            new_callable=AsyncMock,
            return_value={},
        ):
            result = await svc.get_messages(chat.id, user, None, 3, "en")

        repo.get_message_sender_profiles.assert_awaited_once()
        requested_ids = repo.get_message_sender_profiles.await_args.args[0]
        assert len(requested_ids) == 2
        assert set(requested_ids) == {first_sender.id, second_sender.id}
        senders = [item.sender for item in result.items]
        assert all(sender is not None for sender in senders)
        assert [sender.full_name for sender in senders if sender is not None] == [
            "First sender",
            None,
            "First sender",
        ]


def test_participant_projection_does_not_read_private_email():
    class Participant:
        id = uuid.uuid4()
        full_name = "Public Name"
        avatar_url = None
        is_active = True

        @property
        def email(self) -> str:
            raise AssertionError("Private email must not be read")

    participant = ChatParticipant.model_validate(Participant())
    assert participant.model_dump()["email"] == ""


def test_participant_email_stays_redacted_for_explicit_and_copied_values():
    participant = ChatParticipant.model_validate(
        {
            "id": uuid.uuid4(),
            "is_active": True,
            "__chat_redacted_email__": "private@example.com",
        }
    )
    assert participant.email == ""
    assert participant.model_dump()["email"] == ""
    with pytest.raises(ValidationError):
        participant.email = "private@example.com"
    copied = participant.model_copy(update={"email": "private@example.com"})
    assert copied.model_dump()["email"] == ""
    assert (
        "email"
        not in ChatParticipant.model_json_schema(mode="validation")["properties"]
    )
    with pytest.raises(ValidationError):
        ChatParticipant.model_validate(
            {"id": uuid.uuid4(), "is_active": True, "email": "private@example.com"}
        )


def test_message_sender_output_filters_legacy_producer_fields():
    sender_id = uuid.uuid4()
    sender_values = {
        "id": sender_id,
        "email": "private@example.com",
        "full_name": "Public Name",
        "avatar_url": "/static/public.png",
        "is_active": False,
    }
    now = datetime.now(UTC)

    participant_values = {k: v for k, v in sender_values.items() if k != "email"}
    for sender in (
        sender_values,
        ChatParticipant(**participant_values),
    ):
        response = MessageResponse(
            id=uuid.uuid4(),
            chat_id=uuid.uuid4(),
            sender_id=sender_id,
            content="Message",
            created_at=now,
            read_status=False,
            sender=sender,
        )

        assert response.sender is not None
        public_sender = response.model_dump()["sender"]
        assert public_sender == {
            "id": sender_id,
            "full_name": "Public Name",
            "avatar_url": "/static/public.png",
        }
        assert "email" not in public_sender
        assert "is_active" not in public_sender


@pytest.mark.parametrize("operation", ["details", "messages", "reactors"])
async def test_outsiders_are_refused_in_their_language(operation: str) -> None:
    viewer = _mock_user()
    chat = _mock_chat(uuid.uuid4())
    repository = MagicMock()
    repository.get_by_id = AsyncMock(return_value=chat)
    service = ChatQueryService(AsyncMock(), repository)
    call = {
        "details": lambda: service.get_chat_details(chat.id, viewer, "ru"),
        "messages": lambda: service.get_messages(chat.id, viewer, None, 5, "ru"),
        "reactors": lambda: service.get_reactors(
            chat.id, uuid.uuid4(), "👍", viewer, "ru"
        ),
    }[operation]

    with pytest.raises(HTTPException) as refused:
        await call()

    assert (refused.value.status_code, refused.value.detail) == (
        403,
        translate("errors.chat.not_participant", locale="ru"),
    )


@pytest.mark.asyncio
async def test_get_messages_reads_uncommitted_presence_from_request_session(
    db_session, user_factory
) -> None:
    from app.models.auth import ActiveSession
    from app.models.chat import Chat, Message
    from app.repositories.chat_repository import ChatRepository

    sender = await user_factory(full_name="Sender User")
    chat = Chat(chat_type="dm", participants=[sender])
    db_session.add(chat)
    await db_session.flush()
    msg = Message(chat_id=chat.id, sender_id=sender.id, content="Hello")
    db_session.add(msg)
    await db_session.commit()

    seen_at = datetime(2030, 3, 15, 10, 45, tzinfo=UTC)
    db_session.add(
        ActiveSession(
            user_id=sender.id,
            jti=str(uuid.uuid4()),
            expires_at=seen_at + timedelta(hours=1),
            last_seen_at=seen_at,
        )
    )
    await db_session.flush()

    service = ChatQueryService(db_session, ChatRepository(db_session))
    result = await service.get_messages(chat.id, sender, None, 10, "en")

    assert len(result.items) == 1
    presence = result.items[0].sender_presence
    assert presence is not None
    assert presence.last_seen_at is not None
    observed = (
        presence.last_seen_at.replace(tzinfo=UTC)
        if presence.last_seen_at.tzinfo is None
        else presence.last_seen_at
    )
    assert observed == seen_at


@pytest.mark.parametrize(
    ("operation", "key"),
    [
        ("details", "errors.chat.not_found"),
        ("messages", "errors.chat.not_found"),
        ("reactors", "errors.chat.not_found"),
        ("reactors-of-a-foreign-message", "errors.message.not_found"),
    ],
)
async def test_missing_records_are_reported_in_the_callers_language(
    operation: str, key: str
) -> None:
    viewer = _mock_user()
    chat = _mock_chat(viewer.id)
    repository = MagicMock()
    repository.get_by_id = AsyncMock(
        return_value=chat if operation.endswith("message") else None
    )
    repository.message_exists_in_chat = AsyncMock(return_value=False)
    service = ChatQueryService(AsyncMock(), repository)
    call = {
        "details": lambda: service.get_chat_details(chat.id, viewer, "ru"),
        "messages": lambda: service.get_messages(chat.id, viewer, None, 5, "ru"),
    }.get(
        operation,
        lambda: service.get_reactors(chat.id, uuid.uuid4(), "👍", viewer, "ru"),
    )

    with pytest.raises(HTTPException) as missing:
        await call()

    assert (missing.value.status_code, missing.value.detail) == (
        404,
        translate(key, locale="ru"),
    )
    assert missing.value.detail != key


@pytest.mark.parametrize("operation", ["list", "details", "messages"])
async def test_presence_of_the_right_people_is_read_through_the_request_session(
    operation: str,
) -> None:
    viewer = _mock_user()
    partner = uuid.uuid4()
    chat = _mock_chat(viewer.id, partner)
    message = _mock_message(chat.id, partner)
    attachment = {
        "id": uuid.uuid4(),
        "url": "/static/report.pdf",
        "file_type": "application/pdf",
        "filename": "report.pdf",
        "size": 12,
    }
    message.attachments = [attachment]
    message.deleted_at = None
    message.edited_at = None
    repository = MagicMock()
    repository.get_by_id = AsyncMock(return_value=chat)
    repository.get_messages = AsyncMock(return_value=([message], False, None))
    repository.get_message_sender_profiles = AsyncMock(return_value={})
    repository.get_unread_count = AsyncMock(return_value=0)
    repository.get_last_message = AsyncMock(return_value=None)
    repository.get_chats_for_user = AsyncMock(
        return_value=([(chat, 0, None)], False, None)
    )
    repository.get_last_messages = AsyncMock(return_value={})
    repository.get_user_display_names = AsyncMock(return_value={})
    session = AsyncMock()
    service = ChatQueryService(session, repository)
    seen = PresenceStatus(active=True)

    with patch(
        "app.services.chat.query_service.build_presence_map",
        new_callable=AsyncMock,
        return_value={partner: seen},
    ) as presence:
        if operation == "messages":
            (item,) = (await service.get_messages(chat.id, viewer, None, 5, "en")).items
            assert item.sender_presence == seen
            assert [a.filename for a in item.attachments] == ["report.pdf"]
        else:
            if operation == "details":
                found = await service.get_chat_details(chat.id, viewer, "en")
            else:
                (found,) = (await service.get_chats(viewer, None, 20)).items
            assert found.presence == {viewer.id: PresenceStatus(), partner: seen}

    expected = {partner} if operation == "messages" else {viewer.id, partner}
    assert set(presence.await_args.args[0]) == expected
    assert presence.await_args.kwargs == {"db": session}


@pytest.mark.parametrize(
    ("query", "words"),
    [
        ("  Ёлка ЖДЁТ ", ["елка", "ждет"]),
        ("a b c d e f g h i j", ["a", "b", "c", "d", "e", "f", "g", "h"]),
    ],
)
async def test_chat_search_folds_case_and_yo_and_bounds_the_words(
    query: str, words: list[str]
) -> None:
    repository = MagicMock()
    repository.search_chats = AsyncMock(return_value=[])
    owner = uuid.uuid4()

    assert (
        await ChatQueryService(AsyncMock(), repository).search_chats(owner, query, 5)
        == []
    )

    repository.search_chats.assert_awaited_once_with(owner, words, 5)


async def test_blank_chat_search_asks_nothing() -> None:
    repository = MagicMock()
    repository.search_chats = AsyncMock()

    service = ChatQueryService(AsyncMock(), repository)

    assert await service.search_chats(uuid.uuid4(), "   ", 5) == []
    repository.search_chats.assert_not_awaited()
