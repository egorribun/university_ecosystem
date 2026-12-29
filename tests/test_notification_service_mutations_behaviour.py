"""Behavioral checks for keyword-only translation forwarding."""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.services.notification_service import NotificationService


@pytest.mark.asyncio
async def test_send_security_notification_defaults_translations_to_none() -> None:
    db = MagicMock()
    user_uuid = uuid.UUID("11111111-1111-1111-1111-111111111111")
    other_uuid = uuid.UUID(int=7)
    create_mock = AsyncMock(return_value=2)
    service = NotificationService(db)

    with patch(
        "app.services.notification_service.create_notifications_for_users",
        new=create_mock,
    ):
        created = await service.send_security_notification(
            [user_uuid, other_uuid],
            "Account updated",
            "Your settings changed",
        )

    assert created == 2
    create_mock.assert_awaited_once_with(
        db,
        title="Account updated",
        body="Your settings changed",
        title_translations=None,
        body_translations=None,
        type="security",
        user_ids=[user_uuid, other_uuid],
        push_via_outbox_only=True,
    )


@pytest.mark.asyncio
async def test_send_security_notification_forwards_distinct_translations() -> None:
    db = MagicMock()
    user_uuid = uuid.UUID("22222222-2222-2222-2222-222222222222")
    title_map = {"ru": "ru-title", "en": "en-title"}
    body_map = {"ru": "ru-body", "en": "en-body"}
    create_mock = AsyncMock(return_value=1)
    service = NotificationService(db)

    with patch(
        "app.services.notification_service.create_notifications_for_users",
        new=create_mock,
    ):
        created = await service.send_security_notification(
            [user_uuid],
            "Account updated",
            "Your settings changed",
            title_translations=title_map,
            body_translations=body_map,
        )

    assert created == 1
    create_mock.assert_awaited_once_with(
        db,
        title="Account updated",
        body="Your settings changed",
        title_translations={"ru": "ru-title", "en": "en-title"},
        body_translations={"ru": "ru-body", "en": "en-body"},
        type="security",
        user_ids=[user_uuid],
        push_via_outbox_only=True,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("extra_kwargs", "expected_title_map", "expected_body_map"),
    [
        (
            {"title_translations": {"en": "Only title"}},
            {"en": "Only title"},
            None,
        ),
        (
            {"body_translations": {"en": "Only body"}},
            None,
            {"en": "Only body"},
        ),
    ],
    ids=["title-only", "body-only"],
)
async def test_send_security_notification_forwards_single_translation_map(
    extra_kwargs: dict[str, dict[str, str]],
    expected_title_map: dict[str, str] | None,
    expected_body_map: dict[str, str] | None,
) -> None:
    db = MagicMock()
    user_uuid = uuid.UUID("33333333-3333-3333-3333-333333333333")
    create_mock = AsyncMock(return_value=1)
    service = NotificationService(db)

    with patch(
        "app.services.notification_service.create_notifications_for_users",
        new=create_mock,
    ):
        created = await service.send_security_notification(
            [user_uuid],
            "Account updated",
            "Your settings changed",
            **extra_kwargs,
        )

    assert created == 1
    create_mock.assert_awaited_once_with(
        db,
        title="Account updated",
        body="Your settings changed",
        title_translations=expected_title_map,
        body_translations=expected_body_map,
        type="security",
        user_ids=[user_uuid],
        push_via_outbox_only=True,
    )
