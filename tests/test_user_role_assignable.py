"""Roles that cannot be stored on an account are refused before any database work."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException, status

from app.api import users as api
from app.core.exceptions.domain import (
    BusinessRuleViolation,
    EntityAlreadyExists,
)
from app.core.localization import translate
from app.models.enums import UNASSIGNABLE_ROLES, UserRole
from app.schemas.users import UserAdminUpdate, UserCreate
from app.services.user.admin_creation import create_admin_user
from app.services.user.profile_service import UserProfileService
from tests.conftest import call_injected
from tests.helpers.synthetic_credentials import make_test_password


def _admin() -> SimpleNamespace:
    return SimpleNamespace(id=uuid4(), role=UserRole.ADMIN)


def _service() -> tuple[UserProfileService, MagicMock]:
    repo = MagicMock()
    repo.get_orm_for_update_with_relations = AsyncMock()
    uow = MagicMock()
    uow.users = repo
    return UserProfileService(uow, MagicMock(), AsyncMock()), repo


def test_unassignable_roles_are_exactly_anonymous_and_superuser() -> None:
    assert UNASSIGNABLE_ROLES == {UserRole.ANONYMOUS, UserRole.SUPERUSER}


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["anonymous", "superuser"])
@pytest.mark.parametrize("via_endpoint", [False, True])
async def test_admin_update_refuses_an_unassignable_role(
    role: str, via_endpoint: bool
) -> None:
    service, repo = _service()
    target = uuid4()
    update = UserAdminUpdate.model_validate({"role": role})
    request = MagicMock()

    with pytest.raises(HTTPException) as caught:
        if via_endpoint:
            await call_injected(
                api.update_user_admin,
                target,
                update,
                request,
                user=_admin(),
                provides={"UserProfileService": service},
            )
        else:
            await service.admin_update_user(target, update, request, _admin())

    assert caught.value.status_code == status.HTTP_400_BAD_REQUEST
    assert translate("errors.users.role_not_assignable", locale="en") in str(
        caught.value.detail
    )
    repo.get_orm_for_update_with_relations.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["anonymous", "superuser"])
async def test_admin_creation_refuses_an_unassignable_role(role: str) -> None:
    uow = MagicMock()
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    payload = UserCreate.model_validate(
        {"email": "new@example.com", "password": make_test_password(), "role": role}
    )

    with pytest.raises(BusinessRuleViolation) as caught:
        await create_admin_user(uow, MagicMock(), payload, MagicMock(), _admin())

    assert caught.value.message == "errors.users.role_not_assignable"
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cause", "duplicate"),
    [("users.email is not unique", True), ("tenant is missing", False)],
)
async def test_admin_creation_reports_why_the_account_was_not_stored(
    monkeypatch, cause: str, duplicate: bool
) -> None:
    from sqlalchemy.exc import IntegrityError

    from app.services.user import admin_creation

    monkeypatch.setattr(
        admin_creation, "require_mvp_tenant", AsyncMock(return_value=None)
    )
    monkeypatch.setattr(
        admin_creation, "get_password_hash", AsyncMock(return_value="stored-hash")
    )
    monkeypatch.setattr(admin_creation.settings, "password_hibp_check_enabled", False)
    uow = MagicMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.users.create_with_invite = AsyncMock(
        side_effect=IntegrityError("INSERT", {}, Exception(cause))
    )
    payload = UserCreate.model_validate(
        {"email": "New@Example.com", "password": make_test_password()}
    )
    expected = EntityAlreadyExists if duplicate else BusinessRuleViolation

    with pytest.raises(expected) as caught:
        await create_admin_user(uow, MagicMock(), payload, MagicMock(), _admin())

    if duplicate:
        assert caught.value.details == {
            "entity": "User",
            "identifier": "new@example.com",
        }
    else:
        assert caught.value.message == "errors.users.create_failed"
