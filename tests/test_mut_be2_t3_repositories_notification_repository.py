"""Default page of a user's notifications."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from app.models import Notification
from app.repositories.notification_repository import NotificationRepository


@pytest.mark.asyncio
async def test_get_for_user_defaults_to_the_fifty_newest_read_or_unread(
    db_session, user_factory
) -> None:
    owner = await user_factory()
    start = datetime(2026, 3, 1, 12, 0, tzinfo=UTC)
    notifications = [
        Notification(
            user_id=owner.id,
            title=f"Notice {index}",
            read=index % 2 == 0,
            created_at=start + timedelta(minutes=index),
        )
        for index in range(51)
    ]
    db_session.add_all(notifications)
    await db_session.flush()

    page = await NotificationRepository(db_session).get_for_user(owner.id)

    assert [item.id for item in page] == [
        notification.id for notification in reversed(notifications[1:])
    ]
