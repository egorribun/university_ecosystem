"""Behavioral checks for keyword-only translation forwarding."""

from __future__ import annotations

import uuid
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.services.notification_service import NotificationService


@pytest.mark.asyncio
async def test_send_security_notification_defaults_translations_to_none() -> None:
    db = MagicMock()
    user_uuid = uuid.UUID("11111111-1111-1111-1111-111111111111")
    create_mock = AsyncMock(return_value=2)
    service = NotificationService(db)

    with patch(
        "app.services.notification_service.create_notifications_for_users",
        new=create_mock,
    ):
        created = await service.send_security_notification(
            [user_uuid, 7],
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
        user_ids=[user_uuid, uuid.UUID(int=7)],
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


@pytest.mark.asyncio
async def test_send_security_notification_rejects_positional_translations() -> None:
    db = MagicMock()
    user_uuid = uuid.UUID("44444444-4444-4444-4444-444444444444")
    create_mock = AsyncMock(return_value=1)
    send_method: Any = NotificationService(db).send_security_notification
    expected_message = (
        r"^NotificationService\.send_security_notification\(\) "
        r"takes 4 positional arguments but 5 were given$"
    )

    with (
        patch(
            "app.services.notification_service.create_notifications_for_users",
            new=create_mock,
        ),
        pytest.raises(TypeError, match=expected_message),
    ):
        await send_method([user_uuid], "Account updated", "Your settings changed", {})

    create_mock.assert_not_awaited()
