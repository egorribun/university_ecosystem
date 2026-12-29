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


def _make_all_events_fixture(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[object, object, object, dict[str, float], dict[str, int]]:
    from types import SimpleNamespace

    from app.api.events import events_cache_version
    from app.core.config import settings
    from app.services import attendance_tokens

    clock: dict[str, float] = {"now": 299.0}
    calls: dict[str, int] = {"count": 0}
    user_id = uuid.uuid4()
    event_id = uuid.uuid4()
    secret = attendance_tokens.generate_secret()
    attendance = SimpleNamespace(
        event_id=event_id,
        user_id=user_id,
        qr_secret=secret,
        qr_hmac=attendance_tokens.compute_secret_hmac(secret),
    )
    user = SimpleNamespace(id=user_id, role="student", preferred_language="en")

    monkeypatch.setattr("time.time", lambda: clock["now"])
    monkeypatch.setattr(settings, "attendance_token_ttl_seconds", 300)
    monkeypatch.setattr(
        type(events_cache_version), "get_version", AsyncMock(return_value="1")
    )

    async def fake_get_events(**_kwargs) -> schemas.PaginatedEvents:
        calls["count"] += 1
        now_dt = datetime.fromtimestamp(clock["now"], UTC)
        item = schemas.EventOut(
            id=event_id,
            title="Bounded Cache Event",
            starts_at=now_dt + timedelta(hours=1),
            ends_at=now_dt + timedelta(hours=2),
            created_by=user_id,
            created_at=now_dt,
            is_active=True,
            is_registered=True,
            my_qr_token=attendance_tokens.issue_token(attendance),
        )
        return schemas.PaginatedEvents(
            items=[item],
            total=1,
            limit=20,
            cursor=None,
            next_cursor=None,
            has_more=False,
        )

    events_service = MagicMock()
    events_service.get_events = AsyncMock(side_effect=fake_get_events)
    return user, attendance, events_service, clock, calls


async def _invoke_all_events(
    user: object, events_service: object
) -> tuple[object, object]:
    from types import SimpleNamespace

    from fastapi import Response

    from app.api.events import all_events

    request = SimpleNamespace(
        method="GET",
        headers={"accept-language": "en"},
        query_params={},
        cookies={},
        app=SimpleNamespace(state=SimpleNamespace()),
        state=SimpleNamespace(),
    )
    response = Response()
    result = await call_injected(
        all_events,
        request=request,
        response=response,
        user=user,
        search="",
        type="",
        location="",
        is_active=True,
        limit=20,
        order=None,
        cursor=None,
        if_none_match=None,
        provides={"EventService": events_service},
    )
    return result, response


@pytest.mark.asyncio
async def test_all_events_cache_expires_before_stale_qr_token_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json

    from fastapi import Response

    from app.deps.cache import MemoryCache, set_cache_backend
    from app.services import attendance_tokens

    user, attendance, events_service, clock, calls = _make_all_events_fixture(
        monkeypatch
    )
    set_cache_backend(MemoryCache(default_ttl=300))
    try:
        first, _first_resp = await _invoke_all_events(user, events_service)
        assert isinstance(first, Response)
        assert calls["count"] == 1
        first_token = json.loads(first.body)["items"][0]["my_qr_token"]
        first_payload = attendance_tokens.verify_token(
            first_token, attendance, now=datetime.fromtimestamp(299.0, UTC)
        )
        assert (first_payload.issued_at, first_payload.expires_at) == (0, 300)

        clock["now"] = 598.0
        second, _second_resp = await _invoke_all_events(user, events_service)
    finally:
        set_cache_backend(None)

    assert calls["count"] == 2
    assert isinstance(second, Response)
    second_token = json.loads(second.body)["items"][0]["my_qr_token"]
    verified = attendance_tokens.verify_token(
        second_token, attendance, now=datetime.fromtimestamp(598.0, UTC)
    )
    assert (verified.issued_at, verified.expires_at) == (300, 600)


@pytest.mark.asyncio
async def test_all_events_cache_hits_within_short_ttl_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json

    from fastapi import Response

    from app.deps.cache import MemoryCache, set_cache_backend

    user, _attendance, events_service, clock, calls = _make_all_events_fixture(
        monkeypatch
    )
    set_cache_backend(MemoryCache(default_ttl=300))
    try:
        first, _first_resp = await _invoke_all_events(user, events_service)
        assert isinstance(first, Response)
        etag = first.headers["ETag"]
        expected_payload = json.loads(first.body)

        clock["now"] = 310.0
        second, second_resp = await _invoke_all_events(user, events_service)
    finally:
        set_cache_backend(None)

    assert calls["count"] == 1
    assert second == expected_payload
    assert second_resp.headers["ETag"] == etag


@pytest.mark.asyncio
async def test_all_events_cache_misses_after_short_ttl_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json

    from fastapi import Response

    from app.deps.cache import MemoryCache, set_cache_backend
    from app.services import attendance_tokens

    user, attendance, events_service, clock, calls = _make_all_events_fixture(
        monkeypatch
    )
    set_cache_backend(MemoryCache(default_ttl=300))
    try:
        first, _first_resp = await _invoke_all_events(user, events_service)
        assert isinstance(first, Response)
        assert calls["count"] == 1

        clock["now"] = 330.0
        second, _second_resp = await _invoke_all_events(user, events_service)
    finally:
        set_cache_backend(None)

    assert calls["count"] == 2
    assert isinstance(second, Response)
    second_token = json.loads(second.body)["items"][0]["my_qr_token"]
    verified = attendance_tokens.verify_token(
        second_token, attendance, now=datetime.fromtimestamp(330.0, UTC)
    )
    assert (verified.issued_at, verified.expires_at) == (300, 600)
