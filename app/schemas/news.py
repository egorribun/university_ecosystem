"""News article, comment and interaction schemas."""

from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import (
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

from app.core.localization import translate
from app.schemas.common import BaseModel, OrmModel
from app.schemas.validators import CleanStr, SafeRichText, SanitizedInput


class NewsCommentOut(BaseModel):
    id: uuid.UUID
    content: str
    user_id: uuid.UUID
    user_name: str
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class NewsCommentCreate(BaseModel):
    content: CleanStr = Field(..., min_length=1, max_length=1000)


class NewsCommentUpdate(BaseModel):
    content: CleanStr = Field(..., min_length=1, max_length=1000)


class NewsInteractionsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    likes_count: int
    is_liked: bool
    comments: list[NewsCommentOut]
    comments_count: int
    next_cursor: str | None = Field(
        default=None,
        description="Present only for cursor paging; null when no comment follows this page.",
    )


class _NewsInput(BaseModel):
    @field_validator("title", "title_en", mode="after", check_fields=False)
    @classmethod
    def _validate_title_bounds(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if len(value) > 512:
            raise ValueError("News title must not exceed 512 characters")
        return value

    @field_validator("content", "content_en", mode="after", check_fields=False)
    @classmethod
    def _validate_content_bounds(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if len(value) > 50_000:
            raise ValueError("News content must not exceed 50000 characters")
        return value

    @field_validator("content_en", mode="after", check_fields=False)
    @classmethod
    def _normalize_blank_content_en(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return value

    @field_validator("image_url", mode="after", check_fields=False)
    @classmethod
    def _validate_image_url_bounds(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if len(value) > 2048:
            raise ValueError("Image URL must not exceed 2048 characters")
        return value


class NewsCreate(_NewsInput):
    title: CleanStr
    content: SafeRichText
    title_en: SanitizedInput = None
    content_en: SafeRichText | None = None
    image_url: str | None = None

    @field_validator("title", "content", mode="after")
    @classmethod
    def _require_non_empty(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Field must not be empty")
        return value


_REQUIRED_UPDATE_FIELDS = ("title", "content")


class NewsUpdate(_NewsInput):
    title: CleanStr | None = None
    content: SafeRichText | None = None
    title_en: SanitizedInput = None
    content_en: SafeRichText | None = None
    image_url: str | None = None

    @field_validator("title", "content", mode="after")
    @classmethod
    def _reject_blank_when_provided(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("Field must not be empty")
        return value

    @model_validator(mode="after")
    def _reject_null_required_fields(self) -> NewsUpdate:
        # Omitted fields stay unchanged; an explicit null would clear a NOT NULL column.
        provided = self.model_fields_set
        if any(
            field in provided and getattr(self, field) is None
            for field in _REQUIRED_UPDATE_FIELDS
        ):
            raise ValueError(translate("validation.news.required_field"))
        return self


class NewsOut(OrmModel):
    model_config = ConfigDict(from_attributes=True, extra="forbid")

    id: uuid.UUID
    title: str
    content: str
    title_en: str | None = None
    content_en: str | None = None
    image_url: str | None = None
    created_at: datetime
    likes_count: int = 0
    comments_count: int = 0
    is_liked: bool = False

    image_url_optimized: str | None = None
    # Send as If-Match when saving an edit: see docs/api/README.md.
    version: str | None = None


class PaginatedNews(BaseModel):
    """Paginated news response with cursor-based pagination."""

    items: list[NewsOut]
    has_more: bool
    next_cursor: str | None = None
