"""Ownership checks for destructive operations on uploaded content media."""

from __future__ import annotations

import re
import uuid

from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.services.event_image_cleanup import is_referenced, why_rows_may_be_hidden
from app.services.storage import S3Storage, StaticFSStorage
from app.utils.files import _get_storage_backend, normalize_filename_prefix

logger = get_logger(__name__)


def _owned_event_image_storage(
    file_url: str, event_id: uuid.UUID | int
) -> tuple[StaticFSStorage | S3Storage, str] | None:
    """Return the backend and parsed key only for a canonical event-owned image."""
    if not isinstance(event_id, uuid.UUID):
        return None

    backend = _get_storage_backend()
    selected_backend: StaticFSStorage | S3Storage
    selected_key: str
    if isinstance(backend, StaticFSStorage):
        selected_backend = backend
        relative_path = backend._extract_relative_path(file_url)
        if relative_path is None:
            return None
        selected_key = relative_path.as_posix()
    elif isinstance(backend, S3Storage):
        selected_backend = backend
        extracted_key = backend._extract_key(file_url)
        if extracted_key is None:
            return None
        selected_key = extracted_key
    else:
        return None

    parts = selected_key.split("/")
    if len(parts) != 3 or parts[:2] != ["tmp", "event_images"]:
        return None

    owner_prefix = normalize_filename_prefix(f"event_{event_id}")
    filename_pattern = rf"{re.escape(owner_prefix)}_[0-9a-f]{{32}}\.(?:jpg|png|webp)"
    if re.fullmatch(filename_pattern, parts[2], flags=re.ASCII) is None:
        return None

    return selected_backend, selected_key


def _owned_event_image_backend(
    file_url: str, event_id: uuid.UUID | int
) -> StaticFSStorage | S3Storage | None:
    """Preserve the backend-only helper for existing internal callers."""
    owned_storage = _owned_event_image_storage(file_url, event_id)
    return owned_storage[0] if owned_storage is not None else None


def event_image_owned_by(file_url: str, event_id: uuid.UUID | int) -> bool:
    """Return True only for a canonical image key generated for this event."""
    return _owned_event_image_storage(file_url, event_id) is not None


async def delete_owned_event_image(file_url: str, *, event_id: uuid.UUID | int) -> bool:
    """Delete a canonical owner key after callers establish it is unreferenced."""
    backend = _owned_event_image_backend(file_url, event_id)
    if backend is None:
        return False

    await backend.delete_file(file_url)
    return True


async def delete_unreferenced_owned_event_image(
    file_url: str,
    *,
    event_id: uuid.UUID | int,
    db_session: AsyncDatabaseSession,
) -> bool:
    """Delete a canonical event image only when nothing in the database names it.

    The database check runs after the caller commits its image-URL change. It is
    the search of the event image cleanup: a news item, a message or any other
    row that mentions the file keeps it. If the query cannot establish that the
    key is unreferenced, retain the object. Active PostgreSQL RLS defers cleanup,
    including genuine orphan images; this helper never elevates database
    privileges or schedules automatic reclamation. The visibility check and
    lookup do not serialize concurrent reference inserts.
    """
    owned_storage = _owned_event_image_storage(file_url, event_id)
    if owned_storage is None:
        return False
    backend, storage_key = owned_storage

    try:
        # Absence under tenant RLS cannot prove that a shared legacy key is
        # globally unreferenced. Retain even genuine orphans rather than acquire
        # bypass privileges. SQLite has no row-security filtering.
        if await why_rows_may_be_hidden(db_session) is not None:
            return False
        if await is_referenced(db_session, storage_key):
            return False
    except Exception as exc:  # RZ-22-01-JUSTIFIED: fail closed on uncertainty
        logger.warning(
            "event_image_reference_check_failed",
            error_type=type(exc).__name__,
        )
        return False

    await backend.delete_file(file_url)
    return True
