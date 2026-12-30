"""Chat notification service — fan-out for new-message events.

Two delivery channels are initiated for every new message:

1. Durable notification via ``create_notifications_for_users`` — every
   non-sender participant gets an in-app entry, with Web Push queued in the
   transactional outbox for delivery after commit. UUIDs in
   ``payload_data`` are stringified because UUID is not natively
   JSON-serialisable. when the message replies to another
   user, that quoted author is *superseded* off the generic
   ``chat.message`` onto a specific ``chat.reply`` entry (see
   ``prepare_new_message_notifications``); no double-notify.
2. WebSocket broadcast via ``ws_manager.broadcast_to_chat`` — ws-hub
   delivers the serialised message to every connected participant in real
   time. Durable outbox callers commit between
   ``prepare_new_message_notifications`` and ``broadcast_new_message`` so
   refetches triggered by the live frame always see committed notifications.

The body preview is truncated at 100 chars + "..." to keep push payloads
under platform-imposed size limits.
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any

from sqlalchemy import select

if TYPE_CHECKING:
    from collections.abc import Sequence

    from app.core.protocols import AsyncDatabaseSession
    from app.models import User
    from app.models.chat import Message
    from app.schemas.dtos import ChatParticipantDTO

from app.api.ws.connection_manager import manager as ws_manager
from app.api.ws.presence import build_presence_map
from app.api.ws.serializers import serialize_message
from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    CHAT_REPLY_NOTIFICATION_TYPE,
    chat_message_dedupe_key,
    chat_notification_url,
    chat_reply_dedupe_key,
)
from app.core.localization import SUPPORTED_LOCALES, translate
from app.models import Notification
from app.services.notifications import create_notifications_for_users
from app.services.notifications.dedupe import lock_notification_dedupe
from app.services.notifications.delivery import only_active_users


async def _already_notified(
    session: AsyncDatabaseSession, keys: tuple[str, str]
) -> set[tuple[uuid.UUID, str]]:
    rows = await session.execute(
        select(Notification.user_id, Notification.dedupe_key).where(
            Notification.dedupe_key.in_(keys)
        )
    )
    return {(uuid.UUID(str(user_id)), str(key)) for user_id, key in rows.all()}


class ChatNotificationService:
    """Handles real-time and push notifications for chat events."""

    def __init__(self, session: AsyncDatabaseSession) -> None:
        self.session = session

    async def prepare_new_message_notifications(
        self,
        message: Message,
        chat_participants: Sequence[User | ChatParticipantDTO],
        sender: User,
        replied: Any = None,
        chat_type: str | None = None,
        chat_name: str | None = None,
    ) -> dict[str, Any]:
        """Persist message notifications and return the live frame to broadcast.

        The frame is serialized before locks or commits so loaded ORM relations
        remain available. Durable outbox callers commit the session before
        passing the returned frame to ``broadcast_new_message``.

        ``replied`` is the replied-to message (a MessageDTO, loaded by
        handle_message_sent) or None; it is passed to serialize_message so the
        recipient's live new_message bubble carries the reply quote preview.

        Reply-notification SUPERSEDE: when ``replied`` belongs to a
        DIFFERENT user, that quoted author is dropped from the generic
        ``chat.message`` push and instead receives a specific ``chat.reply``
        notification — no double-notify. In a 1-on-1 DM the quoted author is the
        only other participant, so the generic list empties and they receive
        exactly one ``chat.reply`` entry. The live WebSocket frame is
        unchanged — only the persistent bell/push entry upgrades. Self-replies
        (``replied.sender_id == sender.id``) are ignored.

        Group notification re-tiering. The fan-out is N-participant-capable
        (the recipient list excludes only the sender): a GROUP push is
        distinguishable from a DM push by carrying the group's identity. A DM
        titles by sender name with a bare body (the recipient knows the 1-on-1
        counterpart), while a GROUP titles by ``chat_name`` and prefixes the
        body with the sender ("Alice: hi") so the recipient learns both which
        group and who posted. ``chat_type``/``chat_name`` are passed by
        handle_message_sent (which already holds the chat DTO); they default to
        a DM so existing callers/tests are unaffected.
        """
        # Serialize the live frame while ORM relations are loaded.
        presence = await build_presence_map([message.sender_id], db=self.session)
        frame: dict[str, Any] = {
            "type": "new_message",
            "chat_id": str(message.chat_id),
            "message": serialize_message(message, presence, replied=replied),
        }

        # Push Notification
        other_participants = [p.id for p in chat_participants if p.id != sender.id]

        # Reply-notification SUPERSEDE. When this message replies to
        # ANOTHER user, drop that quoted author from the generic chat.message
        # recipients and send them a specific chat.reply entry below instead, so
        # they are notified exactly once. Self-replies are ignored (no exclusion,
        # no chat.reply). ``replied`` is None when the message is not a reply or
        # its target was hard-deleted (the SET NULL self-FK already nulled the
        # column by the time handle_message_sent reads it).
        # A historical quote may belong to a user who has since left the chat.
        # Only current recipients may receive the private reply preview.
        is_reply_to_other = (
            replied is not None and replied.sender_id in other_participants
        )
        if is_reply_to_other:
            other_participants = [
                uid for uid in other_participants if uid != replied.sender_id
            ]

        if other_participants or is_reply_to_other:
            # The outbox is at-least-once. Serialize all notification variants
            # for this message under one transaction lock, then only insert
            # rows that a previous committed attempt has not already written.
            generic_key = chat_message_dedupe_key(message.id)
            reply_key = chat_reply_dedupe_key(message.id)
            await lock_notification_dedupe(self.session, generic_key)
            already_notified = await _already_notified(
                self.session, (generic_key, reply_key)
            )
            other_participants = [
                uid
                for uid in other_participants
                if (uid, generic_key) not in already_notified
            ]
            send_reply = (
                is_reply_to_other
                and (
                    replied.sender_id,
                    reply_key,
                )
                not in already_notified
            )

            if not other_participants and not send_reply:
                return frame

            stored_name = sender.profile and sender.profile.full_name
            content = message.content or ""
            body_preview = content[:100] + "..." if len(content) > 100 else content

            # Group pushes carry the group's identity (see the
            # method docstring). A DM keeps sender-name title + bare body; a group
            # titles by name + prefixes the body with the sender. The empty-body
            # guard avoids a dangling "Alice: " when an attachment-only message
            # has no text.
            def _render(locale: str) -> tuple[str, str]:
                sender_name = stored_name or translate(
                    "notifications.chat.unnamed_sender", locale=locale
                )
                if chat_type != "group":
                    return sender_name, body_preview
                title = chat_name or translate(
                    "notifications.chat.unnamed_group", locale=locale
                )
                if body_preview:
                    return title, f"{sender_name}: {body_preview}"
                return title, sender_name

            notif_title, notif_body = _render("en")
            # Stored names read the same in every language; only the stand-ins
            # for a missing one have to be written per language.
            translations: dict[str, Any] = {}
            if not stored_name or (chat_type == "group" and not chat_name):
                rendered = {code: _render(code) for code in SUPPORTED_LOCALES}
                translations = {
                    "title_translations": {k: v[0] for k, v in rendered.items()},
                    "body_translations": {k: v[1] for k, v in rendered.items()},
                }

            if other_participants:
                await create_notifications_for_users(
                    self.session,
                    title=notif_title,
                    body=notif_body,
                    **translations,
                    type=CHAT_MESSAGE_NOTIFICATION_TYPE,
                    url=chat_notification_url(message.chat_id),
                    dedupe_key=generic_key,
                    user_ids=other_participants,
                    user_filter=only_active_users,
                    topic="chat.message.created",
                    push_via_outbox_only=True,
                    payload_data={
                        # Wrap UUID fields with str to avoid JSON
                        # serialization errors — UUID is not natively JSON-serialisable.
                        "chatId": str(message.chat_id),
                        "senderId": str(sender.id),
                        "messageId": str(message.id),
                    },
                )

            if send_reply:
                # Specific "X replied to your message" entry for the quoted author.
                # dedupe_key is keyed on the *replying* message id so an outbox
                # retry of the same reply is idempotent, while each new reply stays
                # a distinct notification. ``type`` alone distinguishes it for the
                # FE (NotificationsBell renders generically) — no new FE i18n key.
                await create_notifications_for_users(
                    self.session,
                    title=notif_title,
                    body=notif_body,
                    **translations,
                    type=CHAT_REPLY_NOTIFICATION_TYPE,
                    url=chat_notification_url(message.chat_id),
                    dedupe_key=reply_key,
                    user_ids=[replied.sender_id],
                    user_filter=only_active_users,
                    topic="chat.message.created",
                    push_via_outbox_only=True,
                    payload_data={
                        "chatId": str(message.chat_id),
                        "repliedToMessageId": str(replied.id),
                        "replyingMessageId": str(message.id),
                        "senderId": str(sender.id),
                    },
                )

        return frame

    @staticmethod
    async def broadcast_new_message(
        chat_id: uuid.UUID,
        frame: dict[str, Any],
        *,
        propagate_nats_failure: bool = False,
        db_session: AsyncDatabaseSession | None = None,
        event_id: str | None = None,
    ) -> None:
        """Broadcast a serialized new_message frame after notification rows commit."""
        await ws_manager.broadcast_to_chat(
            chat_id,
            frame,
            propagate_nats_failure=propagate_nats_failure,
            db_session=db_session,
            event_id=event_id,
        )

    async def notify_new_message(
        self,
        message: Message,
        chat_participants: Sequence[User | ChatParticipantDTO],
        sender: User,
        replied: Any = None,
        chat_type: str | None = None,
        chat_name: str | None = None,
        *,
        propagate_nats_failure: bool = False,
        event_id: str | None = None,
    ) -> None:
        """Persist message notifications and then broadcast the live frame.

        Durable outbox callers should call ``prepare_new_message_notifications``,
        commit the database session, and then call ``broadcast_new_message``.
        Other callers retain best-effort broadcasting by default.
        """
        frame = await self.prepare_new_message_notifications(
            message=message,
            chat_participants=chat_participants,
            sender=sender,
            replied=replied,
            chat_type=chat_type,
            chat_name=chat_name,
        )
        await self.broadcast_new_message(
            message.chat_id,
            frame,
            propagate_nats_failure=propagate_nats_failure,
            db_session=self.session,
            event_id=event_id,
        )
