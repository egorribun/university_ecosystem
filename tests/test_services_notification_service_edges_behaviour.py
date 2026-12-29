"""Behaviour tests for NotificationService against the database session."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from types import MappingProxyType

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
@pytest.mark.parametrize(
    ("title", "body", "title_translations", "body_translations", "expected"),
    [
        pytest.param(
            "Fallback title",
            "Fallback body",
            MappingProxyType(
                {"ru": "Предупреждение безопасности", "en": "Security warning"}
            ),
            MappingProxyType(
                {
                    "ru": "Выполнен вход с нового устройства.",
                    "en": "A new device signed in.",
                }
            ),
            (
                "Предупреждение безопасности",
                "Security warning",
                "Выполнен вход с нового устройства.",
                "A new device signed in.",
            ),
            id="full-mapping",
        ),
        pytest.param(
            "Base title",
            "Base body",
            {" EN ": "  English alert  ", "ru": "   ", "fr": "Ignored title"},
            {" EN ": "  English details  ", "de": "Ignored body"},
            ("Base title", "English alert", "Base body", "English details"),
            id="partial-normalized",
        ),
        pytest.param(
            "Default title",
            "Default body",
            {"en": "English title only"},
            {"ru": "Русский текст"},
            ("Default title", "English title only", "Русский текст", None),
            id="independent-locales",
        ),
        pytest.param(
            "Blank body alert",
            "   ",
            None,
            None,
            ("Blank body alert", None, None, None),
            id="blank-body",
        ),
    ],
)
async def test_send_security_notification_handles_translations_and_blank_body(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    title: str,
    body: str,
    title_translations: Mapping[str, str] | None,
    body_translations: Mapping[str, str] | None,
    expected: tuple[str, str | None, str | None, str | None],
) -> None:
    user = await user_factory()

    created = await NotificationService(db_session).send_security_notification(
        [user.id],
        title,
        body,
        title_translations=title_translations,
        body_translations=body_translations,
    )

    assert created == 1
    row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    assert (
        row.title,
        row.title_en,
        row.body,
        row.body_en,
        row.type,
        row.read,
    ) == (*expected, "security", False)
