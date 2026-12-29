"""Branch closure tests for websocket serializer reply and sender handling."""

from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.api.ws.serializers import serialize_message
from app.models import User, UserProfile
from app.models.chat import Chat, Message
from app.schemas.chat import PresenceStatus, ReplyPreview
from app.schemas.dtos.chat import ChatParticipantDTO


def _frame_message(sender: object = None) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid4(),
        chat_id=uuid4(),
        sender_id=uuid4(),
        content="body",
        created_at=datetime.now(UTC),
        read_status=False,
        read_at=None,
        edited_at=None,
        deleted_at=None,
        forwarded_from_name=None,
        sender=sender,
        attachments=[],
    )


def test_serialize_message_omits_reply_when_preview_builder_returns_none(monkeypatch):
    message = _frame_message()
    monkeypatch.setattr(ReplyPreview, "from_message", lambda _message: None)

    result = serialize_message(message, replied=object())

    assert result["reply_to"] is None


def test_serialize_message_reads_user_display_fields_from_the_loaded_profile():
    # The outbox handler attaches a User row whose profile it loaded explicitly.
    # Group recipients need the name on the live bubble, not only after a refetch.
    sender = User(
        id=uuid4(),
        email="private.sender@example.test",
        is_active=True,
        profile=UserProfile(full_name="Анна Петрова", avatar_url="/avatars/anna.png"),
    )

    result = serialize_message(_frame_message(sender))

    assert result["sender"] == {
        "id": sender.id,
        "email": "",
        "full_name": "Анна Петрова",
        "avatar_url": "/avatars/anna.png",
        "is_active": True,
    }
    assert sender.email not in result["sender"].values()


def test_serialize_message_keeps_dto_sender_display_fields():
    sender = ChatParticipantDTO(
        id=uuid4(), full_name="Борис Смирнов", avatar_url="/avatars/boris.png"
    )

    result = serialize_message(_frame_message(sender))

    assert result["sender"] == {
        "id": sender.id,
        "email": "",
        "full_name": "Борис Смирнов",
        "avatar_url": "/avatars/boris.png",
        "is_active": True,
    }


def test_serialize_message_user_without_a_loaded_profile_has_no_display_name():
    sender = User(id=uuid4(), email="no.profile@example.test", is_active=False)

    result = serialize_message(_frame_message(sender))

    assert result["sender"] == {
        "id": sender.id,
        "email": "",
        "full_name": None,
        "avatar_url": None,
        "is_active": False,
    }


def test_serialize_message_without_sender_emits_null_sender():
    assert serialize_message(_frame_message())["sender"] is None


def test_live_frame_lists_each_attachment_behind_its_private_address():
    message = _frame_message()
    message.created_at = None
    message.attachments = [
        SimpleNamespace(
            id=uuid4(),
            url="/static/chat_uploads/chat_1/report.pdf",
            file_type="application/pdf",
            filename="report.pdf",
            size=2048,
        )
    ]
    del message.sender

    frame = serialize_message(message)

    attachment = frame["attachments"][0]
    assert set(attachment) == {"id", "url", "file_type", "filename", "size"}
    assert attachment["id"] == message.attachments[0].id
    assert attachment["file_type"] == "application/pdf"
    assert attachment["filename"] == "report.pdf"
    assert attachment["size"] == 2048
    assert attachment["url"] == (
        f"/api/v1/chats/{message.chat_id}/attachments/report.pdf"
    )
    assert frame["created_at"] is None
    assert frame["sender"] is None
    assert frame["sender_presence"] is None


@pytest.mark.parametrize(
    ("last_seen", "expected"),
    [
        (None, None),
        (datetime(2026, 3, 4, 5, 6, tzinfo=UTC), "2026-03-04T05:06:00+00:00"),
    ],
    ids=["never-seen", "seen"],
)
def test_live_frame_reports_when_the_sender_was_last_seen(last_seen, expected):
    message = _frame_message()
    presence = {message.sender_id: PresenceStatus(active=True, last_seen_at=last_seen)}

    frame = serialize_message(message, presence)

    assert frame["sender_presence"] == {"active": True, "last_seen_at": expected}


async def _stored_message(db_session, user_factory) -> Message:
    user = await user_factory(full_name="Test User")
    chat = Chat(id=uuid4())
    db_session.add(chat)
    await db_session.commit()
    message = Message(
        id=uuid4(),
        chat_id=chat.id,
        sender_id=user.id,
        content="Hello!",
        created_at=datetime.now(UTC),
        read_status=False,
    )
    db_session.add(message)
    await db_session.commit()
    await db_session.refresh(message)
    message.sender = user
    return message


@pytest.mark.asyncio
async def test_serialize_message_of_a_stored_row_names_no_email_address(
    db_session, user_factory
):
    message = await _stored_message(db_session, user_factory)

    result = serialize_message(message)

    assert result["id"] == message.id
    assert result["chat_id"] == message.chat_id
    assert result["sender_id"] == message.sender_id
    assert result["content"] == "Hello!"
    assert result["read_status"] is False
    assert result["sender"]["email"] == ""
    assert message.sender.email not in result["sender"].values()
    assert "attachments" in result


@pytest.mark.asyncio
async def test_serialize_message_carries_the_presence_of_its_sender_only(
    db_session, user_factory
):
    message = await _stored_message(db_session, user_factory)
    status = PresenceStatus(active=True, last_seen_at=datetime.now(UTC))

    result = serialize_message(message, presence={message.sender_id: status})
    of_another = serialize_message(message, presence={uuid4(): status})

    assert result["sender_presence"]["active"] is True
    assert result["sender_presence"]["last_seen_at"] == status.last_seen_at.isoformat()
    assert of_another["sender_presence"] is None
