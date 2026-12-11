"""Ephemeral story schemas."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from pydantic import (
    field_validator,
    model_validator,
)

from app.core.localization import translate
from app.schemas.common import BaseModel, OrmModel
from app.schemas.validators import SanitizedInput
from app.utils.sanitization import sanitize_optional_text, sanitize_url

_REQUIRED_UPDATE_FIELDS = ("title", "short_text", "is_active")


class _StoryInput(BaseModel):
    @field_validator("title", "short_text", mode="after", check_fields=False)
    @classmethod
    def _sanitize_and_require_story_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = sanitize_optional_text(value)
        if not cleaned:
            raise ValueError(translate("validation.stories.required_field"))
        return cleaned

    @field_validator("title", "title_en", mode="after", check_fields=False)
    @classmethod
    def _bound_story_title(cls, value: str | None) -> str | None:
        if value is not None and len(value) > 255:
            raise ValueError("Story title must not exceed 255 characters")
        return value

    @field_validator("short_text", "short_text_en", mode="after", check_fields=False)
    @classmethod
    def _bound_story_short_text(cls, value: str | None) -> str | None:
        if value is not None and len(value) > 2000:
            raise ValueError("Story short_text must not exceed 2000 characters")
        return value

    @field_validator("cover_url", "cta_url", mode="after", check_fields=False)
    @classmethod
    def _bound_and_validate_urls(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if len(value) > 2048:
            raise ValueError("URL must not exceed 2048 characters")
        lowered = value.strip().lower()
        if lowered.startswith(("javascript:", "data:", "vbscript:")):
            raise ValueError("Unsafe URL scheme")
        if "://" in lowered and sanitize_url(value) is None:
            raise ValueError("Invalid URL")
        return value

    @field_validator("published_at", "expires_at", check_fields=False)
    @classmethod
    def _normalize_timestamp(cls, value: datetime | None) -> datetime | None:
        if value is None:
            return None
        # Match repository persistence: naive story timestamps denote UTC.
        if value.tzinfo is None:
            return value.replace(tzinfo=UTC)
        try:
            return value.astimezone(UTC)
        except OverflowError as exc:
            raise ValueError(
                translate("validation.stories.expires_after_publish")
            ) from exc


class StoryCreate(_StoryInput):
    title: str
    title_en: SanitizedInput = None
    short_text: str
    short_text_en: SanitizedInput = None
    cover_url: SanitizedInput = None
    cta_url: SanitizedInput = None
    published_at: datetime | None = None
    expires_at: datetime | None = None
    is_active: bool = True

    @model_validator(mode="after")
    def _validate_expiration(self) -> StoryCreate:
        published = self.published_at
        expires = self.expires_at
        if expires is not None and published is not None and expires <= published:
            raise ValueError(translate("validation.stories.expires_after_publish"))
        return self


class StoryUpdate(_StoryInput):
    title: str | None = None
    title_en: SanitizedInput = None
    short_text: str | None = None
    short_text_en: SanitizedInput = None
    cover_url: SanitizedInput = None
    cta_url: SanitizedInput = None
    published_at: datetime | None = None
    expires_at: datetime | None = None
    is_active: bool | None = None

    @model_validator(mode="after")
    def _reject_null_required_fields(self) -> StoryUpdate:
        # Omitted fields stay unchanged; an explicit null would clear a NOT NULL column.
        provided = self.model_fields_set
        if any(
            field in provided and getattr(self, field) is None
            for field in _REQUIRED_UPDATE_FIELDS
        ):
            raise ValueError(translate("validation.stories.required_field"))
        return self

    @model_validator(mode="after")
    def _validate_expiration(self) -> StoryUpdate:
        provided = self.model_fields_set
        if "published_at" in provided and "expires_at" in provided:
            if self.published_at is not None and self.expires_at is not None:
                if self.expires_at <= self.published_at:
                    raise ValueError(
                        translate("validation.stories.expires_after_publish")
                    )
        return self


class StoryOut(OrmModel):
    id: uuid.UUID
    title: str
    title_en: str | None = None
    short_text: str
    short_text_en: str | None = None
    cover_url: str | None = None
    cta_url: str | None = None
    published_at: datetime
    expires_at: datetime
    is_active: bool
    created_by: str | Any | None = None
    created_at: datetime

    cover_url_optimized: str | None = None
