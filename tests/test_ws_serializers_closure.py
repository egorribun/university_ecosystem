"""Branch closure tests for websocket serializer reply and sender handling."""

from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4

from app.api.ws.serializers import serialize_message
from app.models import User, UserProfile
from app.schemas.chat import ReplyPreview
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
