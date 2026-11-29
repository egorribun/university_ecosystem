"""Read-after-write freshness for the event creator's delete permission."""

from __future__ import annotations

import sys
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from authzed.api import v1
from fastapi import HTTPException, Request

from app.api import events
from app.auth import rbac, relationships
from app.auth.rbac import PermissionChecker, SpiceDBUnavailableError
from app.models.enums import UserRole


class _Breaker:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


@pytest.fixture(autouse=True)
def _clear_grace_cache(monkeypatch):
    rbac._permission_cache.clear()
    monkeypatch.setattr(rbac, "_spicedb_breaker", _Breaker())
    yield
    rbac._permission_cache.clear()


def _request(service):
    request = Request(
        {
            "type": "http",
            "method": "DELETE",
            "path": "/api/v1/events/example",
            "headers": [],
            "query_string": b"",
        }
    )
    request.state.dishka_container = SimpleNamespace(
        get=AsyncMock(return_value=service)
    )
    return request


@pytest.mark.asyncio
async def test_confirmed_creator_write_is_visible_to_the_delete_check(monkeypatch):
    event_id, user_id = uuid4(), uuid4()
    committed = set()
    observed = []

    async def write(request):
        (update,) = request.updates
        assert update.operation == v1.RelationshipUpdate.OPERATION_TOUCH
        relation = update.relationship
        assert relation.resource.object_type == "event"
        assert relation.relation == "creator"
        assert relation.subject.object.object_type == "user"
        committed.add((relation.resource.object_id, relation.subject.object.object_id))

    async def check(request):
        observed.append(request)
        assert request.resource.object_type == "event"
        assert request.permission == "delete"
        assert request.subject.object.object_type == "user"
        # Model a committed grant whose default snapshot is behind that write.
        fresh = request.HasField("consistency") and request.consistency.fully_consistent
        has_grant = (
            request.resource.object_id,
            request.subject.object.object_id,
        ) in committed
        membership = (
            v1.CheckPermissionResponse.PERMISSIONSHIP_HAS_PERMISSION
            if fresh and has_grant
            else v1.CheckPermissionResponse.PERMISSIONSHIP_NO_PERMISSION
        )
        return v1.CheckPermissionResponse(permissionship=membership)

    stub = SimpleNamespace(
        WriteRelationships=AsyncMock(side_effect=write),
        CheckPermission=AsyncMock(side_effect=check),
    )
    monkeypatch.setattr(relationships, "PermissionsServiceStub", lambda _channel: stub)
    monkeypatch.setattr(v1, "PermissionsServiceStub", lambda _channel: stub)
    await relationships.EventRelationshipWriter(MagicMock()).touch_creator(
        event_id, user_id
    )
    assert committed == {(str(event_id), str(user_id))}

    service = SimpleNamespace(
        get_event_by_id=AsyncMock(return_value=SimpleNamespace(id=event_id)),
        delete_event=AsyncMock(return_value=True),
    )
    monkeypatch.setattr(events, "_increment_events_list_version", AsyncMock())
    result = await events.delete_event(
        event_id=event_id,
        request=_request(service),
        user=SimpleNamespace(id=user_id, role=UserRole.TEACHER),
        checker=PermissionChecker(MagicMock()),
    )
    assert result == {"ok": True}
    service.delete_event.assert_awaited_once_with(event_id)
    (request,) = observed
    assert request.resource.object_id == str(event_id)
    assert request.subject.object.object_id == str(user_id)
    assert request.consistency.fully_consistent is True


@pytest.mark.asyncio
async def test_delete_denial_never_calls_the_event_mutation(monkeypatch):
    event_id, user_id = uuid4(), uuid4()
    deny = v1.CheckPermissionResponse(
        permissionship=v1.CheckPermissionResponse.PERMISSIONSHIP_NO_PERMISSION
    )
    stub = SimpleNamespace(CheckPermission=AsyncMock(return_value=deny))
    monkeypatch.setattr(v1, "PermissionsServiceStub", lambda _channel: stub)
    service = SimpleNamespace(
        get_event_by_id=AsyncMock(return_value=SimpleNamespace(id=event_id)),
        delete_event=AsyncMock(),
    )
    monkeypatch.setattr(events, "_increment_events_list_version", AsyncMock())
    with pytest.raises(HTTPException) as error:
        await events.delete_event(
            event_id=event_id,
            request=_request(service),
            user=SimpleNamespace(id=user_id, role=UserRole.TEACHER),
            checker=PermissionChecker(MagicMock()),
        )
    assert error.value.status_code == 403
    service.delete_event.assert_not_awaited()
    (request,) = stub.CheckPermission.await_args.args
    assert request.consistency.fully_consistent is True
    assert request.resource.object_id == str(event_id)
    assert request.subject.object.object_id == str(user_id)


@pytest.mark.asyncio
async def test_other_permission_checks_keep_default_consistency(monkeypatch):
    deny = v1.CheckPermissionResponse(
        permissionship=v1.CheckPermissionResponse.PERMISSIONSHIP_NO_PERMISSION
    )
    stub = SimpleNamespace(CheckPermission=AsyncMock(return_value=deny))
    monkeypatch.setattr(v1, "PermissionsServiceStub", lambda _channel: stub)
    assert (
        await PermissionChecker(MagicMock()).check_permission("event", "e", "edit", "u")
        is False
    )
    (request,) = stub.CheckPermission.await_args.args
    assert not request.HasField("consistency")


@pytest.mark.asyncio
async def test_fresh_check_preserves_existing_outage_cache_and_uncached_error(
    monkeypatch,
):
    stub = SimpleNamespace(CheckPermission=AsyncMock(side_effect=OSError("offline")))
    monkeypatch.setattr(v1, "PermissionsServiceStub", lambda _channel: stub)
    checker = PermissionChecker(MagicMock())
    rbac._permission_cache[("u", "event", "yes", "delete", "", "")] = (
        True,
        time.monotonic(),
    )
    rbac._permission_cache[("u", "event", "no", "delete", "", "")] = (
        False,
        time.monotonic(),
    )
    assert (
        await checker.check_permission(
            "event", "yes", "delete", "u", fully_consistent=True
        )
        is True
    )
    assert (
        await checker.check_permission(
            "event", "no", "delete", "u", fully_consistent=True
        )
        is False
    )
    with pytest.raises(SpiceDBUnavailableError):
        await checker.check_permission(
            "event", "missing", "delete", "u", fully_consistent=True
        )
    assert all(
        call.args[0].consistency.fully_consistent
        for call in stub.CheckPermission.await_args_list
    )


@pytest.mark.asyncio
async def test_global_mock_checker_accepts_the_scoped_keyword(monkeypatch):
    from tests import conftest

    fake_app = SimpleNamespace(dependency_overrides={})
    monkeypatch.setitem(sys.modules, "app.main", SimpleNamespace(app=fake_app))
    fixture = conftest.mock_spicedb_permissions.__wrapped__()
    checker = next(fixture)
    try:
        assert (
            await checker.check_permission(
                "event", "e", "delete", "u", fully_consistent=True
            )
            is True
        )
        assert await checker.check_permission("event", "e", "view", "u") is True
        with pytest.raises(TypeError):
            await checker.check_permission("event", "e", "delete", "u", extra=True)
    finally:
        fixture.close()
