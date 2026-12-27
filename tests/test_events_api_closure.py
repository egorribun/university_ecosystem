from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, Response
from fastapi.openapi.utils import get_openapi
from sqlalchemy.exc import SQLAlchemyError

from app.api import events as api
from app.core.localization import translate
from app.schemas import schemas
from app.services.event_service import InvalidMyEventsCursor
from app.services.vector_service import (
    SEMANTIC_SEARCH_UNAVAILABLE_DETAIL,
    SemanticSearchUnavailableError,
)
from tests.conftest import call_injected


def _request() -> SimpleNamespace:
    return SimpleNamespace(
        method="GET",
        headers={},
        app=SimpleNamespace(state=SimpleNamespace(cache=MagicMock())),
    )


def _user(*, role: str = "student") -> SimpleNamespace:
    return SimpleNamespace(id=uuid.uuid4(), role=role)


def _event(*, active: bool = True, ends_at: datetime | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        is_active=active,
        ends_at=ends_at or datetime.now(UTC) + timedelta(hours=1),
        image_url=None,
    )


def _event_create() -> schemas.EventCreate:
    now = datetime.now(UTC)
    return schemas.EventCreate(
        title="Closure event",
        description="Description",
        location="Room 1",
        event_type="meeting",
        starts_at=now,
        ends_at=now + timedelta(hours=1),
    )


def test_get_event_openapi_documents_optional_lang_query_once() -> None:
    schema = get_openapi(
        title="Events API",
        version="1.0.0",
        routes=api.router.routes,
    )
    parameters = schema["paths"]["/events/{event_id}"]["get"]["parameters"]
    lang_parameters = [
        parameter
        for parameter in parameters
        if parameter.get("in") == "query" and parameter.get("name") == "lang"
    ]

    assert len(lang_parameters) == 1
    lang_parameter = lang_parameters[0]
    assert lang_parameter["required"] is False
    lang_schema = lang_parameter["schema"]
    schema_types = (
        {option.get("type") for option in lang_schema["anyOf"]}
        if "anyOf" in lang_schema
        else {lang_schema.get("type")}
    )
    assert schema_types == {"string", "null"} or schema_types == {"string"}
    assert not {"enum", "pattern", "minLength", "maxLength"}.intersection(lang_schema)


def _attendance_dto(user_id: uuid.UUID, event_id: uuid.UUID) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        user_id=user_id,
        event_id=event_id,
        registered_at=datetime.now(UTC),
        qr_token="token",
    )


def _result(*, rows: list[object] | None = None, scalar: object = 0) -> MagicMock:
    result = MagicMock()
    result.scalars.return_value.all.return_value = rows or []
    result.scalar.return_value = scalar
    return result


def test_id_and_cache_helpers_cover_boundaries() -> None:
    request = SimpleNamespace(query_params={})
    event_id = uuid.uuid4()
    assert api._validate_id_type(event_id, request) == event_id
    for integer_id in (1, -(2**63), 2**63):
        with pytest.raises(HTTPException) as exc:
            api._validate_id_type(integer_id, request)
        assert exc.value.status_code == 422


def test_event_attachment_storage_key_rejects_unrecognized_nested_layout() -> None:
    event_id = uuid.uuid4()
    storage_url = f"/static/event_files/event_{event_id}/nested/agenda.pdf"

    assert not api._event_attachment_url_matches_resource(
        storage_url,
        event_id,
        "agenda.pdf",
    )


@pytest.mark.asyncio
async def test_event_cache_version_helpers() -> None:
    cache = MagicMock()
    with patch(
        "app.core.cache_versioning.CacheVersionManager.get_version",
        AsyncMock(return_value="v7"),
    ) as get_version:
        assert await api._get_events_list_version(cache) == "v7"
        get_version.assert_awaited_once_with(cache)

    with patch(
        "app.core.cache_versioning.CacheVersionManager.increment", AsyncMock()
    ) as increment:
        await api._increment_events_list_version(None)
        increment.assert_awaited_once_with(None)
        increment.reset_mock()
        await api._increment_events_list_version()
        increment.assert_awaited_once_with(None)
        increment.reset_mock()
        await api._increment_events_list_version(cache)
        increment.assert_awaited_once_with(cache)


@pytest.mark.asyncio
async def test_create_event_success_and_role_guard() -> None:
    user = _user(role="teacher")
    record = SimpleNamespace(id=uuid.uuid4())
    service = MagicMock()
    service.create_event = AsyncMock(return_value=record)
    service.serialize_event.return_value = {"id": str(record.id)}
    request = _request()
    data = _event_create()
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "_increment_events_list_version", AsyncMock()) as bump,
    ):
        result = await call_injected(
            api.create_event,
            data=data,
            request=request,
            user=user,
            provides={"EventService": service},
        )
    assert result == {"id": str(record.id)}
    service.create_event.assert_awaited_once_with(data, user_id=user.id, locale="en")
    bump.assert_awaited_once_with()

    # Missing application state must not suppress canonical cache invalidation.
    cacheless = SimpleNamespace(
        method="GET", headers={}, app=SimpleNamespace(state=SimpleNamespace())
    )
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api, "_increment_events_list_version", AsyncMock()
        ) as cacheless_bump,
    ):
        result = await call_injected(
            api.create_event,
            data=data,
            request=cacheless,
            user=user,
            provides={"EventService": service},
        )
    assert result == {"id": str(record.id)}
    assert service.create_event.await_args.kwargs["locale"] == "en"
    cacheless_bump.assert_awaited_once_with()

    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.create_event,
                data=_event_create(),
                request=None,
                user=_user(),
                provides={"EventService": service},
            )
    assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_all_events_and_my_events_call_services() -> None:
    user = _user()
    service = MagicMock()
    service.get_events = AsyncMock(return_value={"items": [], "total": 0})
    with patch.object(api, "resolve_locale", return_value="en"):
        result = await call_injected(
            api.all_events.__wrapped__,
            request=_request(),
            response=Response(),
            user=user,
            search="term",
            type="meeting",
            location="Room",
            is_active=False,
            limit=7,
            cursor="cursor",
            order="starts_at_desc",
            if_none_match=None,
            provides={"EventService": service},
        )
    assert result == {"items": [], "total": 0}
    service.get_events.assert_awaited_once_with(
        user_id=user.id,
        search="term",
        type="meeting",
        location="Room",
        is_active=False,
        locale="en",
        limit=7,
        cursor="cursor",
        order="starts_at_desc",
    )

    cursor = "opaque-cursor"
    page = schemas.PaginatedEvents(
        items=[], limit=7, cursor=cursor, next_cursor=None, has_more=False
    )
    service.get_my_events_page = AsyncMock(return_value=page)
    with patch.object(api, "resolve_locale", return_value="ru"):
        result = await call_injected(
            api.my_events_page.__wrapped__,
            request=_request(),
            response=Response(),
            user=user,
            limit=7,
            cursor=cursor,
            category="lecture",
            date_range=None,
            date_anchor=None,
            sort="newest",
            upcoming_after=None,
            if_none_match=None,
            provides={"EventService": service},
        )
    assert result == page
    service.get_my_events_page.assert_awaited_once_with(
        user_id=user.id,
        locale="ru",
        limit=7,
        cursor=cursor,
        category="lecture",
        date_range=None,
        date_anchor=None,
        sort="newest",
        upcoming_after=None,
    )

    service.get_my_events_page.reset_mock()
    service.get_my_events_page.side_effect = InvalidMyEventsCursor("invalid")
    with pytest.raises(HTTPException) as exc_info:
        await call_injected(
            api.my_events_page.__wrapped__,
            request=_request(),
            response=Response(),
            user=user,
            limit=7,
            cursor="not-a-valid-event-cursor",
            category=None,
            date_range=None,
            date_anchor=None,
            sort="newest",
            upcoming_after=None,
            if_none_match=None,
            provides={"EventService": service},
        )
    assert exc_info.value.status_code == 422
    service.get_my_events_page.assert_awaited_once()


@pytest.mark.asyncio
async def test_attendance_success_lookup_and_value_errors() -> None:
    user = _user()
    event = _event()
    data = schemas.EventAttendanceCreate(event_id=event.id)
    db = AsyncMock()
    db.add = MagicMock()
    db.get.return_value = event
    service = MagicMock()
    service.register_attendance = AsyncMock(
        return_value=_attendance_dto(user.id, event.id)
    )
    with patch.object(api, "resolve_locale", return_value="en"):
        result = await call_injected(
            api.attend,
            data=data,
            request=_request(),
            user=user,
            provides={"AsyncDatabaseSession": db, "EventService": service},
        )
    assert result.event_id == event.id

    for error in (LookupError(), ValueError()):
        service.register_attendance = AsyncMock(side_effect=error)
        with patch.object(api, "resolve_locale", return_value="en"):
            with pytest.raises(HTTPException) as exc:
                await call_injected(
                    api.attend,
                    data=data,
                    request=_request(),
                    user=user,
                    provides={"AsyncDatabaseSession": db, "EventService": service},
                )
        assert exc.value.status_code in (404, 409)


@pytest.mark.asyncio
async def test_unregister_event_delegates() -> None:
    user = _user()
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    service = MagicMock()
    service.unregister_attendance = AsyncMock(return_value={"ok": True})
    assert await call_injected(
        api.unregister_event, data=data, user=user, provides={"EventService": service}
    ) == {"ok": True}
    service.unregister_attendance.assert_awaited_once_with(data, user_id=user.id)


@pytest.mark.asyncio
async def test_upload_event_file_commit_and_refresh_cleanup() -> None:
    event = _event()
    user = _user(role="teacher")
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    file = SimpleNamespace(size=10)

    db = AsyncMock()
    db.add = MagicMock()
    db.get.return_value = event
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "scan_for_malware", AsyncMock()),
        patch.object(api, "save_attachment", AsyncMock(return_value="/file.txt")),
    ):
        result = await call_injected(
            api.upload_event_file,
            event.id,
            file,
            request=None,
            user=user,
            checker=checker,
            provides={"AsyncDatabaseSession": db},
        )
    assert result.file_url == "/file.txt"

    for failure, method in (("commit", "commit"), ("refresh", "refresh")):
        db = AsyncMock()
        db.add = MagicMock()
        db.get.return_value = event
        if failure == "commit":
            db.commit.side_effect = RuntimeError("commit")
        else:
            db.refresh.side_effect = RuntimeError("refresh")
        with (
            patch.object(api, "resolve_locale", return_value="en"),
            patch.object(api, "scan_for_malware", AsyncMock()),
            patch.object(api, "save_attachment", AsyncMock(return_value="/file.txt")),
            patch.object(api, "delete_static_file", AsyncMock()) as cleanup,
        ):
            with pytest.raises(RuntimeError):
                await call_injected(
                    api.upload_event_file,
                    event.id,
                    file,
                    request=None,
                    user=user,
                    checker=checker,
                    provides={"AsyncDatabaseSession": db},
                )
        if method == "commit":
            cleanup.assert_awaited_once_with("/file.txt")
            db.rollback.assert_awaited_once()
        else:
            # The row is committed: deleting its file would break the attachment.
            cleanup.assert_not_awaited()


@pytest.mark.asyncio
async def test_get_event_files_and_upload_image_paths() -> None:
    event_id = uuid.uuid4()
    db = AsyncMock()
    files = [SimpleNamespace(id=uuid.uuid4())]
    db.execute.return_value = _result(rows=files)
    user = _user()
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    db.get.return_value = SimpleNamespace(id=event_id, is_active=True)
    with patch.object(api, "resolve_locale", return_value="en"):
        assert (
            await call_injected(
                api.get_event_files,
                event_id,
                request=_request(),
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
            == files
        )
    checker.check_permission.assert_awaited_once_with(
        resource_type="event",
        resource_id=str(event_id),
        permission="view",
        user_id=str(user.id),
    )

    # Authorization must happen before reading attachments.  A caller who
    # cannot view an event must not be able to enumerate its file metadata.
    checker.check_permission = AsyncMock(return_value=False)
    db.execute.reset_mock()
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.get_event_files,
                event_id,
                request=_request(),
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 403
    db.execute.assert_not_awaited()

    # Missing events return the same generic resource error used by the other
    # event endpoints and do not trigger a permission lookup for an unknown id.
    db.get.return_value = None
    checker.check_permission.reset_mock()
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.get_event_files,
                uuid.uuid4(),
                request=_request(),
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 404
    checker.check_permission.assert_not_awaited()

    event = _event()
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    file = SimpleNamespace(size=4)
    db = AsyncMock()
    db.get.return_value = event
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "scan_for_malware", AsyncMock()),
        patch.object(
            api, "save_upload", AsyncMock(return_value="/static/tmp/event-image.png")
        ),
    ):
        result = await call_injected(
            api.upload_event_image,
            file,
            request=_request(),
            user=_user(role="teacher"),
            event_id=event.id,
            checker=checker,
            provides={"AsyncDatabaseSession": db},
        )
    assert result == {"url": "/static/tmp/event-image.png"}

    checker.check_permission = AsyncMock(return_value=False)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.upload_event_image,
                file,
                request=_request(),
                user=_user(role="teacher"),
                event_id=event.id,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_upload_image_cleanup_and_missing_event() -> None:
    event_id = uuid.uuid4()
    event = _event()
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    db = AsyncMock()
    db.get.return_value = event
    file = SimpleNamespace(size=4)

    db = AsyncMock()
    db.get.return_value = event
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "scan_for_malware", AsyncMock()),
        patch.object(api, "save_upload", AsyncMock(side_effect=RuntimeError("save"))),
        patch.object(api, "delete_static_file", AsyncMock()) as delete,
    ):
        with pytest.raises(RuntimeError):
            await call_injected(
                api.upload_event_image,
                file,
                request=_request(),
                user=_user(role="teacher"),
                event_id=event_id,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
    delete.assert_not_awaited()

    db = AsyncMock()
    db.get.return_value = None
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.upload_event_image,
                file,
                request=_request(),
                user=_user(role="teacher"),
                event_id=event_id,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_update_event_success_permissions_and_errors() -> None:
    event_id = uuid.uuid4()
    user = _user(role="teacher")
    existing = _event()
    existing.image_url = "/old.png"
    updated = _event()
    updated.id = event_id
    updated.image_url = "/new.png"
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    service = MagicMock()
    service.update_event = AsyncMock(return_value=updated)
    service.serialize_event.return_value = {"id": str(event_id)}
    db = AsyncMock()
    db.get.return_value = existing
    db.execute.side_effect = [_result(rows=[]), _result(scalar=3)]
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api, "delete_unreferenced_owned_event_image", AsyncMock()
        ) as delete_owned,
        patch.object(api, "delete_static_file", AsyncMock()) as delete_generic,
    ):
        result = await call_injected(
            api.update_event,
            event_id=event_id,
            data=schemas.EventUpdate(),
            request=None,
            user=user,
            checker=checker,
            provides={"AsyncDatabaseSession": db, "EventService": service},
        )
    assert result == {"id": str(event_id)}
    delete_owned.assert_awaited_once_with("/old.png", event_id=event_id, db_session=db)
    delete_generic.assert_not_awaited()
    assert service.serialize_event.call_args.kwargs["participant_count"] == 3

    existing.image_url = "/same.png"
    updated.image_url = "/same.png"
    db = AsyncMock()
    db.get.return_value = existing
    db.execute.side_effect = [_result(rows=[]), _result(scalar=0)]
    service.update_event = AsyncMock(return_value=updated)
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "_increment_events_list_version", AsyncMock()) as bump,
        patch.object(
            api, "delete_unreferenced_owned_event_image", AsyncMock()
        ) as delete_owned,
        patch.object(api, "delete_static_file", AsyncMock()) as delete_generic,
    ):
        result = await call_injected(
            api.update_event,
            event_id=event_id,
            data=schemas.EventUpdate(),
            request=_request(),
            user=user,
            checker=checker,
            provides={"AsyncDatabaseSession": db, "EventService": service},
        )
    assert result == {"id": str(event_id)}
    bump.assert_awaited_once_with()
    delete_owned.assert_not_awaited()
    delete_generic.assert_not_awaited()

    checker.check_permission = AsyncMock(return_value=False)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.update_event,
                event_id=event_id,
                data=schemas.EventUpdate(),
                request=None,
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db, "EventService": service},
            )
    assert exc.value.status_code == 403

    checker.check_permission = AsyncMock(return_value=True)
    service.update_event = AsyncMock(side_effect=ValueError("invalid update"))
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.update_event,
                event_id=event_id,
                data=schemas.EventUpdate(),
                request=None,
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db, "EventService": service},
            )
    assert exc.value.status_code == 400

    db = AsyncMock()
    service.update_event = AsyncMock(return_value=updated)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.update_event,
                event_id=1,
                data=schemas.EventUpdate(),
                request=None,
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db, "EventService": service},
            )
    assert exc.value.status_code == 422
    db.get.assert_not_awaited()
    service.update_event.assert_not_awaited()


@pytest.mark.asyncio
async def test_delete_and_get_event_paths() -> None:
    event_id = uuid.uuid4()
    user = _user(role="teacher")
    event = _event()
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    service = MagicMock()
    service.get_event_by_id = AsyncMock(return_value=event)
    service.delete_event = AsyncMock()
    with patch.object(api, "resolve_locale", return_value="en"):
        assert await call_injected(
            api.delete_event,
            event_id=event_id,
            request=None,
            user=user,
            checker=checker,
            provides={"EventService": service},
        ) == {"ok": True}
    service.delete_event.assert_awaited_once_with(event_id)

    service.get_event_by_id = AsyncMock(return_value=event)
    checker.check_permission = AsyncMock(return_value=True)
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "_increment_events_list_version", AsyncMock()) as bump,
    ):
        assert await call_injected(
            api.delete_event,
            event_id=event_id,
            request=_request(),
            user=user,
            checker=checker,
            provides={"EventService": service},
        ) == {"ok": True}
    bump.assert_awaited_once_with()

    checker.check_permission = AsyncMock(return_value=False)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.delete_event,
                event_id=event_id,
                request=None,
                user=user,
                checker=checker,
                provides={"EventService": service},
            )
    assert exc.value.status_code == 403

    service.get_event_by_id = AsyncMock(return_value=None)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.delete_event,
                event_id=event_id,
                request=None,
                user=user,
                checker=checker,
                provides={"EventService": service},
            )
    assert exc.value.status_code == 404

    service.get_event_detail = AsyncMock(return_value={"id": str(event_id)})
    with patch.object(api, "resolve_locale", return_value="en"):
        result = await call_injected(
            api.get_event.__wrapped__,
            event_id=event_id,
            request=None,
            response=Response(),
            user=user,
            if_none_match=None,
            provides={"EventService": service},
        )
    assert result == {"id": str(event_id)}

    service.get_event_detail = AsyncMock(return_value=None)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.get_event.__wrapped__,
                event_id=event_id,
                request=None,
                response=Response(),
                user=user,
                if_none_match=None,
                provides={"EventService": service},
            )
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_delete_event_file_success_parent_guard_and_permission() -> None:
    file_id = uuid.uuid4()
    event = _event()
    record = SimpleNamespace(event_id=event.id, file_url="/file.txt")
    user = _user(role="teacher")
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    db = AsyncMock()
    db.get.side_effect = [record, event]
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "delete_static_file", AsyncMock()) as delete,
    ):
        assert await call_injected(
            api.delete_event_file,
            file_id=file_id,
            request=None,
            user=user,
            checker=checker,
            provides={"AsyncDatabaseSession": db},
        ) == {"ok": True}
    delete.assert_awaited_once_with("/file.txt")
    db.delete.assert_awaited_once_with(record)
    db.commit.assert_awaited_once()

    db = AsyncMock()
    db.get.side_effect = [record, None]
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.delete_event_file,
                file_id=file_id,
                request=None,
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 404

    db = AsyncMock()
    db.get.side_effect = [record, event]
    checker.check_permission = AsyncMock(return_value=False)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.delete_event_file,
                file_id=file_id,
                request=None,
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_semantic_search_full_and_event_etag() -> None:
    query_event = SimpleNamespace(id=uuid.uuid4())
    vector = MagicMock()
    vector.get_embedding = AsyncMock(return_value=[0.1, 0.2])
    vector.search_similar = AsyncMock(return_value=[query_event])
    service = MagicMock()
    service.serialize_event.return_value = {"id": str(query_event.id)}
    response = Response()
    cache = MagicMock()
    with (
        patch.object(api, "resolve_locale", return_value="ru"),
        patch.object(api, "normalize_locale", return_value="ru"),
        patch.object(api, "get_cache", return_value=cache),
        patch.object(api, "_get_events_list_version", AsyncMock(return_value="v1")),
        patch.object(api, "format_etag", return_value='"etag"'),
        patch.object(api, "etag_matches", return_value=False),
    ):
        result = await call_injected(
            api.semantic_search,
            _request(),
            response,
            query="term",
            limit=5,
            min_score=0.7,
            if_none_match=None,
            _user=_user(),
            provides={
                "AsyncDatabaseSession": AsyncMock(),
                "VectorService": vector,
                "EventService": service,
            },
        )
    assert result == [{"id": str(query_event.id)}]
    assert response.headers["ETag"] == '"etag"'
    assert response.headers["Content-Language"] == "ru"
    vector.get_embedding.assert_awaited_once_with("term")


@pytest.mark.asyncio
async def test_semantic_search_unavailability_precedes_matching_etag() -> None:
    vector = MagicMock()
    vector.get_embedding = AsyncMock(
        side_effect=SemanticSearchUnavailableError(
            "provider credentials and error details must remain private"
        )
    )
    service = MagicMock()
    response = Response()
    cache = MagicMock()
    get_version = AsyncMock(return_value="v1")
    etag_matches = MagicMock(return_value=True)
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "normalize_locale", return_value="en"),
        patch.object(api, "get_cache", return_value=cache),
        patch.object(api, "_get_events_list_version", get_version),
        patch.object(api, "etag_matches", etag_matches),
    ):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.semantic_search,
                _request(),
                response,
                query="term",
                limit=5,
                min_score=0.7,
                if_none_match='"match"',
                _user=_user(),
                provides={
                    "AsyncDatabaseSession": AsyncMock(),
                    "VectorService": vector,
                    "EventService": service,
                },
            )

    assert exc.value.status_code == 503
    assert exc.value.detail == SEMANTIC_SEARCH_UNAVAILABLE_DETAIL
    vector.get_embedding.assert_awaited_once_with("term")
    get_version.assert_not_awaited()
    etag_matches.assert_not_called()


@pytest.mark.asyncio
async def test_semantic_search_etag_is_locale_specific_and_reuses_same_locale() -> None:
    query_event = SimpleNamespace(id=uuid.uuid4())
    vector = MagicMock()
    vector.get_embedding = AsyncMock(return_value=[0.1, 0.2])
    vector.search_similar = AsyncMock(return_value=[query_event])
    service = MagicMock()
    service.serialize_event.side_effect = lambda _item, locale: {"locale": locale}
    ru_response = Response()
    en_response = Response()
    repeated_en_response = Response()
    cache = MagicMock()
    dependencies = {
        "AsyncDatabaseSession": AsyncMock(),
        "VectorService": vector,
        "EventService": service,
    }
    ru_request = _request()
    ru_request.headers["Accept-Language"] = "ru-RU"
    en_request = _request()
    en_request.headers["Accept-Language"] = "en-US"
    repeated_en_request = _request()
    repeated_en_request.headers["Accept-Language"] = "en-US"

    with (
        patch.object(api, "get_cache", return_value=cache),
        patch.object(api, "_get_events_list_version", AsyncMock(return_value="v1")),
    ):
        ru_result = await call_injected(
            api.semantic_search,
            ru_request,
            ru_response,
            query="term",
            limit=5,
            min_score=0.7,
            if_none_match=None,
            _user=_user(),
            provides=dependencies,
        )
        en_result = await call_injected(
            api.semantic_search,
            en_request,
            en_response,
            query="term",
            limit=5,
            min_score=0.7,
            if_none_match=ru_response.headers["ETag"],
            _user=_user(),
            provides=dependencies,
        )
        repeated_en_result = await call_injected(
            api.semantic_search,
            repeated_en_request,
            repeated_en_response,
            query="term",
            limit=5,
            min_score=0.7,
            if_none_match=en_response.headers["ETag"],
            _user=_user(),
            provides=dependencies,
        )

    assert ru_result == [{"locale": "ru"}]
    assert en_result == [{"locale": "en"}]
    assert ru_response.headers["Content-Language"] == "ru"
    assert en_response.headers["Content-Language"] == "en"
    assert "Accept-Language" in en_response.headers["Vary"]
    assert ru_response.headers["ETag"] != en_response.headers["ETag"]
    assert isinstance(repeated_en_result, Response)
    assert repeated_en_result.status_code == 304
    assert repeated_en_result.headers["ETag"] == en_response.headers["ETag"]
    assert repeated_en_result.headers["Content-Language"] == "en"
    assert "Accept-Language" in repeated_en_result.headers["Vary"]


@pytest.mark.asyncio
async def test_update_event_rejects_image_not_uploaded_for_this_event() -> None:
    """An event may attach only an image uploaded for that event."""
    event_id = uuid.uuid4()
    user = _user(role="teacher")
    existing = _event()
    existing.id = event_id
    existing.image_url = None
    updated = _event()
    updated.id = event_id
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    service = MagicMock()
    service.update_event = AsyncMock(return_value=updated)
    db = AsyncMock()
    db.get.return_value = existing
    db.execute.side_effect = [_result(rows=[]), _result(scalar=0)]
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "_increment_events_list_version", AsyncMock()),
    ):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.update_event,
                event_id=event_id,
                data=schemas.EventUpdate(image_url="/static/news_images/shared.png"),
                request=_request(),
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db, "EventService": service},
            )
    assert exc.value.status_code == 400
    service.update_event.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_event_accepts_image_uploaded_for_this_event(
    tmp_path, monkeypatch
) -> None:
    """Neighbour: the event-bound upload key is still accepted."""
    from app.services import content_media
    from app.services.storage import StaticFSStorage

    event_id = uuid.uuid4()
    filename = f"event_{event_id}_{'c' * 32}.webp"
    monkeypatch.setattr(
        content_media,
        "_get_storage_backend",
        lambda: StaticFSStorage(tmp_path, base_url="/static"),
    )
    user = _user(role="teacher")
    existing = _event()
    existing.id = event_id
    existing.image_url = None
    updated = _event()
    updated.id = event_id
    updated.image_url = f"/static/tmp/event_images/{filename}"
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    service = MagicMock()
    service.update_event = AsyncMock(return_value=updated)
    service.serialize_event.return_value = {"id": str(event_id)}
    db = AsyncMock()
    db.get.return_value = existing
    db.execute.side_effect = [_result(rows=[]), _result(scalar=0)]
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "_increment_events_list_version", AsyncMock()),
    ):
        await call_injected(
            api.update_event,
            event_id=event_id,
            data=schemas.EventUpdate(image_url=f"/static/tmp/event_images/{filename}"),
            request=_request(),
            user=user,
            checker=checker,
            provides={"AsyncDatabaseSession": db, "EventService": service},
        )
    service.update_event.assert_awaited_once()


@pytest.mark.asyncio
async def test_create_event_rejects_image_before_the_event_exists() -> None:
    """Images attach after creation, through the upload bound to the event."""
    user = _user(role="teacher")
    data = _event_create().model_copy(
        update={"image_url": "/static/news_images/shared.png"}
    )
    service = MagicMock()
    service.create_event = AsyncMock()
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "_increment_events_list_version", AsyncMock()),
    ):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.create_event,
                data=data,
                request=_request(),
                user=user,
                provides={"EventService": service},
            )
    assert exc.value.status_code == 400
    service.create_event.assert_not_awaited()


@pytest.mark.asyncio
async def test_legacy_my_events_route_keeps_array_contract() -> None:
    user = _user()
    service = MagicMock()
    service.get_my_events = AsyncMock(return_value=[])

    with patch.object(api, "resolve_locale", return_value="ru"):
        result = await call_injected(
            api.my_events.__wrapped__,
            request=_request(),
            response=Response(),
            user=user,
            if_none_match=None,
            provides={"EventService": service},
        )

    assert result == []
    service.get_my_events.assert_awaited_once_with(user_id=user.id, locale="ru")

    routes = {route.path: route for route in api.router.routes}
    assert routes["/events/my"].response_model == list[schemas.EventOut]
    assert routes["/events/my/page"].response_model is schemas.PaginatedEvents


@pytest.mark.asyncio
async def test_create_event_enforces_spicedb_for_admin() -> None:
    from app.auth.rbac import SpiceDBUnavailableError
    from app.models.enums import UserRole

    admin = _user(role=UserRole.ADMIN)
    record = SimpleNamespace(id=uuid.uuid4())
    service = MagicMock()
    service.create_event = AsyncMock(return_value=record)
    service.serialize_event.return_value = {"id": str(record.id)}
    data = _event_create()

    denied_checker = SimpleNamespace(check_admin=AsyncMock(return_value=False))
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.create_event,
                data=data,
                request=_request(),
                user=admin,
                checker=denied_checker,
                provides={"EventService": service},
            )
    assert exc.value.status_code == 403
    service.create_event.assert_not_awaited()

    unavailable_checker = SimpleNamespace(
        check_admin=AsyncMock(side_effect=SpiceDBUnavailableError("down"))
    )
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.create_event,
                data=data,
                request=_request(),
                user=admin,
                checker=unavailable_checker,
                provides={"EventService": service},
            )
    assert exc.value.status_code == 503
    service.create_event.assert_not_awaited()

    allowed_checker = SimpleNamespace(check_admin=AsyncMock(return_value=True))
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "_increment_events_list_version", AsyncMock()),
    ):
        result = await call_injected(
            api.create_event,
            data=data,
            request=_request(),
            user=admin,
            checker=allowed_checker,
            provides={"EventService": service},
        )
    assert result == {"id": str(record.id)}
    allowed_checker.check_admin.assert_awaited_once()


@pytest.mark.asyncio
async def test_event_mutation_endpoints_return_503_when_spicedb_unavailable() -> None:
    from app.auth.rbac import SpiceDBUnavailableError

    event = _event()
    event_file = SimpleNamespace(
        id=uuid.uuid4(), event_id=event.id, file_url="/static/event_files/a.pdf"
    )
    user = _user(role="teacher")
    checker = SimpleNamespace(
        check_permission=AsyncMock(side_effect=SpiceDBUnavailableError("down"))
    )
    db = MagicMock()
    db.get = AsyncMock(
        side_effect=lambda model, ident: (
            event_file if model is api.models.EventFile else event
        )
    )
    events_service = MagicMock()
    events_service.get_event_by_id = AsyncMock(return_value=event)
    upload = SimpleNamespace(size=10)

    with patch.object(api, "resolve_locale", return_value="en"):
        for call in (
            lambda: call_injected(
                api.upload_event_file,
                event_id=event.id,
                file=upload,
                request=_request(),
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            ),
            lambda: call_injected(
                api.upload_event_image,
                file=upload,
                request=_request(),
                user=user,
                event_id=event.id,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            ),
            lambda: call_injected(
                api.update_event,
                event_id=event.id,
                data=schemas.EventUpdate(title="Updated"),
                request=_request(),
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db, "EventService": events_service},
            ),
            lambda: call_injected(
                api.delete_event,
                event_id=event.id,
                request=_request(),
                user=user,
                checker=checker,
                provides={"EventService": events_service},
            ),
            lambda: call_injected(
                api.delete_event_file,
                file_id=event_file.id,
                request=_request(),
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            ),
        ):
            with pytest.raises(HTTPException) as exc:
                await call()
            assert exc.value.status_code == 503
            assert exc.value.detail == {
                "error": "authz_unavailable",
                "message": "Authorization service temporarily unavailable",
            }


def test_event_attachment_storage_key_checks_filename_segment_match() -> None:
    event_id = uuid.uuid4()
    flat_name = f"event_{event_id}_wanted.pdf"

    assert api._event_attachment_url_matches_resource(
        f"/static/event_files/{flat_name}",
        event_id,
        flat_name,
    )
    assert not api._event_attachment_url_matches_resource(
        f"/static/event_files/event_{event_id}_other.pdf",
        event_id,
        flat_name,
    )
    assert not api._event_attachment_url_matches_resource(
        f"/static/event_files/{flat_name}/extra",
        event_id,
        flat_name,
    )
    assert api._event_attachment_url_matches_resource(
        f"/static/event_files/event_{event_id}/agenda.pdf",
        event_id,
        "agenda.pdf",
    )
    assert not api._event_attachment_url_matches_resource(
        f"/static/event_files/event_{event_id}/other.pdf",
        event_id,
        "agenda.pdf",
    )
    assert not api._event_attachment_url_matches_resource(
        f"/static/event_files/event_{event_id}/agenda.pdf/extra",
        event_id,
        "agenda.pdf",
    )


def test_to_utc_converts_aware_offset_datetime_to_utc() -> None:
    from datetime import timezone

    source = datetime(2026, 6, 1, 15, 0, tzinfo=timezone(timedelta(hours=3)))
    result = api._to_utc(source)

    assert result == datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
    assert result.utcoffset() == timedelta(0)
    assert result.tzinfo is UTC


@pytest.mark.asyncio
async def test_event_file_routes_report_refusals_in_the_request_locale() -> None:
    from app.auth.rbac import SpiceDBUnavailableError

    event = _event()
    user = _user(role="teacher")
    checker = SimpleNamespace(check_permission=AsyncMock(return_value=False))
    db = MagicMock()
    db.get = AsyncMock(return_value=event)
    repo = SimpleNamespace(has_current_attendance=AsyncMock(return_value=True))

    async def refusal(endpoint, *args) -> tuple[int, object]:
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                endpoint,
                *args,
                request=_request(),
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
        return exc.value.status_code, exc.value.detail

    with (
        patch.object(api, "resolve_locale", return_value="ru"),
        patch.object(api, "EventRepository", return_value=repo),
    ):
        assert await refusal(api.get_event_files, event.id) == (403, "Доступ запрещён")

        checker.check_permission.side_effect = SpiceDBUnavailableError("down")
        assert await refusal(api.get_event_files, event.id) == (
            503,
            {
                "error": "authz_unavailable",
                "message": "Authorization service temporarily unavailable",
            },
        )

        for hidden in (None, _event(active=False)):
            db.get.return_value = hidden
            assert await refusal(api.get_event_files, event.id) == (
                404,
                "Событие не найдено",
            )


_EVENT_ID = uuid.UUID(int=5)
_OWNED = f"event_{_EVENT_ID}"


@pytest.mark.parametrize(
    ("url", "filename", "matches"),
    [
        (f"/static/event_files/{_OWNED}_a.pdf", f"{_OWNED}_a.pdf", True),
        (f"/static/event_files/{_OWNED}_a.pdf", "other.pdf", False),
        ("/static/event_files/a.pdf", "a.pdf", False),
        (f"/static/event_files/{_OWNED}/a.pdf", "a.pdf", True),
        (f"/static/event_files/{_OWNED}/b.pdf", "a.pdf", False),
        (f"/static/event_files/{_OWNED}_dir/{_OWNED}_a.pdf", "a.pdf", False),
        (f"/static/event_files/{_OWNED}_a.pdf/x/y", f"{_OWNED}_a.pdf", False),
    ],
)
def test_a_storage_key_must_carry_the_event_of_its_row(url, filename, matches) -> None:
    assert api._event_attachment_url_matches_resource(url, _EVENT_ID, filename) is (
        matches
    )


@pytest.mark.parametrize(
    "event", [None, SimpleNamespace(is_active=False)], ids=["absent", "hidden"]
)
async def test_an_event_that_is_not_visible_is_not_found_in_the_readers_language(
    event,
) -> None:
    db = SimpleNamespace(get=AsyncMock(return_value=event))

    with pytest.raises(HTTPException) as caught:
        await api._get_visible_event(db, _EVENT_ID, "en")

    assert caught.value.status_code == 404
    assert caught.value.detail == translate("errors.events.not_found", locale="en")


@pytest.mark.parametrize(
    ("attending", "permission"),
    [(True, "view"), (False, "view_without_attendee")],
)
async def test_file_view_asks_about_this_event_and_reader(
    attending, permission
) -> None:
    user_id = uuid.uuid4()
    repo = SimpleNamespace(has_current_attendance=AsyncMock(return_value=attending))
    checker = SimpleNamespace(check_permission=AsyncMock(return_value=False))

    with pytest.raises(HTTPException) as caught:
        await api._require_event_file_view(repo, checker, _EVENT_ID, user_id, "en")

    assert caught.value.status_code == 403
    assert caught.value.detail == translate("errors.forbidden", locale="en")
    checker.check_permission.assert_awaited_once_with(
        resource_type="event",
        resource_id=str(_EVENT_ID),
        permission=permission,
        user_id=str(user_id),
    )


async def test_an_unreadable_membership_answers_that_authorization_is_down() -> None:
    repo = SimpleNamespace(
        has_current_attendance=AsyncMock(side_effect=SQLAlchemyError("lost"))
    )

    with pytest.raises(HTTPException) as caught:
        await api._require_event_file_view(
            repo, SimpleNamespace(), _EVENT_ID, uuid.uuid4(), "en"
        )

    assert caught.value.status_code == 503
    assert caught.value.detail == {
        "error": "authz_unavailable",
        "message": "Authorization service temporarily unavailable",
    }


async def test_a_refused_change_names_the_user_and_speaks_their_language() -> None:
    user_id = uuid.uuid4()
    checker = SimpleNamespace(check_permission=AsyncMock(return_value=False))

    with pytest.raises(HTTPException) as caught:
        await api._require_event_permission(
            checker,
            event_id=_EVENT_ID,
            permission="edit",
            user_id=user_id,
            locale="en",
        )

    assert caught.value.detail == translate("errors.forbidden", locale="en")
    assert checker.check_permission.await_args.kwargs["user_id"] == str(user_id)


def test_times_are_compared_in_utc() -> None:
    zone = timezone(timedelta(hours=3))

    local = api._to_utc(datetime(2026, 1, 1, 3, tzinfo=zone))
    naive = api._to_utc(datetime(2026, 1, 1, 3))

    assert (local, local.utcoffset()) == (
        datetime(2026, 1, 1, tzinfo=UTC),
        timedelta(0),
    )
    assert naive == datetime(2026, 1, 1, 3, tzinfo=UTC)


def test_an_integer_event_id_is_refused_in_the_readers_language() -> None:
    request = SimpleNamespace(headers={"Accept-Language": "en"})

    with pytest.raises(HTTPException) as caught:
        api._validate_id_type(7, request)

    assert caught.value.status_code == 422
    assert caught.value.detail == translate(
        "errors.events.integer_id_unsupported", locale="en"
    )
