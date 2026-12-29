"""Closure tests for notification model constructors and representations."""

from datetime import UTC, datetime
from uuid import uuid4

from app.models.notifications import (
    Notification,
    NotificationDelivery,
    PushSubscription,
)


def test_notification_models_accept_system_managed_assignment_flag():
    created_at = datetime.now(UTC)
    notification = Notification(
        user_id=uuid4(),
        title="Title",
        created_at=created_at,
        _allow_system_managed_assignment=True,
    )
    delivery = NotificationDelivery(
        notification_id=uuid4(),
        notification_created_at=created_at,
        attempted_at=created_at,
        _allow_system_managed_assignment=True,
    )
    subscription = PushSubscription(
        user_id=uuid4(),
        endpoint="https://push.example.test/subscription",
        p256dh="p256dh",
        auth="auth",
        _allow_system_managed_assignment=True,
    )

    assert notification.title == "Title"
    assert "NotificationDelivery" in repr(delivery)
    assert "push.example" in repr(subscription)
