"""Chat REST API endpoints.

TD-W9-01/05 (audit 2026-03-16): The dead ChatService wrapper is removed.
Each endpoint now injects the narrowest service it needs:
  - POST /chats           → ChatCreationService
  - GET  /chats*          → ChatQueryService   (primary; membership revocation)
  - POST /chats/{id}/messages, /{id}/read, /{id}/clear, DELETE /{id}
                          → ChatCommandService (write DB)

Membership-derived chat reads use the primary component. A lagging read replica
could otherwise keep authorizing a removed participant and return private data.
"""

import re
import uuid
from typing import Annotated
from urllib.parse import urlsplit, urlunsplit

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    Header,
    Query,
    Response,
    UploadFile,
)
from sqlalchemy import or_, select

from app.api.deps import (
    get_current_admin_user_from_dishka,
    get_current_user_from_dishka,
    get_locale,
)
from app.api.validation import raise_forbidden, raise_not_found
from app.core.config import settings
from app.core.config.storage import CHAT_MAX_MESSAGE_LENGTH
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.models import Attachment, Chat, Message, User
from app.models.chat import chat_participants
from app.repositories.chat_repository import ChatRepository
from app.schemas.chat import (
    AddParticipant,
    ChatCreate,
    ChatMaintenanceResult,
    ChatResponse,
    ChatsListOut,
    ForwardMessages,
    GroupChatCreate,
    MessageResponse,
    MessagesListOut,
    ReactionEmoji,
    ReactorOut,
    RenameChat,
)
from app.schemas.validators import NulFreeStr
from app.services.chat.command_service import (
    ChatMaintenanceService,
    ChatMessageDispatcher,
)
from app.services.chat.creation_service import ChatCreationService
from app.services.chat.query_service import ChatQueryService
from app.services.private_attachments import (
    _path_segments,
    private_attachment_filename,
    private_attachment_response,
    private_attachment_storage_key,
)
from app.utils.files import _get_storage_backend

router = APIRouter(prefix="/chats", tags=["chats"])

# Routine chat traffic gets its own per-user budgets instead of the 5/minute
# sensitive tier meant for auth endpoints. The sensitive key omits the HTTP
# method, so reads and writes use distinct prefixes and never share a bucket.
_CHAT_READ_LIMIT = Depends(
    sensitive_route_limit(
        limit_value=settings.rate_limit_chat_read,
        key_prefix="chat-read",
    )
)
_CHAT_WRITE_LIMIT = Depends(
    sensitive_route_limit(
        limit_value=settings.rate_limit_chat_write,
        key_prefix="chat-write",
    )
)


def _chat_attachment_url_matches_resource(
    storage_url: str,
    chat_id: uuid.UUID,
    filename: str,
) -> bool:
    """Require a private storage key to carry the same chat identity as its row."""
    segments = _path_segments(storage_url)
    expected_directory = f"chat_{chat_id}"
    for index, segment in enumerate(segments):
        if segment != "chat_uploads":
            continue
        tail = segments[index + 1 :]
        if len(tail) == 1 and tail[0] == filename:
            # Current flat keys embed the owner in the generated filename.
            return filename.startswith(f"{expected_directory}_")
        if len(tail) == 2 and tail[1] == filename:
            # Historical hierarchical keys carry the owner in the directory.
            return tail[0] == expected_directory
    return False


@router.get(
    "",
    response_model=ChatsListOut,
    dependencies=[
        Depends(
            sensitive_route_limit(
                limit_value=settings.rate_limit_chat,
                key_prefix="chat-read",
            )
        )
    ],
)
@inject
async def get_chats(
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    query_service: FromDishka[ChatQueryService],
    cursor: str | None = Query(None, description="Pagination cursor"),
    limit: int = Query(20, ge=1, le=100, description="Number of chats to return"),
) -> ChatsListOut:
    """Get all chats for the current user with cursor-based pagination."""
    return await query_service.get_chats(current_user, cursor, limit)


@router.post(
    "",
    response_model=ChatResponse,
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def create_chat(
    chat_in: ChatCreate,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    creation_service: FromDishka[ChatCreationService],
    locale: Annotated[str, Depends(get_locale)],
) -> ChatResponse:
    """Create a new chat with a user.  If a DM chat already exists, return it."""
    return await creation_service.create_chat(
        current_user, chat_in.participant_id, locale=locale
    )


@router.post(
    "/groups",
    response_model=ChatResponse,
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def create_group(
    group_in: GroupChatCreate,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    creation_service: FromDishka[ChatCreationService],
    locale: Annotated[str, Depends(get_locale)],
) -> ChatResponse:
    """Create a named group chat (Wave 209 G1).

    Static /groups route placed before the dynamic /{chat_id} routes (idiomatic
    static-before-dynamic; no POST /{chat_id} exists today, but this future-proofs
    against shadowing). W174 auto-cookie covers POST CSRF.
    """
    return await creation_service.create_group(
        current_user, group_in.name, group_in.participant_ids, locale=locale
    )


@router.get(
    "/{chat_id}",
    response_model=ChatResponse,
    dependencies=[_CHAT_READ_LIMIT],
)
@inject
async def get_chat(
    chat_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    query_service: FromDishka[ChatQueryService],
    locale: Annotated[str, Depends(get_locale)],
) -> ChatResponse:
    """Get details for a specific chat."""
    return await query_service.get_chat_details(chat_id, current_user, locale=locale)


@router.get(
    "/{chat_id}/attachments/{filename:path}",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_static))
    ],
    response_model=None,
)
@inject
async def download_chat_attachment(
    chat_id: uuid.UUID,
    filename: str,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    locale: Annotated[str, Depends(get_locale)],
    # Membership is a revocation-sensitive authorization decision.  Always
    # read it from the primary database instead of a potentially lagging read
    # replica so removed participants lose access immediately.
    db: FromDishka[AsyncDatabaseSession],
) -> Response:
    """Download a chat attachment after live membership authorization."""

    try:
        private_attachment_storage_key("chat", chat_id, filename)
    except ValueError:
        raise_not_found("attachment", locale, exact_key="errors.not_found")

    chat = await db.get(Chat, chat_id)
    if chat is None:
        raise_not_found("chat", locale)

    membership = await db.execute(
        select(chat_participants.c.user_id).where(
            chat_participants.c.chat_id == chat_id,
            chat_participants.c.user_id == current_user.id,
        )
    )
    if membership.scalar_one_or_none() is None:
        raise_forbidden(locale, "errors.chat.not_participant")

    await ChatRepository(db).set_message_rls_user(current_user.id)
    # Match current hierarchical and flat legacy keys before loading rows.
    # URL helpers inspect the path separately from query/fragment data. Match
    # the key in the URL path before applying LIMIT, so a suffix occurring in
    # a query or fragment cannot hide a live row or an ambiguous duplicate.
    # Escape LIKE metacharacters in the validated suffix.
    key_suffixes = [f"/chat_uploads/chat_{chat_id}/{filename}"]
    if filename.startswith(f"chat_{chat_id}_"):
        key_suffixes.append(f"/chat_uploads/{filename}")
    escaped_suffixes = [suffix.replace("_", "!_") for suffix in key_suffixes]
    url_matches = [
        Attachment.url.like(f"%{suffix}{trailing}", escape="!")
        for suffix in escaped_suffixes
        for trailing in ("", "?%", "#%")
    ]
    path_matches = [
        Attachment.url.regexp_match(
            rf"^https?://[^/?#]+[^?#]*{re.escape(suffix)}([?#].*)?$"
        )
        for suffix in key_suffixes
    ]
    attachment_rows = (
        await db.execute(
            select(Attachment)
            .join(Message, Attachment.message_id == Message.id)
            .where(
                Message.chat_id == chat_id,
                Message.deleted_at.is_(None),
                or_(*url_matches),
                or_(*path_matches),
            )
            .limit(2)
        )
    ).scalars()
    matching_attachments = [
        item
        for item in attachment_rows
        if private_attachment_filename(item.url, "chat") == filename
        and _chat_attachment_url_matches_resource(item.url, chat_id, filename)
    ]
    if len(matching_attachments) > 1:
        # The URL is the storage identity; multiple live rows for one key are
        # ambiguous, so never silently choose from the bounded result set.
        raise_not_found("attachment", locale, exact_key="errors.not_found")
    attachment = matching_attachments[0] if matching_attachments else None
    if attachment is None:
        raise_not_found("attachment", locale, exact_key="errors.not_found")

    max_size_bytes = int(settings.chat_attachment_max_size_bytes)
    if max_size_bytes <= 0 or attachment.size < 0 or attachment.size > max_size_bytes:
        raise_not_found("attachment", locale, exact_key="errors.not_found")

    try:
        parsed_storage_url = urlsplit(attachment.url)
        storage_url = urlunsplit(parsed_storage_url._replace(query="", fragment=""))
        data = await _get_storage_backend().read_file(
            storage_url, max_bytes=attachment.size
        )
    except (FileNotFoundError, ValueError):
        raise_not_found("attachment", locale, exact_key="errors.not_found")
    if len(data) != attachment.size:
        raise_not_found("attachment", locale, exact_key="errors.not_found")
    return private_attachment_response(data, filename)


@router.get(
    "/{chat_id}/messages",
    response_model=MessagesListOut,
    dependencies=[_CHAT_READ_LIMIT],
)
@inject
async def get_messages(
    chat_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    query_service: FromDishka[ChatQueryService],
    locale: Annotated[str, Depends(get_locale)],
    cursor: str | None = Query(None, description="Pagination cursor"),
    limit: int = Query(50, ge=1, le=100, description="Number of messages to return"),
) -> MessagesListOut:
    """Get messages for a chat with cursor-based pagination (oldest first)."""
    return await query_service.get_messages(
        chat_id, current_user, cursor=cursor, limit=limit, locale=locale
    )


@router.post(
    "/{chat_id}/messages",
    response_model=MessageResponse,
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def send_message(
    chat_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    dispatcher: FromDishka[ChatMessageDispatcher],
    locale: Annotated[str, Depends(get_locale)],
    content: Annotated[NulFreeStr, Form(max_length=CHAT_MAX_MESSAGE_LENGTH)] = "",
    files: list[UploadFile] = File(default=[]),
    reply_to_message_id: uuid.UUID | None = Form(
        None,
        description="ID of the message being replied to, if this is a reply.",
    ),
    idempotency_key: str | None = Header(
        None,
        alias="Idempotency-Key",
        max_length=64,
        description="Client-generated idempotency key to deduplicate retried sends.",
    ),
) -> MessageResponse:
    """Send a message to a chat.  Supports ``Idempotency-Key`` header for retry-safe sends."""
    return await dispatcher.send_message(
        chat_id,
        current_user,
        content,
        files,
        locale=locale,
        idempotency_key=idempotency_key,
        reply_to_message_id=reply_to_message_id,
    )


@router.post(
    "/{dest_chat_id}/forward",
    response_model=list[MessageResponse],
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def forward_messages(
    dest_chat_id: uuid.UUID,
    body: ForwardMessages,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    dispatcher: FromDishka[ChatMessageDispatcher],
    locale: Annotated[str, Depends(get_locale)],
) -> list[MessageResponse]:
    """Forward 1..N messages from a source chat into this destination chat (Wave 211).

    Snapshot-copy: copies the source content + attachments + a "Forwarded from X"
    label; the source is never dereferenced cross-chat (privacy). The actor must be
    a participant of BOTH the source chat (to read) AND this destination chat (to
    send) — see ChatMessageDispatcher.forward_messages.
    """
    return await dispatcher.forward_messages(
        dest_chat_id,
        current_user,
        body.source_chat_id,
        body.message_ids,
        locale=locale,
    )


@router.post(
    "/{chat_id}/read",
    dependencies=[_CHAT_READ_LIMIT],
)
@inject
async def mark_read(
    chat_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
) -> dict[str, str]:
    """Mark all messages in a chat as read."""
    await maintenance.mark_read(chat_id, current_user, locale=locale)
    return {"status": "ok"}


@router.patch(
    "/{chat_id}/messages/{message_id}",
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def edit_message(
    chat_id: uuid.UUID,
    message_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
    content: Annotated[
        NulFreeStr, Form(min_length=1, max_length=CHAT_MAX_MESSAGE_LENGTH)
    ],
) -> dict[str, str]:
    """Edit a message's content (author-only).  W174 auto-cookie covers PATCH CSRF."""
    await maintenance.edit_message(
        chat_id, message_id, current_user, content, locale=locale
    )
    return {"status": "ok"}


@router.delete(
    "/{chat_id}/messages/{message_id}",
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def delete_message(
    chat_id: uuid.UUID,
    message_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
) -> dict[str, str]:
    """Soft-delete a message (author-only).  W174 auto-cookie covers DELETE CSRF."""
    await maintenance.soft_delete_message(
        chat_id, message_id, current_user, locale=locale
    )
    return {"status": "ok"}


@router.post(
    "/{chat_id}/messages/{message_id}/reactions",
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def add_reaction(
    chat_id: uuid.UUID,
    message_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
    emoji: Annotated[ReactionEmoji, Form(..., min_length=1, max_length=16)],
) -> dict[str, str]:
    """Add one qualified Unicode 18.0 emoji reaction for a participant.

    W174 auto-cookie covers POST CSRF. The exact sequence set includes fully- and
    minimally-qualified forms; removal and reactor lookup retain legacy values so
    old rows accepted before validation remain inspectable and removable.
    """
    await maintenance.add_reaction(
        chat_id, message_id, current_user, emoji, locale=locale
    )
    return {"status": "ok"}


@router.delete(
    "/{chat_id}/messages/{message_id}/reactions",
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def remove_reaction(
    chat_id: uuid.UUID,
    message_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
    emoji: Annotated[str, Query(..., min_length=1, max_length=16)],
) -> dict[str, str]:
    """Remove an emoji reaction from a message (idempotent).

    W206 SW7 — emoji is a QUERY param, NOT a URL-path segment. Query params decode
    unambiguously (parse_qs); that is the robust shape for an arbitrary
    multi-codepoint emoji used as a sub-resource selector, whereas multi-byte
    content in a URL path segment is a known fragility class. Verified LIVE
    end-to-end (two-browser cross-user add + remove of a real 👍, W206 SW7).

    Honest re-attribution: the mid-wave switch from the SW4 path route was first
    blamed on a Caddy path mis-decode, but live verification showed the earlier
    "failed remove" was a CORRUPT stored value — curl on Windows Git-Bash mangles a
    literal multi-byte emoji in a request BODY to "??", so the curl-added reaction
    was stored as "??" and no remove could match the correctly-encoded 👍. The
    query param is retained as the more robust design (the path route was never
    verified for a real emoji). W174 auto-cookie covers DELETE CSRF.
    """
    await maintenance.remove_reaction(
        chat_id, message_id, current_user, emoji, locale=locale
    )
    return {"status": "ok"}


@router.get(
    "/{chat_id}/messages/{message_id}/reactions",
    response_model=list[ReactorOut],
    dependencies=[_CHAT_READ_LIMIT],
)
@inject
async def get_reactors(
    chat_id: uuid.UUID,
    message_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    query_service: FromDishka[ChatQueryService],
    locale: Annotated[str, Depends(get_locale)],
    emoji: Annotated[str, Query(..., min_length=1, max_length=16)],
) -> list[ReactorOut]:
    """List the users who reacted to a message with a specific emoji (Wave 207).

    Powers the reactor-list "who reacted" popover — reactor identities are loaded
    on-demand, NOT bundled into GET /messages. Participant-authz'd + message-in-chat
    guarded (a participant of one chat can't enumerate reactors of a message in
    another by guessing its id). emoji is a QUERY param (same robust shape as the
    DELETE route, W206 SW7). Coexists with POST + DELETE at this path (FastAPI
    routes by method).
    """
    return await query_service.get_reactors(
        chat_id, message_id, emoji, current_user, locale=locale
    )


# The global limiter keeps the same budget in its own bucket (see
# ``_configure_rate_limiting``), so typing pings never use up the chat budget that
# message sends share.
@router.post(
    "/{chat_id}/typing",
    dependencies=[
        Depends(
            sensitive_route_limit(
                limit_value=settings.rate_limit_chat_typing, key_prefix="typing"
            )
        )
    ],
)
@inject
async def typing_indicator(
    chat_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
) -> dict[str, str]:
    """Broadcast a 'typing' indicator to the other chat participants (Wave 207).

    The frontend WS connects to ws-hub, which drops "typing" frames at its parse
    boundary — so typing can't relay peer-to-peer over the socket. This REST endpoint
    does the participant authz + broadcast (W204 bridge → ws-hub chat.* fan-out → the
    other participants' live TypingIndicator). A permissive 180/60 limiter (vs the
    strict 5/60 default) gives headroom over the client's 500ms (~2/sec) throttle while
    capping broadcast-spam abuse. W174 auto-cookie covers POST CSRF.
    """
    await maintenance.broadcast_typing(chat_id, current_user, locale=locale)
    return {"status": "ok"}


@router.post(
    "/{chat_id}/clear",
    response_model=ChatMaintenanceResult,
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def clear_chat_history(
    chat_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_admin_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
) -> ChatMaintenanceResult:
    """Remove all messages (and attachments) from a chat for its participants."""
    return await maintenance.clear_history(chat_id, current_user, locale=locale)


@router.delete(
    "/{chat_id}",
    response_model=ChatMaintenanceResult,
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def delete_chat(
    chat_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_admin_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
) -> ChatMaintenanceResult:
    """Delete a chat entirely for all participants (messages, attachments, links)."""
    return await maintenance.delete_chat(chat_id, current_user, locale=locale)


@router.post(
    "/{chat_id}/participants",
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def add_participant(
    chat_id: uuid.UUID,
    body: AddParticipant,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
) -> dict[str, str]:
    """Add a member to a group (Wave 209 G1 — any participant). W174 auto-cookie."""
    await maintenance.add_participant(
        chat_id, current_user, body.user_id, locale=locale
    )
    return {"status": "ok"}


@router.delete(
    "/{chat_id}/participants/{user_id}",
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def remove_participant(
    chat_id: uuid.UUID,
    user_id: uuid.UUID,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
) -> dict[str, str]:
    """Remove a member from a group / leave (Wave 209 G1 — owner or self).

    3-segment path, distinct from DELETE /{chat_id} (delete-chat). W174 auto-cookie.
    """
    await maintenance.remove_participant(chat_id, current_user, user_id, locale=locale)
    return {"status": "ok"}


@router.patch(
    "/{chat_id}",
    dependencies=[_CHAT_WRITE_LIMIT],
)
@inject
async def rename_chat(
    chat_id: uuid.UUID,
    body: RenameChat,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
    maintenance: FromDishka[ChatMaintenanceService],
    locale: Annotated[str, Depends(get_locale)],
) -> dict[str, str]:
    """Rename a group's title (Wave 209 G1 — any participant).

    PATCH /{chat_id} is distinct from PATCH /{chat_id}/messages/{message_id}
    (edit-message). W174 auto-cookie covers PATCH CSRF.
    """
    await maintenance.rename_chat(chat_id, current_user, body.name, locale=locale)
    return {"status": "ok"}
