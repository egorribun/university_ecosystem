"""Chat query service — read-only operations on chats and messages.

This service owns every cursor-paginated read for the chat domain
(chat list, message list, single chat, attachment list) plus the
participant + presence enrichment that turns repository rows into
``ChatResponse`` / ``MessagesListOut`` DTOs.

It does NOT mutate state; that belongs to ``ChatCommandService``
(message dispatch, mark-read, clear-history) and ``ChatCreationService``
(DM creation, Redis lock).
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any, cast  # TD-23-04 (audit 2026-03-25 Wave 23)

if TYPE_CHECKING:
    from app.core.protocols import AsyncDatabaseSession
    from app.models import User
    from app.schemas.chat import (
        AttachmentResponse,
        ChatParticipant,
        ChatResponse,
        ChatsListOut,
        MessageResponse,
        MessageSenderInfo,
        MessagesListOut,
    )
    from app.schemas.dtos.chat import MessageDTO, MessageReactionDTO

from app.api.validation import ensure_exists, raise_forbidden, raise_not_found
from app.api.ws.presence import build_presence_map
from app.repositories.chat_repository import ChatRepository
from app.schemas.chat import (
    ChatParticipant,
    ChatResponse,
    ChatsListOut,
    MessageResponse,
    MessageSenderInfo,
    MessagesListOut,
    PresenceStatus,
    ReactionAggregate,
    ReactorOut,
    ReadReceiptInfo,
    ReplyPreview,
)


def _aggregate_reactions(
    rows: list[MessageReactionDTO], current_user_id: uuid.UUID
) -> list[ReactionAggregate]:
    """Wave 206 — fold raw reaction rows into per-emoji aggregates.

    Preserves first-seen emoji order. ``reacted_by_me`` is set when the requesting
    user reacted with that emoji (server-computed here on the REST path; on the WS
    delta-frame path the client derives it locally). Built via plain counters and
    constructed at the end so it never mutates a (possibly frozen) pydantic model.
    """
    counts: dict[str, int] = {}
    mine: set[str] = set()
    order: list[str] = []
    for r in rows:
        if r.emoji not in counts:
            counts[r.emoji] = 0
            order.append(r.emoji)
        counts[r.emoji] += 1
        if r.user_id == current_user_id:
            mine.add(r.emoji)
    return [
        ReactionAggregate(emoji=e, count=counts[e], reacted_by_me=(e in mine))
        for e in order
    ]


def _without_deleted_attachments(message: MessageDTO) -> MessageDTO:
    """Keep tombstones visible without exposing their attachment references."""
    if message.deleted_at is None or not message.attachments:
        return message
    return message.model_copy(update={"attachments": []})


class ChatQueryService:
    """Handles read-only operations for chats and messages. (TD-1)"""

    def __init__(
        self, session: AsyncDatabaseSession, repository: ChatRepository
    ) -> None:
        self.session = session
        self.repository = repository

    async def get_chats(
        self, user: User, cursor: str | None, limit: int
    ) -> ChatsListOut:
        """Fetch chat list for a user, including metadata and last messages."""
        rows, has_more, next_cursor = await self.repository.get_chats_for_user(
            user.id, cursor, limit
        )

        participant_ids: set[uuid.UUID] = set()
        chat_data_map: dict[str, dict[str, Any]] = {}

        for row in rows:
            chat = row[0]
            unread_count = row[1] or 0
            last_message_id = row[2]

            for participant in chat.participants:
                participant_ids.add(participant.id)

            chat_data_map[str(chat.id)] = {
                "chat": chat,
                "unread_count": unread_count,
                "last_message_id": last_message_id,
            }

        last_message_ids = [
            d["last_message_id"] for d in chat_data_map.values() if d["last_message_id"]
        ]
        last_messages_map = {
            message_id: _without_deleted_attachments(message)
            for message_id, message in (
                await self.repository.get_last_messages(
                    last_message_ids, user_id=user.id
                )
            ).items()
        }
        participant_names = (
            await self.repository.get_user_display_names(list(participant_ids))
            if participant_ids
            else {}
        )

        pre_responses: list[ChatResponse] = []
        for chat_id, data in chat_data_map.items():
            chat = data["chat"]
            last_message = last_messages_map.get(data["last_message_id"])

            pre_responses.append(
                ChatResponse(
                    id=chat.id,
                    # Wave 209 G1 — group identity (chat is a ChatDTO). Passed
                    # explicitly here; the model_dump spread below auto-carries
                    # them onward (W203-SW8 5-site rule — do NOT re-pass there).
                    chat_type=chat.chat_type,
                    name=chat.name,
                    created_by=chat.created_by,
                    participants=[
                        ChatParticipant(
                            id=participant.id,
                            full_name=participant_names.get(participant.id),
                            avatar_url=participant.avatar_url,
                            is_active=participant.is_active,
                        )
                        for participant in chat.participants
                    ],
                    last_message=cast("MessageResponse | None", last_message),
                    unread_count=data["unread_count"],
                    created_at=chat.created_at,
                    updated_at=chat.updated_at,
                )
            )

        presence_map = await build_presence_map(participant_ids, db=self.session)

        enriched_chats: list[ChatResponse] = []
        for chat_resp in pre_responses:
            l_msg = chat_resp.last_message
            if l_msg is not None:
                l_msg = MessageResponse(
                    id=l_msg.id,
                    chat_id=l_msg.chat_id,
                    sender_id=l_msg.sender_id,
                    content=l_msg.content,
                    created_at=l_msg.created_at,
                    read_status=l_msg.read_status,
                    read_at=l_msg.read_at,  # Wave 203 SW8 fix — was dropped (defaulted None)
                    edited_at=l_msg.edited_at,  # Wave 205 SW4 — W203 SW8 gotcha
                    deleted_at=l_msg.deleted_at,  # Wave 205 SW4 — W203 SW8 gotcha
                    forwarded_from_name=l_msg.forwarded_from_name,  # Wave 211 — W203 SW8
                    sender=l_msg.sender,
                    attachments=l_msg.attachments,
                    sender_presence=presence_map.get(l_msg.sender_id),
                    # Wave 206 — chat-list last-message preview is a lightweight
                    # projection (no reaction selectinload); pills render only in the
                    # message list (W203-SW8 two-site rule — explicit empty here).
                    reactions=[],
                    # Wave 207 — same lightweight projection: the chat-list quote
                    # preview is omitted (explicit None per the two-site rule).
                    reply_to=None,
                )

            participant_status: dict[uuid.UUID, PresenceStatus] = {}
            for p_item in chat_resp.participants:
                participant_status[p_item.id] = presence_map.get(
                    p_item.id, PresenceStatus()
                )

            enriched_chats.append(
                ChatResponse(
                    **chat_resp.model_dump(
                        exclude={"last_message", "participants", "presence"}
                    ),
                    participants=chat_resp.participants,
                    last_message=l_msg,
                    presence=participant_status,
                )
            )

        return ChatsListOut(
            items=enriched_chats,
            has_more=has_more,
            next_cursor=next_cursor,
        )

    async def get_chat_details(
        self, chat_id: uuid.UUID, user: User, locale: str
    ) -> ChatResponse:
        """Get details for a specific chat."""
        chat = await self.repository.get_by_id(chat_id)
        ensure_exists(chat, "chat", locale)
        assert chat is not None  # noqa: S101

        participant_ids = {p.id for p in chat.participants}
        if user.id not in participant_ids:
            raise_forbidden(locale, "errors.chat.not_participant")

        # Avatars live on UserProfile, not on the User rows the repository loads.
        participant_profiles = await self.repository.get_message_sender_profiles(
            [p.id for p in chat.participants]
        )
        for participant in chat.participants:
            participant.avatar_url = participant_profiles.get(
                participant.id, (None, None)
            )[1]

        # Wave 210 G2 — pass chat_type so a group's unread is the per-recipient
        # ChatReadReceipt high-water-mark (DMs keep the read_status count).
        unread_count = await self.repository.get_unread_count(
            chat_id, user.id, chat.chat_type
        )
        last_message = await self.repository.get_last_message(chat_id, user_id=user.id)
        if last_message is not None:
            last_message = _without_deleted_attachments(last_message)

        presence_map = await build_presence_map(
            [p.id for p in chat.participants], db=self.session
        )
        participant_status = {
            p.id: presence_map.get(p.id, PresenceStatus()) for p in chat.participants
        }
        # Names live on UserProfile, not on the User rows the repository loads.
        participant_names = await self.repository.get_user_display_names(
            [p.id for p in chat.participants]
        )

        # Wave 210 G2 — per-member read map for the FE (group-only; a DM has no
        # receipt rows). The FE folds these + live `read` frames into a "seen by"
        # map. Gated on chat_type so DM detail-fetches skip the extra query.
        receipt_rows = (
            await self.repository.get_read_receipts(chat_id)
            if chat.chat_type == "group"
            else []
        )

        return ChatResponse(
            id=chat.id,
            # Wave 209 G1 — group identity (chat is a ChatDTO).
            chat_type=chat.chat_type,
            name=chat.name,
            created_by=chat.created_by,
            participants=[
                ChatParticipant(
                    id=participant.id,
                    full_name=participant_names.get(participant.id),
                    avatar_url=participant.avatar_url,
                    is_active=participant.is_active,
                )
                for participant in chat.participants
            ],
            last_message=cast("MessageResponse | None", last_message),
            unread_count=unread_count,
            created_at=chat.created_at,
            updated_at=chat.updated_at,
            presence=participant_status,
            read_receipts=[
                ReadReceiptInfo(user_id=uid, last_read_at=ts)
                for uid, ts in receipt_rows
            ],
        )

    async def get_messages(
        self,
        chat_id: uuid.UUID,
        user: User,
        cursor: str | None,
        limit: int,
        locale: str,
    ) -> MessagesListOut:
        """Fetch messages for a chat."""
        chat = await self.repository.get_by_id(chat_id)
        ensure_exists(chat, "chat", locale)
        assert chat is not None  # noqa: S101

        participant_ids = {p.id for p in chat.participants}
        if user.id not in participant_ids:
            raise_forbidden(locale, "errors.chat.not_participant")

        messages, has_more, next_cursor = await self.repository.get_messages(
            chat_id, cursor, limit, user_id=user.id
        )

        messages = [
            _without_deleted_attachments(message) for message in reversed(messages)
        ]

        sender_ids = list(dict.fromkeys(message.sender_id for message in messages))
        sender_profiles = (
            await self.repository.get_message_sender_profiles(sender_ids)
            if sender_ids
            else {}
        )

        presence_map = await build_presence_map(
            {msg.sender_id for msg in messages}, db=self.session
        )

        response_items = [
            MessageResponse(
                id=msg.id,
                chat_id=msg.chat_id,
                sender_id=msg.sender_id,
                content=msg.content,
                created_at=msg.created_at,
                read_status=msg.read_status,
                read_at=msg.read_at,  # Wave 203 SW8 fix — was dropped (defaulted None)
                edited_at=msg.edited_at,  # Wave 205 SW4 — W203 SW8 gotcha
                deleted_at=msg.deleted_at,  # Wave 205 SW4 — W203 SW8 gotcha
                forwarded_from_name=msg.forwarded_from_name,  # Wave 211 — W203 SW8
                sender=MessageSenderInfo(
                    id=msg.sender_id,
                    full_name=sender_profiles.get(msg.sender_id, (None, None))[0],
                    avatar_url=sender_profiles.get(msg.sender_id, (None, None))[1],
                ),
                attachments=cast("list[AttachmentResponse]", msg.attachments),
                sender_presence=presence_map.get(msg.sender_id),
                # Wave 206 — aggregate the selectinload'd reaction rows; reacted_by_me
                # is computed for the requesting user (W203-SW8 two-site rule).
                reactions=_aggregate_reactions(msg.reactions, user.id),
                # Wave 207 — flatten the selectinload'd replied_to into the lean
                # quote preview (None when not a reply). W203-SW8 two-site rule.
                reply_to=ReplyPreview.from_message(msg.replied_to),
            )
            for msg in messages
        ]

        return MessagesListOut(
            items=response_items,
            has_more=has_more,
            next_cursor=next_cursor,
        )

    async def get_reactors(
        self,
        chat_id: uuid.UUID,
        message_id: uuid.UUID,
        emoji: str,
        user: User,
        locale: str,
    ) -> list[ReactorOut]:
        """Wave 207 — list the users who reacted to a message with one emoji.

        Powers the reactor-list "who reacted" popover (on-demand — reactor
        identities are deliberately NOT bundled into get_messages). Authz mirrors
        get_messages exactly (get_by_id → ensure_exists → participant check) for
        in-service consistency. The message-in-chat guard (message_exists_in_chat →
        404) stops a participant of one chat enumerating reactors of a message in
        another chat by guessing its id. Maps the repo's User rows → ReactorOut:
        full_name/avatar_url live on User.profile (a lazy="noload" relationship the
        repo selectinloads), so they're read via the profile with a None-guard —
        mirrors notification_service's ``sender.profile and …`` pattern; a user with
        no profile row yields name/avatar = None.
        """
        chat = await self.repository.get_by_id(chat_id)
        ensure_exists(chat, "chat", locale)
        assert chat is not None  # noqa: S101

        participant_ids = {p.id for p in chat.participants}
        if user.id not in participant_ids:
            raise_forbidden(locale, "errors.chat.not_participant")

        if not await self.repository.message_exists_in_chat(
            message_id, chat_id, user_id=user.id
        ):
            raise_not_found("message", locale)

        reactors = await self.repository.get_reactors(
            message_id, emoji, user_id=user.id
        )
        return [
            ReactorOut(
                user_id=u.id,
                name=(u.profile.full_name if u.profile else None),
                avatar_url=(u.profile.avatar_url if u.profile else None),
            )
            for u in reactors
        ]
