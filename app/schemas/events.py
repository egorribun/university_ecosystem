"""Event, attachment and attendance schemas."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from pydantic import (
    Field,
    field_validator,
    model_validator,
)

from app.core.localization import translate
from app.schemas.common import BaseModel, OrmModel
from app.schemas.validators import CleanStr, SanitizedInput


class EventFileOut(OrmModel):
    id: uuid.UUID
    event_id: uuid.UUID
    file_url: str
    description: str | None = None

    @model_validator(mode="after")
    def protect_private_url(self) -> EventFileOut:
        """Expose event attachments only through the authorized download route."""

        from app.services.private_attachments import private_attachment_url

        object.__setattr__(
            self,
            "file_url",
            private_attachment_url("event", self.event_id, self.file_url),
        )
        return self


def _bound_event_string(value: str | None, limit: int) -> str | None:
    if value is None or len(value) <= limit:
        return value
    # Match bounded VARCHAR assignment only for excess ASCII spaces. CleanStr
    # can expose these when a trailing control protected them from earlier trimming.
    if value[limit:].strip(" "):
        raise ValueError(translate("validation.events.string_too_long", limit=limit))
    return value[:limit]


class _EventInput(BaseModel):
    @field_validator(
        "title",
        "title_en",
        "location",
        "location_en",
        "speaker",
        mode="after",
        check_fields=False,
    )
    @classmethod
    def _bound_short_text(cls, value: str | None) -> str | None:
        return _bound_event_string(value, 512)

    @field_validator("event_type", "event_type_en", mode="after", check_fields=False)
    @classmethod
    def _bound_event_type(cls, value: str | None) -> str | None:
        return _bound_event_string(value, 128)

    @field_validator("image_url", mode="after", check_fields=False)
    @classmethod
    def _bound_image_url(cls, value: str | None) -> str | None:
        return _bound_event_string(value, 2048)

    @field_validator(
        "description",
        "description_en",
        "about",
        "about_en",
        mode="after",
        check_fields=False,
    )
    @classmethod
    def _bound_long_text(cls, value: str | None) -> str | None:
        return _bound_event_string(value, 20_000)

    @field_validator("title", mode="after", check_fields=False)
    @classmethod
    def _require_non_blank_title(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("Event title must not be empty")
        return value


class EventCreate(_EventInput):
    title: CleanStr
    description: CleanStr | None = None
    title_en: SanitizedInput = None
    description_en: SanitizedInput = None
    location: CleanStr | None = None
    location_en: SanitizedInput = None
    event_type: SanitizedInput = None
    event_type_en: SanitizedInput = None
    starts_at: datetime
    ends_at: datetime
    speaker: CleanStr | None = None
    image_url: str | None = None
    is_active: bool = True
    about: CleanStr | None = None
    about_en: SanitizedInput = None

    @model_validator(mode="after")
    def _validate_time_order(self) -> EventCreate:
        if (self.starts_at.utcoffset() is None) != (self.ends_at.utcoffset() is None):
            raise ValueError(translate("validation.events.timezone_mismatch"))
        if self.ends_at <= self.starts_at:
            raise ValueError(translate("validation.events.end_after_start"))
        return self


_REQUIRED_UPDATE_FIELDS = ("title", "is_active")


class EventUpdate(_EventInput):
    title: CleanStr | None = None
    description: CleanStr | None = None
    title_en: SanitizedInput = None
    description_en: SanitizedInput = None
    location: CleanStr | None = None
    location_en: SanitizedInput = None
    event_type: SanitizedInput = None
    event_type_en: SanitizedInput = None
    starts_at: datetime | None = None
    ends_at: datetime | None = None
    is_active: bool | None = None
    speaker: CleanStr | None = None
    image_url: str | None = None
    about: CleanStr | None = None
    about_en: SanitizedInput = None

    @model_validator(mode="after")
    def _reject_null_required_fields(self) -> EventUpdate:
        # Omitted fields stay unchanged; an explicit null would clear a NOT NULL column.
        provided = self.model_fields_set
        if any(
            field in provided and getattr(self, field) is None
            for field in _REQUIRED_UPDATE_FIELDS
        ):
            raise ValueError(translate("validation.events.required_field"))
        return self

    @model_validator(mode="after")
    def _validate_time_updates(self) -> EventUpdate:
        provided = self.model_fields_set
        starts_set = "starts_at" in provided
        ends_set = "ends_at" in provided
        if starts_set ^ ends_set:
            raise ValueError(translate("validation.events.times_required"))
        if starts_set or ends_set:
            if self.starts_at is None or self.ends_at is None:
                raise ValueError(translate("validation.events.times_required"))
            if (self.starts_at.utcoffset() is None) != (
                self.ends_at.utcoffset() is None
            ):
                raise ValueError(translate("validation.events.timezone_mismatch"))
            if self.ends_at <= self.starts_at:
                raise ValueError(translate("validation.events.end_after_start"))
        return self


class EventOut(OrmModel):
    id: uuid.UUID
    title: str
    description: str | None = None
    title_en: str | None = None
    description_en: str | None = None
    location: str | None = None
    location_en: str | None = None
    location_original: str | None = None
    event_type: str | None = None
    event_type_en: str | None = None
    starts_at: datetime
    ends_at: datetime
    created_by: str | Any
    created_at: datetime
    is_active: bool
    speaker: str | None = None
    image_url: str | None = None
    about: str | None = None
    about_en: str | None = None
    files: list[EventFileOut] = Field(
        default_factory=list, json_schema_extra={"default": []}
    )
    participant_count: int = 0
    is_registered: bool | None = None
    my_qr_token: str | None = None

    image_url_optimized: str | None = None
    # Send as If-Match when saving an edit: see docs/api/README.md.
    version: str | None = None


class PaginatedEvents(BaseModel):
    items: list[EventOut]
    total: int | None = None
    limit: int
    cursor: str | None = None
    next_cursor: str | None = None
    has_more: bool


class EventAttendanceCreate(BaseModel):
    event_id: uuid.UUID | int

    @field_validator("event_id", mode="after")
    @classmethod
    def _require_uuid_event_id(cls, value: uuid.UUID | int) -> uuid.UUID:
        if not isinstance(value, uuid.UUID):
            raise ValueError("event_id must be a valid UUID")
        return value


class EventAttendanceOut(OrmModel):
    id: uuid.UUID
    user_id: uuid.UUID
    event_id: uuid.UUID
    registered_at: datetime
    qr_token: str | None = None


class EventTicketOut(BaseModel):
    """The caller's own check-in ticket for an event they are registered for."""

    event_id: uuid.UUID
    qr_token: str = Field(
        description=(
            "Signed check-in token for the QR code. It rotates every token window "
            "and is accepted for one further window as a grace period."
        )
    )
    short_code: str = Field(
        description=(
            "Stable manual-entry code bound to this registration, "
            "formatted as two groups of five Crockford base32 characters."
        ),
        pattern=r"^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$",
    )
    refresh_at: datetime = Field(
        description=(
            "When the next QR token replaces this one. Fetch the ticket again at this "
            "time to keep showing a QR code the organizer can scan."
        )
    )
