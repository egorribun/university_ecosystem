"""Pydantic schemas for push notification routes."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from pydantic import ConfigDict, Field, field_validator
from pydantic.json_schema import SkipJsonSchema

from app.core.localization import translate
from app.schemas.base import SecureBaseModel
from app.services.notifications.system_release import RELEASE_VERSION_PATTERN
from app.services.push_topics import normalize_topic, normalize_topics


class NotificationAction(SecureBaseModel):
    action: str = Field(..., description="Notification action identifier")
    title: str = Field(..., description="Action button title")
    url: str | None = Field(default=None, description="Optional URL to open")
    icon: str | None = Field(default=None, description="Optional icon URL")

    @field_validator("action", "title", mode="before")
    @classmethod
    def _strip(cls, value: Any) -> str:
        if value is None:
            return ""
        return str(value).strip()


_ALLOWED_URGENCIES = frozenset({"very-low", "low", "normal", "high"})


class NotifyBody(SecureBaseModel):
    title: str
    body: str | None = None
    url: str | None = None
    tag: str | None = None
    badge: str | None = None
    type: str | None = None
    ttl: int | None = None
    urgency: str | None = "normal"
    topic: str | None = None
    actions: list[NotificationAction] | None = None
    data: dict[str, Any] | None = None

    @field_validator("topic", mode="before")
    @classmethod
    def _normalize_topic(cls, value: Any) -> Any:
        return normalize_topic(value)

    @field_validator("ttl", mode="after")
    @classmethod
    def _validate_ttl(cls, value: int | None) -> int | None:
        if value is not None and value < 0:
            raise ValueError("ttl must be non-negative")
        return value

    @field_validator("urgency", mode="after")
    @classmethod
    def _validate_urgency(cls, value: str | None) -> str | None:
        if value is not None and value not in _ALLOWED_URGENCIES:
            raise ValueError(f"urgency must be one of {sorted(_ALLOWED_URGENCIES)}")
        return value

    @field_validator("title", mode="after")
    @classmethod
    def _validate_title_len(cls, value: str | None) -> str | None:
        if value is not None and len(value) > 256:
            raise ValueError("title must not exceed 256 characters")
        return value

    @field_validator("body", mode="after")
    @classmethod
    def _validate_body_len(cls, value: str | None) -> str | None:
        if value is not None and len(value) > 4096:
            raise ValueError("body must not exceed 4096 characters")
        return value

    @field_validator("actions", mode="after")
    @classmethod
    def _validate_actions_len(
        cls, value: list[NotificationAction] | None
    ) -> list[NotificationAction] | None:
        if value is not None and len(value) > 10:
            raise ValueError("actions must not exceed 10 items")
        return value


# push_subscriptions.p256dh and .auth are varchar(200); a longer key would fail at
# INSERT. Real keys are 87 and 22 characters.
_MAX_PUSH_KEY_LENGTH = 200


class PushSubscriptionKeys(SecureBaseModel):
    p256dh: str = Field(..., description="Base64-encoded public key")
    auth: str = Field(..., description="Authentication secret")

    @field_validator("p256dh", "auth", mode="before")
    @classmethod
    def _ensure_not_blank(cls, value: Any) -> str:
        if value is None:
            return ""
        text = str(value).strip()
        if len(text) > _MAX_PUSH_KEY_LENGTH:
            raise ValueError("Push subscription key exceeds maximum length")
        return text


class PushSubscriptionIn(SecureBaseModel):
    endpoint: str = Field(..., description="Push subscription endpoint URL")
    keys: PushSubscriptionKeys
    topics: list[str] | None = Field(
        default=None, description="Optional list of topics"
    )
    user_agent: str | None = Field(default=None, description="User agent override")

    @field_validator("endpoint", mode="before")
    @classmethod
    def _normalize_endpoint(cls, value: Any) -> str:
        if value is None:
            return ""
        text = str(value).strip()
        if len(text) > 2048:
            raise ValueError("Push subscription endpoint exceeds maximum length")
        return text

    @field_validator("topics", mode="before")
    @classmethod
    def _normalize_topics(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return normalize_topics(value)


class PushSubscriptionOut(SecureBaseModel):
    id: uuid.UUID
    user_id: uuid.UUID
    endpoint: str
    p256dh: str
    auth: str
    created_at: datetime
    user_agent: str | None = None
    last_seen_at: datetime | None = None
    updated_at: datetime | None = None
    topics: list[str] = Field(default_factory=list, json_schema_extra={"default": []})

    model_config = ConfigDict(from_attributes=True)

    @field_validator("topics", mode="before")
    @classmethod
    def _topics_before(cls, v: Any) -> list[str]:
        if not v:
            return []
        if isinstance(v, list):
            return normalize_topics(v)
        return []


def _omit_optional_endpoint_default(schema: dict[str, Any]) -> None:
    schema.pop("default", None)


class PushSubscriptionTopicsUpdate(SecureBaseModel):
    endpoint: str | SkipJsonSchema[None] = Field(
        default=None, json_schema_extra=_omit_optional_endpoint_default
    )
    topics: list[str] = Field(default_factory=list, json_schema_extra={"default": []})

    @field_validator("endpoint", mode="before")
    @classmethod
    def _normalize_endpoint(cls, value: Any) -> str | None:
        if value is None:
            return None
        text = str(value).strip()
        if len(text) > 2048:
            raise ValueError("Push subscription endpoint exceeds maximum length")
        return text

    @field_validator("topics", mode="before")
    @classmethod
    def _normalize_topics(cls, value: Any) -> list[str]:
        if value is None:
            return []
        return normalize_topics(value)


class PushSubscriptionDelete(SecureBaseModel):
    endpoint: str

    @field_validator("endpoint", mode="before")
    @classmethod
    def _normalize_endpoint(cls, value: Any) -> str:
        if value is None:
            return ""
        text = str(value).strip()
        if len(text) > 2048:
            raise ValueError("Push subscription endpoint exceeds maximum length")
        return text


class PushTopicsResponse(SecureBaseModel):
    allowed: list[str]
    topics: list[str]
    has_preferences: bool = False
    updated_at: datetime | None = None
    # Digests of the endpoints the account is registered with, by which a browser
    # learns that a newer device has replaced it.
    device_fingerprints: list[str] = Field(default_factory=list)


class AdminUserTopicsUpdate(SecureBaseModel):
    topics: list[str] = Field(default_factory=list, json_schema_extra={"default": []})

    @field_validator("topics", mode="before")
    @classmethod
    def _normalize_topics(cls, value: Any) -> list[str]:
        if value is None:
            return []
        return normalize_topics(value, strict=True)


class AdminUserTopicsResponse(SecureBaseModel):
    user_id: uuid.UUID
    email: str
    topics: list[str]
    allowed_topics: list[str]
    updated_at: datetime | None = None


class SendTestResponse(SecureBaseModel):
    total: int = 0
    sent: int
    removed: int
    failed: int
    detail: str | None = None


class PushTestRequest(NotifyBody):
    user_id: uuid.UUID | None = Field(
        default=None, description="Target user id for testing"
    )
    title: str = Field(
        default=translate("notifications.push.test.title_default"),
        description="Notification title",
    )
    body: str | None = Field(
        default=translate("notifications.push.test.body_default"),
        description="Notification body",
    )
    url: str | None = Field(
        default=None, description="URL to open when clicking the notification"
    )


class ReleaseAnnouncementRequest(SecureBaseModel):
    version: str = Field(
        ...,
        min_length=5,
        max_length=48,
        pattern=RELEASE_VERSION_PATTERN,
        description="Released semantic version, announced once",
    )
    notes_ru: str | None = Field(default=None, max_length=2000)
    notes_en: str | None = Field(default=None, max_length=2000)


class ReleaseAnnouncementResponse(SecureBaseModel):
    version: str
    created: int
    already_announced: bool
