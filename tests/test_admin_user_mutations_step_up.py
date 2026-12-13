"""Admin account mutations need the same fresh-MFA step-up as self-service ones."""

from __future__ import annotations

import uuid
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException, status
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute, iter_route_contexts
from httpx import AsyncClient

import app.models as models
from app.api.deps import (
    get_current_admin_user_from_dishka,
    require_fresh_mfa,
)
from app.main import app
from tests.conftest import install_dishka_override
from tests.helpers.synthetic_credentials import make_test_password

_USER_ID = uuid.UUID("0198a000-0000-7000-8000-0000000000aa")
_MUTATIONS = [
    ("POST", "/api/v1/users"),
    ("PATCH", "/api/v1/users/{user_id}"),
    ("DELETE", "/api/v1/users/{user_id}"),
]


def _direct_calls(dependant: Dependant) -> list[Any]:
    return [child.call for child in dependant.dependencies]


def _route(method: str, path: str) -> APIRoute:
    for context in iter_route_contexts(app.router.routes):
        if (
            isinstance(context.route, APIRoute)
            and context.path == path
            and method in context.methods
        ):
            return context.route
    raise AssertionError(f"{method} {path} is not routed")


@pytest.mark.parametrize(("method", "path"), _MUTATIONS)
def test_admin_mutations_require_a_fresh_mfa_step_up(method: str, path: str) -> None:
    calls = _direct_calls(_route(method, path).dependant)

    assert require_fresh_mfa in calls
    # Authorization first: a non-admin must see 403, not a step-up prompt.
    assert calls.index(get_current_admin_user_from_dishka) < calls.index(
        require_fresh_mfa
    )


def _stale_step_up() -> None:
    raise HTTPException(
        status.HTTP_428_PRECONDITION_REQUIRED,
        detail={"error": "mfa_step_up_required", "message": "Step-up required"},
    )


def _admin() -> MagicMock:
    admin = MagicMock(spec=models.User)
    admin.id = uuid.uuid4()
    admin.role = "admin"
    return admin


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        (
            "POST",
            "/users",
            {"email": "new@example.com", "password": make_test_password()},
        ),
        ("PATCH", f"/users/{_USER_ID}", {"full_name": "Renamed"}),
        ("DELETE", f"/users/{_USER_ID}", None),
    ],
)
async def test_stale_step_up_blocks_the_admin_mutation(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    method: str,
    path: str,
    body: dict[str, Any] | None,
) -> None:
    service = AsyncMock()
    install_dishka_override(
        app, UserProfileService=service, UserComplianceService=service
    )
    monkeypatch.setitem(
        app.dependency_overrides, get_current_admin_user_from_dishka, _admin
    )
    monkeypatch.setitem(app.dependency_overrides, require_fresh_mfa, _stale_step_up)

    response = await async_client.request(method, path, json=body)

    assert response.status_code == status.HTTP_428_PRECONDITION_REQUIRED, response.text
    assert response.json()["code"] == "mfa_step_up_required"
    service.admin_update_user.assert_not_awaited()
    service.admin_delete_user.assert_not_awaited()


@pytest.mark.asyncio
async def test_non_admin_is_refused_before_the_step_up_is_evaluated(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    def forbidden() -> None:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Forbidden")

    monkeypatch.setitem(
        app.dependency_overrides, get_current_admin_user_from_dishka, forbidden
    )
    monkeypatch.setitem(app.dependency_overrides, require_fresh_mfa, _stale_step_up)

    response = await async_client.delete(f"/users/{_USER_ID}")

    assert response.status_code == status.HTTP_403_FORBIDDEN


@pytest.mark.asyncio
async def test_a_fresh_step_up_lets_the_admin_delete_through(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = AsyncMock()
    service.admin_delete_user.return_value = {"deleted": True}
    install_dishka_override(app, UserComplianceService=service)
    monkeypatch.setitem(
        app.dependency_overrides, get_current_admin_user_from_dishka, _admin
    )
    monkeypatch.setitem(app.dependency_overrides, require_fresh_mfa, lambda: None)

    response = await async_client.delete(f"/users/{_USER_ID}")

    assert response.status_code == 200, response.text
    service.admin_delete_user.assert_awaited_once()
