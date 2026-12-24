"""An administrator creating an account: refusals and how conflicts are named."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from sqlalchemy.exc import IntegrityError

from app.core.exceptions.domain import BusinessRuleViolation, EntityAlreadyExists
from app.models.enums import UserRole
from app.schemas.users import UserCreate
from app.services.user import admin_creation
from tests.helpers.synthetic_credentials import make_test_password

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _offline(monkeypatch) -> None:
    async def tenant(_session) -> None:
        return None

    async def hashed(_password: str) -> str:
        return "hash-of-the-password"

    monkeypatch.setattr(admin_creation, "require_mvp_tenant", tenant)
    monkeypatch.setattr(admin_creation, "get_password_hash", hashed)
    monkeypatch.setattr(
        admin_creation,
        "settings",
        SimpleNamespace(password_hibp_check_enabled=False),
    )


async def _create(failure: Exception | None = None, **fields) -> tuple[MagicMock, ...]:
    uow = MagicMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.users.create_with_invite = AsyncMock(side_effect=failure)
    audit = MagicMock()
    data = UserCreate.model_validate(
        {
            "email": " New.Person@Example.com ",
            "password": make_test_password(),
            **fields,
        }
    )
    admin = SimpleNamespace(id=uuid4(), role=UserRole.ADMIN)
    await admin_creation.create_admin_user(uow, audit, data, MagicMock(), admin)
    return uow, audit


def _integrity_error(cause: Exception | None) -> IntegrityError:
    return IntegrityError("INSERT INTO users (email) VALUES (?)", {}, cause)


@pytest.mark.parametrize(
    "cause",
    [
        'duplicate key value violates unique constraint "users_email_key"',
        'duplicate key value violates unique constraint "ux_users_lower_email"',
        "UNIQUE constraint failed: users.EMAIL",
        None,
    ],
    ids=["unique", "lower-unique", "sqlite", "no driver error"],
)
async def test_a_taken_address_is_reported_as_an_existing_account(cause) -> None:
    failure = _integrity_error(None if cause is None else Exception(cause))

    with pytest.raises(EntityAlreadyExists):
        await _create(failure)


async def test_another_broken_constraint_is_not_an_address_conflict() -> None:
    failure = _integrity_error(Exception("FOREIGN KEY constraint failed"))

    with pytest.raises(BusinessRuleViolation) as refused:
        await _create(failure)

    assert refused.value.message == "errors.users.create_failed"


async def test_a_teacher_needs_an_invite_code() -> None:
    with pytest.raises(BusinessRuleViolation) as refused:
        await _create(role="teacher")

    assert refused.value.message == "errors.users.invite_code_required"
