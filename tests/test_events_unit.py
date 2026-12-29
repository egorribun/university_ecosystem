import io
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, Request, UploadFile
from starlette.datastructures import Headers

import app.models as models
import app.services.file_scanner as file_scanner
import app.utils.files as file_utils
from app.api.events import all_events, attend, create_event, upload_event_file
from app.core.config import settings
from app.core.localization import translate
from app.deps.cache import MemoryCache
from app.schemas import schemas
from tests.conftest import call_injected


@pytest.fixture
def mock_user():
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.role = "admin"
    user.email = "test@example.com"
    return user


@pytest.fixture
def mock_db():
    db = AsyncMock()
    db.add = MagicMock()
    return db


@pytest.fixture
def mock_request():
    request = MagicMock(spec=Request)
    request.app.state.cache = MemoryCache()
    return request


@pytest.mark.asyncio
async def test_create_event_success(mock_user, mock_request):
    data = schemas.EventCreate(
        title="Test Event",
        description="Test Desc",
        starts_at=datetime.now(UTC),
        ends_at=datetime.now(UTC) + timedelta(hours=1),
        location="Test Loc",
        event_type="meeting",
    )

    mock_events = MagicMock()
    # Explicitly set create_event as AsyncMock since it's awaited in the router
    event_record = MagicMock(id=uuid.uuid4())
    mock_events.create_event = AsyncMock(return_value=event_record)
    # serialize_event is synchronous
    mock_events.serialize_event.return_value = {"id": "test"}

    mock_checker = MagicMock()
    mock_checker.check_admin = AsyncMock(return_value=True)

    with patch("app.api.events.resolve_locale", return_value="en"):
        result = await call_injected(
            create_event,
            data=data,
            request=mock_request,
            user=mock_user,
            checker=mock_checker,
            provides={"EventService": mock_events},
        )

    assert result == {"id": "test"}
    mock_events.create_event.assert_awaited_once_with(
        data, user_id=mock_user.id, locale="en"
    )
    mock_events.serialize_event.assert_called_once_with(event_record, "en")


@pytest.mark.asyncio
async def test_all_events_success(mock_user, mock_db, mock_request):
    mock_events = AsyncMock()
    mock_events.get_events.return_value = {"items": [], "total": 0}

    with patch("app.api.events.resolve_locale", return_value="en"):
        result = await call_injected(
            all_events,
            request=mock_request,
            response=MagicMock(),
            user=mock_user,
            search="test",
            type="meeting",
            location="loc",
            is_active=True,
            limit=20,
            cursor=None,
            if_none_match=None,
            provides={"EventService": mock_events},
        )

    assert result == {"items": [], "total": 0}
    mock_events.get_events.assert_called_once()


@pytest.mark.asyncio
async def test_attend_success(mock_user, mock_db, mock_request):
    mock_user.role = "student"
    event_id = uuid.uuid4()
    data = schemas.EventAttendanceCreate(event_id=event_id)

    mock_event = MagicMock()
    mock_event.is_active = True
    mock_event.ends_at = datetime.now(UTC) + timedelta(days=1)
    mock_db.get.return_value = mock_event

    mock_events = AsyncMock()
    # Mocking DTO object for pydantic validation
    mock_dto = MagicMock()
    mock_dto.id = uuid.uuid4()
    mock_dto.user_id = mock_user.id
    mock_dto.event_id = event_id
    mock_dto.registered_at = datetime.now(UTC)
    mock_dto.qr_token = "token_value"

    mock_events.register_attendance.return_value = mock_dto

    with patch("app.api.events.resolve_locale", return_value="en"):
        result = await call_injected(
            attend,
            data=data,
            request=mock_request,
            user=mock_user,
            provides={"AsyncDatabaseSession": mock_db, "EventService": mock_events},
        )

    assert result is not None
    mock_events.register_attendance.assert_called_once()


@pytest.mark.asyncio
async def test_infected_event_file_is_scanned_once_and_quarantined(
    mock_user, mock_db, mock_request, monkeypatch
):
    monkeypatch.setattr(settings, "event_file_scanner_enabled", True)
    content = b"%PDF-1.7 infected"
    upload = UploadFile(
        file=io.BytesIO(content),
        filename="programme.pdf",
        size=len(content),
        headers=Headers({"content-type": "application/pdf"}),
    )
    mock_db.get.return_value = MagicMock(id=uuid.uuid4())
    checker = AsyncMock()
    checker.check_permission.return_value = True
    verdict = file_scanner._ScanResult("Test-Signature", 0.0, len(content))

    with (
        patch("app.api.events.resolve_locale", return_value="en"),
        patch.object(
            file_scanner, "_scan_upload_with_clamd", AsyncMock(return_value=verdict)
        ) as stream_scan,
        patch.object(
            file_scanner, "_scan_bytes_with_clamd", AsyncMock(return_value=verdict)
        ) as bytes_scan,
        patch.object(file_utils, "_quarantine_payload", AsyncMock()) as quarantine,
        patch.object(file_utils, "detect_mime_type", return_value="application/pdf"),
        pytest.raises(HTTPException) as caught,
    ):
        await call_injected(
            upload_event_file,
            event_id=uuid.uuid4(),
            file=upload,
            request=mock_request,
            user=mock_user,
            checker=checker,
            provides={"AsyncDatabaseSession": mock_db},
        )

    assert caught.value.status_code == 400
    assert caught.value.detail == translate("errors.files.infected", locale="en")
    assert stream_scan.await_count + bytes_scan.await_count == 1
    quarantine.assert_awaited_once()
    mock_db.add.assert_not_called()


@pytest.mark.asyncio
async def test_upload_event_file_success(mock_user, mock_db, mock_request):
    event_id = uuid.uuid4()
    mock_file = MagicMock()
    mock_file.size = 100

    mock_event = MagicMock(id=event_id)
    mock_db.get.return_value = mock_event

    mock_checker = AsyncMock()
    mock_checker.check_permission.return_value = True

    with (
        patch("app.api.events.resolve_locale", return_value="en"),
        patch("app.api.events.save_attachment", return_value="http://file"),
    ):
        result = await call_injected(
            upload_event_file,
            event_id=event_id,
            file=mock_file,
            request=mock_request,
            user=mock_user,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": mock_db},
        )

    assert result.file_url == "http://file"
    mock_db.commit.assert_called_once()
