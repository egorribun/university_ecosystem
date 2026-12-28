"""
Notification repository for notification data access operations.
"""

from __future__ import annotations

from typing import Any

from app.models.notifications import Notification
from app.repositories.base import BaseRepository
from app.schemas.dtos.notification import NotificationDTO


class NotificationRepository(
    BaseRepository[Notification, NotificationDTO, dict[str, Any], dict[str, Any]]
):
    """Repository for Notification model operations."""

    @property
    def model(self) -> type[Notification]:
        return Notification

    @property
    def dto_class(self) -> type[NotificationDTO]:
        return NotificationDTO


__all__ = ["NotificationRepository"]
