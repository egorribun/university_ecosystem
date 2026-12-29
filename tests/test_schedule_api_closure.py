from __future__ import annotations

import inspect
import sys
import uuid
from collections import UserDict
from datetime import UTC, datetime
from types import MappingProxyType, ModuleType, SimpleNamespace
from typing import Any, ClassVar
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, status
from starlette.responses import Response

from app.api import schedule, validation
from app.auth.rbac import SpiceDBUnavailableError
from app.core.exceptions.domain import BusinessRuleViolation
from app.cqrs.queries import GetScheduleHandler
from app.models.enums import UserRole
from app.repositories.schedule_repository import ScheduleRepository
from app.schemas import schemas


def _endpoint(name: str) -> Any:
    """Return the unwrapped handler locally without mutating ``app.api.schedule``."""
    endpoint = getattr(schedule, name)
    original = getattr(endpoint, "__dishka_orig_func__", endpoint)
    return inspect.unwrap(original)


def test_schedule_endpoints_keep_dishka_inject_wrappers() -> None:
    for name in ("add_schedule", "get_schedule", "update_schedule", "delete_schedule"):
        assert hasattr(getattr(schedule, name), "__dishka_orig_func__")


class _Request:
    query_params: ClassVar[dict[str, str]] = {}
    headers: ClassVar[dict[str, str]] = {}

    class _Client:
        host = "127.0.0.1"

    client = _Client()


def _user(role=UserRole.TEACHER):
    return SimpleNamespace(id=uuid.uuid4(), role=role, tenant_id=None)


def _schedule_out():
    group_id = uuid.uuid4()
    now = datetime.now(UTC)
    return SimpleNamespace(
        id=uuid.uuid4(),
        group_id=group_id,
        subject="Math",
        teacher="Teacher",
        room="101",
        weekday="monday",
        start_time=now,
        end_time=now,
        parity="both",
        lesson_type=None,
        lesson_type_display=None,
    )


def test_vary_helper_and_cache_headers(monkeypatch):
    main = ModuleType("app.main")
    main._ensure_vary_header = lambda response, value: response.headers.__setitem__(
        "Vary", value
    )
    monkeypatch.setitem(sys.modules, "app.main", main)
    schedule._get_vary_helper.cache_clear()
    helper = schedule._get_vary_helper()
    response = Response()
    helper(response, "Accept-Language")
    assert response.headers["Vary"] == "Accept-Language"

    schedule._set_schedule_cache_headers(response)
    # A teacher's edit must show on the next read, so the browser revalidates.
    assert response.headers["Cache-Control"] == "private, no-cache"
    assert "Expires" not in response.headers


@pytest.mark.asyncio
async def test_add_schedule_success_and_domain_conflict(monkeypatch):
    monkeypatch.setattr(schedule, "resolve_locale", lambda **kwargs: "en")
    monkeypatch.setattr(schedule, "require_teacher_or_admin", lambda *args: None)
    data = schemas.ScheduleCreate(
        group_id=uuid.uuid4(),
        subject="Math",
        weekday="monday",
        start_time="2026-07-23T10:00:00Z",
        end_time="2026-07-23T11:00:00Z",
    )
    bus = SimpleNamespace(execute=AsyncMock(return_value=_schedule_out()))
    result = await _endpoint("add_schedule")(data, _Request(), bus, _user())
    assert result.subject == "Math"

    conflict_bus = SimpleNamespace(
        execute=AsyncMock(side_effect=BusinessRuleViolation("conflict"))
    )
    monkeypatch.setattr(
        validation,
        "raise_conflict",
        lambda *args, **kwargs: (_ for _ in ()).throw(HTTPException(status_code=409)),
    )
    with pytest.raises(HTTPException) as exc_info:
        await _endpoint("add_schedule")(data, _Request(), conflict_bus, _user())
    assert exc_info.value.status_code == 409


@pytest.mark.asyncio
@pytest.mark.parametrize("role", (UserRole.ADMIN, UserRole.TEACHER))
async def test_add_schedule_resolves_admin_authority_before_writing(monkeypatch, role):
    request = _Request()
    user = _user(role)
    ensure_admin = AsyncMock()
    monkeypatch.setattr(schedule, "ensure_admin", ensure_admin)

    async def execute(command):
        if role == UserRole.ADMIN:
            ensure_admin.assert_awaited_once()
            _, checked_user, checked_request = ensure_admin.await_args.args
            assert checked_user is user
            assert checked_request is request
        else:
            ensure_admin.assert_not_awaited()
        assert command.actor_id == user.id
        return _schedule_out()

    bus = SimpleNamespace(execute=AsyncMock(side_effect=execute))
    data = schemas.ScheduleCreate(
        group_id=uuid.uuid4(),
        subject="Math",
        weekday="monday",
        start_time="2026-07-23T10:00:00Z",
        end_time="2026-07-23T11:00:00Z",
    )

    result = await _endpoint("add_schedule")(data, request, bus, user)
    assert result.subject == "Math"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("viewer_role", "admin_check", "expected", "expect_check"),
    [
        (None, None, False, False),
        (UserRole.STUDENT, None, False, False),
        (UserRole.TEACHER, None, True, False),
        (UserRole.ADMIN, True, True, True),
        (UserRole.ADMIN, False, False, True),
        (UserRole.ADMIN, SpiceDBUnavailableError("down"), False, True),
    ],
)
async def test_get_schedule_reveals_lesson_creators_only_to_staff(
    monkeypatch, viewer_role, admin_check, expected, expect_check
):
    monkeypatch.setattr(schedule, "resolve_locale", lambda **kwargs: "en")
    monkeypatch.setattr(
        schedule,
        "_get_vary_helper",
        lambda: lambda response, value: response.headers.__setitem__("Vary", value),
    )
    bus = SimpleNamespace(
        execute=AsyncMock(
            return_value=SimpleNamespace(not_modified=False, etag=None, payload=[])
        )
    )
    viewer = None if viewer_role is None else _user(viewer_role)
    if isinstance(admin_check, Exception):
        check_admin = AsyncMock(side_effect=admin_check)
    else:
        check_admin = AsyncMock(return_value=bool(admin_check))
    checker = SimpleNamespace(check_admin=check_admin)

    await _endpoint("get_schedule")(
        uuid.uuid4(), _Request(), Response(), bus, viewer, None, checker
    )

    assert bus.execute.await_args.args[0].include_creator_id is expected
    if expect_check:
        assert viewer is not None
        check_admin.assert_awaited_once_with(str(viewer.id), user=viewer)
    else:
        check_admin.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "admin_check",
    [False, SpiceDBUnavailableError("down")],
    ids=["denied", "spicedb-unavailable"],
)
async def test_get_schedule_redacts_owners_and_matches_anonymous_etag_for_unverified_admin(
    monkeypatch, admin_check
):
    monkeypatch.setattr(schedule, "resolve_locale", lambda **kwargs: "en")
    monkeypatch.setattr(
        schedule,
        "_get_vary_helper",
        lambda: lambda response, value: response.headers.__setitem__("Vary", value),
    )
    group_id = uuid.uuid4()
    now = datetime.now(UTC)
    row = SimpleNamespace(
        id=uuid.uuid4(),
        group_id=group_id,
        creator_id=uuid.uuid4(),
        teacher_id=uuid.uuid4(),
        subject="Math",
        teacher="Teacher",
        room="101",
        weekday="monday",
        start_time=now,
        end_time=now,
        parity="both",
        lesson_type=None,
        lesson_type_display=None,
    )
    monkeypatch.setattr(
        ScheduleRepository,
        "get_by_group",
        AsyncMock(return_value=[row]),
    )
    handler = GetScheduleHandler(db=AsyncMock())
    bus = SimpleNamespace(execute=handler.handle)

    anon_response = Response()
    anon_checker = SimpleNamespace(check_admin=AsyncMock(return_value=False))
    anon_payload = await _endpoint("get_schedule")(
        group_id, _Request(), anon_response, bus, None, None, anon_checker
    )
    assert anon_payload[0]["creator_id"] is None
    assert anon_payload[0]["teacher_id"] is None

    if isinstance(admin_check, Exception):
        check_admin = AsyncMock(side_effect=admin_check)
    else:
        check_admin = AsyncMock(return_value=admin_check)
    admin_response = Response()
    admin_viewer = _user(UserRole.ADMIN)
    admin_payload = await _endpoint("get_schedule")(
        group_id,
        _Request(),
        admin_response,
        bus,
        admin_viewer,
        None,
        SimpleNamespace(check_admin=check_admin),
    )

    assert len(admin_payload) == 1
    assert admin_payload[0]["creator_id"] is None
    assert admin_payload[0]["teacher_id"] is None
    assert admin_response.headers["ETag"] == anon_response.headers["ETag"]
    check_admin.assert_awaited_once_with(str(admin_viewer.id), user=admin_viewer)


@pytest.mark.asyncio
async def test_get_schedule_full_and_not_modified_responses(monkeypatch):
    monkeypatch.setattr(schedule, "resolve_locale", lambda **kwargs: "en")
    monkeypatch.setattr(
        schedule,
        "_get_vary_helper",
        lambda: lambda response, value: response.headers.__setitem__("Vary", value),
    )
    group_id = uuid.uuid4()
    checker = SimpleNamespace(check_admin=AsyncMock(return_value=False))
    response = Response()
    bus = SimpleNamespace(
        execute=AsyncMock(
            return_value=SimpleNamespace(
                not_modified=False, etag='"etag"', payload=[_schedule_out()]
            )
        )
    )
    result = await _endpoint("get_schedule")(
        group_id, _Request(), response, bus, None, None, checker
    )
    assert result and result[0].subject == "Math"
    assert response.headers["ETag"] == '"etag"'
    assert response.headers["Content-Language"] == "en"

    no_etag_response = Response()
    no_etag_bus = SimpleNamespace(
        execute=AsyncMock(
            return_value=SimpleNamespace(
                not_modified=False,
                etag=None,
                payload=[],
            )
        )
    )
    assert (
        await _endpoint("get_schedule")(
            group_id,
            _Request(),
            no_etag_response,
            no_etag_bus,
            None,
            None,
            checker,
        )
        == []
    )
    assert "ETag" not in no_etag_response.headers

    cached_bus = SimpleNamespace(
        execute=AsyncMock(
            return_value=SimpleNamespace(not_modified=True, etag='"cached"', payload=[])
        )
    )
    cached = await _endpoint("get_schedule")(
        group_id, _Request(), Response(), cached_bus, None, '"cached"', checker
    )
    assert isinstance(cached, Response)
    assert cached.status_code == status.HTTP_304_NOT_MODIFIED
    assert cached.headers["ETag"] == '"cached"'


@pytest.mark.asyncio
async def test_update_schedule_success_permission_and_missing(monkeypatch):
    monkeypatch.setattr(schedule, "resolve_locale", lambda **kwargs: "en")
    monkeypatch.setattr(schedule, "require_teacher_or_admin", lambda *args: None)
    monkeypatch.setattr(
        schedule,
        "raise_forbidden",
        lambda *args: (_ for _ in ()).throw(HTTPException(status_code=403)),
    )
    monkeypatch.setattr(
        schedule,
        "ensure_exists",
        lambda *args, **kwargs: (_ for _ in ()).throw(HTTPException(status_code=404)),
    )
    data = schemas.ScheduleUpdate(subject="Updated")
    updated = _schedule_out()
    bus = SimpleNamespace(execute=AsyncMock(return_value=updated))
    result = await _endpoint("update_schedule")(
        uuid.uuid4(), data, _Request(), bus, _user()
    )
    assert result.subject == "Math"

    permission_bus = SimpleNamespace(execute=AsyncMock(side_effect=PermissionError()))
    with pytest.raises(HTTPException) as exc_info:
        await _endpoint("update_schedule")(
            uuid.uuid4(), data, _Request(), permission_bus, _user()
        )
    assert exc_info.value.status_code == 403

    missing_bus = SimpleNamespace(execute=AsyncMock(side_effect=ValueError()))
    with pytest.raises(HTTPException) as exc_info:
        await _endpoint("update_schedule")(
            uuid.uuid4(), data, _Request(), missing_bus, _user()
        )
    assert exc_info.value.status_code == 404


@pytest.mark.parametrize(
    "field",
    ("group_id", "subject", "weekday", "start_time", "end_time", "parity"),
)
def test_schedule_update_treats_explicit_null_required_fields_as_omitted(field):
    data = schemas.ScheduleUpdate.model_validate({field: None})

    assert field not in data.model_fields_set
    assert data.model_dump(exclude_unset=True) == {}


def test_schedule_update_direct_model_input_keeps_nulls_omitted():
    direct = schemas.ScheduleUpdate(group_id=None, subject=None, teacher=None)

    assert direct.model_dump(exclude_unset=True) == {"teacher": None}
    assert schemas.ScheduleUpdate.model_validate(direct) is direct
    assert direct.model_dump(exclude_unset=True) == {"teacher": None}


@pytest.mark.parametrize(
    "payload",
    (UserDict({"subject": None}), MappingProxyType({"subject": None})),
    ids=("user-dict", "mapping-proxy"),
)
def test_schedule_update_omits_null_storage_fields_from_mapping_inputs(payload):
    data = schemas.ScheduleUpdate.model_validate(payload)

    assert "subject" not in data.model_fields_set
    assert data.model_dump(exclude_unset=True) == {}
    assert payload["subject"] is None


def test_schedule_update_keeps_omitted_fields_partial_and_nullable_fields_clearable():
    partial = schemas.ScheduleUpdate(subject="Updated")
    assert partial.model_dump(exclude_unset=True) == {"subject": "Updated"}

    clearable = schemas.ScheduleUpdate.model_validate(
        {"teacher": None, "room": None, "lesson_type": None}
    )
    assert clearable.model_dump(exclude_unset=True) == {
        "teacher": None,
        "room": None,
        "lesson_type": None,
    }


def test_schedule_update_json_schema_preserves_nullable_optional_storage_fields():
    schema = schemas.ScheduleUpdate.model_json_schema()
    properties = schema["properties"]
    required_fields = (
        "group_id",
        "subject",
        "weekday",
        "start_time",
        "end_time",
        "parity",
    )

    assert not set(required_fields).intersection(schema.get("required", []))
    for field in required_fields:
        field_schema = properties[field]
        assert any(
            branch.get("type") == "null" for branch in field_schema.get("anyOf", [])
        )

    for field in ("teacher", "room", "lesson_type"):
        assert any(
            branch.get("type") == "null"
            for branch in properties[field].get("anyOf", [])
        )


@pytest.mark.asyncio
async def test_delete_schedule_success_and_not_found(monkeypatch):
    monkeypatch.setattr(schedule, "resolve_locale", lambda **kwargs: "en")
    monkeypatch.setattr(schedule, "require_teacher_or_admin", lambda *args: None)
    monkeypatch.setattr(
        schedule,
        "ensure_exists",
        lambda *args, **kwargs: (_ for _ in ()).throw(HTTPException(status_code=404)),
    )
    bus = SimpleNamespace(execute=AsyncMock(return_value=True))
    assert await _endpoint("delete_schedule")(
        uuid.uuid4(), _Request(), bus, _user()
    ) == {"ok": True}

    missing = SimpleNamespace(execute=AsyncMock(return_value=False))
    with pytest.raises(HTTPException) as exc_info:
        await _endpoint("delete_schedule")(uuid.uuid4(), _Request(), missing, _user())
    assert exc_info.value.status_code == 404
