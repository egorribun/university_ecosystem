"""Behavioural edge checks for durable content identifier validation."""

from __future__ import annotations

from collections.abc import Awaitable
from typing import Self, cast
from uuid import UUID

import pytest

from app import models
from app.core.events import (
    EventCreated,
    EventMetadata,
    NewsCommentCreated,
    NewsCreated,
)
from app.services import event_handlers

_EVENT_UUID = UUID("11111111-1111-4111-8111-111111111111")
_NEWS_UUID = UUID("22222222-2222-4222-8222-222222222222")
_COMMENT_UUID = UUID("33333333-3333-4333-8333-333333333333")


class _RecordingSession:
    def __init__(self, lookups: list[tuple[object, object]]) -> None:
        self._lookups = lookups

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None

    async def get(self, model: object, ident: object) -> None:
        self._lookups.append((model, ident))
        return None


def _install_session_spy(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[list[int], list[tuple[object, object]]]:
    opens: list[int] = []
    lookups: list[tuple[object, object]] = []

    def _open_session() -> _RecordingSession:
        opens.append(1)
        return _RecordingSession(lookups)

    monkeypatch.setattr(event_handlers, "async_session", _open_session)
    return opens, lookups


def _invoke_handler(
    kind: str,
    value: object,
    *,
    tenant_id: str | None = None,
) -> Awaitable[None]:
    identifier = cast(UUID | None, value)
    metadata = EventMetadata(tenant_id=tenant_id)
    if kind == "event":
        return event_handlers.handle_event_created_notification(
            EventCreated(event_id_entity=identifier, metadata=metadata)
        )
    if kind == "news":
        return event_handlers.handle_news_created_notification(
            NewsCreated(news_id=identifier, metadata=metadata)
        )
    if kind == "comment":
        return event_handlers.handle_news_comment_created_notification(
            NewsCommentCreated(comment_id=identifier, metadata=metadata)
        )
    msg = f"Unexpected handler kind: {kind}"
    raise AssertionError(msg)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "expected_model", "raw_identifier", "expected_uuid"),
    [
        pytest.param(
            "event",
            models.Event,
            "11111111-1111-4111-8111-111111111111",
            _EVENT_UUID,
            id="event-canonical-string",
        ),
        pytest.param(
            "event",
            models.Event,
            "11111111111141118111111111111111",
            _EVENT_UUID,
            id="event-compact-hex",
        ),
        pytest.param(
            "news",
            models.News,
            "22222222-2222-4222-8222-222222222222",
            _NEWS_UUID,
            id="news-canonical-string",
        ),
        pytest.param(
            "comment",
            models.NewsComment,
            "33333333-3333-4333-8333-333333333333",
            _COMMENT_UUID,
            id="comment-canonical-string",
        ),
    ],
)
async def test_content_notification_handlers_parse_string_identifiers(
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
    expected_model: type[object],
    raw_identifier: object,
    expected_uuid: UUID,
) -> None:
    opens, lookups = _install_session_spy(monkeypatch)

    await _invoke_handler(kind, raw_identifier, tenant_id="tenant-1")

    assert opens == [1]
    assert lookups == [(expected_model, expected_uuid)]
    assert isinstance(lookups[0][1], UUID)
