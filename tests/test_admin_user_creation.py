"""An administrator creating an account: who may, with which invite, and what is stored."""

from __future__ import annotations

import json
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.exc import IntegrityError

from app import models
from app.core.exceptions.domain import (
    BusinessRuleViolation,
    EntityAlreadyExists,
    PermissionDenied,
)
from app.core.exceptions.handlers import domain_exception_handler
from app.models.enums import UserRole
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services.audit_service import SecurityEvent
from app.services.user import admin_creation
from app.services.user.admin_creation import create_admin_user

pytestmark = pytest.mark.asyncio

_ADMIN = SimpleNamespace(id=uuid.uuid4(), role=UserRole.ADMIN)
_DIGEST = uuid.uuid4().hex


@pytest.fixture(autouse=True)
def _quick_password_checks(monkeypatch):
    monkeypatch.setattr(admin_creation.settings, "password_hibp_check_enabled", False)
    monkeypatch.setattr(
        admin_creation, "get_password_hash", AsyncMock(return_value=_DIGEST)
    )


def _new_account(**fields):
    fields.setdefault("email", "  New.Person@Example.COM ")
    return schemas.UserCreate(password=uuid.uuid4().hex, **fields)


def _invite(**fields):
    fields = {"role": "teacher", "is_active": True, "is_used": False, **fields}
    return models.InviteCode(code="WELCOME1", **fields)


@pytest.mark.parametrize(
    "caller",
    [
        SimpleNamespace(id=uuid.uuid4()),
        SimpleNamespace(id=uuid.uuid4(), role=UserRole.TEACHER),
    ],
    ids=["no-role", "teacher"],
)
async def test_only_an_administrator_may_create_accounts(caller):
    with pytest.raises(PermissionDenied):
        await create_admin_user(
            MagicMock(), MagicMock(), _new_account(), MagicMock(), caller
        )


async def test_the_account_is_stored_ready_to_sign_in_and_audited(db_session):
    audit, request = MagicMock(), MagicMock()

    created = await create_admin_user(
        uow_from_session(db_session), audit, _new_account(), request, _ADMIN
    )

    stored = await db_session.get(models.User, created.id, populate_existing=True)
    assert stored.email == "new.person@example.com"
    assert stored.hashed_password == _DIGEST
    assert stored.role == UserRole.STUDENT
    assert stored.mfa_required is False
    assert stored.mfa_default_method is None
    audit.log.assert_called_once_with(
        SecurityEvent.ADMIN_USER_CREATE,
        request,
        user_id=created.id,
        reason="admin_created",
    )


@pytest.mark.parametrize(
    "invite",
    [
        None,
        {"is_active": False},
        {"is_used": True},
        {"role": "student"},
    ],
    ids=["unknown", "inactive", "used", "other-role"],
)
async def test_an_unusable_invite_is_refused(db_session, invite):
    if invite is not None:
        db_session.add(_invite(**invite))
        await db_session.commit()

    with pytest.raises(BusinessRuleViolation) as refused:
        await create_admin_user(
            uow_from_session(db_session),
            MagicMock(),
            _new_account(role=UserRole.TEACHER, invite_code="WELCOME1"),
            MagicMock(),
            _ADMIN,
        )

    assert refused.value.message == "errors.users.invalid_invite_code"


async def test_a_teacher_account_needs_an_invite(db_session):
    with pytest.raises(BusinessRuleViolation) as refused:
        await create_admin_user(
            uow_from_session(db_session),
            MagicMock(),
            _new_account(role=UserRole.TEACHER),
            MagicMock(),
            _ADMIN,
        )

    assert refused.value.message == "errors.users.invite_code_required"


def _refusing_store(error):
    uow = MagicMock()
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.users.create_with_invite = AsyncMock(side_effect=error)
    return uow


@pytest.mark.parametrize(
    "error",
    [
        IntegrityError("INSERT", None, Exception("UNIQUE failed: users.EMAIL")),
        IntegrityError("INSERT", None, Exception('violates "ux_users_lower_email"')),
        IntegrityError("INSERT INTO users (Email)", None, None),
    ],
    ids=["column", "index", "no-driver-error"],
)
async def test_a_taken_address_is_reported_as_an_existing_account(monkeypatch, error):
    monkeypatch.setattr(
        admin_creation, "require_mvp_tenant", AsyncMock(return_value=None)
    )
    uow, audit = _refusing_store(error), MagicMock()

    with pytest.raises(EntityAlreadyExists) as refused:
        await create_admin_user(uow, audit, _new_account(), MagicMock(), _ADMIN)

    assert refused.value.details == {
        "entity": "User",
        "identifier": "new.person@example.com",
    }
    uow.rollback.assert_awaited_once()
    audit.log.assert_not_called()


async def test_another_stored_data_conflict_is_a_refused_creation(monkeypatch):
    monkeypatch.setattr(
        admin_creation, "require_mvp_tenant", AsyncMock(return_value=None)
    )
    uow = _refusing_store(
        IntegrityError("INSERT", None, Exception("violates fk_users_group_id"))
    )

    with pytest.raises(BusinessRuleViolation) as refused:
        await create_admin_user(uow, MagicMock(), _new_account(), MagicMock(), _ADMIN)

    assert refused.value.message == "errors.users.create_failed"
    uow.rollback.assert_awaited_once()


@pytest.mark.parametrize(
    "invite_code", [None, "ADMIN-INVITE"], ids=["without-invite", "with-invite"]
)
async def test_creating_an_administrator_is_refused_before_side_effects(
    monkeypatch, invite_code
):
    hash_mock = AsyncMock(return_value=_DIGEST)
    monkeypatch.setattr(admin_creation, "get_password_hash", hash_mock)
    uow = MagicMock()
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.users.get_invite_code = AsyncMock()
    uow.users.create_with_invite = AsyncMock()
    audit = MagicMock()
    payload = _new_account(role=UserRole.ADMIN, invite_code=invite_code)

    with pytest.raises(BusinessRuleViolation) as refused:
        await create_admin_user(uow, audit, payload, MagicMock(), _ADMIN)

    assert refused.value.message == "errors.users.admin_role_change_forbidden"
    uow.commit.assert_not_awaited()
    hash_mock.assert_not_awaited()
    uow.users.get_invite_code.assert_not_awaited()
    uow.users.create_with_invite.assert_not_awaited()
    audit.log.assert_not_called()


@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        (
            "en",
            "Only the platform operator can grant or remove the administrator role",
        ),
        (
            "ru",
            "Роль администратора назначает и снимает только оператор платформы",
        ),
    ],
    ids=["en", "ru"],
)
async def test_creating_an_administrator_maps_to_localized_bad_request(
    monkeypatch, locale, expected_detail
):
    hash_mock = AsyncMock(return_value=_DIGEST)
    monkeypatch.setattr(admin_creation, "get_password_hash", hash_mock)
    uow = MagicMock()
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    uow.users.create_with_invite = AsyncMock()
    request = SimpleNamespace(
        query_params={},
        headers={"Accept-Language": locale},
        url=SimpleNamespace(path="/api/v1/users"),
        state=SimpleNamespace(),
    )

    with pytest.raises(BusinessRuleViolation) as refused:
        await create_admin_user(
            uow,
            MagicMock(),
            _new_account(role=UserRole.ADMIN),
            request,
            _ADMIN,
        )

    response = await domain_exception_handler(request, refused.value)
    assert response.status_code == 400
    assert json.loads(bytes(response.body))["detail"] == expected_detail
