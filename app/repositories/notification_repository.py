"""
Notification repository for notification data access operations.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from app.models.notifications import Notification
from app.repositories.base import BaseRepository
from app.schemas.dtos.notification import NotificationDTO

if TYPE_CHECKING:
    from app.core.protocols import AsyncDatabaseSession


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


def get_notification_repository(db: AsyncDatabaseSession) -> NotificationRepository:
    """Factory function for dependency injection."""
    return NotificationRepository(db)


__all__ = ["NotificationRepository", "get_notification_repository"]
