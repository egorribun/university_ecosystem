from __future__ import annotations

from collections.abc import Awaitable, Callable

import pytest
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
from app.models.users import UserProfile
from app.repositories.user_repository import UserRepository
from app.schemas import schemas


@pytest.mark.asyncio
async def test_list_users_hides_only_inactive_deleted_accounts(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[models.User]],
) -> None:
    active_deleted = await user_factory(is_active=True, status="deleted")
    anonymised = await user_factory(is_active=False, status="deleted")
    inactive_no_status = await user_factory(is_active=False, status=None)
    inactive_other_status = await user_factory(is_active=False, status="on leave")
    active_no_status = await user_factory(is_active=True, status=None)
    active_free_text = await user_factory(is_active=True, status="studying")
    no_profile = await user_factory(is_active=True)

    active_deleted_id = active_deleted.id
    anonymised_id = anonymised.id
    inactive_no_status_id = inactive_no_status.id
    inactive_other_status_id = inactive_other_status.id
    active_no_status_id = active_no_status.id
    active_free_text_id = active_free_text.id
    no_profile_id = no_profile.id

    await db_session.execute(
        delete(UserProfile).where(UserProfile.user_id == no_profile_id)
    )
    await db_session.commit()
    db_session.expunge_all()

    listed = {
        user.id: user
        for user in await UserRepository(db_session).list_users(
            schemas.UserSearchFilter(limit=200)
        )
    }

    assert active_deleted_id in listed
    assert anonymised_id not in listed
    assert inactive_no_status_id in listed
    assert inactive_other_status_id in listed
    assert active_no_status_id in listed
    assert active_free_text_id in listed
    assert no_profile_id in listed
    active_deleted_profile = listed[active_deleted_id].profile
    assert active_deleted_profile is not None
    assert active_deleted_profile.status == "deleted"
    assert listed[no_profile_id].profile is None


@pytest.mark.asyncio
async def test_list_users_keeps_inactive_user_without_profile(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[models.User]],
) -> None:
    inactive_no_profile = await user_factory(is_active=False)
    inactive_no_profile_id = inactive_no_profile.id

    await db_session.execute(
        delete(UserProfile).where(UserProfile.user_id == inactive_no_profile_id)
    )
    await db_session.commit()
    db_session.expunge_all()

    listed = {
        user.id: user
        for user in await UserRepository(db_session).list_users(
            schemas.UserSearchFilter(limit=200)
        )
    }

    assert inactive_no_profile_id in listed
    assert listed[inactive_no_profile_id].is_active is False
    assert listed[inactive_no_profile_id].profile is None
