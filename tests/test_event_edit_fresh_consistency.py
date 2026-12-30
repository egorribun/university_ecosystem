"""Read-after-write freshness for the event creator's edit permission.

The creator relation is written after the event commit, and SpiceDB's default
snapshot can be seconds behind that write. Every event mutation check must
therefore ask for a fully consistent answer, like ``delete_event`` already does.
"""

from __future__ import annotations

import ast
import inspect
import re
from collections import deque
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from authzed.api import v1
from fastapi import HTTPException

from app.api import events
from app.auth import rbac, relationships
from app.auth.rbac import PermissionChecker
from app.models.enums import UserRole
from app.schemas import schemas
from tests.conftest import call_injected
from tests.helpers.images import png_upload, valid_png_bytes

_HAS = v1.CheckPermissionResponse.PERMISSIONSHIP_HAS_PERMISSION
_NO = v1.CheckPermissionResponse.PERMISSIONSHIP_NO_PERMISSION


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


class _LaggingSpiceDB:
    """A SpiceDB fake whose default snapshot never includes confirmed writes."""

    def __init__(self) -> None:
        self.committed: set[tuple[str, str]] = set()
        self.checks: list[v1.CheckPermissionRequest] = []
        self.WriteRelationships = AsyncMock(side_effect=self._write)
        self.CheckPermission = AsyncMock(side_effect=self._check)

    async def _write(self, request: v1.WriteRelationshipsRequest) -> None:
        (update,) = request.updates
        assert update.operation == v1.RelationshipUpdate.OPERATION_TOUCH
        relation = update.relationship
        assert relation.resource.object_type == "event"
        assert relation.relation == "creator"
        assert relation.subject.object.object_type == "user"
        self.committed.add(
            (relation.resource.object_id, relation.subject.object.object_id)
        )

    async def _check(
        self, request: v1.CheckPermissionRequest
    ) -> v1.CheckPermissionResponse:
        self.checks.append(request)
        fresh = request.HasField("consistency") and request.consistency.fully_consistent
        has_grant = (
            request.resource.object_id,
            request.subject.object.object_id,
        ) in self.committed
        return v1.CheckPermissionResponse(
            permissionship=_HAS if fresh and has_grant else _NO
        )


class _Route:
    """One event mutation route with collaborators that record its side effects."""

    def __init__(self, event_id: UUID) -> None:
        self.event = SimpleNamespace(id=event_id, image_url=None)
        self.mutation = AsyncMock()

    async def update_event(self, user: object, checker: PermissionChecker) -> object:
        db = AsyncMock()
        db.get.return_value = self.event
        files = MagicMock()
        files.scalars.return_value.all.return_value = []
        count = MagicMock()
        count.scalar.return_value = 0
        db.execute.side_effect = [files, count]
        service = MagicMock()
        service.update_event = self.mutation
        self.mutation.return_value = self.event
        service.serialize_event.return_value = {"id": self.event.id}
        with patch.object(events, "_increment_events_list_version", AsyncMock()):
            return await call_injected(
                events.update_event,
                event_id=self.event.id,
                data=schemas.EventUpdate(title="Updated"),
                request=None,
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db, "EventService": service},
            )

    async def upload_event_file(
        self, user: object, checker: PermissionChecker
    ) -> object:
        db = AsyncMock()
        db.add = MagicMock()
        db.get.return_value = self.event
        self.mutation.return_value = "/file.txt"
        with (
            patch.object(events, "scan_for_malware", AsyncMock()),
            patch.object(events, "save_attachment", self.mutation),
        ):
            stored = await call_injected(
                events.upload_event_file,
                self.event.id,
                SimpleNamespace(size=10),
                request=None,
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )
        return stored.file_url

    async def upload_event_image(
        self, user: object, checker: PermissionChecker
    ) -> object:
        db = AsyncMock()
        db.get.return_value = self.event
        self.mutation.return_value = "/static/tmp/event-image.png"
        with (
            patch.object(events, "scan_for_malware", AsyncMock()),
            patch.object(events, "save_upload", self.mutation),
        ):
            return await call_injected(
                events.upload_event_image,
                png_upload(valid_png_bytes()),
                request=SimpleNamespace(
                    is_disconnected=AsyncMock(return_value=False),
                    headers={},
                    query_params={},
                ),
                user=user,
                event_id=self.event.id,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )

    async def delete_event_file(
        self, user: object, checker: PermissionChecker
    ) -> object:
        db = AsyncMock()
        db.get.side_effect = [
            SimpleNamespace(event_id=self.event.id, file_url="/file.txt"),
            self.event,
        ]
        backend = SimpleNamespace(
            delete_file=self.mutation,
            exists=AsyncMock(return_value=False),
        )
        with patch.object(events, "_get_storage_backend", return_value=backend):
            return await call_injected(
                events.delete_event_file,
                file_id=uuid4(),
                request=None,
                user=user,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )


_EDIT_ROUTES = (
    "delete_event_file",
    "update_event",
    "upload_event_file",
    "upload_event_image",
)


def _expected_result(name: str, event_id: UUID) -> object:
    return {
        "delete_event_file": {"ok": True},
        "update_event": {"id": event_id},
        "upload_event_file": "/file.txt",
        "upload_event_image": {"url": "/static/tmp/event-image.png"},
    }[name]


@pytest.mark.asyncio
@pytest.mark.parametrize("name", _EDIT_ROUTES)
async def test_confirmed_creator_write_is_visible_to_every_edit_check(
    monkeypatch, name: str
):
    event_id, user_id = uuid4(), uuid4()
    spicedb = _LaggingSpiceDB()
    monkeypatch.setattr(
        relationships, "PermissionsServiceStub", lambda _channel: spicedb
    )
    monkeypatch.setattr(v1, "PermissionsServiceStub", lambda _channel: spicedb)
    monkeypatch.setattr(events, "resolve_locale", lambda **_kwargs: "en")
    await relationships.EventRelationshipWriter(MagicMock()).touch_creator(
        event_id, user_id
    )
    assert spicedb.committed == {(str(event_id), str(user_id))}

    route = _Route(event_id)
    result = await getattr(route, name)(
        SimpleNamespace(id=user_id, role=UserRole.TEACHER),
        PermissionChecker(MagicMock()),
    )

    assert result == _expected_result(name, event_id)
    route.mutation.assert_awaited_once()
    (request,) = spicedb.checks
    assert request.resource.object_type == "event"
    assert request.resource.object_id == str(event_id)
    assert request.permission == "edit"
    assert request.subject.object.object_id == str(user_id)
    assert request.consistency.fully_consistent is True


@pytest.mark.asyncio
@pytest.mark.parametrize("name", _EDIT_ROUTES)
async def test_edit_denial_never_runs_the_event_mutation(monkeypatch, name: str):
    event_id, user_id = uuid4(), uuid4()
    stub = SimpleNamespace(
        CheckPermission=AsyncMock(
            return_value=v1.CheckPermissionResponse(permissionship=_NO)
        )
    )
    monkeypatch.setattr(v1, "PermissionsServiceStub", lambda _channel: stub)
    monkeypatch.setattr(events, "resolve_locale", lambda **_kwargs: "en")

    route = _Route(event_id)
    with pytest.raises(HTTPException) as error:
        await getattr(route, name)(
            SimpleNamespace(id=user_id, role=UserRole.TEACHER),
            PermissionChecker(MagicMock()),
        )

    assert error.value.status_code == 403
    route.mutation.assert_not_awaited()
    (request,) = stub.CheckPermission.await_args.args
    assert request.permission == "edit"
    assert request.consistency.fully_consistent is True
    assert request.resource.object_id == str(event_id)
    assert request.subject.object.object_id == str(user_id)


_GENERATED_SIBLING = re.compile(r"__mutmut_(?:\d+|orig)$")


def _live_async_functions(source: str) -> list[ast.AsyncFunctionDef]:
    """Return the async functions of a module that are product code.

    mutmut keeps each mutated function in place with its original body and adds
    an identical ``__mutmut_orig`` copy plus one sibling per mutant. The siblings
    carry deliberately broken keywords, so a module that mutmut rewrote is read
    without them. A module that mutmut did not rewrite is read in full, whatever
    its functions are called.
    """
    tree = ast.parse(source)
    instrumented = any(
        isinstance(statement, ast.ImportFrom)
        and statement.module == "mutmut.mutation.trampoline"
        for statement in tree.body
    )
    functions: list[ast.AsyncFunctionDef] = []
    pending: deque[ast.AST] = deque([tree])
    while pending:
        node = pending.popleft()
        if (
            instrumented
            and isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)
            and _GENERATED_SIBLING.search(node.name)
        ):
            continue  # also leaves out the nested functions of a sibling
        if isinstance(node, ast.AsyncFunctionDef):
            functions.append(node)
        pending.extend(ast.iter_child_nodes(node))
    return functions


def _permission_checks(module: object) -> list[tuple[str, str, ast.Call]]:
    checks = []
    for function in _live_async_functions(inspect.getsource(module)):
        for node in ast.walk(function):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "check_permission"
            ):
                keywords = {keyword.arg: keyword.value for keyword in node.keywords}
                permission = keywords["permission"]
                label = (
                    permission.value
                    if isinstance(permission, ast.Constant)
                    else ast.unparse(permission)
                )
                checks.append((function.name, label, node))
    return checks


def _helper_permission_calls(module: object) -> list[tuple[str, str]]:
    calls = []
    for function in _live_async_functions(inspect.getsource(module)):
        for node in ast.walk(function):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "_require_event_permission"
            ):
                keywords = {keyword.arg: keyword.value for keyword in node.keywords}
                permission = keywords["permission"]
                label = (
                    permission.value
                    if isinstance(permission, ast.Constant)
                    else ast.unparse(permission)
                )
                calls.append((function.name, label))
    return calls


_INSTRUMENTED_MODULE = (
    "from mutmut.mutation.trampoline import wrap_in_trampoline as _mutmut_mutated\n"
    "\n"
    "@_mutmut_mutated(mutants_x_edit__mutmut)\n"
    "async def edit():\n"
    "    async def wrapper():\n"
    "        pass\n"
    '    await checker.check_permission(permission="edit")\n'
    "\n"
    "async def x_edit__mutmut_orig():\n"
    "    async def wrapper():\n"
    "        pass\n"
    '    await checker.check_permission(permission="edit")\n'
    "\n"
    "async def x_edit__mutmut_1():\n"
    "    async def wrapper():\n"
    "        pass\n"
    '    await checker.check_permission(permission="XXeditXX")\n'
    "\n"
    "class Route:\n"
    "    async def update(self):\n"
    "        pass\n"
    "    async def xǁRouteǁupdate__mutmut_1(self):\n"
    "        pass\n"
)


def test_generated_siblings_are_left_out_of_an_instrumented_module():
    names = [function.name for function in _live_async_functions(_INSTRUMENTED_MODULE)]

    assert sorted(names) == ["edit", "update", "wrapper"]


def test_look_alike_names_are_kept_in_a_plain_module():
    plain = _INSTRUMENTED_MODULE.replace(
        "from mutmut.mutation.trampoline import wrap_in_trampoline as _mutmut_mutated\n",
        "",
    ).replace("@_mutmut_mutated(mutants_x_edit__mutmut)\n", "")
    names = [function.name for function in _live_async_functions(plain)]

    assert sorted(names) == [
        "edit",
        "update",
        "wrapper",
        "wrapper",
        "wrapper",
        "x_edit__mutmut_1",
        "x_edit__mutmut_orig",
        "xǁRouteǁupdate__mutmut_1",
    ]


def test_every_event_mutation_check_is_fully_consistent_and_reads_are_not():
    checks = _permission_checks(events)
    by_helper = {(route, permission) for route, permission, _ in checks}
    assert len(by_helper) == len(checks)
    assert by_helper == {
        ("_require_event_permission", "permission"),
        (
            "_require_event_file_view",
            "'view' if attending else 'view_without_attendee'",
        ),
    }
    for route, _permission, call in checks:
        keywords = {keyword.arg: keyword.value for keyword in call.keywords}
        fresh = keywords.get("fully_consistent")
        if route == "_require_event_permission":
            assert isinstance(fresh, ast.Constant) and fresh.value is True, route
        else:
            # Read checks keep the default snapshot; a stale read is not a mutation.
            assert fresh is None, route

    delegated = _helper_permission_calls(events)
    by_route = set(delegated)
    assert len(by_route) == len(delegated)
    assert by_route == {
        ("upload_event_file", "edit"),
        ("upload_event_image", "edit"),
        ("update_event", "edit"),
        ("delete_event", "delete"),
        ("delete_event_file", "edit"),
    }
