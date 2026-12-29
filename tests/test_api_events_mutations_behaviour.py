"""Behavioral mutation tests for event API endpoints."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, Response
from starlette.requests import Request

from app.api import events as api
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


def _event() -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        is_active=True,
        ends_at=datetime.now(UTC) + timedelta(hours=1),
        image_url=None,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "query_detail", "cursor_detail"),
    [
        ("ru", "Некорректный запрос списка «Мои мероприятия»", "Некорректный курсор"),
        ("en", "Invalid My-events query", "Invalid cursor"),
    ],
    ids=["ru", "en"],
)
async def test_my_events_page_returns_localized_422_details_for_invalid_query_and_cursor(
    locale: str, query_detail: str, cursor_detail: str
) -> None:
    user = _user()
    service = MagicMock()

    service.get_my_events_page = AsyncMock(side_effect=InvalidMyEventsQuery("bad"))
    with pytest.raises(HTTPException) as query_exc:
        await call_injected(
            api.my_events_page.__wrapped__,
            request=_request_with_locale(locale),
            response=Response(),
            user=user,
            limit=20,
            cursor=None,
            category=None,
            date_range=None,
            date_anchor=None,
            sort="newest",
            upcoming_after=None,
            if_none_match=None,
            provides={"EventService": service},
        )
    assert query_exc.value.status_code == 422
    assert query_exc.value.detail == query_detail

    service.get_my_events_page = AsyncMock(side_effect=InvalidMyEventsCursor("bad"))
    with pytest.raises(HTTPException) as cursor_exc:
        await call_injected(
            api.my_events_page.__wrapped__,
            request=_request_with_locale(locale),
            response=Response(),
            user=user,
            limit=20,
            cursor="opaque-bad-cursor",
            category=None,
            date_range=None,
            date_anchor=None,
            sort="newest",
            upcoming_after=None,
            if_none_match=None,
            provides={"EventService": service},
        )
    assert cursor_exc.value.status_code == 422
    assert cursor_exc.value.detail == cursor_detail


@pytest.mark.asyncio
async def test_upload_event_image_disconnected_returns_exact_detail() -> None:
    event = _event()
    user = _user(role="teacher")
    upload = SimpleNamespace(size=4)
    db = AsyncMock()
    db.get.return_value = event
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    request = SimpleNamespace(
        method="POST",
        headers={"Accept-Language": "en"},
        query_params={},
        cookies={},
        app=SimpleNamespace(state=SimpleNamespace()),
        state=SimpleNamespace(),
        is_disconnected=AsyncMock(return_value=True),
    )

    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "scan_for_malware", AsyncMock()),
        patch.object(api, "save_upload", AsyncMock()) as save_upload,
    ):
        with pytest.raises(HTTPException) as exc_info:
            await call_injected(
                api.upload_event_image,
                upload,
                request=request,
                user=user,
                event_id=event.id,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )

    assert exc_info.value.status_code == 499
    assert exc_info.value.detail == "Client disconnected"
    save_upload.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_event_file_delegates_scan_to_save_attachment_only() -> None:
    event = _event()
    user = _user(role="teacher")
    upload = SimpleNamespace(size=10)
    db = AsyncMock()
    db.add = MagicMock()
    db.get.return_value = event
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)

    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "scan_for_malware", AsyncMock()) as scan,
        patch.object(
            api, "save_attachment", AsyncMock(return_value="/file.txt")
        ) as save_attachment,
    ):
        result = await call_injected(
            api.upload_event_file,
            event.id,
            upload,
            request=None,
            user=user,
            checker=checker,
            provides={"AsyncDatabaseSession": db},
        )

    assert result.file_url == "/file.txt"
    scan.assert_not_awaited()
    save_attachment.assert_awaited_once_with(
        upload, "event_files", f"event_{event.id}", locale="en"
    )
