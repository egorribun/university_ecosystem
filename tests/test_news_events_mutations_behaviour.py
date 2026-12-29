"""Behavioral tests for event notification date formatting and start text."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from app.services.notifications import news_events


def _bare_midnight_event() -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid4(),
        title="Evening Talk",
        title_en="Evening Talk",
        description=None,
        description_en=None,
        about=None,
        about_en=None,
        location=None,
        location_en=None,
        event_type=None,
        event_type_en=None,
        speaker=None,
        # 23:05 UTC becomes 13:05 the next day in Pacific/Kiritimati (+14:00).
        starts_at=datetime(2026, 10, 18, 23, 5, tzinfo=UTC),
    )


def _patch_delivery(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    create = AsyncMock(return_value=1)
    monkeypatch.setattr(news_events.settings, "campus_timezone", "Pacific/Kiritimati")
    monkeypatch.setattr(
        news_events, "_fetch_active_user_ids", AsyncMock(return_value=[uuid4()])
    )
    monkeypatch.setattr(
        news_events,
        "_unnotified_user_ids",
        AsyncMock(side_effect=lambda _db, _key, candidate_ids: list(candidate_ids)),
    )
    monkeypatch.setattr(news_events, "create_notifications_for_users", create)
    return create


@pytest.mark.asyncio
async def test_event_notification_default_locale_uses_campus_date_and_24h_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Omitting locale formats date and start text in English using campus time."""
    create = _patch_delivery(monkeypatch)
    captured: list[tuple[str | None, dict[str, object]]] = []

    def _capture_none(
        _name: str | None,
        payload: Mapping[str, object] | None,
        *,
        locale: str | None = None,
    ) -> None:
        captured.append((locale, dict(payload or {})))

    monkeypatch.setattr(news_events, "render_notification_template", _capture_none)

    result = await news_events.notify_about_event(AsyncMock(), _bare_midnight_event())

    assert result == 1
    assert captured[0][0] is None
    assert (captured[0][1]["date"], captured[0][1]["time"]) == ("Oct 19", "13:05")
    assert {loc: (payload["date"], payload["time"]) for loc, payload in captured} == {
        None: ("Oct 19", "13:05"),
        "en": ("Oct 19", "13:05"),
        "ru": ("19.10", "13:05"),
    }
    assert create.await_args is not None
    kwargs = create.await_args.kwargs
    assert kwargs["body"] == "Oct 19 · 13:05"
    assert kwargs["body_translations"] == {
        "en": "Oct 19 · 13:05",
        "ru": "19.10 · 13:05",
    }
    assert kwargs["payload_data"]["startText"] == "Oct 19 · 13:05"
    assert kwargs["payload_data"]["startsAt"] == "2026-10-18T23:05:00+00:00"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_start_text"),
    [
        ("ru", "19.10 · 13:05"),
        ("en", "Oct 19 · 13:05"),
    ],
)
async def test_event_notification_fills_start_text_when_template_omits_it(
    monkeypatch: pytest.MonkeyPatch,
    locale: str,
    expected_start_text: str,
) -> None:
    """Templates without startText still receive the localized campus start text."""
    create = _patch_delivery(monkeypatch)
    monkeypatch.setattr(
        news_events,
        "render_notification_template",
        lambda *_args, **_kwargs: {
            "title": "Template title",
            "body": "Template body",
            "url": "/custom-event",
            "tag": "custom-event",
            "data": {"custom": "kept"},
        },
    )

    result = await news_events.notify_about_event(
        AsyncMock(), _bare_midnight_event(), locale=locale
    )

    assert result == 1
    assert create.await_args is not None
    payload_data = create.await_args.kwargs["payload_data"]
    assert payload_data["custom"] == "kept"
    assert payload_data["startText"] == expected_start_text
