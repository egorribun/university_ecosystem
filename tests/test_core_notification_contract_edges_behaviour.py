"""Behaviour tests for cross-channel notification contract helpers."""

from __future__ import annotations

import pytest

from app.core.notification_contract import (
    build_notification_metadata,
    canonicalize_notification_topic,
    infer_notification_topic,
)


@pytest.mark.parametrize(
    ("notification_type", "expected"),
    [
        ("news", "news.published"),
        ("schedule", "schedule.changed"),
        ("event", "events.published"),
        ("events", "events.published"),
        ("chat", "chat.message.created"),
        ("system", "system.release"),
        ("  NEWS\t", "news.published"),
        ("\nSchedule ", "schedule.changed"),
        (" Event ", "events.published"),
        ("  EvEnTs\n", "events.published"),
        ("\tCHAT  ", "chat.message.created"),
        (" System\r\n", "system.release"),
    ],
)
def test_infer_notification_topic_maps_exact_types(
    notification_type: str,
    expected: str,
) -> None:
    assert infer_notification_topic(notification_type) == expected


@pytest.mark.parametrize(
    ("notification_type", "expected"),
    [
        ("news.item", "news.published"),
        ("  NEWS.created ", "news.published"),
        ("schedule.updated", "schedule.changed"),
        ("event.reminder", "events.published"),
        ("events.published", "events.published"),
        ("  EvEnTs.canceled\t", "events.published"),
        ("events.", "events.published"),
        ("chat.message", "chat.message.created"),
        ("system.release", "system.release"),
    ],
)
def test_infer_notification_topic_maps_dotted_prefixes(
    notification_type: str,
    expected: str,
) -> None:
    assert infer_notification_topic(notification_type) == expected


@pytest.mark.parametrize(
    "notification_type",
    [
        "",
        "   \t\n",
        "events_created",
        "eventsx",
        "my.events",
        "my.events.created",
        "newsflash",
        "schedules",
        "chats",
        "systems",
        "unknown",
    ],
)
def test_infer_notification_topic_returns_none_for_unknown_strings(
    notification_type: str,
) -> None:
    assert infer_notification_topic(notification_type) is None


@pytest.mark.parametrize(
    "notification_type",
    [
        None,
        123,
        True,
        b"events",
        ["events"],
        {"type": "events"},
    ],
)
def test_infer_notification_topic_returns_none_for_non_strings(
    notification_type: object,
) -> None:
    assert infer_notification_topic(notification_type) is None


@pytest.mark.parametrize(
    ("raw_value", "expected"),
    [
        ("news", "news.published"),
        ("schedule", "schedule.changed"),
        ("  EvEnTs\t", "events.published"),
        ("chat", "chat.message.created"),
        ("system", "system.release"),
        ("event", "event"),
        ("  EVENTS.PUBLISHED ", "events.published"),
        ("Alerts.High", "alerts.high"),
        ("   ", ""),
        (None, "none"),
        (123, "123"),
    ],
)
def test_canonicalize_notification_topic_normalizes_inputs(
    raw_value: object,
    expected: str,
) -> None:
    assert canonicalize_notification_topic(raw_value) == expected


def test_build_notification_metadata_keeps_falsy_recipient_id_and_url() -> None:
    extra = {"recipientUserId": "other", "custom": "kept"}

    metadata = build_notification_metadata(
        notification_id="note-10",
        topic="events.published",
        notification_type="events",
        url="/events/10",
        recipient_user_id=0,
        extra=extra,
    )

    assert metadata == {
        "custom": "kept",
        "notificationId": "note-10",
        "topic": "events.published",
        "type": "events",
        "url": "/events/10",
        "recipientUserId": "0",
    }
    assert extra == {"recipientUserId": "other", "custom": "kept"}


def test_build_notification_metadata_strips_recipient_and_defaults_url() -> None:
    extra = {"recipientUserId": "other", "flag": True}

    metadata = build_notification_metadata(
        notification_id="note-11",
        topic=None,
        notification_type="events",
        url="",
        recipient_user_id=None,
        extra=extra,
    )

    assert metadata == {
        "flag": True,
        "notificationId": "note-11",
        "topic": None,
        "type": "events",
        "url": "/",
    }
    assert extra == {"recipientUserId": "other", "flag": True}
