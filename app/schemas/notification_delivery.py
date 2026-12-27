"""In-app notification delivery schemas."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from pydantic import Field

from app.schemas.common import BaseModel, OrmModel
from app.schemas.validators import SanitizedInput


class NotificationCreate(BaseModel):
    user_id: uuid.UUID
    title: str
    body: str | None = None
    title_en: SanitizedInput = None
    body_en: SanitizedInput = None
    type: SanitizedInput = None
    url: SanitizedInput = None


class NotificationOut(OrmModel):
    id: uuid.UUID
    title: str
    body: str | None = None
    title_en: SanitizedInput = None
    body_en: SanitizedInput = None
    type: SanitizedInput = None
    url: SanitizedInput = None
    topic: SanitizedInput = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime
    read: bool
    read_at: datetime | None = None


class NotificationsListOut(BaseModel):
    items: list[NotificationOut]
    unread_count: int
    has_more: bool
    next_cursor: str | None = None


class NotificationMarkReadIn(BaseModel):
    id: uuid.UUID | None = None
    ids: list[str | Any] | None = None
