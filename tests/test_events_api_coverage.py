import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, Request, UploadFile

import app.models as models
from app.api.events import (
    attend,
    create_event,
    delete_event_file,
    update_event,
    upload_event_file,
    upload_event_image,
)
from app.schemas import schemas
from tests.conftest import call_injected


@pytest.fixture
def request_mock():
    req = MagicMock(spec=Request)
    req.app.state.cache = MagicMock()
    req.is_disconnected = AsyncMock(return_value=False)
    return req


@pytest.mark.asyncio
async def test_create_event_value_error(request_mock):
    events_service = MagicMock()
    events_service.create_event = AsyncMock(side_effect=ValueError("Invalid data"))

    user = MagicMock(spec=models.User)
    user.role = "teacher"

    data = schemas.EventCreate(
        title="Test",
        description="Desc",
        location="Loc",
        event_type="Lecture",
        starts_at=datetime.now(UTC),
        ends_at=datetime.now(UTC) + timedelta(hours=1),
    )

    with patch("app.api.events.resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                create_event,
                data=data,
                request=request_mock,
                user=user,
                provides={
                    "EventService": events_service,
                },
            )
        assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_attend_forbidden_for_teacher(request_mock):
    user = MagicMock(spec=models.User)
    user.role = "teacher"

    with patch("app.api.events.resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                attend,
                data=MagicMock(),
                request=request_mock,
                user=user,
                provides={
                    "AsyncDatabaseSession": MagicMock(),
                    "EventService": MagicMock(),
                },
            )
        assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_attend_registration_closed(request_mock):
    user = MagicMock(spec=models.User)
    user.role = "student"

    event = MagicMock(spec=models.Event)
    event.is_active = True
    event.ends_at = datetime.now(UTC) - timedelta(minutes=1)

    db = AsyncMock()
    db.get.return_value = event

    with patch("app.api.events.resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                attend,
                data=MagicMock(),
                request=request_mock,
                user=user,
                provides={"AsyncDatabaseSession": db, "EventService": MagicMock()},
            )
        assert exc.value.status_code == 409


@pytest.mark.asyncio
async def test_upload_event_file_forbidden(request_mock):
    db = AsyncMock()
    db.get.return_value = MagicMock(spec=models.Event)

    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=False)

    with patch("app.api.events.resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                upload_event_file,
                uuid.uuid4(),
                MagicMock(),
                request=request_mock,
                user=MagicMock(),
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
        assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_upload_event_image_exception(request_mock):
    db = AsyncMock()
    db.get.return_value = MagicMock(spec=models.Event)

    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)

    file = MagicMock(spec=UploadFile)
    file.size = 100

    with patch("app.api.events.resolve_locale", return_value="en"):
        with patch("app.api.events.scan_for_malware", AsyncMock()):
            with patch(
                "app.api.events.save_upload",
                AsyncMock(side_effect=RuntimeError("Save failed")),
            ):
                with patch("app.api.events.delete_static_file", AsyncMock()):
                    with pytest.raises(RuntimeError, match="Save failed"):
                        await call_injected(
                            upload_event_image,
                            file,
                            request=request_mock,
                            user=MagicMock(),
                            event_id=uuid.uuid4(),
                            checker=checker,
                            provides={"AsyncDatabaseSession": db},
                        )


@pytest.mark.asyncio
async def test_delete_event_file_not_found(request_mock):
    db = AsyncMock()
    db.get.return_value = None

    with patch("app.api.events.resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                delete_event_file,
                file_id=uuid.uuid4(),
                request=request_mock,
                user=MagicMock(),
                checker=MagicMock(),
                provides={"AsyncDatabaseSession": db},
            )
        assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_update_event_rejects_out_of_range_and_non_positive_integer_ids(
    request_mock,
):
    db = AsyncMock()
    events_service = MagicMock()
    events_service.update_event = AsyncMock()
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    user = MagicMock(spec=models.User, id=uuid.uuid4())
    request_mock.query_params = {}

    for invalid_id in (2**63, -(2**63) - 1):
        with patch("app.api.events.resolve_locale", return_value="en"):
            with pytest.raises(HTTPException) as exc:
                await call_injected(
                    update_event,
                    event_id=invalid_id,
                    data=schemas.EventUpdate(),
                    request=request_mock,
                    user=user,
                    checker=checker,
                    provides={
                        "AsyncDatabaseSession": db,
                        "EventService": events_service,
                    },
                )
        assert exc.value.status_code == 422
    db.get.assert_not_awaited()

    for non_positive_id in (0, -1):
        with patch("app.api.events.resolve_locale", return_value="en"):
            with pytest.raises(HTTPException) as exc:
                await call_injected(
                    update_event,
                    event_id=non_positive_id,
                    data=schemas.EventUpdate(),
                    request=request_mock,
                    user=user,
                    checker=checker,
                    provides={
                        "AsyncDatabaseSession": db,
                        "EventService": events_service,
                    },
                )
        assert exc.value.status_code == 422
    db.get.assert_not_awaited()
    events_service.update_event.assert_not_awaited()
