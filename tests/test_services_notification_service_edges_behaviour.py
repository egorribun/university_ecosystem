"""Behaviour tests for NotificationService against the database session."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from types import MappingProxyType
from uuid import UUID

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models import (
    Notification,
    NotificationDelivery,
    PushSubscription,
    StoredEvent,
    User,
)
from app.services.notification_service import NotificationService

_VAPID_CACHE_KEYS = ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT")


def _clear_vapid_cache() -> None:
    for cache_name in _VAPID_CACHE_KEYS:
        settings.__dict__.pop(cache_name, None)


@pytest.mark.asyncio
async def test_send_security_notification_stores_defaults_and_outbox_only(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    push_subscription_factory: Callable[..., Awaitable[PushSubscription]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await push_subscription_factory(user=user)

    _clear_vapid_cache()
    monkeypatch.setattr(settings, "vapid_public_key", "placeholder-public-value")
    monkeypatch.setattr(settings, "vapid_private_key", "placeholder-private-value")
    monkeypatch.setattr(settings, "vapid_subject", "mailto:alerts@example.edu")

    try:
        created = await NotificationService(db_session).send_security_notification(
            [user.id],
            "New sign-in",
            "A new device signed in.",
        )
    finally:
        _clear_vapid_cache()

    assert created == 1

    notifications = (
        (
            await db_session.execute(
                select(Notification).where(Notification.user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert len(notifications) == 1
    row = notifications[0]
    assert row.user_id == user.id
    assert row.title == "New sign-in"
    assert row.title_en is None
    assert row.body == "A new device signed in."
    assert row.body_en is None
    assert row.type == "security"
    assert row.url is None
    assert row.dedupe_key is None
    assert row.read is False

    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == "notification.delivery_requested"
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(events) == 1
    assert events[0].aggregate_type == "NotificationBatch"
    assert events[0].payload == {
        "_schema_version": 1,
        "notification_ids": [str(row.id)],
        "channel": "push",
        "payload_data": None,
    }

    deliveries = (
        (
            await db_session.execute(
                select(NotificationDelivery).where(
                    NotificationDelivery.notification_id == row.id
                )
            )
        )
        .scalars()
        .all()
    )
    assert deliveries == []


@pytest.mark.asyncio
async def test_send_security_notification_coerces_uuid_and_int_user_ids(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    uuid_user = await user_factory()
    legacy_int_id = 42
    legacy_uuid = UUID(int=legacy_int_id)
    legacy_user = await user_factory(id=legacy_uuid)

    created = await NotificationService(db_session).send_security_notification(
        [uuid_user.id, legacy_int_id, legacy_uuid],
        "Account alert",
        "Your account details changed.",
        title_translations=None,
        body_translations=None,
    )

    assert created == 2

    rows = (
        (
            await db_session.execute(
                select(Notification).where(
                    Notification.user_id.in_([uuid_user.id, legacy_user.id])
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 2
    assert {row.user_id for row in rows} == {uuid_user.id, legacy_uuid}
    for row in rows:
        assert row.title == "Account alert"
        assert row.title_en is None
        assert row.body == "Your account details changed."
        assert row.body_en is None
        assert row.type == "security"
        assert row.read is False

    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == "notification.delivery_requested"
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(events) == 1
    assert set(events[0].payload["notification_ids"]) == {str(row.id) for row in rows}


@pytest.mark.asyncio
async def test_send_security_notification_persists_translations_from_mapping(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user = await user_factory()
    title_map = MappingProxyType(
        {
            "ru": "Предупреждение безопасности",
            "en": "Security warning",
        }
    )
    body_map = MappingProxyType(
        {
            "ru": "Выполнен вход с нового устройства.",
            "en": "A new device signed in.",
        }
    )

    created = await NotificationService(db_session).send_security_notification(
        [user.id],
        "Fallback title",
        "Fallback body",
        title_translations=title_map,
        body_translations=body_map,
    )

    assert created == 1

    row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    assert row.title == "Предупреждение безопасности"
    assert row.title_en == "Security warning"
    assert row.body == "Выполнен вход с нового устройства."
    assert row.body_en == "A new device signed in."
    assert row.type == "security"
    assert row.read is False


@pytest.mark.asyncio
async def test_send_security_notification_normalizes_partial_translations(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user = await user_factory()

    created = await NotificationService(db_session).send_security_notification(
        [user.id],
        "Base title",
        "Base body",
        title_translations={
            " EN ": "  English alert  ",
            "ru": "   ",
            "fr": "Ignored title",
        },
        body_translations={
            " EN ": "  English details  ",
            "de": "Ignored body",
        },
    )

    assert created == 1

    row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    assert row.title == "Base title"
    assert row.title_en == "English alert"
    assert row.body == "Base body"
    assert row.body_en == "English details"
    assert row.type == "security"


@pytest.mark.asyncio
async def test_send_security_notification_handles_independent_locales_and_blank_body(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    first_user = await user_factory()
    second_user = await user_factory()
    service = NotificationService(db_session)

    first_count = await service.send_security_notification(
        [first_user.id],
        "Default title",
        "Default body",
        title_translations={"en": "English title only"},
        body_translations={"ru": "Русский текст"},
    )
    second_count = await service.send_security_notification(
        [second_user.id],
        "Blank body alert",
        "   ",
    )

    assert first_count == 1
    assert second_count == 1

    first_row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == first_user.id)
        )
    ).scalar_one()
    assert first_row.title == "Default title"
    assert first_row.title_en == "English title only"
    assert first_row.body == "Русский текст"
    assert first_row.body_en is None
    assert first_row.type == "security"

    second_row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == second_user.id)
        )
    ).scalar_one()
    assert second_row.title == "Blank body alert"
    assert second_row.title_en is None
    assert second_row.body is None
    assert second_row.body_en is None
    assert second_row.type == "security"


@pytest.mark.asyncio
async def test_send_security_notification_returns_zero_for_empty_user_ids(
    db_session: AsyncSession,
) -> None:
    created = await NotificationService(db_session).send_security_notification(
        [],
        "Unused title",
        "Unused body",
        title_translations={"en": "Unused title"},
        body_translations={"en": "Unused body"},
    )

    assert created == 0

    notifications = (await db_session.execute(select(Notification))).scalars().all()
    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == "notification.delivery_requested"
                )
            )
        )
        .scalars()
        .all()
    )
    assert notifications == []
    assert events == []
