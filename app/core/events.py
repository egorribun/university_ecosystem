"""
Domain events system for loose coupling.

Provides an event bus for publishing and subscribing to domain events.
"""

from __future__ import annotations

import asyncio
import dataclasses
from abc import ABC
from collections import defaultdict
from collections.abc import Callable, Coroutine
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, ClassVar
from uuid import UUID, uuid4

from app.core.logging import get_logger
from app.core.tenant import capture_tenant_id

if TYPE_CHECKING:
    from sqlalchemy.orm import Session

    from app.core.event_dlq import DeadLetterQueue

logger = get_logger(__name__)

# Fixed, PII-free durable-dispatch messages (they reach the outbox audit trail).
_DEFERRED = "Durable event deferred"
_NO_DURABLE_HANDLER = "No durable event handler registered"
_HANDLER_FAILED = "Durable event handler failed"
_DISPATCH_TIMED_OUT = "Durable event dispatch timed out"
_SLOW_EXTERNAL_DELIVERY = "Durable external delivery exceeded event dispatch timer"

EventHandler = Callable[["DomainEvent"], Coroutine[Any, Any, None]]
EventMiddleware = Callable[
    ["DomainEvent", Callable[["DomainEvent"], Coroutine[Any, Any, None]]],
    Coroutine[Any, Any, None],
]


class DurableEventDeferred(RuntimeError):
    """A PII-free signal to keep a durable event pending without using retries."""

    def __init__(self) -> None:
        super().__init__(_DEFERRED)


@dataclass
class EventMetadata:
    """Metadata attached to every event for tracing and retry tracking."""

    correlation_id: str | None = None
    causation_id: str | None = None
    user_id: UUID | None = None
    source: str = "app"
    retry_count: int = 0
    max_retries: int = 3
    tenant_id: str | None = None


@dataclass
class DomainEvent(ABC):  # noqa: B024
    """Base class for all domain events."""

    event_id: str = field(default_factory=lambda: str(uuid4()))
    occurred_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    metadata: EventMetadata = field(default_factory=EventMetadata)

    # ClassVar string identifying the event. Subclasses MUST override this.
    EVENT_TYPE: ClassVar[str] = "domain_event.base"

    @property
    def event_type(self) -> str:
        """Return the event type name (backward compatibility)."""
        return self.EVENT_TYPE


# ── Event Registry ────────────────────────────────────────────────────────────

_EVENT_REGISTRY: dict[str, type[DomainEvent]] = {}


def get_registered_events() -> dict[str, type[DomainEvent]]:
    """Return a read-only snapshot of the event registry.

    Used by ``app.workers.outbox`` to reconstruct DomainEvent subclasses from
    stored ``event_type`` strings, and by tests/introspection tooling to list
    all registered domain events.
    """
    return dict(_EVENT_REGISTRY)


def register_domain_event[E: type[DomainEvent]](cls: E) -> E:
    """Register a DomainEvent subclass for safe Outbox/CDC deserialization.

    HIGH-04 (audit 2026-03-11): Replaces the insecure blind ``setattr`` pattern
    used during event reconstruction. By registering allowed event types, we
    ensure only intended classes are instantiated and only known fields are
    populated using standard dataclass constructors.

    Registers the class under both its class name and its ``event_type`` property.
    """
    _EVENT_REGISTRY[cls.__name__] = cls
    if hasattr(cls, "EVENT_TYPE"):
        _EVENT_REGISTRY[cls.EVENT_TYPE] = cls
    return cls


# User Events
@register_domain_event
@dataclass
class UserCreated(DomainEvent):
    """Fired when a new user is created."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    user_id: UUID | None = None
    email: str = ""

    EVENT_TYPE: ClassVar[str] = "user.created"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> UserCreated:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class UserUpdated(DomainEvent):
    """Fired when a user profile is updated."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    user_id: UUID | None = None
    updated_fields: list[str] = field(default_factory=list)

    EVENT_TYPE: ClassVar[str] = "user.updated"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> UserUpdated:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class UserDeleted(DomainEvent):
    """Fired when a user is deleted."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    user_id: UUID | None = None

    EVENT_TYPE: ClassVar[str] = "user.deleted"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> UserDeleted:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


# Auth Events
@register_domain_event
@dataclass
class UserLoggedIn(DomainEvent):
    """Fired when a user logs in successfully."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    user_id: UUID | None = None
    ip_address: str | None = None

    EVENT_TYPE: ClassVar[str] = "auth.login"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> UserLoggedIn:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class MfaEnabled(DomainEvent):
    """Fired when MFA is enabled for a user."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    user_id: UUID | None = None
    method: str = "totp"

    EVENT_TYPE: ClassVar[str] = "auth.mfa_enabled"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> MfaEnabled:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class MfaEmailDeliveryRequested(DomainEvent):
    """Requests send-time decryption of an MFA delivery envelope."""

    EVENT_VERSION: ClassVar[int] = 1
    delivery_id: UUID | None = None
    EVENT_TYPE: ClassVar[str] = "auth.mfa_email.requested"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> MfaEmailDeliveryRequested:
        data.pop("_schema_version", 1)
        return cls(delivery_id=data.get("delivery_id"))


# Schedule & Grade Domain Events (M4 / R4)
@register_domain_event
@dataclass
class ScheduleCreated(DomainEvent):
    """Fired when a schedule item is created."""

    EVENT_VERSION: ClassVar[int] = 1

    schedule_id: UUID | None = None
    group_id: UUID | None = None
    subject: str = ""
    teacher: str | None = None
    room: str | None = None
    weekday: int = 1
    start_time: str = ""
    end_time: str = ""
    parity: str | None = None
    lesson_type: str | None = None

    EVENT_TYPE: ClassVar[str] = "SCHEDULE_CREATED"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ScheduleCreated:
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class ScheduleUpdated(DomainEvent):
    """Fired when a schedule item is updated."""

    EVENT_VERSION: ClassVar[int] = 1

    schedule_id: UUID | str | None = None
    group_id: UUID | None = None
    changes: dict[str, Any] = field(default_factory=dict)
    previous_state: dict[str, Any] = field(default_factory=dict)
    current_state: dict[str, Any] = field(default_factory=dict)

    EVENT_TYPE: ClassVar[str] = "SCHEDULE_UPDATED"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ScheduleUpdated:
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class ScheduleDeleted(DomainEvent):
    """Fired when a schedule item is deleted (the lesson is cancelled)."""

    EVENT_VERSION: ClassVar[int] = 1

    schedule_id: str | None = None
    deleted: bool = True
    subject: str = ""
    group_id: str | None = None
    previous_state: dict[str, Any] = field(default_factory=dict)

    EVENT_TYPE: ClassVar[str] = "SCHEDULE_DELETED"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ScheduleDeleted:
        with suppress(KeyError):
            del data["_schema_version"]
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class NotificationDeadLetterRetried(DomainEvent):
    """Audited administrator retry of a dead-lettered notification batch."""

    EVENT_VERSION: ClassVar[int] = 1

    batch_count: int = 0

    EVENT_TYPE: ClassVar[str] = "NOTIFICATION_DEAD_LETTER_RETRY"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NotificationDeadLetterRetried:
        with suppress(KeyError):
            del data["_schema_version"]
        return cls(batch_count=int(data.get("batch_count", 0)))


@register_domain_event
@dataclass
class NotificationDeadLetterPurged(DomainEvent):
    """Audited administrator purge of a dead-lettered notification batch."""

    EVENT_VERSION: ClassVar[int] = 1

    batch_count: int = 0

    EVENT_TYPE: ClassVar[str] = "NOTIFICATION_DEAD_LETTER_PURGE"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NotificationDeadLetterPurged:
        with suppress(KeyError):
            del data["_schema_version"]
        return cls(batch_count=int(data.get("batch_count", 0)))


@register_domain_event
@dataclass
class GradeAssigned(DomainEvent):
    """Fired when a grade is assigned to a student."""

    EVENT_VERSION: ClassVar[int] = 1

    grade_id: UUID | None = None
    student_id: UUID | None = None
    subject: str = ""
    score: float = 0.0
    assessment_type: str = "exam"
    assigned_by: UUID | None = None

    EVENT_TYPE: ClassVar[str] = "GRADE_ASSIGNED"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> GradeAssigned:
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class GradeModified(DomainEvent):
    """Fired when a student's grade is modified."""

    EVENT_VERSION: ClassVar[int] = 1

    grade_id: UUID | None = None
    student_id: UUID | None = None
    old_score: float = 0.0
    new_score: float = 0.0
    reason: str | None = None
    modified_by: UUID | None = None

    EVENT_TYPE: ClassVar[str] = "GRADE_MODIFIED"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> GradeModified:
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


# Event Events
@register_domain_event
@dataclass
class EventCreated(DomainEvent):
    """Fired when a new event is created."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    event_id_entity: UUID | None = None
    organizer_id: UUID | None = None
    title: str = ""
    locale: str | None = None

    EVENT_TYPE: ClassVar[str] = "event.created"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> EventCreated:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class EventUpdated(DomainEvent):
    """Fired when an existing event is updated."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    event_id_entity: UUID | None = None
    title: str = ""

    EVENT_TYPE: ClassVar[str] = "event.updated"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> EventUpdated:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class EventRegistration(DomainEvent):
    """Fired when a user registers for an event."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    event_id_entity: UUID | None = None
    user_id: UUID | None = None

    EVENT_TYPE: ClassVar[str] = "event.registration"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> EventRegistration:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class NewsCreated(DomainEvent):
    """Fired when a new news article is created."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    news_id: UUID | None = None
    title: str = ""
    locale: str | None = None

    EVENT_TYPE: ClassVar[str] = "news.created"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NewsCreated:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class NewsCommentCreated(DomainEvent):
    """Fired in the comment transaction for retryable notification delivery."""

    EVENT_VERSION: ClassVar[int] = 1
    comment_id: UUID | None = None
    locale: str | None = None
    EVENT_TYPE: ClassVar[str] = "news.comment_created"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NewsCommentCreated:
        data.pop("_schema_version", 1)
        raw_comment_id: object = data.get("comment_id")
        if isinstance(raw_comment_id, str):
            comment_id: UUID | None = UUID(raw_comment_id)
        elif raw_comment_id is None or isinstance(raw_comment_id, UUID):
            comment_id = raw_comment_id
        else:
            raise TypeError("comment_id must be a UUID, UUID string, or None")

        known = {
            field.name
            for field in dataclasses.fields(cls)
            if field.name not in ("event_id", "occurred_at", "metadata")
        }
        payload = {key: value for key, value in data.items() if key in known}
        if "comment_id" in payload:
            payload["comment_id"] = comment_id
        return cls(**payload)


@register_domain_event
@dataclass
class NewsUpdated(DomainEvent):
    """Fired when an existing news article is updated."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    news_id: UUID | None = None
    title: str = ""

    EVENT_TYPE: ClassVar[str] = "news.updated"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NewsUpdated:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


# Notification Events
@register_domain_event
@dataclass
class MessageSent(DomainEvent):
    """Fired when a new message is sent."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    message_id: UUID | None = None
    chat_id: UUID | None = None
    sender_id: UUID | None = None
    content_preview: str = ""

    EVENT_TYPE: ClassVar[str] = "chat.message_sent"

    def __post_init__(self) -> None:
        """Normalize JSON-decoded identifiers back to UUIDs for dispatch."""
        for field_name in ("message_id", "chat_id", "sender_id"):
            value: Any = getattr(self, field_name)
            if value is not None and not isinstance(value, UUID):
                setattr(self, field_name, UUID(str(value)))

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> MessageSent:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class MessageEdited(DomainEvent):
    """Fired when an existing chat message is edited."""

    EVENT_VERSION: ClassVar[int] = 1

    message_id: UUID | None = None
    chat_id: UUID | None = None

    EVENT_TYPE: ClassVar[str] = "chat.message_edited"

    def __post_init__(self) -> None:
        """Normalize JSON-decoded identifiers back to UUIDs for dispatch."""
        message_id: Any = self.message_id
        chat_id: Any = self.chat_id
        if message_id is not None and not isinstance(message_id, UUID):
            self.message_id = UUID(str(message_id))
        if chat_id is not None and not isinstance(chat_id, UUID):
            self.chat_id = UUID(str(chat_id))

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> MessageEdited:
        """Deserialize only the event's declared fields."""
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class MessageDeleted(DomainEvent):
    """Fired when a chat message is soft-deleted."""

    EVENT_VERSION: ClassVar[int] = 1

    message_id: UUID | None = None
    chat_id: UUID | None = None

    EVENT_TYPE: ClassVar[str] = "chat.message_deleted"

    def __post_init__(self) -> None:
        """Normalize JSON-decoded identifiers back to UUIDs for dispatch."""
        message_id: Any = self.message_id
        chat_id: Any = self.chat_id
        if message_id is not None and not isinstance(message_id, UUID):
            self.message_id = UUID(str(message_id))
        if chat_id is not None and not isinstance(chat_id, UUID):
            self.chat_id = UUID(str(chat_id))

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> MessageDeleted:
        """Deserialize only the event's declared fields."""
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class ChatParticipantRemoved(DomainEvent):
    """Fired when a user is removed from a group chat.

    The event is stored in the same transaction as the membership deletion so
    the ws-hub room eviction can be retried independently after the commit.
    """

    EVENT_VERSION: ClassVar[int] = 1

    chat_id: UUID | None = None
    user_id: UUID | None = None

    EVENT_TYPE: ClassVar[str] = "chat.participant_removed"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ChatParticipantRemoved:
        """Deserialize only the event's declared fields."""
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class ChatParticipantCacheInvalidation(DomainEvent):
    """Retry exact shared-cache invalidation after a committed removal."""

    EVENT_VERSION: ClassVar[int] = 1
    EVENT_TYPE: ClassVar[str] = "chat.participant_cache_invalidation"

    chat_id: UUID | str | None = None
    cache_key_version: int | None = None
    participant_ids: list[UUID | str] = field(default_factory=list)


@register_domain_event
@dataclass
class ChatDeleted(DomainEvent):
    """Fired when a chat is permanently deleted.

    RED-04 (audit 2026-03-14): Recorded atomically with the DELETE in the same
    DB transaction.  OutboxWorker picks it up and calls ws-hub cache invalidation
    with at-least-once delivery guarantees — closing the 60 s BOLA window that
    existed when invalidation was best-effort post-commit.
    """

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    chat_id: UUID | None = None
    participant_id: UUID | None = None

    EVENT_TYPE: ClassVar[str] = "chat.deleted"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ChatDeleted:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class AttachmentCleanupRequested(DomainEvent):
    """Scheduled deletion of S3/static attachment files.

    PERF-W10-05: Replaces inline ``cleanup_files()`` calls in clear_history()
    and delete_chat().  By recording this event INSIDE the same DB transaction
    as the message/chat DELETE, we get atomicity: either the row is deleted AND
    the cleanup is scheduled, or neither happens.  OutboxWorker retries with
    at-least-once delivery semantics so files are eventually removed even if the
    process crashes between commit and the S3 delete call.

    Payload: ``attachment_urls`` is a list of relative or absolute URLs returned
    by ``ChatAttachmentService.collect_urls()``.
    """

    EVENT_VERSION: ClassVar[int] = 1

    chat_id: UUID | None = None
    attachment_urls: list[str] = field(default_factory=list)

    EVENT_TYPE: ClassVar[str] = "chat.attachment_cleanup_requested"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> AttachmentCleanupRequested:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class NotificationSent(DomainEvent):
    """Fired when a notification is sent."""

    EVENT_VERSION: ClassVar[int] = 1  # Increment on breaking schema changes

    notification_id: str = ""
    user_id: UUID | None = None
    notification_type: str = ""

    EVENT_TYPE: ClassVar[str] = "notification.sent"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NotificationSent:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        # Add migration logic here when EVENT_VERSION is incremented
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


@register_domain_event
@dataclass
class NotificationsRequested(DomainEvent):
    """Fired when notifications need to be delivered to users.

    The OutboxWorker picks this up and triggers push delivery with at-least-once
    semantics. Some producers also dispatch directly; deduplicated producers
    opt into outbox-only delivery so network I/O runs after their transaction.
    """

    EVENT_VERSION: ClassVar[int] = 1

    notification_ids: list[str] = field(default_factory=list)
    channel: str = "push"
    payload_data: dict[str, Any] | None = None

    EVENT_TYPE: ClassVar[str] = "notification.delivery_requested"

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> NotificationsRequested:
        """Deserialize from stored payload, handling schema migrations."""
        data.pop("_schema_version", 1)
        known = {
            f.name
            for f in dataclasses.fields(cls)
            if f.name not in ("event_id", "occurred_at", "metadata")
        }
        return cls(**{k: v for k, v in data.items() if k in known})


class EventEmitterMixin:
    """Mixin for models that emit domain events to be persisted."""

    _pending_domain_events: list[DomainEvent]

    def record_event(self, event: DomainEvent) -> None:
        """Queue a domain event for persistence (Thread-safe init)."""
        # Snapshot trusted scope at recording, not construction or a deferred
        # flush. Keep the event identity and all non-tenant metadata unchanged.
        event.metadata = dataclasses.replace(
            event.metadata, tenant_id=capture_tenant_id()
        )
        # SEC-004: Atomic-like initialization of the list to prevent race conditions
        # in the common hasattr -> setattr pattern during concurrent flushes.
        if "_pending_domain_events" not in self.__dict__:
            # Use object.__setattr__ for bypass to avoid any potential proxy interference
            object.__setattr__(self, "_pending_domain_events", [])
        self._pending_domain_events.append(event)
        # W205 SW-A: capture_domain_events scans only session.new|dirty|deleted, so
        # an aggregate that was already flushed before record_event is called (e.g.
        # a repository create_*() that flushes, THEN the command records the event)
        # is persistent — in none of those sets — and its StoredEvent (outbox row)
        # was silently dropped, breaking the ENTIRE domain-event subsystem. Register
        # the emitter on its session so capture can also scan tracked emitters. Only
        # objects that actually record an event are tracked (no identity-map scan).
        from sqlalchemy import inspect as sa_inspect

        state = sa_inspect(self, raiseerr=False)
        session = state.session if state is not None else None
        if session is not None:
            session.info.setdefault("_event_emitters", set()).add(self)

    def clear_events(self) -> None:
        """Clear all pending events."""
        object.__setattr__(self, "_pending_domain_events", [])


def _normalize_json_value(value: Any) -> Any:
    """Recursively convert UUID/datetime values into stdlib JSON-serializable types."""
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, (list, tuple)):
        return [_normalize_json_value(item) for item in value]
    if isinstance(value, dict):
        return {str(k): _normalize_json_value(v) for k, v in value.items()}
    return value


def capture_domain_events(
    session: Session, flush_context: Any, instances: Any = None
) -> None:
    """SQLAlchemy listener to capture domain events; stores them after flush completes.

    HIGH-W19: This function only COLLECTS events and clears pending lists.
    The actual session.add_all() is deferred to the after_flush_postexec listener
    (_persist_captured_events) to avoid triggering a recursive flush.
    """
    from app.models.domain_events import StoredEvent

    events_to_store = []

    # Pre-filter using generator/comprehension for C-level speed, checking only for the attribute
    changed_objects = session.new | session.dirty | session.deleted
    # W205 SW-A: also scan emitters that recorded an event AFTER being flushed
    # (persistent → absent from new|dirty|deleted). record_event tracks them on
    # session.info["_event_emitters"]. Double-listing (an object in both new and
    # tracked) is harmless: clear_events() empties its list on the first pass, so
    # the second occurrence is filtered out by the truthiness check below.
    tracked = session.info.get("_event_emitters")
    candidate_objects = list(changed_objects)
    if tracked:
        candidate_objects.extend(tracked)
    emitters = (
        obj for obj in candidate_objects if getattr(obj, "_pending_domain_events", None)
    )

    for obj in emitters:
        for event_data in obj._pending_domain_events:
            # We'll use a simpler approach: serialize the entire event if possible,
            # or just use its __dict__ without the base DomainEvent fields.

            payload = {
                "_schema_version": getattr(
                    event_data, "EVENT_VERSION", 1
                ),  # DEBT-02: schema version
                **{
                    k: _normalize_json_value(v)
                    for k, v in event_data.__dict__.items()
                    if k not in ("event_id", "occurred_at", "metadata")
                },
            }

            # SEC-007 (Wave 6 audit): Safe ID extraction with typed validation.
            # Prevents storing junk stringified complex objects as IDs.
            raw_id = getattr(obj, "id", "unknown")
            if not isinstance(raw_id, (str, UUID, int)):
                # If ID is complex or None, we log and fall back to "unknown" rather than str([])
                logger.warning(
                    "Unsafe aggregate ID detected",
                    extra={"aggregate_type": obj.__class__.__name__},
                )
                raw_id = "unknown"

            metadata: dict[str, Any] = {
                "event_id": event_data.event_id,
                "occurred_at": event_data.occurred_at.isoformat(),
                "correlation_id": event_data.metadata.correlation_id,
                "user_id": (
                    str(event_data.metadata.user_id)
                    if event_data.metadata.user_id is not None
                    else None
                ),
            }
            if event_data.metadata.tenant_id is not None:
                metadata["tenant_id"] = event_data.metadata.tenant_id

            stored_event = StoredEvent(
                event_type=event_data.event_type,
                aggregate_type=obj.__class__.__name__,
                aggregate_id=str(raw_id),
                # DEBT-01: Populate aggregate_id_uuid when the ID is a UUID so the
                # outbox worker can use DISTINCT ON (aggregate_id_uuid) for
                # per-aggregate causal ordering across multiple workers.
                aggregate_id_uuid=raw_id if isinstance(raw_id, UUID) else None,
                payload=payload,
                metadata_=metadata,
            )
            events_to_store.append(stored_event)

        # Clear pending events after capturing
        obj.clear_events()

    # W205 SW-A: drop the tracked emitters now their events are captured (or were
    # already empty), so the set does not accumulate across flushes in one session.
    if tracked:
        tracked.clear()

    # HIGH-W19: Store collected events on the session info dict so that
    # _persist_captured_events (after_flush_postexec) can add them without
    # triggering a recursive flush.
    if events_to_store:
        pending = session.info.setdefault("_pending_stored_events", [])
        pending.extend(events_to_store)


def _persist_captured_events(session: Session, flush_context: Any) -> None:
    """SQLAlchemy after_flush_postexec listener that writes StoredEvents to the session.

    HIGH-W19: Adding objects to the session here (after the flush has fully
    completed and the unit-of-work machinery has exited) is safe and will NOT
    cause a recursive flush, unlike doing so inside after_flush.
    """
    events_to_store = session.info.pop("_pending_stored_events", None)
    if events_to_store:
        session.add_all(events_to_store)


def capture_on_commit(session: Session) -> None:
    """W205 SW-A: before_commit catch-all that closes the systemic outbox gap.

    capture_domain_events (after_flush) only runs when a flush actually emits SQL.
    An aggregate flushed BEFORE its record_event call (e.g. a content-only message
    that repository.create_message() already flushed) leaves nothing dirty, so no
    further flush — and thus no after_flush — ever fires, and the StoredEvent was
    silently dropped (this broke the ENTIRE domain-event subsystem). before_commit
    fires on EVERY commit regardless of pending changes, so it reliably captures the
    emitters tracked by record_event on session.info["_event_emitters"]. We reuse
    the existing collect + persist functions: capture_domain_events stashes the
    StoredEvents, then _persist_captured_events adds them to the session so the
    commit's own flush writes them atomically. Idempotent with any earlier
    after_flush capture — clear_events() empties an emitter's list once captured, so
    the second pass collects nothing.
    """
    capture_domain_events(session, None)
    _persist_captured_events(session, None)


async def register_event_listeners() -> None:
    """Register domain event capturing listeners for all sessions.

    HIGH-W19 / W205 SW-A: three listeners:
      1. after_flush          — collect events from objects in this flush (no DB writes).
      2. after_flush_postexec — add StoredEvent rows after flush machinery exits,
                                preventing recursive flush.
      3. before_commit        — catch-all for events recorded after an object's last
                                flush, which after_flush never sees (no flush fires).
    """
    from sqlalchemy import event as sa_event
    from sqlalchemy.orm import Session

    sa_event.listen(Session, "after_flush", capture_domain_events)
    # HIGH-W19: persist collected events only after the flush is fully complete.
    sa_event.listen(Session, "after_flush_postexec", _persist_captured_events)
    # W205 SW-A: before_commit catch-all for events recorded after their last flush
    # (no subsequent flush fires → after_flush never sees them). See capture_on_commit.
    sa_event.listen(Session, "before_commit", capture_on_commit)
    logger.info("Domain event persistence listeners registered.")


class EventBus:
    """
    In-memory event bus for domain events.

    Supports:
    - Async handlers with concurrent execution
    - Wildcard subscriptions (subscribe to all events)
    - Middleware pipeline for cross-cutting concerns
    - Dead Letter Queue integration for failed events
    """

    def __init__(self) -> None:
        self._handlers: dict[str, list[EventHandler]] = defaultdict(list)
        self._all_handlers: list[EventHandler] = []
        self._middleware: list[EventMiddleware] = []
        self._dlq: DeadLetterQueue | None = None

    def add_middleware(self, middleware: EventMiddleware) -> None:
        """
        Add middleware to the processing pipeline.

        Middleware is executed in order added (first added = outermost).
        """
        self._middleware.append(middleware)
        logger.debug(
            "Middleware added: %s",
            getattr(middleware, "__name__", type(middleware).__name__),
        )

    def set_dlq(self, dlq: DeadLetterQueue) -> None:
        """Set the Dead Letter Queue for failed events."""
        self._dlq = dlq

    def subscribe(self, event_type: str, handler: EventHandler) -> None:
        """Subscribe a handler to a specific event type."""
        self._handlers[event_type].append(handler)
        logger.debug("Handler subscribed to %s", event_type)

    def subscribe_all(self, handler: EventHandler) -> None:
        """Subscribe a handler to all events."""
        self._all_handlers.append(handler)
        logger.debug("Handler subscribed to all events")

    def unsubscribe(self, event_type: str, handler: EventHandler) -> None:
        """Unsubscribe a handler from an event type."""
        if handler in self._handlers[event_type]:
            self._handlers[event_type].remove(handler)

    def unsubscribe_all(self, handler: EventHandler) -> None:
        """Unsubscribe a handler from all events."""
        if handler in self._all_handlers:
            self._all_handlers.remove(handler)

    def clear(self) -> None:
        """Clear all handlers and middleware."""
        self._handlers.clear()
        self._all_handlers.clear()
        self._middleware.clear()

    def get_handler_count(self, event_type: str | None = None) -> int:
        """Get number of handlers for a specific event type or all."""
        if event_type:
            return len(self._handlers.get(event_type, [])) + len(self._all_handlers)
        return sum(len(h) for h in self._handlers.values()) + len(self._all_handlers)

    async def publish(self, event: DomainEvent, *, durable: bool = False) -> None:
        """
        Publish an event through the middleware pipeline to all handlers.

        Handlers are executed concurrently. Durable outbox dispatch propagates
        handler failure to the worker instead of acknowledging a lost event.
        Durable handlers must be idempotent by event_id: after partial success,
        a retry invokes every handler again, including those already successful.
        """
        event_type = event.event_type
        handlers = self._handlers.get(event_type, []) + self._all_handlers

        if durable and not self._handlers.get(event_type):
            raise RuntimeError(_NO_DURABLE_HANDLER)
        if not handlers:
            logger.debug("No handlers for event %s", event_type)
            return

        logger.debug("Publishing %s to %d handlers", event_type, len(handlers))

        # Define the core handler execution
        async def execute_handlers(evt: DomainEvent) -> None:
            if durable:
                # Await every handler before reporting a failure. The outbox
                # owns retry/DLQ for durable events; routing the same failure
                # through the event-bus DLQ would duplicate dead letters.
                outcomes = await asyncio.gather(
                    *(handler(evt) for handler in handlers),
                    return_exceptions=True,
                )
                deferred = any(
                    isinstance(outcome, DurableEventDeferred) for outcome in outcomes
                )
                for outcome in outcomes:
                    if isinstance(outcome, DurableEventDeferred):
                        continue
                    if isinstance(outcome, Exception):
                        # Handler errors may contain recipient addresses or OTPs.
                        # Keep the durable retry signal without persisting raw
                        # handler exception text in the outbox audit trail.
                        raise RuntimeError(_HANDLER_FAILED) from None
                    if isinstance(outcome, BaseException):
                        raise outcome
                if deferred:
                    raise DurableEventDeferred()
                return
            tasks = [
                asyncio.create_task(self._safe_handle(handler, evt))
                for handler in handlers
            ]
            await asyncio.gather(*tasks, return_exceptions=True)

        # Build middleware chain (last added wraps innermost)
        handler_chain = execute_handlers
        for middleware in reversed(self._middleware):
            prev_handler = handler_chain

            async def wrapped(
                evt: DomainEvent,
                _mw: EventMiddleware = middleware,
                _next: Any = prev_handler,
            ) -> None:
                await _mw(evt, _next)

            handler_chain = wrapped

        # Execute the chain with a global failsafe timeout (PERF-002).
        # Ensures a slow or stuck middleware/handler doesn't hang the request thread.
        #
        # HIGH-W19: asyncio.wait_for() wraps the coroutine in an internal Task but
        # does NOT cancel child tasks spawned inside handler_chain (e.g. those
        # created by execute_handlers). Those tasks become orphaned when the
        # wait_for timeout fires. Instead: create an explicit Task, wait on it with
        # asyncio.wait(), and cancel it explicitly if the deadline is exceeded.
        chain_task = asyncio.create_task(handler_chain(event))
        try:
            _done, pending = await asyncio.wait({chain_task}, timeout=10.0)
            if pending:
                if durable and event_type in {
                    MfaEmailDeliveryRequested.EVENT_TYPE,
                    AttachmentCleanupRequested.EVENT_TYPE,
                }:
                    # SMTP runs in a thread, and a large attachment cleanup
                    # may require multiple bounded storage operations. Both
                    # have idempotent durable handlers; cancelling at this
                    # generic request timer can report failure after external
                    # work succeeded or starve a large cleanup indefinitely.
                    # Their own I/O policies govern operation timeouts.
                    logger.warning(
                        _SLOW_EXTERNAL_DELIVERY,
                        extra={"event_type": event_type, "event_id": event.event_id},
                    )
                    await chain_task
                    return
                # Timeout — cancel the task (and, transitively, any tasks it awaited)
                chain_task.cancel()
                try:
                    await chain_task
                except (asyncio.CancelledError, Exception):  # noqa: S110  # RZ-27-01  # RZ-22-01-JUSTIFIED: suppress cleanup exception after cancelling timed-out event handler chain
                    pass
                logger.error(
                    "Event production timed out (10s)",
                    extra={
                        "event_type": event_type,
                        "event_id": event.event_id,
                    },
                )
                if durable:
                    raise TimeoutError(_DISPATCH_TIMED_OUT)
            elif chain_task.exception() is not None:
                # Propagate unexpected exceptions that escaped _safe_handle
                raise chain_task.exception()  # type: ignore[misc]
        except asyncio.CancelledError:
            chain_task.cancel()
            try:
                # Await the chain so gather can finish cancelling its owned
                # handler tasks before the caller observes cancellation.
                await chain_task
            except (asyncio.CancelledError, Exception):  # noqa: S110  # RZ-27-01  # RZ-22-01-JUSTIFIED: suppress cleanup exception after cancelling externally-cancelled event handler chain
                pass
            raise

    async def _safe_handle(self, handler: EventHandler, event: DomainEvent) -> None:
        """Execute handler with error protection and optional DLQ."""
        try:
            await handler(event)
        except Exception as e:  # RZ-22-01-JUSTIFIED: handler-nak — catches handler errors, routes to DLQ (reviewed TD-27-04)
            logger.error(
                "Domain event handler failed",
                event_type=event.event_type,
                handler_name=handler.__name__,
                error_type=type(e).__name__,
            )
            # Send to DLQ if configured
            if self._dlq is not None:
                try:
                    await self._dlq.add(event, e, handler.__name__)
                except Exception as dlq_err:  # RZ-22-01-JUSTIFIED: handler-nak — critical fallback when DLQ itself fails (reviewed TD-27-04)
                    # NEW-SEC-003: Critical fallback. If DLQ fails, we MUST ensure
                    # the error is catastrophic and visible.
                    logger.critical(
                        "DOMAIN EVENT LOST: Both handler and DLQ failed",
                        handler_error_type=type(e).__name__,
                        dlq_error_type=type(dlq_err).__name__,
                        event_type=event.event_type,
                        handler_name=handler.__name__,
                    )


# Global event bus instance
event_bus = EventBus()


__all__ = [
    "ChatDeleted",
    "ChatParticipantCacheInvalidation",
    "ChatParticipantRemoved",
    "DomainEvent",
    "EventBus",
    "EventCreated",
    "EventEmitterMixin",
    "EventHandler",
    "EventMetadata",
    "EventMiddleware",
    "EventRegistration",
    "EventUpdated",
    "MessageDeleted",
    "MessageEdited",
    "MessageSent",
    "MfaEmailDeliveryRequested",
    "MfaEnabled",
    "NewsCommentCreated",
    "NewsCreated",
    "NewsUpdated",
    "NotificationDeadLetterPurged",
    "NotificationDeadLetterRetried",
    "NotificationSent",
    "NotificationsRequested",
    "ScheduleDeleted",
    "UserCreated",
    "UserDeleted",
    "UserLoggedIn",
    "UserUpdated",
    "capture_domain_events",
    "event_bus",
    "register_domain_event",
    "register_event_listeners",
]
