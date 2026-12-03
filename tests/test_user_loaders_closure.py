"""Behavioral closure tests for MFA relationship loading.

The loading itself runs against the test database: every ``User`` relationship
is ``lazy="noload"``, so only a real ORM session shows whether a confirmed factor
and the 1:1 children are loaded.  The mocked inspection cases pin the guard
branches that a mapped ``User`` cannot reach.
"""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import select

from app.models import User, user_loaders
from app.models.user_loaders import USER_AUTH_LOAD_OPTIONS


class _SlotUser:
    __slots__ = ()


@pytest.mark.asyncio
async def test_mfa_loader_handles_none_and_idempotent_users():
    db = AsyncMock()
    cached = SimpleNamespace(_mfa_loaded=True)

    assert await user_loaders.ensure_mfa_relationships_loaded(db, None) is None
    assert await user_loaders.ensure_mfa_relationships_loaded(db, cached) is cached
    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_mfa_loader_returns_non_orm_object_when_inspect_fails():
    db = AsyncMock()
    value = object()

    with patch.object(user_loaders, "inspect", side_effect=RuntimeError("not ORM")):
        assert await user_loaders.ensure_mfa_relationships_loaded(db, value) is value

    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_mfa_loader_returns_when_inspection_has_no_state():
    db = AsyncMock()
    value = SimpleNamespace()

    with patch.object(user_loaders, "inspect", return_value=None):
        assert await user_loaders.ensure_mfa_relationships_loaded(db, value) is value

    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_mfa_loader_reselects_when_a_relationship_is_unloaded_or_noload():
    db = AsyncMock()
    db.execute.return_value = MagicMock()
    value = SimpleNamespace(id=uuid.uuid4())
    # recovery_codes is unloaded, totp_enrollments is noload and profile is
    # eager; names missing from the mapper are skipped.
    state = SimpleNamespace(
        unloaded={"recovery_codes", "unknown"},
        mapper=SimpleNamespace(
            relationships={
                "totp_enrollments": SimpleNamespace(lazy="noload"),
                "profile": SimpleNamespace(lazy="joined"),
            }
        ),
    )

    with patch.object(user_loaders, "inspect", return_value=state):
        assert await user_loaders.ensure_mfa_relationships_loaded(db, value) is value

    db.execute.assert_awaited_once()
    statement = db.execute.await_args.args[0]
    assert statement.column_descriptions[0]["entity"] is User
    assert statement.get_execution_options()["populate_existing"] is True
    assert value.id in statement.compile().params.values()
    db.execute.return_value.scalar_one.assert_called_once_with()
    assert value._mfa_loaded is True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "load_options",
    [(), USER_AUTH_LOAD_OPTIONS],
    ids=["plain-select", "auth-load-options"],
)
async def test_mfa_loader_loads_noload_relationships_from_the_database(
    db_session, user_factory, mfa_totp_enrollment_factory, load_options
):
    owner = await user_factory(full_name="Factor Owner", timezone="Europe/Moscow")
    enrollment, _ = await mfa_totp_enrollment_factory(owner)
    owner_id = owner.id
    db_session.expunge_all()
    user = (
        await db_session.execute(
            select(User).options(*load_options).where(User.id == owner_id)
        )
    ).scalar_one()
    # Neither query loads factors: the relationship is lazy="noload".
    assert list(user.totp_enrollments) == []

    assert await user_loaders.ensure_mfa_relationships_loaded(db_session, user) is user

    assert [item.id for item in user.totp_enrollments] == [enrollment.id]
    assert user.profile is not None
    assert user.profile.full_name == "Factor Owner"
    assert user.preferences is not None
    assert user.preferences.timezone == "Europe/Moscow"
    assert user._mfa_loaded is True


@pytest.mark.asyncio
async def test_mfa_loader_keeps_a_pending_change_on_the_user(db_session, user_factory):
    owner = await user_factory(full_name="Pending Owner")
    owner_id = owner.id
    db_session.expunge_all()
    user = (
        await db_session.execute(
            select(User).options(*USER_AUTH_LOAD_OPTIONS).where(User.id == owner_id)
        )
    ).scalar_one()
    user.mfa_required = True

    await user_loaders.ensure_mfa_relationships_loaded(db_session, user)

    # Autoflush writes the change before the re-select repopulates the user.
    assert user.mfa_required is True
    assert (
        await db_session.scalar(select(User.mfa_required).where(User.id == owner_id))
        is True
    )


@pytest.mark.asyncio
async def test_mfa_loader_marks_loaded_without_a_query_and_handles_slots():
    db = AsyncMock()
    value = SimpleNamespace()
    state = SimpleNamespace(unloaded=set())

    with patch.object(user_loaders, "inspect", return_value=state):
        assert await user_loaders.ensure_mfa_relationships_loaded(db, value) is value

    db.execute.assert_not_awaited()
    assert value._mfa_loaded is True

    slot_value = _SlotUser()
    with patch.object(user_loaders, "inspect", return_value=state):
        assert (
            await user_loaders.ensure_mfa_relationships_loaded(db, slot_value)
            is slot_value
        )
