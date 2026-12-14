"""The writer and the deleter of chat bell entries must agree on their identity."""

import uuid

from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    CHAT_REPLY_NOTIFICATION_TYPE,
    chat_message_dedupe_key,
    chat_notification_url,
    chat_reply_dedupe_key,
)


def test_identity_is_the_documented_wire_format() -> None:
    message_id = uuid.uuid4()
    chat_id = uuid.uuid4()

    assert CHAT_MESSAGE_NOTIFICATION_TYPE == "chat.message"
    assert CHAT_REPLY_NOTIFICATION_TYPE == "chat.reply"
    assert chat_message_dedupe_key(message_id) == f"chat-message:{message_id}"
    assert chat_reply_dedupe_key(message_id) == f"chat-reply:{message_id}"
    assert chat_notification_url(chat_id) == f"/messenger/{chat_id}"
