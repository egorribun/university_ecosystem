"""
Domain event handlers.

Contains handler implementations for domain events.
These handlers are registered with the EventBus during application startup.
"""

from __future__ import annotations

import math
from typing import cast
from uuid import UUID

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

import app.models as models
from app.core.config import settings
from app.core.database import async_session
from app.core.events import (
    AttachmentCleanupRequested,
    ChatDeleted,
    ChatParticipantCacheInvalidation,
    ChatParticipantRemoved,
    DomainEvent,
    DurableEventDeferred,
    EventCreated,
    EventRegistration,
    EventUpdated,
    MessageDeleted,
    MessageEdited,
    MessageSent,
    MfaEmailDeliveryRequested,
    MfaEnabled,
    NewsCommentCreated,
    NewsCreated,
    NewsUpdated,
    NotificationSent,
    NotificationsRequested,
    ScheduleDeleted,
    ScheduleUpdated,
    UserCreated,
    UserLoggedIn,
    event_bus,
)
from app.core.log_reference import log_reference
from app.core.logging import get_logger
from app.models.chat import chat_participants
from app.services import search_indexer
from app.services.notifications.news_events import (
    notify_about_comment,
    notify_about_event,
    notify_about_news,
)
from app.services.vector_service import (
    SemanticSearchUnavailableError,
    VectorService,
)

logger = get_logger(__name__)


async def log_all_events(event: DomainEvent) -> None:
    """Log all domain events for audit/debugging."""
    logger.info(
        "Domain event: %s (id=%s)",
        event.event_type,
        event.event_id,
    )


async def handle_user_created(event: UserCreated) -> None:
    """Handle user creation events."""
    logger.info(
        "New user registered: user_id=%s",
        event.user_id,
    )
    # Could trigger:
    # - Welcome email
    # - Analytics tracking
    # - Onboarding workflow


async def handle_user_logged_in(event: UserLoggedIn) -> None:
    """Handle successful login events."""
    logger.debug(
        "User login: user_id=%s, ip=%s",
        event.user_id,
        event.ip_address or "unknown",
    )
    # Could trigger:
    # - Session activity metrics
    # - Security anomaly detection


async def handle_mfa_enabled(event: MfaEnabled) -> None:
    """Handle MFA enablement events."""
    logger.info(
        "MFA enabled: user_id=%s, method=%s",
        event.user_id,
        event.method,
    )
    # Could trigger:
    # - Security notification to user
    # - Compliance audit logging


async def handle_mfa_email_delivery_requested(
    event: MfaEmailDeliveryRequested,
) -> None:
    """Decrypt and send one leased MFA envelope; failures remain retryable."""
    if event.delivery_id is None:
        raise ValueError("MFA delivery event is missing delivery_id")

    from app.auth.mfa.email_otp import (
        MfaDeliveryError,
        SmtpMfaEmailSender,
        build_configured_email_delivery_service,
    )

    try:
        async with async_session() as db:
            service = build_configured_email_delivery_service()
            await service.deliver(
                db,
                delivery_id=UUID(str(event.delivery_id)),
                sender=SmtpMfaEmailSender(),
            )
            await db.commit()
    except DurableEventDeferred:
        raise
    except (
        Exception
    ):  # RZ-22-01-JUSTIFIED: sanitize SMTP/database failure before durable outbox retry
        # Third-party exception text can include the recipient or SMTP banner.
        # The outbox owns retry and DLQ; never persist that text in last_error.
        raise MfaDeliveryError() from None


async def handle_event_created(event: EventCreated) -> None:
    """Handle event creation events."""
    logger.info(
        "Event created: event_id=%s, organizer=%s, title=%s",
        event.event_id_entity,
        event.organizer_id,
        event.title,
    )
    # Could trigger:
    # - Notification to followers
    # - Analytics tracking


def _required_event_uuid(value: UUID | str | None) -> UUID:
    if value is None:
        raise ValueError("Missing durable content identifier")
    if isinstance(value, UUID):
        return value
    try:
        return UUID(str(value))
    except (AttributeError, TypeError, ValueError):
        raise ValueError("Invalid durable content identifier") from None


def _require_scope_for_missing_content(event: DomainEvent) -> None:
    """Retain retry evidence when a protected source cannot be resolved."""
    # Absent tenant metadata cannot distinguish a hidden row from deletion,
    # including newly emitted global events. Do not acknowledge that ambiguity.
    if event.metadata.tenant_id is None:
        raise RuntimeError("Durable content source is unavailable without tenant scope")


async def handle_event_created_notification(event: EventCreated) -> None:
    """Create event notifications from the committed source event."""
    event_id = _required_event_uuid(event.event_id_entity)
    async with async_session() as db:
        record = await db.get(models.Event, event_id)
        if record is None:
            _require_scope_for_missing_content(event)
            return
        await notify_about_event(db, record, locale=event.locale)
        await db.commit()


async def handle_news_created_notification(event: NewsCreated) -> None:
    """Create news notifications from the committed source event."""
    news_id = _required_event_uuid(event.news_id)
    async with async_session() as db:
        record = await db.get(models.News, news_id)
        if record is None:
            _require_scope_for_missing_content(event)
            return
        await notify_about_news(db, record, locale=event.locale)
        await db.commit()


async def handle_news_comment_created_notification(event: NewsCommentCreated) -> None:
    """Create admin notifications from a comment's committed source event."""
    comment_id = _required_event_uuid(event.comment_id)
    async with async_session() as db:
        comment = await db.get(models.NewsComment, comment_id)
        if comment is None:
            _require_scope_for_missing_content(event)
            return
        news = await db.get(models.News, comment.news_id)
        author = await db.get(models.User, comment.user_id)
        if news is None or author is None:
            _require_scope_for_missing_content(event)
            return
        await notify_about_comment(db, news, comment, author, locale=event.locale)
        await db.commit()


async def handle_event_registration(event: EventRegistration) -> None:
    """Handle event registration events."""
    logger.debug(
        "Event registration: event_id=%s, user_id=%s",
        event.event_id_entity,
        event.user_id,
    )
    # Could trigger:
    # - Confirmation email
    # - Calendar invite
    # - Cache invalidation for event stats


async def handle_notification_sent(event: NotificationSent) -> None:
    """Handle notification sent events."""
    logger.debug(
        "Notification sent: notification_id=%s, user_id=%s, type=%s",
        event.notification_id,
        event.user_id,
        event.notification_type,
    )
    # Could trigger:
    # - Delivery tracking
    # - Analytics


def _content_entity_id(value: UUID | str | None) -> UUID | None:
    """Stored outbox payloads encode UUIDs as strings."""
    return UUID(value) if isinstance(value, str) else value


def _usable_content_embedding(embedding: list[float]) -> bool:
    if (
        embedding
        and all(math.isfinite(value) for value in embedding)
        and any(embedding)
    ):
        return True
    if not settings.semantic_search_enabled or not settings.embedding_api_key:
        # An intentionally disabled provider has no projection to update.
        return False
    # Durable projections retry active provider failures instead of storing a
    # zero/NaN-producing embedding.
    raise RuntimeError(
        "Embedding projection failed: provider returned no usable vector"
    )


async def _get_content_embedding(
    vector_service: VectorService, text: str
) -> list[float] | None:
    try:
        return await vector_service.get_embedding(text)
    except SemanticSearchUnavailableError:
        if not settings.semantic_search_enabled or not settings.embedding_api_key:
            return None
        raise


async def generate_event_embedding(event: EventCreated | EventUpdated) -> None:
    """Generate embedding for newly created event."""
    async with async_session() as db:
        # An event handler runs outside any request scope and opens its own
        # session, so it constructs the service over that session directly.
        vector_service = VectorService(db=db)
        try:
            # Fetch the event to get full content
            event_id = _content_entity_id(event.event_id_entity)
            db_event = await db.get(models.Event, event_id)
            if not db_event:
                return

            text_to_embed = f"{db_event.title} {db_event.description or ''} {db_event.location or ''}"
            embedding = await _get_content_embedding(vector_service, text_to_embed)
            if embedding is None or not _usable_content_embedding(embedding):
                return
            db_event.embedding = embedding
            await db.commit()
        finally:
            await vector_service.close()


async def generate_news_embedding(event: NewsCreated | NewsUpdated) -> None:
    """Generate embedding for newly created news."""
    async with async_session() as db:
        vector_service = VectorService(db=db)
        try:
            news_id = _content_entity_id(event.news_id)
            db_news = await db.get(models.News, news_id)
            if not db_news:
                return

            text_to_embed = f"{db_news.title} {db_news.content}"
            embedding = await _get_content_embedding(vector_service, text_to_embed)
            if embedding is None or not _usable_content_embedding(embedding):
                return
            db_news.embedding = embedding
            await db.commit()
        finally:
            await vector_service.close()


async def index_news_for_search(event: NewsCreated | NewsUpdated) -> None:
    """Make a created/updated news article findable through ``/api/v1/search``."""
    await search_indexer.index_news(event.news_id)


async def index_event_for_search(event: EventCreated | EventUpdated) -> None:
    """Make a created/updated event findable (deactivated events are removed)."""
    await search_indexer.index_event(event.event_id_entity)


async def _set_message_rls_identity(db: AsyncSession, chat_id: UUID) -> UUID | None:
    """Set a transaction-local messages RLS identity from live chat membership.

    Event payloads intentionally contain identifiers only. Select an identity
    from the non-RLS association table before touching ``messages``; a removed
    or empty chat has no identity and must not fall back to a privileged read.
    """
    member_result = await db.execute(
        select(chat_participants.c.user_id)
        .where(chat_participants.c.chat_id == chat_id)
        .order_by(chat_participants.c.user_id)
        .limit(1)
    )
    member_id = cast(UUID | None, member_result.scalar_one_or_none())
    if member_id is None:
        return None

    if db.get_bind().dialect.name == "postgresql":
        await db.execute(
            text("SELECT set_config('app.current_user_id', :uid, true)"),
            {"uid": str(member_id)},
        )
    return member_id


async def handle_message_sent(event: MessageSent) -> None:
    """
    Handle message sent events by triggering notifications.
    """
    if event.message_id is None or event.chat_id is None:
        logger.error("Message sent event is missing its identifiers")
        return

    from app.repositories.chat_repository import ChatRepository
    from app.services.chat.notification_service import ChatNotificationService

    async with async_session() as db:
        repo = ChatRepository(db)

        # Messages use FORCE ROW LEVEL SECURITY. A current identity comes only
        # from membership in the event's chat; sender_id from the outbox payload
        # is not a substitute for a membership check.
        member_id = await _set_message_rls_identity(db, event.chat_id)
        if member_id is None:
            return

        # 1. Fetch the message (eager-load attachments since Message.attachments is lazy="noload").
        message = await db.get(
            models.Message,
            event.message_id,
            options=[selectinload(models.Message.attachments)],
        )
        if not message:
            logger.error(
                "chat_message_notify_failed",
                reason="message_missing",
                message_ref=log_reference("chat-message", event.message_id),
            )
            return
        if message.chat_id != event.chat_id:
            logger.error(
                "chat_message_notify_failed",
                reason="chat_mismatch",
                message_ref=log_reference("chat-message", event.message_id),
            )
            return

        if message.deleted_at is not None:
            # Deleted before its notifications were written (or on a replay after
            # they were removed with it): a late entry would outlive its message.
            return

        # 1b. Fetch the sender and profile EXPLICITLY. Message.sender is lazy="noload",
        # so db.get(Message) leaves message.sender == None. The existing User may
        # also already be in this session with its noload profile unset; force the
        # refresh so group notification bodies retain the sender's display name.
        sender = await db.get(
            models.User,
            message.sender_id,
            options=[selectinload(models.User.profile)],
            populate_existing=True,
        )
        if sender is None:
            logger.error(
                "chat_message_notify_failed",
                reason="sender_missing",
                message_ref=log_reference("chat-message", event.message_id),
            )
            return
        # Attach the loaded sender so serialize_message includes the sender record
        # in the new_message broadcast (name/avatar on the recipient's live bubble)
        # instead of "sender": null. Same db session, both objects already loaded —
        # an in-memory relationship set, no extra query / flush.
        message.sender = sender

        # 2. Fetch chat with participants.
        chat = await repo.get_by_id(event.chat_id)
        if not chat:
            logger.error(
                "chat_message_notify_failed",
                reason="chat_missing",
                message_ref=log_reference("chat-message", event.message_id),
            )
            return

        # 2b. if this message is a reply, load the replied-to message
        # (get_message_by_id selectinloads its sender) so serialize_message can
        # embed the quote preview in the live new_message frame — the recipient
        # sees the quote immediately, not just on the next refetch. None when not
        # a reply, or when the target was hard-deleted (the SET NULL self-FK has
        # already nulled message.reply_to_message_id by the time we read it here).
        replied = (
            await repo.get_message_by_id(
                message.reply_to_message_id,
                user_id=member_id,
                chat_id=event.chat_id,
            )
            if message.reply_to_message_id is not None
            else None
        )

        # 3. Trigger notifications
        # Pass the chat's identity so a GROUP push is titled by the
        # group name + sender-prefixed body (DMs keep the sender-name title). chat
        # is a ChatDTO from get_by_id, so chat_type/name are already loaded.
        service = ChatNotificationService(db)
        await service.notify_new_message(
            message=message,
            chat_participants=chat.participants,
            sender=sender,
            replied=replied,
            chat_type=chat.chat_type,
            chat_name=chat.name,
            propagate_nats_failure=True,
            event_id=event.event_id,
        )
        # Handle transaction for delivery.py updates
        await db.commit()


async def handle_message_edited(event: MessageEdited) -> None:
    """Broadcast the committed current state for an edited-message event."""
    if event.message_id is None or event.chat_id is None:
        raise ValueError("message edit event is missing its identifiers")

    async with async_session() as db:
        if await _set_message_rls_identity(db, event.chat_id) is None:
            return
        message = await db.get(models.Message, event.message_id)
        if message is None:
            return
        if message.chat_id != event.chat_id:
            raise ValueError("message edit event chat does not match the row")
        # A later delete may commit before this event is delivered. Do not send
        # the old text after a tombstone; the ordered delete event will publish it.
        if message.deleted_at is not None:
            return
        if message.edited_at is None:
            raise ValueError("message edit event points to an unedited row")
        frame = {
            "type": "message_edited",
            "message_id": str(message.id),
            "chat_id": str(message.chat_id),
            "content": message.content,
            "edited_at": message.edited_at.isoformat(),
        }

    from app.api.ws.connection_manager import manager as ws_manager

    await ws_manager.broadcast_to_chat(
        event.chat_id, frame, propagate_nats_failure=True, event_id=event.event_id
    )


async def handle_message_deleted(event: MessageDeleted) -> None:
    """Broadcast the committed tombstone for a soft-deleted message."""
    if event.message_id is None or event.chat_id is None:
        raise ValueError("message delete event is missing its identifiers")

    async with async_session() as db:
        if await _set_message_rls_identity(db, event.chat_id) is None:
            return
        message = await db.get(models.Message, event.message_id)
        if message is None:
            return
        if message.chat_id != event.chat_id:
            raise ValueError("message delete event chat does not match the row")
        if message.deleted_at is None:
            raise ValueError("message delete event points to a live row")
        frame = {
            "type": "message_deleted",
            "message_id": str(message.id),
            "chat_id": str(message.chat_id),
            "deleted_at": message.deleted_at.isoformat(),
        }

    from app.api.ws.connection_manager import manager as ws_manager

    await ws_manager.broadcast_to_chat(
        event.chat_id, frame, propagate_nats_failure=True, event_id=event.event_id
    )


async def handle_chat_deleted(event: ChatDeleted) -> None:
    """Invalidate ws-hub auth cache and evict room for a deleted chat participant.

    RED-04 (audit 2026-03-14): Called by OutboxWorker from the stored ChatDeleted
    event, providing at-least-once delivery semantics.  If the immediate best-effort
    call in delete_chat() already succeeded, this is a no-op (ws-hub invalidation
    is idempotent).  If it failed, OutboxWorker retries until success.
    """
    if event.chat_id is None or event.participant_id is None:
        raise ValueError("chat deletion event is missing its identifiers")

    from app.services.ws_hub_client import invalidate_ws_hub_cache

    await invalidate_ws_hub_cache(
        str(event.participant_id),
        str(event.chat_id),
        evict_room=True,
        event_id=event.event_id,
        raise_on_failure=True,
    )
    logger.debug(
        "ws-hub cache invalidated via outbox: chat=%s participant=%s",
        event.chat_id,
        event.participant_id,
    )


async def handle_chat_participant_removed(event: ChatParticipantRemoved) -> None:
    """Durably evict a removed participant from the ws-hub chat room."""
    if event.chat_id is None or event.user_id is None:
        raise ValueError("chat participant removal event is missing its identifiers")

    from app.services.ws_hub_client import invalidate_ws_hub_cache

    await invalidate_ws_hub_cache(
        str(event.user_id),
        str(event.chat_id),
        evict_room=True,
        event_id=event.event_id,
        raise_on_failure=True,
    )
    logger.debug(
        "ws-hub room membership revoked via outbox: chat=%s participant=%s",
        event.chat_id,
        event.user_id,
    )


async def handle_chat_participant_cache_invalidation(
    event: ChatParticipantCacheInvalidation,
) -> None:
    """Keep a cache job pending until its exact shared keys are invalidated."""
    from app.api.ws.presence import invalidate_participant_caches_strict

    scope = await invalidate_participant_caches_strict(
        event.chat_id, event.participant_ids, event.cache_key_version
    )
    if scope != "shared":
        logger.info("chat_cache_invalidation_local_scope", scope=scope)


async def handle_notifications_requested(event: NotificationsRequested) -> None:
    """Redeliver requested notifications through the transactional outbox."""
    if not event.notification_ids:
        return

    from app.services.notifications.delivery import (
        NotificationRedeliveryError,
        redeliver_notifications,
    )

    logger.info(
        "NotificationsRequested: %d notification(s) to deliver (channel=%s)",
        len(event.notification_ids),
        event.channel,
    )
    async with async_session() as db:
        outcome = await redeliver_notifications(
            db,
            notification_ids=event.notification_ids,
            channel=event.channel,
            payload_data=event.payload_data,
        )
        # Persist successful recipients and failed-attempt evidence before the
        # retry signal escapes to OutboxWorker. A replay then sends only pairs
        # without a committed successful delivery row.
        await db.commit()
    if outcome.retryable_failures:
        raise NotificationRedeliveryError(outcome)


async def handle_attachment_cleanup_requested(
    event: AttachmentCleanupRequested,
) -> None:
    """Delete files from static/S3 storage after chat history clear or chat delete.

    Called by OutboxWorker with at-least-once delivery semantics.
    If the delete fails, the OutboxWorker retries until max_retries is reached,
    at which point the event moves to the Dead Letter Queue for explicit
    operator remediation. There is no automatic orphan-file GC for these
    objects; do not acknowledge an unverifiable deletion.
    """
    if not event.attachment_urls:
        return

    from app.services.chat.attachment_service import ChatAttachmentService

    service = ChatAttachmentService()
    urls = list(dict.fromkeys(url for url in event.attachment_urls if url))
    deleted = 0
    skipped = 0
    # Old forwarding copied Attachment rows but reused their object URL.
    # Query *after* the delete transaction commits: any remaining row owns
    # the blob, including one in another chat. A later deletion of that last
    # row schedules its own cleanup event. Bound query parameters and storage
    # work for historical bulk events, including at-least-once replays.
    for offset in range(0, len(urls), 128):
        candidate_urls = urls[offset : offset + 128]
        async with async_session() as db:
            result = await db.execute(
                select(models.Attachment.url)
                .where(models.Attachment.url.in_(candidate_urls))
                .distinct()
            )
            referenced = set(result.scalars().all())
        unreferenced = [url for url in candidate_urls if url not in referenced]
        skipped += len(candidate_urls) - len(unreferenced)
        if unreferenced:
            await service.cleanup_files(unreferenced, durable=True)
            deleted += len(unreferenced)
    logger.info(
        "attachment_cleanup_requested: deleted %d file(s), retained %d referenced file(s) for chat=%s",
        deleted,
        skipped,
        event.chat_id,
    )


async def handle_schedule_changed(event: ScheduleUpdated | ScheduleDeleted) -> None:
    """Notify affected groups about a changed or cancelled lesson (outbox-delivered)."""
    from app.services.notifications.schedule_changes import (
        notify_about_schedule_change,
    )

    if isinstance(event, ScheduleDeleted):
        previous, current = event.previous_state, None
    else:
        previous, current = event.previous_state, event.current_state
    if not event.schedule_id or not previous:
        # Legacy rows predate the before/after snapshot; there is nothing to diff.
        logger.info("Skipping schedule notification without a change snapshot")
        return
    async with async_session() as db:
        await notify_about_schedule_change(
            db,
            schedule_id=event.schedule_id,
            event_id=event.event_id,
            previous=previous,
            current=current,
        )
        await db.commit()


async def acknowledge_audit_only_event(event: DomainEvent) -> None:
    """Acknowledge persisted audit events that have no delivery side effect.

    These event types are intentionally subscribed explicitly: an unregistered
    durable event must still fail closed instead of being silently marked done.
    """


def configure_event_handlers() -> None:
    """
    Register all event handlers with the global event bus.

    This should be called during application startup (lifespan).
    """
    # Subscribe to all events for logging
    event_bus.subscribe_all(log_all_events)

    # Register specific handlers
    event_bus.subscribe("user.created", handle_user_created)  # type: ignore[arg-type]
    event_bus.subscribe("auth.login", handle_user_logged_in)  # type: ignore[arg-type]
    event_bus.subscribe("auth.mfa_enabled", handle_mfa_enabled)  # type: ignore[arg-type]
    event_bus.subscribe(
        "auth.mfa_email.requested",
        handle_mfa_email_delivery_requested,  # type: ignore[arg-type]
    )
    event_bus.subscribe("event.created", handle_event_created)  # type: ignore[arg-type]
    event_bus.subscribe("event.created", handle_event_created_notification)  # type: ignore[arg-type]
    event_bus.subscribe("event.created", generate_event_embedding)  # type: ignore[arg-type]
    event_bus.subscribe("event.updated", generate_event_embedding)  # type: ignore[arg-type]
    event_bus.subscribe("news.created", handle_news_created_notification)  # type: ignore[arg-type]
    event_bus.subscribe("news.created", generate_news_embedding)  # type: ignore[arg-type]
    event_bus.subscribe("news.updated", generate_news_embedding)  # type: ignore[arg-type]
    event_bus.subscribe("event.created", index_event_for_search)  # type: ignore[arg-type]
    event_bus.subscribe("event.updated", index_event_for_search)  # type: ignore[arg-type]
    event_bus.subscribe("news.created", index_news_for_search)  # type: ignore[arg-type]
    event_bus.subscribe("news.updated", index_news_for_search)  # type: ignore[arg-type]
    event_bus.subscribe(
        "news.comment_created",
        handle_news_comment_created_notification,  # type: ignore[arg-type]
    )
    event_bus.subscribe("event.registration", handle_event_registration)  # type: ignore[arg-type]
    event_bus.subscribe("notification.sent", handle_notification_sent)  # type: ignore[arg-type]
    event_bus.subscribe("chat.message_sent", handle_message_sent)  # type: ignore[arg-type]
    event_bus.subscribe("chat.message_edited", handle_message_edited)  # type: ignore[arg-type]
    event_bus.subscribe("chat.message_deleted", handle_message_deleted)  # type: ignore[arg-type]
    # Outbox-delivered lesson changes notify the affected groups (schedule.changed).
    event_bus.subscribe("SCHEDULE_UPDATED", handle_schedule_changed)  # type: ignore[arg-type]
    event_bus.subscribe("SCHEDULE_DELETED", handle_schedule_changed)  # type: ignore[arg-type]
    for event_type in (
        "SCHEDULE_CREATED",
        "GRADE_ASSIGNED",
        "GRADE_MODIFIED",
        "NOTIFICATION_DEAD_LETTER_RETRY",
        "NOTIFICATION_DEAD_LETTER_PURGE",
    ):
        event_bus.subscribe(event_type, acknowledge_audit_only_event)
    # RED-04: OutboxWorker delivers ChatDeleted events with at-least-once guarantees.
    event_bus.subscribe("chat.deleted", handle_chat_deleted)  # type: ignore[arg-type]
    event_bus.subscribe(
        "chat.participant_removed",
        handle_chat_participant_removed,  # type: ignore[arg-type]
    )
    event_bus.subscribe(
        "chat.participant_cache_invalidation",
        handle_chat_participant_cache_invalidation,  # type: ignore[arg-type]
    )
    # OutboxWorker delivers file cleanup with at-least-once guarantees.
    event_bus.subscribe(
        "chat.attachment_cleanup_requested",
        handle_attachment_cleanup_requested,  # type: ignore[arg-type]
    )
    # RED-02: OutboxWorker delivers NotificationsRequested events for at-least-once push.
    event_bus.subscribe(
        "notification.delivery_requested",
        handle_notifications_requested,  # type: ignore[arg-type]
    )

    logger.info("Domain event handlers configured")


__all__ = [
    "configure_event_handlers",
    "handle_event_created",
    "handle_event_created_notification",
    "handle_event_registration",
    "handle_message_deleted",
    "handle_message_edited",
    "handle_message_sent",
    "handle_mfa_email_delivery_requested",
    "handle_mfa_enabled",
    "handle_news_comment_created_notification",
    "handle_news_created_notification",
    "handle_notification_sent",
    "handle_notifications_requested",
    "handle_user_created",
    "handle_user_logged_in",
    "log_all_events",
]
