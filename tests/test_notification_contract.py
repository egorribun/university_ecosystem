"""Tests for canonical cross-channel notification contracts."""

from __future__ import annotations

from uuid import UUID

import pytest

from app.core.notification_contract import (
    build_notification_metadata,
    canonicalize_notification_topic,
)


@pytest.mark.parametrize(
    ("raw_value", "expected"),
    [
        ("  NEWS ", "news.published"),
        ("Schedule", "schedule.changed"),
        ("EVENTS", "events.published"),
        (" chat\t", "chat.message.created"),
        ("System", "system.release"),
        (" news.published ", "news.published"),
        ("Custom.Topic", "custom.topic"),
        (42, "42"),
    ],
)
def test_canonicalize_notification_topic_normalizes_aliases_and_values(
    raw_value: object, expected: str
) -> None:
    assert canonicalize_notification_topic(raw_value) == expected


def test_build_notification_metadata_strips_untrusted_recipient_when_unknown() -> None:
    extra = {"recipientUserId": "spoofed-owner", "custom": "kept"}

    metadata = build_notification_metadata(
        notification_id=UUID("11111111-1111-1111-1111-111111111111"),
        topic="news.published",
        notification_type="news",
        url=None,
        recipient_user_id=None,
        extra=extra,
    )

    assert metadata == {
        "custom": "kept",
        "notificationId": "11111111-1111-1111-1111-111111111111",
        "topic": "news.published",
        "type": "news",
        "url": "/",
    }
    assert extra == {"recipientUserId": "spoofed-owner", "custom": "kept"}


def test_build_notification_metadata_overrides_extras_with_trusted_fields() -> None:
    owner_id = UUID("22222222-2222-2222-2222-222222222222")
    extra = {
        "recipientUserId": "spoofed-owner",
        "notificationId": "spoofed-id",
        "topic": "spoofed.topic",
        "type": "spoofed",
        "url": "/spoofed",
        "custom": 1,
    }

    metadata = build_notification_metadata(
        notification_id=99,
        topic="events.published",
        notification_type="events.new",
        url="/events/7",
        recipient_user_id=owner_id,
        extra=extra,
    )

    assert metadata == {
        "custom": 1,
        "notificationId": "99",
        "topic": "events.published",
        "type": "events.new",
        "url": "/events/7",
        "recipientUserId": "22222222-2222-2222-2222-222222222222",
    }
    assert extra["recipientUserId"] == "spoofed-owner"


def test_build_notification_metadata_defaults_empty_url_and_missing_extra() -> None:
    metadata = build_notification_metadata(
        notification_id="note-1",
        topic=None,
        notification_type=None,
        url="",
        extra=None,
    )

    assert metadata == {
        "notificationId": "note-1",
        "topic": None,
        "type": None,
        "url": "/",
    }
