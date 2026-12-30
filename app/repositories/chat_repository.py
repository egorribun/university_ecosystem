from __future__ import annotations

import inspect
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from opentelemetry import trace
from sqlalchemy import (
    Uuid,
    and_,
    case,
    column,
    delete,
    exists,
    func,
    insert,
    or_,
    select,
    text,
    true,
    update,
)
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import selectinload

from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    CHAT_REPLY_NOTIFICATION_TYPE,
    chat_message_dedupe_key,
    chat_notification_url,
    chat_reply_dedupe_key,
)
from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.events import MessageDeleted, MessageEdited
from app.core.tenant import capture_tenant_id
from app.models import Notification, User, UserProfile
from app.models.chat import (
    Attachment,
    Chat,
    ChatReadReceipt,
    Message,
    MessageReaction,
    chat_participants,
    dm_key_for,
    utc_now,
)
from app.models.chat_send_receipt import ChatSendReceipt
from app.repositories.base import BaseRepository
from app.schemas.dtos.chat import ChatDTO, ChatParticipantDTO, MessageDTO
from app.utils.pagination import decode_datetime_cursor, encode_datetime_cursor


def _account_erased() -> Any:
    """The predicate for an erased account: anonymised and closed for good."""
    return and_(
        User.is_active.is_(False),
        User.hashed_password == ANONYMIZED_USER_CREDENTIAL,
    )


class ErasedParticipantError(Exception):
    """Raised when a locked direct-chat participant row is already erased."""

    def __init__(self, erased_ids: frozenset[uuid.UUID]) -> None:
        self.erased_ids = erased_ids
        super().__init__(
            "Erased participant(s): " + ", ".join(sorted(str(i) for i in erased_ids))
        )


# SQL CTE aliases are case-insensitive across supported dialects; a case-only
# mutation of this literal is therefore equivalent by construction.
_RANKED_MSG_CTE_NAME = "ranked_msg"  # pragma: no mutate
# Two keys per message keep a batch far below the driver's bind-parameter cap.
_NOTIFICATION_KEY_BATCH = 1_000

# Reserved cursor timestamp representing the NULLS LAST chat-list tail.
_CHAT_NULL_LAST_MESSAGE_CURSOR = datetime.min.replace(tzinfo=UTC)


def _decode_uuid_keyset_cursor(
    cursor: str | None,
) -> tuple[datetime, uuid.UUID] | None:
    """Decode a (timestamp, primary key) cursor; a malformed key counts as absent."""
    cursor_info = decode_datetime_cursor(cursor)
    if cursor_info is None:
        return None
    cursor_dt, cursor_id = cursor_info
    try:
        return cursor_dt, uuid.UUID(cursor_id)
    except ValueError:
        return None


# P-02 (audit 2026-03-08): Module-level tracer for chat repository spans.
# SQLAlchemyInstrumentor (observability.py) already adds DB-level spans;
# these add semantic context (chat_id, user_id) for easier trace filtering.
_tracer = trace.get_tracer("app.repositories.chat")


@dataclass(frozen=True, slots=True)
class SendReceiptState:
    """Immutable private replay state, safe across a session rollback."""

    message_id: uuid.UUID | None
    expires_at: datetime
    observed_at: datetime


@dataclass(frozen=True, slots=True)
class ChatSearchRow:
    """A chat that matched the unified search, described as its member sees it."""

    chat_id: uuid.UUID
    title: str
    # The matched member of a group whose title did not match; "" otherwise.
    matched_participant: str
    # 0 = the title starts with the query, 1 = the title matches, 2 = a member does.
    rank: int


def _search_folded(expression: Any) -> Any:
    """Case-insensitive SQL form of a name; "ё" is written as "е" in both."""
    return func.replace(func.lower(expression), "ё", "е")


@dataclass(frozen=True, slots=True)
class LockedChatMembership:
    """Fresh chat identity and roster held under the membership lock order."""

    chat_type: str
    created_by: uuid.UUID | None
    participant_ids: tuple[uuid.UUID, ...]


def _rowcount(result: Any) -> int:
    """Rows a write statement touched; a driver that reports none counts as zero."""
    return int(result.rowcount or 0)


def _message_dto_without_senders(message: Message) -> MessageDTO:
    """Do not read ORM User attributes before the explicit sender projection."""
    fields = MessageDTO.model_fields.keys() - {"sender", "replied_to"}
    payload = {name: getattr(message, name) for name in fields}
    if message.replied_to is not None:
        payload["replied_to"] = {
            name: getattr(message.replied_to, name) for name in fields
        }
    return MessageDTO.model_validate(payload)


class ChatRepository(BaseRepository[Chat, ChatDTO, dict[str, Any], dict[str, Any]]):
    @property
    def model(self) -> type[Chat]:
        return Chat

    @property
    def dto_class(self) -> type[ChatDTO]:
        return ChatDTO

    async def _set_rls_user(self, user_id: uuid.UUID) -> None:
        """Set app.current_user_id for the current transaction.

        PostgreSQL RLS on the ``messages`` table uses
        ``current_setting('app.current_user_id', TRUE)`` to filter rows.
        ``set_config(..., true)`` scopes the GUC to the current transaction, so
        the value is automatically cleared when the transaction commits or rolls
        back. Must be called inside an open transaction before any query that
        touches ``messages``. Other dialects do not implement this PostgreSQL
        policy and skip the GUC statement.
        """
        # SET LOCAL is only valid inside an active transaction;
        # outside one it would silently apply for the rest of the session
        assert self.db.in_transaction(), "SET LOCAL requires an active transaction"  # noqa: S101
        if self.db.get_bind().dialect.name != "postgresql":
            return
        await self.db.execute(
            text("SELECT set_config('app.current_user_id', :uid, true)"),
            {"uid": str(user_id)},
        )

    async def set_message_rls_user(self, user_id: uuid.UUID) -> None:
        """Set transaction-local message visibility for an authenticated user."""
        await self._set_message_rls_user(user_id)

    async def _set_message_rls_user(self, user_id: uuid.UUID | None) -> None:
        if self.db.get_bind().dialect.name != "postgresql":
            return
        if user_id is None:
            raise ValueError("user_id is required for PostgreSQL message access")
        if not self.db.in_transaction():
            await self.db.begin()
        await self._set_rls_user(user_id)

    def _send_receipt_clock(self) -> Any:
        # CURRENT_TIMESTAMP is transaction-start time on PostgreSQL. Use the
        # database wall clock so a long-running request cannot extend eligibility.
        if self.db.get_bind().dialect.name == "postgresql":
            return func.clock_timestamp()
        return func.current_timestamp()

    async def _send_receipt_now(self) -> datetime:
        value: Any = await self.db.scalar(select(self._send_receipt_clock()))
        return self._ensure_utc(value)

    async def get_send_receipt(
        self, chat_id: uuid.UUID, user_id: uuid.UUID, key_digest: str
    ) -> SendReceiptState | None:
        """Read current primary state, including an expired receipt tombstone."""
        await self._set_message_rls_user(user_id)
        result = await self.db.execute(
            select(
                ChatSendReceipt.message_id,
                ChatSendReceipt.expires_at,
                self._send_receipt_clock(),
            ).where(
                ChatSendReceipt.chat_id == chat_id,
                ChatSendReceipt.user_id == user_id,
                ChatSendReceipt.key_digest == key_digest,
            )
        )
        row = result.one_or_none()
        if row is None:
            return None
        return SendReceiptState(
            message_id=row[0],
            expires_at=self._ensure_utc(row[1]),
            observed_at=self._ensure_utc(row[2]),
        )

    async def create_send_receipt(
        self,
        chat_id: uuid.UUID,
        user_id: uuid.UUID,
        key_digest: str,
        message_id: uuid.UUID,
    ) -> datetime:
        """Stage completed ownership in the message transaction; never commit.

        Concurrent expiry replacements delete only a still-expired predecessor.
        A competing live replacement is adjudicated by the named unique
        constraint, so the losing request rolls back its entire message write.
        """
        await self._set_message_rls_user(user_id)
        await self.db.execute(
            delete(ChatSendReceipt)
            .where(
                ChatSendReceipt.chat_id == chat_id,
                ChatSendReceipt.user_id == user_id,
                ChatSendReceipt.key_digest == key_digest,
                ChatSendReceipt.expires_at <= self._send_receipt_clock(),
            )
            .execution_options(synchronize_session=False)
        )
        completed_at = await self._send_receipt_now()
        expires_at = completed_at + timedelta(hours=24)
        self.db.add(
            ChatSendReceipt(
                chat_id=chat_id,
                user_id=user_id,
                key_digest=key_digest,
                message_id=message_id,
                completed_at=completed_at,
                expires_at=expires_at,
            )
        )
        await self.db.flush()
        return expires_at

    async def prune_expired_send_receipts(
        self, chat_id: uuid.UUID, user_id: uuid.UUID, *, limit: int = 100
    ) -> int:
        """Bound housekeeping to one authorized scope and at most 100 rows."""
        if limit < 1:
            raise ValueError("Receipt cleanup limit must be positive")
        await self._set_message_rls_user(user_id)
        max_rows = min(limit, 100)
        candidates = (
            select(ChatSendReceipt.id)
            .where(
                ChatSendReceipt.chat_id == chat_id,
                ChatSendReceipt.user_id == user_id,
                ChatSendReceipt.expires_at <= self._send_receipt_clock(),
            )
            .order_by(ChatSendReceipt.expires_at, ChatSendReceipt.id)
            .limit(max_rows)
            .with_for_update(skip_locked=True)
        )
        candidate_result = await self.db.scalars(candidates)
        candidate_ids = list(candidate_result.all())[:max_rows]
        if not candidate_ids:
            return 0

        result = await self.db.execute(
            delete(ChatSendReceipt)
            .where(
                ChatSendReceipt.id.in_(candidate_ids),
                ChatSendReceipt.chat_id == chat_id,
                ChatSendReceipt.user_id == user_id,
                ChatSendReceipt.expires_at <= self._send_receipt_clock(),
            )
            .returning(ChatSendReceipt.id)
            .execution_options(synchronize_session=False)
        )
        return sum(1 for _ in result.scalars())

    async def send_receipt_remaining_seconds(self, expires_at: datetime) -> int:
        """Never let a cache TTL outlive the fixed authoritative DB window."""
        now = await self._send_receipt_now()
        return max(0, int((self._ensure_utc(expires_at) - now).total_seconds()))

    async def get_by_id(self, chat_id: uuid.UUID) -> ChatDTO | None:
        """
        Fetch a chat by its ID.
        """
        load_options = [selectinload(Chat.participants)]
        row = await self.db.get(
            Chat,
            chat_id,
            options=load_options,
        )
        return self._to_dto(row) if row else None

    async def lock_participant_ids_for_maintenance(
        self, chat_id: uuid.UUID
    ) -> list[uuid.UUID]:
        """Snapshot and lock current membership after the caller locks the Chat.

        The Chat→membership lock order blocks concurrent adds at the Chat FK and
        concurrent removals at the association row, keeping the maintenance RLS
        identity and ChatDeleted recipients valid until the transaction commits.
        """
        result = await self.db.execute(
            select(chat_participants.c.user_id)
            .where(chat_participants.c.chat_id == chat_id)
            .order_by(chat_participants.c.user_id)
            .with_for_update()
        )
        return list(result.scalars().all())

    async def lock_membership_snapshot(
        self, chat_id: uuid.UUID
    ) -> LockedChatMembership | None:
        """Lock chat then roster, reading scalar values rather than ORM state."""
        result = await self.db.execute(
            select(Chat.chat_type, Chat.created_by)
            .where(Chat.id == chat_id)
            .with_for_update()
        )
        row = result.one_or_none()
        if row is None:
            return None
        participants = await self.lock_participant_ids_for_maintenance(chat_id)
        return LockedChatMembership(
            chat_type=row.chat_type,
            created_by=row.created_by,
            participant_ids=tuple(participants),
        )

    async def get_chats_for_user(
        self, user_id: uuid.UUID, cursor: str | None, limit: int
    ) -> tuple[list[tuple[ChatDTO, int, uuid.UUID | None]], bool, str | None]:
        """
        Fetch chats for a user with pagination and metadata.

        Message statistics and latest-message selection are computed after the
        message inputs are joined to this user's chat membership set. This keeps
        unrelated chats out of those aggregate/window inputs without prescribing
        a physical scan strategy to the database planner.

        CTE layout:
        - user_chat_ids: the chat IDs this user may list.
        - msg_stats: DM unread count + MAX(created_at) per visible chat.
        - ranked_msg + last_msg: latest message ID per visible chat.
        - group_unread: per-user unread count for visible group chats.
        Message-derived results are LEFT-JOINed so empty chats still appear.
        """
        await self._set_message_rls_user(user_id)
        with _tracer.start_as_current_span(
            "chat_repository.get_chats_for_user",
            attributes={"user.id": str(user_id), "chat.limit": limit},
        ):
            return await self._get_chats_for_user_impl(user_id, cursor, limit)

    def _dialect_name(self) -> str | None:
        get_bind = getattr(self.db, "get_bind", None)
        bind = (
            get_bind()
            if callable(get_bind) and not inspect.iscoroutinefunction(get_bind)
            else None
        )
        name: str | None = getattr(getattr(bind, "dialect", None), "name", None)
        return name

    async def _get_chats_for_user_impl(
        self,
        user_id: uuid.UUID,
        cursor: str | None,
        limit: int,
    ) -> tuple[list[tuple[ChatDTO, int, uuid.UUID | None]], bool, str | None]:
        user_chat_ids_cte = (
            select(chat_participants.c.chat_id.label("chat_id"))
            .where(chat_participants.c.user_id == user_id)
            .cte("user_chat_ids")
        )

        # CTE-1: aggregate message stats only for chats in the membership set.
        msg_stats_cte = (
            select(
                Message.chat_id.label("chat_id"),
                func.count()
                .filter(
                    Message.read_status == False,  # noqa: E712
                    Message.sender_id != user_id,
                    # A filter, not a WHERE: a deleted message still dates the chat.
                    Message.deleted_at.is_(None),
                )
                .label("unread_count"),
                func.max(Message.created_at).label("last_message_at"),
            )
            .select_from(Message)
            .join(user_chat_ids_cte, user_chat_ids_cte.c.chat_id == Message.chat_id)
            .group_by(Message.chat_id)
            .cte("msg_stats")
        )

        # On PostgreSQL use LEFT JOIN LATERAL... LIMIT 1 backed by
        # idx_messages_chat_pagination_covering instead of sorting every lifetime
        # message via ROW_NUMBER(). Keep the portable window CTE on SQLite.
        use_pg_lateral = self._dialect_name() == "postgresql"
        last_msg_source: Any
        if use_pg_lateral:
            last_msg_source = (
                select(Message.id.label("last_message_id"))
                .where(Message.chat_id == Chat.id)
                .order_by(Message.created_at.desc(), Message.id.desc())
                .limit(1)
                .lateral("last_msg")
            )
        else:
            ranked_msg_cte = (
                select(
                    Message.chat_id.label("chat_id"),
                    Message.id.label("last_message_id"),
                    func.row_number()
                    .over(
                        partition_by=Message.chat_id,
                        order_by=(Message.created_at.desc(), Message.id.desc()),
                    )
                    .label("message_rank"),
                )
                .select_from(Message)
                .join(user_chat_ids_cte, user_chat_ids_cte.c.chat_id == Message.chat_id)
                .cte(_RANKED_MSG_CTE_NAME)
            )
            last_msg_source = (
                select(
                    ranked_msg_cte.c.chat_id,
                    ranked_msg_cte.c.last_message_id,
                )
                .where(ranked_msg_cte.c.message_rank == 1)
                .cte("last_msg")
            )

        # Per-recipient unread for GROUP chats only. A
        # message counts as unread when it is from another sender AND either the
        # user has no read receipt yet OR the message post-dates their
        # high-water-mark (ChatReadReceipt.last_read_at). DM unread stays in
        # msg_stats_cte (Message.read_status) — Option A, byte-identical DM path.
        # Membership IDs scope its message input, and the Chat join further
        # restricts it to groups. msg_stats_cte covers both DM and group chats so
        # last_message_at still orders every visible chat; only the unread count
        # is branched, never the ordering.
        group_unread_cte = (
            select(
                Message.chat_id.label("chat_id"),
                func.count().label("group_unread_count"),
            )
            .select_from(Message)
            .join(user_chat_ids_cte, user_chat_ids_cte.c.chat_id == Message.chat_id)
            .join(
                Chat,
                and_(Chat.id == Message.chat_id, Chat.chat_type == "group"),
            )
            .outerjoin(
                ChatReadReceipt,
                and_(
                    ChatReadReceipt.chat_id == Message.chat_id,
                    ChatReadReceipt.user_id == user_id,
                ),
            )
            .where(
                Message.sender_id != user_id,
                Message.deleted_at.is_(None),
                or_(
                    ChatReadReceipt.last_read_at.is_(None),
                    Message.created_at > ChatReadReceipt.last_read_at,
                ),
            )
            .group_by(Message.chat_id)
            .cte("group_unread")
        )

        query = (
            select(
                Chat,
                # G2: groups read their unread from the per-recipient
                # high-water-mark CTE; DMs keep the read_status-based msg_stats
                # count (byte-identical). The CASE picks the branch per row.
                case(
                    (
                        Chat.chat_type == "group",
                        func.coalesce(group_unread_cte.c.group_unread_count, 0),
                    ),
                    else_=func.coalesce(msg_stats_cte.c.unread_count, 0),
                ).label("unread_count"),
                last_msg_source.c.last_message_id.label("last_message_id"),
                msg_stats_cte.c.last_message_at.label("last_message_at"),
            )
            .join(chat_participants, Chat.id == chat_participants.c.chat_id)
            .outerjoin(msg_stats_cte, Chat.id == msg_stats_cte.c.chat_id)
            .outerjoin(group_unread_cte, Chat.id == group_unread_cte.c.chat_id)
            .outerjoin(
                last_msg_source,
                true() if use_pg_lateral else Chat.id == last_msg_source.c.chat_id,
            )
            .where(chat_participants.c.user_id == user_id)
            .options(selectinload(Chat.participants))
        )

        cursor_info = _decode_uuid_keyset_cursor(cursor)
        if cursor_info:
            cursor_dt, cursor_id = cursor_info
            last_message_at = msg_stats_cte.c.last_message_at
            if cursor_dt == _CHAT_NULL_LAST_MESSAGE_CURSOR:
                query = query.where(
                    and_(last_message_at.is_(None), Chat.id < cursor_id)
                )
            else:
                query = query.where(
                    or_(
                        last_message_at < cursor_dt,
                        and_(last_message_at == cursor_dt, Chat.id < cursor_id),
                        last_message_at.is_(None),
                    )
                )

        query = query.order_by(
            msg_stats_cte.c.last_message_at.desc().nulls_last(), Chat.id.desc()
        ).limit(limit + 1)
        result = await self.db.execute(query)
        rows = result.all()

        has_more = len(rows) > limit
        chat_items = [tuple(row) for row in rows[:limit]]

        next_cursor = None
        if has_more and chat_items:
            last_chat = chat_items[-1][0]
            last_message_at = chat_items[-1][3]
            cursor_time = (
                last_message_at
                if last_message_at is not None
                else _CHAT_NULL_LAST_MESSAGE_CURSOR
            )
            next_cursor = encode_datetime_cursor(cursor_time, str(last_chat.id))

        projected_rows = [(self._to_dto(row[0]), row[1], row[2]) for row in chat_items]
        participant_ids = {
            participant.id
            for chat, _, _ in projected_rows
            for participant in chat.participants
        }
        if participant_ids:
            avatar_rows = await self.db.execute(
                select(UserProfile.user_id, UserProfile.avatar_url).where(
                    UserProfile.user_id.in_(participant_ids)
                )
            )
            avatars = {user_id: avatar_url for user_id, avatar_url in avatar_rows.all()}
            for chat, _, _ in projected_rows:
                for participant in chat.participants:
                    participant.avatar_url = avatars.get(participant.id)

        trace.get_current_span().set_attribute("chat.result_count", len(chat_items))
        return projected_rows, has_more, next_cursor

    async def get_last_messages(
        self,
        message_ids: list[uuid.UUID],
        *,
        user_id: uuid.UUID | None = None,
        live_only: bool = False,
    ) -> dict[uuid.UUID, MessageDTO]:
        if not message_ids:
            return {}
        await self._set_message_rls_user(user_id)
        query = select(Message).where(Message.id.in_(message_ids))
        if live_only:
            query = query.where(Message.deleted_at.is_(None))
        result = await self.db.execute(
            query.options(
                selectinload(Message.attachments),
                selectinload(Message.replied_to),
            )
        )
        messages = [_message_dto_without_senders(msg) for msg in result.scalars().all()]
        await self._hydrate_message_senders(messages, include_root_senders=True)
        return {msg.id: msg for msg in messages}

    async def _hydrate_message_senders(
        self, messages: list[MessageDTO], *, include_root_senders: bool
    ) -> None:
        """Project sender DTOs in one batch without loading profile relationships.

        Names live on UserProfile, not User. Read the existing sender fields plus
        that name directly so noload, deferred, or dirty ORM profiles cannot hide
        it or be overwritten. Only already-selected messages and their immediate
        reply targets contribute IDs; message-page root senders retain their
        separate public-field projection in the query service.
        """
        targets = list(messages) if include_root_senders else []
        targets.extend(msg.replied_to for msg in messages if msg.replied_to is not None)
        sender_ids = {msg.sender_id for msg in targets}
        if not sender_ids:
            return
        result = await self.db.execute(
            select(User.id, User.is_active, UserProfile.full_name)
            .outerjoin(UserProfile, UserProfile.user_id == User.id)
            .where(User.id.in_(sender_ids))
        )
        senders = {
            user_id: ChatParticipantDTO(
                id=user_id, is_active=is_active, full_name=full_name
            )
            for user_id, is_active, full_name in result.all()
        }
        for message in targets:
            sender = senders.get(message.sender_id)
            message.sender = sender.model_copy() if sender is not None else None

    async def get_user_display_names(
        self, user_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, str | None]:
        """Batch-resolve participant and forwarded-message display names.

        full_name lives on UserProfile (a lazy="noload" relationship), so a bare
        select(Message).selectinload(Message.sender) leaves MessageDTO.sender with
        full_name=None — ChatParticipantDTO maps from User, which has no full_name
        (the gotcha). Forwarding needs the ORIGINAL sender's name. Select
        only the requested IDs and display-name column so this batch does not
        hydrate password hashes or unrelated profile fields. A forward of N
        messages from K distinct senders costs ONE SELECT, not an N+1. IDs with no
        row / no profile map to None (the FE then shows a generic chip without a
        name).
        """
        if not user_ids:
            return {}
        stmt = (
            select(User.id, UserProfile.full_name)
            .select_from(User)
            .outerjoin(UserProfile)
            .where(User.id.in_(user_ids))
        )
        result = await self.db.execute(stmt)
        names: dict[uuid.UUID, str | None] = {user_id: None for user_id in user_ids}
        for user_id, full_name in result.all():
            names[user_id] = full_name
        return names

    async def get_message_sender_profiles(
        self, user_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, tuple[str | None, str | None]]:
        """Batch-load only public sender display fields for a message page.

        Callers supply the unique sender IDs from an already authorized, paginated
        message result. Selecting profile columns directly avoids hydrating email,
        account state, or other private user/profile fields, and keeps this to one
        query regardless of the number of distinct senders.
        """
        sender_ids = list(dict.fromkeys(user_ids))
        if not sender_ids:
            return {}

        stmt = select(
            UserProfile.user_id,
            UserProfile.full_name,
            UserProfile.avatar_url,
        ).where(UserProfile.user_id.in_(sender_ids))
        result = await self.db.execute(stmt)
        profiles: dict[uuid.UUID, tuple[str | None, str | None]] = {
            sender_id: (None, None) for sender_id in sender_ids
        }
        for sender_id, full_name, avatar_url in result.all():
            profiles[sender_id] = (full_name, avatar_url)
        return profiles

    async def find_existing_dm(
        self, user1_id: uuid.UUID, user2_id: uuid.UUID
    ) -> ChatDTO | None:
        """
        Find an existing Direct Message (DM) chat between two users.
        """
        by_key_stmt = (
            select(Chat)
            .where(Chat.dm_key == dm_key_for(user1_id, user2_id))
            .limit(1)
            .options(selectinload(Chat.participants))
        )
        by_key_result = await self.db.execute(by_key_stmt)
        row = by_key_result.scalars().first()
        if row is not None:
            return self._to_dto(row)

        cp = chat_participants
        existing_chat_stmt = (
            select(Chat)
            .where(Chat.id.in_(select(cp.c.chat_id).where(cp.c.user_id == user1_id)))
            .where(Chat.id.in_(select(cp.c.chat_id).where(cp.c.user_id == user2_id)))
            .where(Chat.chat_type == "dm")
            .where(
                select(func.count())
                .where(cp.c.chat_id == Chat.id)
                .correlate(Chat)
                .scalar_subquery()
                == 2
            )
            .order_by(Chat.created_at, Chat.id)
            .limit(1)
            .options(selectinload(Chat.participants))
        )
        result = await self.db.execute(existing_chat_stmt)
        row = result.scalars().first()
        return self._to_dto(row) if row else None

    async def create_chat(
        self,
        participants: list[User],
        *,
        reject_erased: bool = False,
    ) -> ChatDTO:
        """
        Create a new chat with the given participants.
        """
        dm_key: str | None = None
        if len(participants) == 2 and participants[0].id != participants[1].id:
            pair_ids = sorted((participants[0].id, participants[1].id))
            # Share-lock both user rows in canonical UUID order (matching
            # admin_delete_user's users -> chats lock order) so concurrent
            # erasure either completes before this check or waits until our
            # chat commits.
            rows = (
                await self.db.execute(
                    select(User.id, _account_erased())
                    .where(User.id.in_(pair_ids))
                    .order_by(User.id)
                    .with_for_update(read=True)
                )
            ).all()
            erased_ids = frozenset(user_id for user_id, is_erased in rows if is_erased)
            if reject_erased and erased_ids:
                raise ErasedParticipantError(erased_ids)
            if not erased_ids:
                dm_key = dm_key_for(pair_ids[0], pair_ids[1])
        new_chat = Chat(dm_key=dm_key)
        for p in participants:
            new_chat.participants.append(p)
        self.db.add(new_chat)
        await self.db.flush()
        return self._to_dto(new_chat)

    async def create_group(
        self, creator: User, name: str, member_users: list[User]
    ) -> ChatDTO:
        """Create a named group chat owned by ``creator``.

        chat_type="group" + created_by=creator.id set group identity; the creator
        is always a participant. Members are de-duplicated by id (the creator is
        never double-added even if also passed in member_users). Mirrors
        create_chat's Chat()/append/flush/_to_dto shape — no Redis lock, since a
        group has no DM-style find-or-create uniqueness invariant.
        """
        new_chat = Chat(chat_type="group", name=name, created_by=creator.id)
        seen: set[uuid.UUID] = set()
        for participant in (creator, *member_users):
            if participant.id in seen:
                continue
            seen.add(participant.id)
            new_chat.participants.append(participant)
        self.db.add(new_chat)
        await self.db.flush()
        # Everyone present at creation joined at the same instant, so the heir
        # order between them falls to the lowest user id, as it does for groups
        # whose rows were backfilled from the chat's created_at.
        await self.db.execute(
            update(chat_participants)
            .where(chat_participants.c.chat_id == new_chat.id)
            .values(joined_at=new_chat.created_at)
        )
        return self._to_dto(new_chat)

    async def add_participant(self, chat_id: uuid.UUID, user_id: uuid.UUID) -> bool:
        """Add a user to a chat idempotently. Returns True iff a NEW row inserted.

        SELECT-then-INSERT (the existing check_participant + a plain
        Core insert). The composite (chat_id, user_id)
        PK still guarantees uniqueness; the pre-check makes a repeat add a clean
        no-op (returns False → the caller skips the broadcast) and avoids the
        IntegrityError-driven transaction abort a bare insert would cause. The
        TOCTOU window (two concurrent adds of the SAME user) is benign for this
        rare admin action and PK-backstopped.
        """
        if await self.check_participant(chat_id, user_id):
            return False
        await self.db.execute(
            insert(chat_participants).values(chat_id=chat_id, user_id=user_id)
        )
        return True

    async def remove_participant(self, chat_id: uuid.UUID, user_id: uuid.UUID) -> int:
        """Remove a user from a chat. Returns affected rowcount (0 = not a member).

        Idempotent: removing a non-member is a benign no-op (the
        caller skips the broadcast when affected == 0). Mirrors remove_reaction.
        """
        stmt = delete(chat_participants).where(
            and_(
                chat_participants.c.chat_id == chat_id,
                chat_participants.c.user_id == user_id,
            )
        )
        result = await self.db.execute(stmt)
        affected = _rowcount(result)
        if affected <= 0:
            return 0
        await self.db.execute(
            delete(ChatReadReceipt).where(
                and_(
                    ChatReadReceipt.chat_id == chat_id,
                    ChatReadReceipt.user_id == user_id,
                )
            )
        )
        return affected

    async def select_group_heir(
        self, chat_id: uuid.UUID, leaving_user_id: uuid.UUID
    ) -> uuid.UUID | None:
        """Return the member who inherits a group from ``leaving_user_id``.

        The member who joined first wins. Members who joined at the same instant
        (the creation cohort, and rows backfilled from the chat's created_at) go to
        the lowest user id, the oldest account. The leaving member is never chosen;
        None means no other non-erased member is in the group.
        """
        erased = exists().where(
            User.id == chat_participants.c.user_id, _account_erased()
        )
        result = await self.db.execute(
            select(chat_participants.c.user_id)
            .where(
                chat_participants.c.chat_id == chat_id,
                chat_participants.c.user_id != leaving_user_id,
                ~erased,
            )
            .order_by(chat_participants.c.joined_at, chat_participants.c.user_id)
            .limit(1)
        )
        return result.scalar_one_or_none()

    async def any_account_not_erased(self, user_ids: Sequence[uuid.UUID]) -> bool:
        """Return whether any of these members can still be somebody's account.

        Only an account that is positively seen as erased is ruled out, so a row
        that is hidden from this session counts as a member.
        """
        result = await self.db.execute(
            select(User.id).where(User.id.in_(user_ids), _account_erased())
        )
        return len(set(result.scalars().all())) < len(set(user_ids))

    async def group_chat_ids_of(self, user_id: uuid.UUID) -> list[uuid.UUID]:
        """The group chats on whose roster the user is, in id order."""
        result = await self.db.execute(
            select(Chat.id)
            .join(chat_participants, chat_participants.c.chat_id == Chat.id)
            .where(Chat.chat_type == "group", chat_participants.c.user_id == user_id)
            .order_by(Chat.id)
        )
        return list(result.scalars().all())

    async def abandoned_group_chat_ids(self) -> list[uuid.UUID]:
        """The group chats whose roster is empty or holds erased accounts only."""
        erased = exists().where(
            User.id == chat_participants.c.user_id, _account_erased()
        )
        has_member = exists().where(chat_participants.c.chat_id == Chat.id, ~erased)
        result = await self.db.execute(
            select(Chat.id)
            .where(Chat.chat_type == "group", ~has_member)
            .order_by(Chat.id)
        )
        return list(result.scalars().all())

    async def any_account_id(self) -> uuid.UUID | None:
        """Some account that this session can see, or None."""
        result = await self.db.execute(select(User.id).order_by(User.id).limit(1))
        return result.scalar_one_or_none()

    async def set_group_owner(self, chat_id: uuid.UUID, owner_id: uuid.UUID) -> int:
        """Make ``owner_id`` the group's owner. Returns the affected rowcount."""
        result = await self.db.execute(
            update(Chat).where(Chat.id == chat_id).values(created_by=owner_id)
        )
        return _rowcount(result)

    async def seed_read_receipt(
        self, chat_id: uuid.UUID, user_id: uuid.UUID, read_at: datetime
    ) -> None:
        """Start a member's read high-water-mark at ``read_at`` unless one exists.

        A member added to a group has not missed the history that came before they
        joined, so without this mark every earlier message would count as unread.
        """
        receipt_stmt = (
            pg_insert(ChatReadReceipt)
            .values(chat_id=chat_id, user_id=user_id, last_read_at=read_at)
            .on_conflict_do_nothing(
                index_elements=[ChatReadReceipt.chat_id, ChatReadReceipt.user_id]
            )
        )
        await self.db.execute(receipt_stmt)

    async def mark_chat_notifications_read(
        self, chat_id: uuid.UUID, user_id: uuid.UUID
    ) -> int:
        """Mark the user's unread alerts for this chat read. Returns the rowcount.

        Each message creates a persistent ``chat.*`` notification that links to the
        chat. Reading the chat reads them too, so the bell and the messenger agree.
        """
        result = await self.db.execute(
            update(Notification)
            .where(
                Notification.user_id == user_id,
                Notification.read.is_(False),
                Notification.type.like("chat.%"),
                Notification.url == f"/messenger/{chat_id}",
            )
            .values(read=True, read_at=utc_now())
        )
        return _rowcount(result)

    async def delete_message_notifications(
        self, chat_id: uuid.UUID, message_ids: Sequence[uuid.UUID]
    ) -> int:
        """Delete the bell entries the given messages produced. Returns the rowcount.

        Each entry carries the first characters of its message, so it must not
        outlive the message. The match is exact and indexed: the entry's
        ``dedupe_key`` names the message, and its link and type must be this
        chat's. No text search is involved.

        ``notifications.tenant_id`` is owned by the migrations and has no mapped
        column, so on PostgreSQL the current tenant is matched by name on top of
        the table's row-level policy.
        """
        unique_ids = list(dict.fromkeys(message_ids))
        if not unique_ids:
            return 0
        tenant = capture_tenant_id()
        scope_to_tenant = (
            tenant is not None and self.db.get_bind().dialect.name == "postgresql"
        )
        deleted = 0
        for start in range(0, len(unique_ids), _NOTIFICATION_KEY_BATCH):
            keys = [
                key
                for message_id in unique_ids[start : start + _NOTIFICATION_KEY_BATCH]
                for key in (
                    chat_message_dedupe_key(message_id),
                    chat_reply_dedupe_key(message_id),
                )
            ]
            stmt = delete(Notification).where(
                Notification.dedupe_key.in_(keys),
                Notification.url == chat_notification_url(chat_id),
                Notification.type.in_(
                    (CHAT_MESSAGE_NOTIFICATION_TYPE, CHAT_REPLY_NOTIFICATION_TYPE)
                ),
            )
            if scope_to_tenant:
                stmt = stmt.where(
                    column("tenant_id", Uuid(as_uuid=True)) == uuid.UUID(str(tenant))
                )
            result = await self.db.execute(stmt)
            deleted += max(_rowcount(result), 0)
        return deleted

    async def delete_chat_notifications_for_user(
        self, chat_id: uuid.UUID, user_id: uuid.UUID
    ) -> int:
        """Delete one member's bell entries for this chat. Returns the rowcount."""
        stmt = delete(Notification).where(
            Notification.user_id == user_id,
            Notification.url == chat_notification_url(chat_id),
            Notification.type.in_(
                (CHAT_MESSAGE_NOTIFICATION_TYPE, CHAT_REPLY_NOTIFICATION_TYPE)
            ),
        )
        tenant = capture_tenant_id()
        if tenant is not None and self.db.get_bind().dialect.name == "postgresql":
            stmt = stmt.where(
                column("tenant_id", Uuid(as_uuid=True)) == uuid.UUID(str(tenant))
            )
        result = await self.db.execute(stmt)
        return max(_rowcount(result), 0)

    async def delete_message_attachments(
        self,
        message_id: uuid.UUID,
        *,
        chat_id: uuid.UUID,
        user_id: uuid.UUID | None = None,
    ) -> list[str]:
        """Delete Attachment rows for a message in ``chat_id`` and return URLs."""
        await self._set_message_rls_user(user_id)
        result = await self.db.execute(
            delete(Attachment)
            .where(
                Attachment.message_id.in_(
                    select(Message.id).where(
                        Message.id == message_id,
                        Message.chat_id == chat_id,
                    )
                )
            )
            .returning(Attachment.url)
        )
        return [url for url in result.scalars().all() if url]

    async def rename_chat(self, chat_id: uuid.UUID, name: str) -> int:
        """Rename a chat (group display title). Returns affected rowcount.

        Core update; Chat.updated_at's onupdate=utc_now is applied
        automatically so a renamed chat re-sorts to the top of the list.
        """
        stmt = update(Chat).where(Chat.id == chat_id).values(name=name)
        result = await self.db.execute(stmt)
        return _rowcount(result)

    async def get_unread_count(
        self, chat_id: uuid.UUID, user_id: uuid.UUID, chat_type: str = "dm"
    ) -> int:
        """
        Count unread messages for a user in a chat.

        DMs use Message.read_status (unchanged, Option A). GROUP
        chats use the per-recipient ChatReadReceipt high-water-mark: a message is
        unread when sender_id != user AND (no receipt OR created_at >
        last_read_at). chat_type is passed by the sole caller (get_chat_details,
        which already holds chat.chat_type) — no internal Chat re-query.
        """
        # The authenticated caller supplies this identity after membership auth.
        await self._set_message_rls_user(user_id)

        if chat_type == "group":
            group_query = (
                select(func.count())
                .select_from(Message)
                .outerjoin(
                    ChatReadReceipt,
                    and_(
                        ChatReadReceipt.chat_id == Message.chat_id,
                        ChatReadReceipt.user_id == user_id,
                    ),
                )
                .where(
                    Message.chat_id == chat_id,
                    Message.sender_id != user_id,
                    Message.deleted_at.is_(None),
                    or_(
                        ChatReadReceipt.last_read_at.is_(None),
                        Message.created_at > ChatReadReceipt.last_read_at,
                    ),
                )
            )
            return (await self.db.execute(group_query)).scalar_one()

        query = (
            select(func.count())
            .select_from(Message)
            .where(
                Message.chat_id == chat_id,
                Message.read_status == False,  # noqa: E712
                Message.sender_id != user_id,
                Message.deleted_at.is_(None),
            )
        )
        return (await self.db.execute(query)).scalar_one()

    async def get_last_message(
        self, chat_id: uuid.UUID, *, user_id: uuid.UUID | None = None
    ) -> MessageDTO | None:
        """
        Get the most recent message in a chat.

        Args:
            chat_id: The UUID of the chat.

        Returns:
            The latest Message object or None.
        """
        await self._set_message_rls_user(user_id)
        query = (
            select(Message)
            .where(Message.chat_id == chat_id)
            .order_by(Message.created_at.desc(), Message.id.desc())
            .limit(1)
            .options(selectinload(Message.attachments))
        )
        row = (await self.db.execute(query)).scalar_one_or_none()
        if row is None:
            return None
        message = _message_dto_without_senders(row)
        await self._hydrate_message_senders([message], include_root_senders=True)
        return message

    async def get_messages(
        self,
        chat_id: uuid.UUID,
        cursor: str | None,
        limit: int,
        *,
        user_id: uuid.UUID | None = None,
        for_update: bool = False,
    ) -> tuple[list[MessageDTO], bool, str | None]:
        """
        Fetch messages for a specific chat with pagination.

        If ``user_id`` is provided, set the PostgreSQL
        RLS GUC so the ``messages_participant_isolation`` policy filters rows
        to only those in chats the user participates in.  This is a defense-
        in-depth layer on top of the existing SpiceDB authorization check.
        """
        await self._set_message_rls_user(user_id)

        query = (
            select(Message)
            .where(Message.chat_id == chat_id)
            .options(
                selectinload(Message.attachments),
                # One extra SELECT … WHERE message_id IN (…) per page;
                # the query service aggregates these into ReactionAggregate.
                selectinload(Message.reactions),
                # Load immediate quote targets; sender fields are projected in a
                # separate bounded batch below, not from the full User entity.
                selectinload(Message.replied_to),
            )
        )

        if for_update:
            # Maintenance locks each bounded page before its separate attachment
            # select. An Attachment FK insert then cannot commit after the page was
            # enumerated and be removed by the final cascade without an outbox URL.
            query = query.with_for_update(of=Message)

        cursor_info = _decode_uuid_keyset_cursor(cursor)
        if cursor_info:
            cursor_dt, cursor_id = cursor_info
            query = query.where(
                or_(
                    Message.created_at < cursor_dt,
                    and_(Message.created_at == cursor_dt, Message.id < cursor_id),
                )
            )

        query = query.order_by(Message.created_at.desc(), Message.id.desc()).limit(
            limit + 1
        )
        result = await self.db.execute(query)
        rows = list(result.scalars().all())

        has_more = len(rows) > limit
        if has_more:
            rows = rows[:limit]

        next_cursor = None
        if has_more and rows:
            # oldest message is the last one in the desc list
            oldest_message = rows[-1]
            next_cursor = encode_datetime_cursor(
                oldest_message.created_at, str(oldest_message.id)
            )

        messages = [_message_dto_without_senders(m) for m in rows]
        await self._hydrate_message_senders(messages, include_root_senders=False)
        return messages, has_more, next_cursor

    async def create_message(self, message: Message) -> MessageDTO:
        """
        Persist a new message to the database.

        The ``messages_participant_isolation`` policy also checks INSERT on
        PostgreSQL and needs the sender's transaction-local identity. Plain sends
        and forwards reach here without an Idempotency-Key, so bind the sender
        here rather than relying on the caller.
        """
        if self.db.get_bind().dialect.name == "postgresql":
            # Guarded so non-PostgreSQL callers never read sender_id; the helper
            # performs the same dialect check and would be a no-op otherwise.
            await self._set_message_rls_user(message.sender_id)
        self.db.add(message)
        await self.db.flush()
        return MessageDTO.model_validate(message)

    async def mark_messages_read(
        self, chat_id: uuid.UUID, user_id: uuid.UUID, chat_type: str = "dm"
    ) -> tuple[datetime, int]:
        """Mark a chat read for a user; return ``(read_at, affected)``.

        Stamps ``read_at`` (Python ``utc_now`` so the exact stored
        value is available to the broadcast frame) and returns
        ``(read_at, affected_count)`` so the caller broadcasts a chat-level read
        receipt only when ``affected_count > 0`` (no re-SELECT, no churn).

        The DM path bulk-updates Message.read_status/read_at of messages that
        are not deleted. The GROUP path uses the per-recipient
        ChatReadReceipt high-water-mark: (a) count messages from OTHER senders not
        yet covered by the mark BEFORE upserting, so the broadcast gate keeps DM
        semantics (only broadcast when something new became read); (b) upsert the
        receipt to ``read_at``, never moving it backwards; (c) return
        ``(persisted_read_at, affected)``. The WS frame shape is UNCHANGED
        (``{type:"read", chat_id, user_id, read_at}``).
        """
        await self._set_message_rls_user(user_id)
        read_at = utc_now()

        if chat_type == "group":
            old_last_read_at = (
                await self.db.execute(
                    select(ChatReadReceipt.last_read_at).where(
                        and_(
                            ChatReadReceipt.chat_id == chat_id,
                            ChatReadReceipt.user_id == user_id,
                        )
                    )
                )
            ).scalar_one_or_none()

            # (a) affected = other-sender messages not yet covered by the mark.
            count_query = (
                select(func.count())
                .select_from(Message)
                .where(
                    Message.chat_id == chat_id,
                    Message.sender_id != user_id,
                    Message.deleted_at.is_(None),
                )
            )
            if old_last_read_at is not None:
                count_query = count_query.where(Message.created_at > old_last_read_at)
            affected = (await self.db.execute(count_query)).scalar_one()

            # (b) atomic dialect-aware upsert with monotonic
            # high-water-mark advancement so concurrent mark-read requests
            # cannot race into IntegrityError or regress last_read_at.
            monotonic_read_at = case(
                (ChatReadReceipt.last_read_at < read_at, read_at),
                else_=ChatReadReceipt.last_read_at,
            )
            receipt_stmt = (
                pg_insert(ChatReadReceipt)
                .values(chat_id=chat_id, user_id=user_id, last_read_at=read_at)
                .on_conflict_do_update(
                    index_elements=[ChatReadReceipt.chat_id, ChatReadReceipt.user_id],
                    set_={"last_read_at": monotonic_read_at},
                )
                .returning(ChatReadReceipt.last_read_at)
            )
            persisted_read_at = (await self.db.execute(receipt_stmt)).scalar_one()
            return self._ensure_utc(persisted_read_at), int(affected)

        # DM path: the read mark lives on the message rows.
        stmt = (
            update(Message)
            .where(
                and_(
                    Message.chat_id == chat_id,
                    Message.sender_id != user_id,
                    Message.read_status.is_(False),
                    Message.deleted_at.is_(None),
                )
            )
            .values(read_status=True, read_at=read_at)
        )
        result = await self.db.execute(stmt)
        affected = _rowcount(result)
        if affected < 0:
            affected = 0
        return read_at, affected

    async def edit_message(
        self,
        message_id: uuid.UUID,
        author_id: uuid.UUID,
        new_content: str,
        *,
        chat_id: uuid.UUID,
    ) -> tuple[datetime | None, int]:
        """Edit a message's content (author-only).

        Mirrors mark_messages_read: stamps ``edited_at`` in Python
        (``utc_now`` so the exact value is available to the broadcast frame) and
        returns ``(edited_at, affected)``. The WHERE clause is scoped to the
        requested chat, author, and live message, so a cross-chat ID, non-author,
        or already-deleted message yields ``affected == 0`` (the caller raises 404,
        no existence leak).
        ``edited_at`` is None when nothing matched.
        """
        await self._set_message_rls_user(author_id)
        stmt = (
            select(Message)
            .where(
                and_(
                    Message.id == message_id,
                    Message.chat_id == chat_id,
                    Message.sender_id == author_id,
                    Message.deleted_at.is_(None),
                )
            )
            .with_for_update()
        )
        result = await self.db.execute(stmt)
        message = result.scalar_one_or_none()
        if message is None:
            return None, 0

        edited_at = utc_now()
        message.content = new_content
        message.edited_at = edited_at
        message.record_event(
            MessageEdited(message_id=message.id, chat_id=message.chat_id)
        )
        return edited_at, 1

    async def soft_delete_message(
        self, message_id: uuid.UUID, author_id: uuid.UUID, *, chat_id: uuid.UUID
    ) -> tuple[datetime | None, int]:
        """Soft-delete a message (author-only).

        (D1) — sets ``deleted_at`` AND clears ``content`` (the deleted
               text must not linger in the DB or leak through any response path); the row
               persists as a tombstone the frontend renders as "Message deleted".
               Chat-scoped author-only WHERE makes a cross-chat ID, repeat-delete, or a
               non-author a no-op (``affected == 0`` → caller raises 404). Returns
               ``(deleted_at, affected)``.
        """
        await self._set_message_rls_user(author_id)
        stmt = (
            select(Message)
            .where(
                and_(
                    Message.id == message_id,
                    Message.chat_id == chat_id,
                    Message.sender_id == author_id,
                    Message.deleted_at.is_(None),
                )
            )
            .with_for_update()
        )
        result = await self.db.execute(stmt)
        message = result.scalar_one_or_none()
        if message is None:
            return None, 0

        deleted_at = utc_now()
        message.deleted_at = deleted_at
        message.content = ""
        message.record_event(
            MessageDeleted(message_id=message.id, chat_id=message.chat_id)
        )
        return deleted_at, 1

    async def message_exists_in_chat(
        self,
        message_id: uuid.UUID,
        chat_id: uuid.UUID,
        *,
        user_id: uuid.UUID | None = None,
    ) -> bool:
        """Whether a message with this id belongs to this chat.

        The reaction service calls this to return a clean 404 before an INSERT.
        Unlike edit/delete (author-only WHERE → affected == 0 surfaces a missing
        message), reactions are not author-gated, so a bogus message_id would
        otherwise FK-fail the INSERT mid-transaction — hence an explicit check.
        """
        await self._set_message_rls_user(user_id)
        stmt = select(
            exists().where(and_(Message.id == message_id, Message.chat_id == chat_id))
        )
        return bool((await self.db.execute(stmt)).scalar())

    async def add_reaction(
        self, message_id: uuid.UUID, user_id: uuid.UUID, emoji: str
    ) -> bool:
        """Add a reaction idempotently. Returns True iff a NEW row was inserted.

        Pg_insert(...).on_conflict_do_nothing targets the
        (user_id, message_id, emoji) unique constraint, so a repeat reaction is a
        no-op (returns False → the caller skips the broadcast). The id +
        created_at column defaults (generate_uuid7 / utc_now) are applied by the
        Core insert for the omitted columns.
        """
        # SQLAlchemy compiles this PostgreSQL upsert for SQLite as well.
        stmt = (
            pg_insert(MessageReaction)
            .values(message_id=message_id, user_id=user_id, emoji=emoji)
            .on_conflict_do_nothing(
                index_elements=[
                    MessageReaction.user_id,
                    MessageReaction.message_id,
                    MessageReaction.emoji,
                ]
            )
        )
        result = await self.db.execute(stmt)
        return _rowcount(result) > 0

    async def remove_reaction(
        self, message_id: uuid.UUID, user_id: uuid.UUID, emoji: str
    ) -> int:
        """Remove a reaction. Returns affected rowcount (0 = nothing to remove).

        Idempotent: removing a non-existent reaction is a benign no-op
        (the caller skips the broadcast when affected == 0).
        """
        stmt = delete(MessageReaction).where(
            and_(
                MessageReaction.message_id == message_id,
                MessageReaction.user_id == user_id,
                MessageReaction.emoji == emoji,
            )
        )
        result = await self.db.execute(stmt)
        affected = _rowcount(result)
        return affected if affected > 0 else 0

    async def get_reactors(
        self,
        message_id: uuid.UUID,
        emoji: str,
        *,
        user_id: uuid.UUID,
    ) -> list[User]:
        """Fetch the users who reacted to a message with a specific emoji.

        Powers the reactor-list "who reacted" popover. A direct JOIN of users →
        message_reactions and the RLS-protected Message row returns only reactors
        for a message visible to the authenticated user, oldest-reaction-first.
        selectinload(User.profile) eagerly loads the profile (full_name + avatar_url
        live on UserProfile, a lazy="noload" relationship — without this they'd be
        None) so the service reads them in one extra SELECT, never an N+1. The
        (user_id, message_id, emoji) unique constraint guarantees one reaction row
        per user for this emoji, so the result is naturally distinct.
        """
        await self._set_message_rls_user(user_id)
        stmt = (
            select(User)
            .join(MessageReaction)
            .join(Message)
            .where(
                and_(
                    Message.id == message_id,
                    MessageReaction.emoji == emoji,
                )
            )
            .options(selectinload(User.profile))
            .order_by(MessageReaction.created_at.asc())
        )
        result = await self.db.execute(stmt)
        return list(result.scalars().all())

    async def delete_messages(
        self,
        message_ids: list[uuid.UUID],
        *,
        chat_id: uuid.UUID | None = None,
        user_id: uuid.UUID | None = None,
    ) -> int:
        """
        Delete multiple messages by their IDs.
        """
        if not message_ids:
            return 0
        await self._set_message_rls_user(user_id)
        if self.db.get_bind().dialect.name == "postgresql" and chat_id is None:
            raise ValueError("chat_id is required for PostgreSQL message deletion")
        stmt = delete(Message).where(Message.id.in_(message_ids))
        if chat_id is not None:
            stmt = stmt.where(Message.chat_id == chat_id)
        result = await self.db.execute(stmt)
        # Use actual rowcount from the driver rather than input length —
        # some rows may have been deleted by a concurrent request.
        return max(_rowcount(result), 0)

    async def delete_chat(self, chat_id: uuid.UUID) -> None:
        """
        Delete a chat by its ID.
        """
        stmt = delete(Chat).where(Chat.id == chat_id)
        await self.db.execute(stmt)

    async def update_timestamp_by_id(
        self, chat_id: uuid.UUID, timestamp: datetime
    ) -> None:
        """
        Update the `updated_at` timestamp of a chat by its ID.
        """
        stmt = update(Chat).where(Chat.id == chat_id).values(updated_at=timestamp)
        await self.db.execute(stmt)

    async def get_user_not_erased(self, user_id: uuid.UUID) -> User | None:
        """Fetch a User by primary key; an erased account is not found.

        A deactivated account that is not erased is found: the website lists it.
        """
        stmt = select(User).where(User.id == user_id, ~_account_erased())
        result = await self.db.execute(stmt)
        return result.scalar_one_or_none()

    async def get_users_not_erased(self, user_ids: list[uuid.UUID]) -> list[User]:
        """Fetch User entities by primary keys, leaving out erased accounts."""
        if not user_ids:
            return []
        stmt = select(User).where(User.id.in_(user_ids), ~_account_erased())
        result = await self.db.execute(stmt)
        return list(result.scalars().all())

    async def check_participant(self, chat_id: uuid.UUID, user_id: uuid.UUID) -> bool:
        """Return True iff user_id is a participant of chat_id.

        Uses SELECT EXISTS instead of SELECT col +
        Python null-check so the database short-circuits on the first matching
        row and returns a single boolean without materialising any data.
        """
        with _tracer.start_as_current_span(
            "chat_repository.check_participant",
            attributes={"chat.id": str(chat_id), "user.id": str(user_id)},
        ):
            # The association table has no tenant policy of its own. Join both
            # protected parents so membership cannot authorize an RLS-hidden
            # chat or user (including the ws-hub's internal callback).
            membership = (
                select(chat_participants.c.chat_id)
                .join(Chat, Chat.id == chat_participants.c.chat_id)
                .join(User, User.id == chat_participants.c.user_id)
                .where(
                    chat_participants.c.chat_id == chat_id,
                    chat_participants.c.user_id == user_id,
                )
            )
            stmt = select(membership.exists())
            result = await self.db.execute(stmt)
            return bool(result.scalar())

    async def search_chats(
        self, user_id: uuid.UUID, words: Sequence[str], limit: int
    ) -> list[ChatSearchRow]:
        """Find the user's chats by group title or another member's name.

        ``words`` are non-empty and already lower-cased; every one of them must
        occur in the same name. Only chats with a current membership row of
        ``user_id`` are considered and message text is never read. The
        association table has no tenant policy, so both protected parents are
        joined: an RLS-hidden chat or user cannot match.
        """
        mine = chat_participants.alias("mine")
        other = chat_participants.alias("other")

        def has_words(name: Any) -> Any:
            folded = _search_folded(name)
            return and_(*(folded.contains(word, autoescape=True) for word in words))

        member_name = (
            select(UserProfile.full_name)
            .select_from(other)
            .join(User, User.id == other.c.user_id)
            .join(UserProfile, UserProfile.user_id == User.id)
            .where(
                other.c.chat_id == Chat.id,
                other.c.user_id != user_id,
                has_words(UserProfile.full_name),
            )
            .order_by(UserProfile.full_name, User.id)
            .limit(1)
            .correlate(Chat)
            .scalar_subquery()
        )
        # A direct chat is titled by the other member, a group by its own name.
        is_direct = Chat.chat_type == "dm"
        group_title_matches = and_(Chat.chat_type == "group", has_words(Chat.name))
        title = case((is_direct, member_name), else_=Chat.name)
        titled = or_(is_direct, group_title_matches)
        rank = case(
            (
                and_(
                    titled,
                    _search_folded(title).startswith(words[0], autoescape=True),
                ),
                0,
            ),
            (titled, 1),
            else_=2,
        )
        stmt = (
            select(
                Chat.id,
                Chat.chat_type,
                Chat.name,
                member_name.label("member_name"),
                rank.label("rank"),
            )
            .join(mine, and_(mine.c.chat_id == Chat.id, mine.c.user_id == user_id))
            .where(or_(group_title_matches, member_name.is_not(None)))
            .order_by(rank, Chat.updated_at.desc(), Chat.id.desc())
            .limit(limit)
        )
        # A database error quotes the bound search words: the span must not.
        with _tracer.start_as_current_span(
            "chat_repository.search_chats",
            attributes={"user.id": str(user_id)},
            record_exception=False,
            set_status_on_exception=False,
        ):
            result = await self.db.execute(stmt)
        found: list[ChatSearchRow] = []
        for chat_id, chat_type, name, member, position in result.all():
            direct = chat_type == "dm"
            found.append(
                ChatSearchRow(
                    chat_id=chat_id,
                    title=member if direct else (name or ""),
                    matched_participant=member if position == 2 else "",
                    rank=position,
                )
            )
        return found

    async def get_participants(self, chat_id: uuid.UUID) -> list[uuid.UUID]:
        """Fetch all participant IDs for a chat."""
        stmt = select(chat_participants.c.user_id).where(
            chat_participants.c.chat_id == chat_id
        )
        result = await self.db.execute(stmt)
        return [row[0] for row in result.all()]

    async def get_read_receipts(
        self, chat_id: uuid.UUID
    ) -> list[tuple[uuid.UUID, datetime]]:
        """All (user_id, last_read_at) read receipts for a chat.

        Powers ChatResponse.read_receipts (the per-member "seen by" map the FE
        folds together with live `read` frames). Group-only in practice — a DM
        has no receipt rows, so this returns [] (DMs keep using read_status).
        """
        stmt = (
            select(ChatReadReceipt.user_id, ChatReadReceipt.last_read_at)
            .join(
                chat_participants,
                and_(
                    chat_participants.c.chat_id == ChatReadReceipt.chat_id,
                    chat_participants.c.user_id == ChatReadReceipt.user_id,
                ),
            )
            .where(ChatReadReceipt.chat_id == chat_id)
        )
        result = await self.db.execute(stmt)
        return [(row[0], row[1]) for row in result.all()]

    async def get_message_by_id(
        self,
        message_id: uuid.UUID,
        *,
        user_id: uuid.UUID | None = None,
        chat_id: uuid.UUID | None = None,
    ) -> MessageDTO | None:
        """Fetch a specific message by its ID, converted to DTO."""
        await self._set_message_rls_user(user_id)
        stmt = select(Message).where(Message.id == message_id)
        if chat_id is not None:
            stmt = stmt.where(Message.chat_id == chat_id)
        stmt = stmt.options(
            selectinload(Message.attachments),
            # replied_to for the idempotent-resend reply preview.
            selectinload(Message.replied_to),
        )
        result = await self.db.execute(stmt)
        msg = result.scalars().first()
        if msg is None:
            return None
        message = _message_dto_without_senders(msg)
        await self._hydrate_message_senders([message], include_root_senders=True)
        return message

    # P2-fix (audit 2026-02-26): Without a LIMIT the presence audience query is
    # O(chats × participants) and can load tens-of-thousands of UUIDs into memory
    # for heavily-connected users (e.g. admins in many group chats).
    # 500 recipients is generous for real-time presence while preventing exhaustion.
    _PRESENCE_AUDIENCE_LIMIT: int = 500

    async def get_presence_audiences(
        self, user_ids: Sequence[uuid.UUID]
    ) -> dict[uuid.UUID, list[uuid.UUID]]:
        """Who may see each of these people: everyone who shares a chat with them.

        The person themself is left out, and so is anyone without a
        co-participant. Capped at ``_PRESENCE_AUDIENCE_LIMIT`` per person.
        """
        own = chat_participants.alias("own")
        other = chat_participants.alias("other")
        pairs = (
            select(own.c.user_id.label("subject"), other.c.user_id.label("viewer"))
            .join_from(own, other, other.c.chat_id == own.c.chat_id)
            .where(own.c.user_id.in_(user_ids), other.c.user_id != own.c.user_id)
            .distinct()
            .subquery()
        )
        ranked = select(
            pairs.c.subject,
            pairs.c.viewer,
            func.row_number()
            .over(partition_by=pairs.c.subject, order_by=pairs.c.viewer)
            .label("position"),
        ).subquery()
        result = await self.db.execute(
            select(ranked.c.subject, ranked.c.viewer).where(
                ranked.c.position <= self._PRESENCE_AUDIENCE_LIMIT
            )
        )
        audiences: dict[uuid.UUID, list[uuid.UUID]] = {}
        for subject, viewer in result.all():
            audiences.setdefault(subject, []).append(viewer)
        return audiences
