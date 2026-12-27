import datetime
import uuid

import pytest
from sqlalchemy import select

import app.models as models
from app.models.enums import UserRole
from app.repositories.user_repository import UserRepository


# Helpers
@pytest.fixture
async def user_repo(db_session):
    return UserRepository(db_session)


@pytest.fixture
async def test_user(db_session):
    from app.models.users import UserPreferences, UserProfile

    user = models.User(
        email="test_repo@example.com",
        hashed_password="hashed_password",
        is_active=True,
        role=UserRole.STUDENT,
        profile=UserProfile(full_name="Test Repo User", status="active"),
        preferences=UserPreferences(),
    )
    db_session.add(user)
    await db_session.commit()
    await db_session.refresh(user)
    return user


@pytest.mark.asyncio
async def test_get_by_email(user_repo, test_user):
    user = await user_repo.get_by_email(test_user.email)
    assert user is not None
    assert user.id == test_user.id

    # Case insensitive
    user_upper = await user_repo.get_by_email(test_user.email.upper())
    assert user_upper is not None
    assert user_upper.id == test_user.id


@pytest.mark.asyncio
async def test_list_users_filters(user_repo, test_user):
    from app.schemas import schemas

    # Filter by name
    users = await user_repo.list_users(schemas.UserSearchFilter(full_name="Repo User"))
    assert len(users) >= 1
    assert any(u.id == test_user.id for u in users)

    # Filter by role
    users_role = await user_repo.list_users(
        schemas.UserSearchFilter(role=UserRole.STUDENT.value)
    )
    assert len(users_role) >= 1

    # We no longer test pydantic validation here, but rather empty results
    users_empty = await user_repo.list_users(
        schemas.UserSearchFilter(full_name="admin_impossible")
    )
    assert len(users_empty) == 0


@pytest.mark.asyncio
async def test_search_by_name(user_repo, test_user):
    results = await user_repo.search_by_name("epo Us")
    assert any(u.id == test_user.id for u in results)


@pytest.mark.asyncio
async def test_check_email_exists(user_repo, test_user):
    assert await user_repo.check_email_exists(test_user.email) is True
    assert await user_repo.check_email_exists("unused@example.com") is False

    assert (
        await user_repo.check_email_exists(
            test_user.email, exclude_user_id=test_user.id
        )
        is False
    )


@pytest.mark.asyncio
async def test_delete_sensitive_data(user_repo, test_user, db_session):
    session = models.ActiveSession(
        user_id=test_user.id,
        jti="test_jti_delete",
        expires_at=datetime.datetime.now(datetime.UTC) + datetime.timedelta(hours=1),
    )
    db_session.add(session)
    await db_session.commit()

    result = await db_session.execute(
        select(models.ActiveSession).where(
            models.ActiveSession.jti == "test_jti_delete"
        )
    )
    assert result.scalars().first() is not None

    await user_repo.delete_sensitive_data(test_user.id)
    await db_session.commit()

    result = await db_session.execute(
        select(models.ActiveSession).where(
            models.ActiveSession.jti == "test_jti_delete"
        )
    )
    assert result.scalars().first() is None


@pytest.mark.asyncio
async def test_get_by_id_variants(user_repo, test_user):
    # Valid UUID as UUID
    u1 = await user_repo.get(test_user.id)
    assert u1.id == test_user.id

    # Valid UUID as string
    u2 = await user_repo.get(str(test_user.id))
    assert u2.id == test_user.id

    # Invalid UUID string
    u3 = await user_repo.get("not-a-uuid")
    assert u3 is None


@pytest.mark.asyncio
async def test_invite_code(user_repo, db_session):
    code_val = "INVITE123"
    invite = models.InviteCode(code=code_val, role="student")
    db_session.add(invite)
    await db_session.commit()

    retrieved = await user_repo.get_invite_code(code_val)
    assert retrieved is not None
    assert retrieved.code == code_val

    assert await user_repo.get_invite_code("NONEXISTENT") is None


# --- Auth-data getters + full-profile join (this wave) -----------------------


@pytest.mark.asyncio
async def test_get_auth_by_email_and_id(user_repo, test_user):
    by_email = await user_repo.get_auth_by_email(test_user.email)
    assert by_email is not None
    assert by_email.id == test_user.id

    by_id = await user_repo.get_auth_by_id(test_user.id)
    assert by_id is not None
    assert by_id.id == test_user.id

    # Invalid-UUID + missing-email branches return None.
    assert await user_repo.get_auth_by_id("not-a-uuid") is None
    assert await user_repo.get_auth_by_email("missing@example.com") is None


# --- CQRS create / update / create_with_invite -------------------------------


@pytest.mark.asyncio
async def test_create_via_repository_builds_aggregate(user_repo):
    # Flat dict spanning core + profile + preferences + education_path keys so
    # _extract_cqrs_data + _build_user_aggregate route each to its sub-object.
    dto = await user_repo.create(
        {
            "email": "cqrs_create@example.com",
            "hashed_password": "h",
            "role": UserRole.STUDENT,
            "full_name": "CQRS Created",  # → profile
            "timezone": "UTC",  # → preferences
            "institute": "Test Institute",  # → education_path
        }
    )
    assert dto.id is not None
    roundtrip = await user_repo.get_by_email("cqrs_create@example.com")
    assert roundtrip is not None
    assert roundtrip.id == dto.id


@pytest.mark.asyncio
async def test_update_via_repository_upserts_all_children(user_repo, test_user):
    # test_user already HAS profile + preferences rows and NO education_path. A
    # flat dict spanning core + profile + preferences + education_path keys
    # exercises BOTH branches of update()'s _upsert_child: UPDATE the existing
    # profile, UPDATE the existing preferences, CREATE the missing
    # education_path. Before the noload fix this raised a UNIQUE violation
    # because db_obj.profile read None under lazy="noload" so the INSERT branch
    # fired against an already-present user_profiles row. (update() consumes the
    # FLAT-key form via _extract_cqrs_data — the nested {"profile": {...}} form
    # is handled by app/services/user/logic.py, a separate path.)
    updated = await user_repo.update(
        test_user.id,
        {
            "is_active": False,  # core → setattr
            "full_name": "Updated Name",  # profile exists → UPDATE branch
            "timezone": "Europe/Moscow",  # preferences exist → UPDATE branch
            "institute": "New Institute",  # education_path absent → CREATE branch
        },
    )
    assert updated is not None

    # The existing profile row was UPDATED in place. user_profiles.user_id is
    # the PK, so a duplicate INSERT would have raised before we reached here —
    # reaching this assert is itself the regression guard.
    profile = (
        (
            await user_repo.db.execute(
                select(models.UserProfile).where(
                    models.UserProfile.user_id == test_user.id
                )
            )
        )
        .scalars()
        .first()
    )
    assert profile is not None
    assert profile.full_name == "Updated Name"

    prefs = (
        (
            await user_repo.db.execute(
                select(models.UserPreferences).where(
                    models.UserPreferences.user_id == test_user.id
                )
            )
        )
        .scalars()
        .first()
    )
    assert prefs is not None
    assert prefs.timezone == "Europe/Moscow"

    edu = (
        (
            await user_repo.db.execute(
                select(models.EducationPath).where(
                    models.EducationPath.user_id == test_user.id
                )
            )
        )
        .scalars()
        .first()
    )
    assert edu is not None
    assert edu.institute == "New Institute"

    user_row = (
        (
            await user_repo.db.execute(
                select(models.User).where(models.User.id == test_user.id)
            )
        )
        .scalars()
        .first()
    )
    assert user_row is not None
    assert user_row.is_active is False

    # Updating a non-existent user returns None.
    assert await user_repo.update(uuid.uuid4(), {"is_active": True}) is None


@pytest.mark.asyncio
async def test_create_with_invite_marks_code_used_and_none_path(user_repo, db_session):
    invite = models.InviteCode(code="CQRSINVITE", role="student")
    db_session.add(invite)
    await db_session.commit()

    dto = await user_repo.create_with_invite(
        {
            "email": "invited@example.com",
            "hashed_password": "h",
            "role": UserRole.STUDENT,
            "full_name": "Invited User",
        },
        invite,
    )
    assert dto.id is not None
    assert invite.is_used is True

    # None invite → user created without touching any invite code.
    dto2 = await user_repo.create_with_invite(
        {
            "email": "noinvite@example.com",
            "hashed_password": "h",
            "role": UserRole.STUDENT,
        },
        None,
    )
    assert dto2.id is not None


# --- Access logs -------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_user_access_logs(user_repo, test_user, db_session):
    # data_access_logs is RANGE-partitioned by created_at on PostgreSQL — keep
    # the timestamp recent so it lands in a valid partition on the CI tier.
    now = datetime.datetime.now(datetime.UTC)
    log = models.DataAccessLog(
        actor_user_id=test_user.id,
        resource_type="user",
        action="view",
        created_at=now,
    )
    db_session.add(log)
    await db_session.commit()

    logs = await user_repo.get_user_access_logs(test_user.id)
    assert len(logs) >= 1

    # before_dt + after_id keyset branch.
    paged = await user_repo.get_user_access_logs(
        test_user.id,
        before_dt=now + datetime.timedelta(hours=1),
        after_id=log.id,
    )
    assert isinstance(paged, list)

    # before_dt-only branch.
    before_only = await user_repo.get_user_access_logs(
        test_user.id, before_dt=now + datetime.timedelta(hours=1)
    )
    assert isinstance(before_only, list)

    # Invalid-UUID branch → [].
    assert await user_repo.get_user_access_logs("not-a-uuid") == []


@pytest.mark.asyncio
async def test_get_orm_for_update_with_relations_loads_noload_children(
    user_repo, test_user, db_session
):
    """The eager-loading update-fetch loads the lazy="noload" children that a
    bare _get_orm reads as None — the noload twin-bug condition.

    expunge_all() clears the identity map so both fetches genuinely re-query
    (otherwise the cached instance from the fixture would mask the difference).
    """
    user_id = test_user.id

    # Bare fetch: the children are lazy="noload" → None despite real rows.
    db_session.expunge_all()
    bare = await user_repo._get_orm(user_id, with_for_update=True)
    assert bare is not None
    assert bare.profile is None  # noload trap (a user_profiles row DOES exist)
    assert bare.preferences is None

    # Eager-loading fetch: the children are loaded.
    db_session.expunge_all()
    eager = await user_repo.get_orm_for_update_with_relations(user_id)
    assert eager is not None
    assert eager.profile is not None
    assert eager.profile.full_name == "Test Repo User"
    assert eager.preferences is not None
    # education_path genuinely absent for test_user → stays None (no row).
    assert eager.education_path is None


@pytest.mark.asyncio
async def test_update_user_attributes_via_eager_fetch_upserts_existing(
    user_repo, test_user, db_session
):
    """Regression for the noload twin-bug in the profile/media update path.

    test_user HAS profile + preferences and NO education_path. Fetching via the
    eager-loading method (as profile_service/media_service now do) makes
    update_user_attributes UPDATE the existing children + CREATE the missing one
    — no duplicate INSERT, no UNIQUE violation on the user_id PK.
    """
    from app.services.user.logic import update_user_attributes

    user_id = test_user.id
    db_session.expunge_all()

    db_user = await user_repo.get_orm_for_update_with_relations(user_id)
    assert db_user is not None

    update_user_attributes(
        db_user,
        {
            "full_name": "Eager Updated",  # profile exists → UPDATE
            "timezone": "Europe/Berlin",  # preferences exist → UPDATE
            "institute": "Eager Institute",  # education_path absent → CREATE
        },
    )
    db_session.add(db_user)
    await db_session.commit()

    # Exactly one row per child table — user_id is the PK, so a duplicate INSERT
    # would have raised before this point (reaching these asserts IS the guard).
    profiles = (
        (
            await db_session.execute(
                select(models.UserProfile).where(models.UserProfile.user_id == user_id)
            )
        )
        .scalars()
        .all()
    )
    assert len(profiles) == 1
    assert profiles[0].full_name == "Eager Updated"

    prefs = (
        (
            await db_session.execute(
                select(models.UserPreferences).where(
                    models.UserPreferences.user_id == user_id
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(prefs) == 1
    assert prefs[0].timezone == "Europe/Berlin"

    edu = (
        (
            await db_session.execute(
                select(models.EducationPath).where(
                    models.EducationPath.user_id == user_id
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(edu) == 1
    assert edu[0].institute == "Eager Institute"


@pytest.mark.asyncio
async def test_update_user_attributes_via_eager_fetch_creates_missing_profile(
    user_repo, db_session
):
    """A user with NO profile row: the eager fetch reads profile=None (correctly,
    no row), so update_user_attributes CREATEs exactly one — the eager-load fix
    does not break the legitimate INSERT branch.
    """
    from app.services.user.logic import update_user_attributes

    bare_user = models.User(
        email="no_profile_repo@example.com",
        hashed_password="hashed_password",
        is_active=True,
        role=UserRole.STUDENT,
    )
    db_session.add(bare_user)
    await db_session.commit()
    user_id = bare_user.id
    db_session.expunge_all()

    db_user = await user_repo.get_orm_for_update_with_relations(user_id)
    assert db_user is not None
    assert db_user.profile is None  # genuinely no row

    update_user_attributes(db_user, {"full_name": "Brand New", "about": "Hello"})
    db_session.add(db_user)
    await db_session.commit()

    profiles = (
        (
            await db_session.execute(
                select(models.UserProfile).where(models.UserProfile.user_id == user_id)
            )
        )
        .scalars()
        .all()
    )
    assert len(profiles) == 1
    assert profiles[0].full_name == "Brand New"
    assert profiles[0].about == "Hello"


@pytest.mark.asyncio
async def test_list_users_keeps_profiles_without_a_status(user_repo, db_session):
    """A profile status is optional free text; only anonymised accounts hide.

    ``status != 'deleted'`` evaluates to NULL for a profile that never set a
    status, which silently dropped most real users from search and the admin
    user list.
    """
    from app.models.users import UserPreferences, UserProfile
    from app.schemas import schemas

    def make(email: str, status: str | None, *, is_active: bool = True) -> models.User:
        return models.User(
            email=email,
            hashed_password="hashed_password",
            is_active=is_active,
            role=UserRole.STUDENT,
            profile=UserProfile(full_name=f"Status {email}", status=status),
            preferences=UserPreferences(),
        )

    no_status = make("no-status@example.com", None)
    free_text = make("free-text@example.com", "Учусь и работаю")
    # The status is free text: only a deactivated account is a deleted one.
    active_deleted = make("active-deleted@example.com", "deleted")
    deleted = make("deleted@example.com", "deleted", is_active=False)
    # A freshly registered account whose profile row is not created yet.
    no_profile = models.User(
        email="no-profile@example.com",
        hashed_password="hashed_password",
        is_active=True,
        role=UserRole.STUDENT,
        preferences=UserPreferences(),
    )
    db_session.add_all([no_status, free_text, active_deleted, deleted, no_profile])
    await db_session.commit()

    listed = {
        user.id: user
        for user in await user_repo.list_users(schemas.UserSearchFilter(limit=200))
    }

    assert no_status.id in listed
    assert free_text.id in listed
    assert active_deleted.id in listed
    assert deleted.id not in listed
    assert no_profile.id in listed
    assert listed[no_profile.id].profile is None
    # The joined profile is eagerly loaded into each returned DTO.
    assert listed[free_text.id].full_name == "Status free-text@example.com"
    assert listed[free_text.id].profile is not None
    assert listed[free_text.id].profile.status == "Учусь и работаю"
    assert listed[no_status.id].profile is not None
    assert listed[no_status.id].profile.status is None


@pytest.mark.asyncio
async def test_list_users_applies_offset_after_the_keyset_cursor(user_repo, db_session):
    from app.models.users import UserPreferences, UserProfile
    from app.schemas import schemas

    users = [
        models.User(
            email=f"offset-{index}@example.com",
            hashed_password="hashed_password",
            is_active=True,
            role=UserRole.STUDENT,
            profile=UserProfile(full_name=f"Offset {index}"),
            preferences=UserPreferences(),
        )
        for index in range(5)
    ]
    db_session.add_all(users)
    await db_session.commit()

    everyone = await user_repo.list_users(schemas.UserSearchFilter(limit=200))
    ordered = [user.id for user in everyone]
    assert ordered == sorted(ordered)

    skipped = await user_repo.list_users(schemas.UserSearchFilter(limit=2, offset=2))
    assert [user.id for user in skipped] == ordered[2:4]

    after_first = await user_repo.list_users(
        schemas.UserSearchFilter(limit=2, offset=1, after_id=ordered[0])
    )
    assert [user.id for user in after_first] == ordered[2:4]

    beyond = await user_repo.list_users(schemas.UserSearchFilter(offset=len(ordered)))
    assert beyond == []


@pytest.mark.asyncio
async def test_list_users_restricts_group_membership(
    user_repo, db_session, user_factory
):
    from app.schemas import schemas

    group = models.Group(name="Target cohort")
    other_group = models.Group(name="Other cohort")
    db_session.add_all([group, other_group])
    await db_session.flush()
    first = await user_factory(group_id=group.id)
    second = await user_factory(group_id=group.id)
    await user_factory(group_id=other_group.id)
    await user_factory(group_id=None)

    results = await user_repo.list_users(schemas.UserSearchFilter(group_id=group.id))

    assert {user.id for user in results} == {first.id, second.id}
    assert all(user.group_id == group.id for user in results)


@pytest.mark.asyncio
async def test_count_active_excludes_disabled_accounts(user_repo, user_factory):
    assert await user_repo.count_active() == 0
    await user_factory(is_active=True)
    await user_factory(is_active=False)
    await user_factory(is_active=True)

    assert await user_repo.count_active() == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("as_string", [False, True], ids=["uuid", "string"])
async def test_get_user_sessions_excludes_revoked_and_other_users(
    user_repo, db_session, user_factory, as_string
):
    owner = await user_factory()
    other = await user_factory()
    now = datetime.datetime.now(datetime.UTC)
    sessions = [
        models.ActiveSession(
            user_id=owner.id,
            jti=f"session-list-{index}",
            created_at=now - datetime.timedelta(minutes=4 - index),
            expires_at=now + datetime.timedelta(hours=1),
            revoked_at=now if index == 3 else None,
        )
        for index in range(4)
    ]
    db_session.add_all(
        [
            *sessions,
            models.ActiveSession(
                user_id=other.id,
                jti="session-list-other",
                created_at=now,
                expires_at=now + datetime.timedelta(hours=1),
            ),
        ]
    )
    await db_session.flush()
    user_id = str(owner.id) if as_string else owner.id

    results = await user_repo.get_user_sessions(user_id, limit=2)

    assert [session.id for session in results] == [sessions[2].id, sessions[1].id]
    assert all(session.user_id == owner.id for session in results)
    assert all(session.revoked_at is None for session in results)


@pytest.mark.asyncio
@pytest.mark.parametrize("as_string", [False, True], ids=["uuid", "string"])
async def test_get_user_notifications_caps_and_orders_owned_records(
    user_repo, db_session, user_factory, as_string
):
    owner = await user_factory()
    other = await user_factory()
    now = datetime.datetime.now(datetime.UTC)
    notifications = [
        models.Notification(
            user_id=owner.id,
            title=f"Owned notification {index}",
            created_at=now - datetime.timedelta(seconds=101 - index),
        )
        for index in range(101)
    ]
    db_session.add_all(
        [
            *notifications,
            models.Notification(user_id=other.id, title="Other user", created_at=now),
        ]
    )
    await db_session.flush()
    user_id = str(owner.id) if as_string else owner.id

    results = await user_repo.get_user_notifications(user_id, limit=1000)

    assert [item.id for item in results] == [
        item.id for item in reversed(notifications[1:])
    ]
    assert all(item.user_id == owner.id for item in results)
    limited = await user_repo.get_user_notifications(user_id, limit=2)
    assert [item.id for item in limited] == [
        notifications[-1].id,
        notifications[-2].id,
    ]


@pytest.mark.asyncio
async def test_user_collection_lookups_reject_malformed_identifiers(user_repo):
    assert await user_repo.get_user_sessions("not-a-uuid") == []
    assert await user_repo.get_user_notifications("not-a-uuid") == []


@pytest.mark.asyncio
async def test_check_email_exists_accepts_string_exclusion_and_rejects_invalid_id(
    user_repo, test_user
):
    assert (
        await user_repo.check_email_exists(
            test_user.email.upper(), exclude_user_id=str(test_user.id)
        )
        is False
    )
    assert (
        await user_repo.check_email_exists(
            test_user.email.upper(), exclude_user_id=str(uuid.uuid4())
        )
        is True
    )
    assert (
        await user_repo.check_email_exists(
            test_user.email, exclude_user_id="not-a-uuid"
        )
        is False
    )
