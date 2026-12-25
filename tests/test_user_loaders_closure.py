"""Behavioral closure tests for MFA relationship loading.

The loading itself runs against the test database: every ``User`` relationship
is ``lazy="noload"``, so only a real ORM session shows whether a confirmed factor
and the 1:1 children are loaded, and how many queries that costs.  The mocked
inspection cases pin the guard branches that a mapped ``User`` cannot reach.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import event, select, update

from app.auth.mfa import lifecycle
from app.models import (
    EducationPath,
    MfaTotpEnrollment,
    User,
    UserProfile,
    user_loaders,
)
from app.models.user_loaders import (
    USER_AUTH_LOAD_OPTIONS,
    USER_MFA_LOAD_OPTIONS,
    USER_TOTP_RELATIONSHIP_NAMES,
)


class _SlotUser:
    __slots__ = ()


@contextmanager
def _statements(db_session) -> Iterator[list[str]]:
    """Collect the SQL statements the session sends while the block runs."""
    engine = db_session.bind.sync_engine
    seen: list[str] = []

    def _record(conn, cursor, statement, parameters, context, executemany) -> None:
        seen.append(statement)

    event.listen(engine, "before_cursor_execute", _record)
    try:
        yield seen
    finally:
        event.remove(engine, "before_cursor_execute", _record)


async def _reload(db_session, user_id, *options) -> User:
    db_session.expunge_all()
    return (
        await db_session.execute(
            select(User).options(*options).where(User.id == user_id)
        )
    ).scalar_one()


@pytest.mark.asyncio
async def test_mfa_loader_handles_none_and_idempotent_users():
    db = AsyncMock()
    cached = SimpleNamespace(_mfa_loaded=True)

    assert await user_loaders.ensure_mfa_relationships_loaded(db, None) is None
    assert await user_loaders.ensure_mfa_relationships_loaded(db, cached) is cached
    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_mfa_loader_rejects_relationships_it_does_not_manage():
    db = AsyncMock()

    with pytest.raises(ValueError, match="sessions"):
        await user_loaders.ensure_mfa_relationships_loaded(
            db, SimpleNamespace(), ("profile", "sessions")
        )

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
async def test_mfa_loader_loads_requested_relationships_that_are_unloaded_or_noload():
    db = AsyncMock()
    value = SimpleNamespace()
    # recovery_codes is unloaded, totp_enrollments is noload and profile is
    # eager, so a query load already filled it.
    state = SimpleNamespace(
        unloaded={"recovery_codes"},
        mapper=SimpleNamespace(
            relationships={
                "totp_enrollments": SimpleNamespace(lazy="noload"),
                "profile": SimpleNamespace(lazy="joined"),
            }
        ),
    )

    with (
        patch.object(user_loaders, "inspect", return_value=state),
        patch.object(user_loaders, "_load_user_relationships", new=AsyncMock()) as load,
    ):
        assert await user_loaders.ensure_mfa_relationships_loaded(db, value) is value
        assert (
            await user_loaders.ensure_mfa_relationships_loaded(
                db, value, ("profile", "recovery_codes")
            )
            is value
        )

    assert [awaited.args for awaited in load.await_args_list] == [
        (db, value, ["totp_enrollments", "recovery_codes"]),
        (db, value, ["recovery_codes"]),
    ]
    assert value._mfa_loaded is True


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
    user = await _reload(db_session, owner.id, *load_options)
    # Neither query loads factors: the relationship is lazy="noload".
    assert list(user.totp_enrollments) == []

    with _statements(db_session) as statements:
        assert (
            await user_loaders.ensure_mfa_relationships_loaded(db_session, user) is user
        )

    # One outer-joined row for the four 1:1 children, one query per collection.
    assert len(statements) == 5
    assert [item.id for item in user.totp_enrollments] == [enrollment.id]
    assert user.profile is not None
    assert user.profile.full_name == "Factor Owner"
    assert user.preferences is not None
    assert user.preferences.timezone == "Europe/Moscow"
    assert user.education_path is None
    assert user._mfa_loaded is True
    assert not db_session.dirty


@pytest.mark.asyncio
async def test_mfa_loader_reads_only_the_named_relationships(
    db_session, user_factory, mfa_totp_enrollment_factory
):
    owner = await user_factory(full_name="Resolver Owner")
    enrollment, _ = await mfa_totp_enrollment_factory(owner)
    user = await _reload(db_session, owner.id, *USER_AUTH_LOAD_OPTIONS)

    with _statements(db_session) as statements:
        await user_loaders.ensure_mfa_relationships_loaded(
            db_session, user, USER_TOTP_RELATIONSHIP_NAMES
        )

    # The factor list costs one query; the user row is not selected again and
    # the children the resolver joined stay as they were.
    assert len(statements) == 1
    assert " users" not in statements[0]
    assert [item.id for item in user.totp_enrollments] == [enrollment.id]
    assert user.profile is not None
    assert user.profile.full_name == "Resolver Owner"
    assert list(user.recovery_codes) == []


@pytest.mark.asyncio
async def test_mfa_loader_reads_one_to_one_children_in_one_query(
    db_session, user_factory
):
    owner = await user_factory(full_name="Child Owner", timezone="Europe/Moscow")
    db_session.add(EducationPath(user_id=owner.id, institute="Child Institute"))
    await db_session.commit()
    user = await _reload(db_session, owner.id)
    assert user.profile is None

    with _statements(db_session) as statements:
        await user_loaders.ensure_mfa_relationships_loaded(
            db_session, user, ("profile", "education_path")
        )

    assert len(statements) == 1
    assert user.profile is not None
    assert user.profile.full_name == "Child Owner"
    assert user.education_path is not None
    assert user.education_path.institute == "Child Institute"
    # Preferences exist but were not named, so they stay as the select left them.
    assert user.preferences is None


@pytest.mark.asyncio
async def test_mfa_loader_revalidates_a_stale_factor_list(
    db_session, user_factory, mfa_totp_enrollment_factory
):
    owner = await user_factory()
    enrollment, _ = await mfa_totp_enrollment_factory(owner)
    user = await _reload(db_session, owner.id, *USER_MFA_LOAD_OPTIONS)
    assert user.totp_enrollments[0].revoked_at is None
    await db_session.execute(
        update(MfaTotpEnrollment)
        .where(MfaTotpEnrollment.id == enrollment.id)
        .values(revoked_at=datetime.now(UTC))
        .execution_options(synchronize_session=False)
    )

    await user_loaders.ensure_mfa_relationships_loaded(
        db_session, user, USER_TOTP_RELATIONSHIP_NAMES
    )

    assert user.totp_enrollments[0].revoked_at is not None


@pytest.mark.asyncio
async def test_mfa_loader_keeps_a_pending_change_on_the_user(db_session, user_factory):
    owner = await user_factory(full_name="Pending Owner")
    owner_id = owner.id
    user = await _reload(db_session, owner_id, *USER_AUTH_LOAD_OPTIONS)
    user.mfa_required = True

    await user_loaders.ensure_mfa_relationships_loaded(db_session, user)

    # Autoflush writes the change before the relationship queries run.
    assert user.mfa_required is True
    assert (
        await db_session.scalar(select(User.mfa_required).where(User.id == owner_id))
        is True
    )


@pytest.mark.asyncio
async def test_a_loaded_empty_factor_list_counts_as_no_factor(db_session, user_factory):
    owner = await user_factory()
    user = await _reload(db_session, owner.id)
    with pytest.raises(RuntimeError, match="unloaded noload totp_enrollments"):
        lifecycle.user_has_confirmed_interactive_factor(user)

    await user_loaders.ensure_mfa_relationships_loaded(
        db_session, user, USER_TOTP_RELATIONSHIP_NAMES
    )

    assert lifecycle.user_has_confirmed_interactive_factor(user) is False


@pytest.mark.asyncio
async def test_mfa_loader_refreshes_rows_the_session_already_holds(
    db_session, user_factory, mfa_totp_enrollment_factory
):
    owner = await user_factory(full_name="Old Name")
    enrollment, _ = await mfa_totp_enrollment_factory(owner)
    user = await _reload(db_session, owner.id, *USER_MFA_LOAD_OPTIONS)
    profile, factor = user.profile, user.totp_enrollments[0]
    await db_session.execute(
        update(UserProfile)
        .where(UserProfile.user_id == owner.id)
        .values(full_name="New Name")
        .execution_options(synchronize_session=False)
    )
    await db_session.execute(
        update(MfaTotpEnrollment)
        .where(MfaTotpEnrollment.id == enrollment.id)
        .values(revoked_at=datetime.now(UTC))
        .execution_options(synchronize_session=False)
    )

    await user_loaders.ensure_mfa_relationships_loaded(
        db_session, user, ("profile", "totp_enrollments")
    )

    assert user.profile is profile
    assert profile.full_name == "New Name"
    assert user.totp_enrollments == [factor]
    assert factor.revoked_at is not None
