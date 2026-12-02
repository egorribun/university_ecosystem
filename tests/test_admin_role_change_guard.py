"""Admin role changes are operator-managed and rejected by the user admin API."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException, Request, status
from sqlalchemy import select

from app.core.localization import translate
from app.models import User, UserProfile
from app.models.enums import UserRole
from app.repositories.unit_of_work import uow_from_session
from app.schemas.schemas import UserAdminUpdate
from app.services.user.profile_service import UserProfileService


def _request(locale: str) -> Request:
    return Request(
        {
            "type": "http",
            "headers": [(b"accept-language", locale.encode())],
            "query_string": b"",
            "path": "/users/target",
            "method": "PATCH",
        }
    )


def _service(db_session) -> UserProfileService:
    return UserProfileService(uow_from_session(db_session), MagicMock(), AsyncMock())


def _acting_admin() -> SimpleNamespace:
    return SimpleNamespace(id=uuid4(), role=UserRole.ADMIN)


async def _stored_identity(db_session, user_id) -> tuple[UserRole, str | None]:
    row = (
        await db_session.execute(
            select(User.role, UserProfile.full_name)
            .join(UserProfile, UserProfile.user_id == User.id)
            .where(User.id == user_id)
        )
    ).one()
    return row[0], row[1]


@pytest.mark.parametrize(
    ("current", "requested"),
    [
        (UserRole.STUDENT, UserRole.ADMIN),
        (UserRole.TEACHER, UserRole.ADMIN),
        (UserRole.ADMIN, UserRole.STUDENT),
        (UserRole.ADMIN, UserRole.TEACHER),
    ],
)
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_role_change_to_or_from_admin_is_rejected_unapplied(
    db_session, user_factory, current, requested, locale
) -> None:
    target = await user_factory(role=current, full_name="Original Name")
    target_id = target.id

    with pytest.raises(HTTPException) as rejected:
        await _service(db_session).admin_update_user(
            target_id,
            UserAdminUpdate(role=requested, full_name="Changed Name"),
            _request(locale),
            _acting_admin(),
        )

    assert rejected.value.status_code == status.HTTP_400_BAD_REQUEST
    assert rejected.value.detail == translate(
        "errors.users.admin_role_change_forbidden", locale=locale
    )
    assert rejected.value.detail != "errors.users.admin_role_change_forbidden"
    # Nothing was applied in memory or flushed within the open transaction.
    assert target.role == current
    assert target.profile.full_name == "Original Name"
    assert await _stored_identity(db_session, target_id) == (current, "Original Name")


@pytest.mark.parametrize(
    ("current", "requested"),
    [
        (UserRole.STUDENT, UserRole.TEACHER),
        (UserRole.TEACHER, UserRole.STUDENT),
        (UserRole.ADMIN, UserRole.ADMIN),
    ],
)
async def test_non_admin_role_changes_still_apply(
    db_session, user_factory, current, requested
) -> None:
    target = await user_factory(role=current, full_name="Original Name")
    target_id = target.id

    updated = await _service(db_session).admin_update_user(
        target_id,
        UserAdminUpdate(role=requested, full_name="Changed Name"),
        _request("en"),
        _acting_admin(),
    )

    assert updated.role == requested
    assert await _stored_identity(db_session, target_id) == (
        requested,
        "Changed Name",
    )
