"""Closure tests for the top-level notification service facade."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

import pytest

from app.services.notification_service import NotificationService


@pytest.mark.asyncio
async def test_send_security_notification_converts_uuid_and_integer_ids():
    service = NotificationService(db=AsyncMock())
    user_id = uuid4()

    with patch(
        "app.services.notification_service.create_notifications_for_users",
        new=AsyncMock(return_value=2),
    ) as create:
        result = await service.send_security_notification([user_id, 5], "Title", "Body")

    assert result == 2
    assert create.await_args.kwargs["user_ids"] == [user_id, UUID(int=5)]


async def test_security_notification_is_stored_through_the_outbox_only():
    db = AsyncMock()
    user_id = uuid4()

    with patch(
        "app.services.notification_service.create_notifications_for_users",
        new=AsyncMock(return_value=1),
    ) as create:
        await NotificationService(db).send_security_notification(
            [user_id], "New sign-in", "A new device signed in."
        )

    create.assert_awaited_once_with(
        db,
        title="New sign-in",
        body="A new device signed in.",
        title_translations=None,
        body_translations=None,
        type="security",
        user_ids=[user_id],
        push_via_outbox_only=True,
    )


def test_dispatch_helpers_are_removed_from_the_notification_service():
    """The dispatch helpers dropped work on NATS failure and had no callers."""
    assert not hasattr(NotificationService, "dispatch_event_created")
    assert not hasattr(NotificationService, "dispatch_news_created")
    assert not hasattr(NotificationService, "dispatch_comment_created")
