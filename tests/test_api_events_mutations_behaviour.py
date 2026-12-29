"""Behavioral mutation tests for event API endpoints."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException, Response
from starlette.requests import Request

from app.api import events as api
from app.core.localization import translate
from app.services.event_service import InvalidMyEventsCursor, InvalidMyEventsQuery
from tests.conftest import call_injected


def _request_with_locale(locale: str) -> Request:
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/v1/events/my/page",
            "headers": [(b"accept-language", locale.encode())],
            "query_string": b"",
        }
    )


def _user(*, role: str = "student") -> SimpleNamespace:
    return SimpleNamespace(id=uuid.uuid4(), role=role, preferred_locale=None)


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["ru", "en"], ids=["ru", "en"])
@pytest.mark.parametrize(
    ("error_cls", "cursor", "error_key"),
    [
        (InvalidMyEventsQuery, None, "errors.events.invalid_my_query"),
        (
            InvalidMyEventsCursor,
            "opaque-bad-cursor",
            "errors.notifications.bad_cursor",
        ),
    ],
    ids=["invalid-query", "invalid-cursor"],
)
async def test_my_events_page_returns_localized_422_details_for_invalid_query_and_cursor(
    locale: str,
    error_cls: type[Exception],
    cursor: str | None,
    error_key: str,
) -> None:
    service = MagicMock()
    service.get_my_events_page = AsyncMock(side_effect=error_cls("bad"))

    with pytest.raises(HTTPException) as exc_info:
        await call_injected(
            api.my_events_page.__wrapped__,
            request=_request_with_locale(locale),
            response=Response(),
            user=_user(),
            limit=20,
            cursor=cursor,
            category=None,
            date_range=None,
            date_anchor=None,
            sort="newest",
            upcoming_after=None,
            if_none_match=None,
            provides={"EventService": service},
        )

    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == translate(error_key, locale=locale)
