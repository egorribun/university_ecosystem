"""Behavioural tests for the notification repository module exports."""

from __future__ import annotations

from app.repositories import notification_repository
from app.repositories.notification_repository import NotificationRepository


def test_notification_repository_exports_only_repository_class() -> None:
    assert notification_repository.__all__ == ["NotificationRepository"]
    assert notification_repository.NotificationRepository is NotificationRepository
    assert not hasattr(notification_repository, "get_notification_repository")
