"""Identity of the bell entries a chat message produces.

The notification writer and the message-deletion paths share these helpers, so
deleting a message finds exactly the entries that message created: an exact,
indexed ``dedupe_key`` match plus the chat's link, never a text search.
"""

from __future__ import annotations

import uuid

CHAT_MESSAGE_NOTIFICATION_TYPE = "chat.message"
CHAT_REPLY_NOTIFICATION_TYPE = "chat.reply"


def chat_message_dedupe_key(message_id: uuid.UUID) -> str:
    """The generic entry every recipient of ``message_id`` receives."""
    return f"chat-message:{message_id}"


def chat_reply_dedupe_key(message_id: uuid.UUID) -> str:
    """The entry the quoted author receives for the reply ``message_id``."""
    return f"chat-reply:{message_id}"


def chat_notification_url(chat_id: uuid.UUID) -> str:
    """The in-app link of every notification a chat produces."""
    return f"/messenger/{chat_id}"
