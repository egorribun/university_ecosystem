from __future__ import annotations

import secrets
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pyotp
import pytest
from pydantic import BaseModel
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.core import database
from app.models import (
    ActiveSession,
    DataAccessLog,
    EducationPath,
    InviteCode,
    Notification,
    User,
    UserPreferences,
    UserProfile,
)
from app.models.enums import UserRole
from app.repositories.user_repository import UserRepository, get_user_repository
from app.schemas import schemas
from tests.fixtures.auth.auth_fixtures import create_access_token

_DIGEST = secrets.token_hex(16)


def _repository_test_uuid(value: int) -> uuid.UUID:
    """Keep UUID hex nonnumeric so SQLite stores it as text."""
    return uuid.UUID(int=0xA0000 + value)


class _Result:
    def __init__(self, *, obj=None, objects=(), scalar_value=None, rowcount=0):
        self.obj = obj
        self.objects = list(objects)
        self.scalar_value = scalar_value
        self.rowcount = rowcount

    def scalars(self):
        return self

    def first(self):
        return (
            self.obj
            if self.obj is not None
            else (self.objects[0] if self.objects else None)
        )

    def scalar_one_or_none(self):
        return self.first()

    def all(self):
        return list(self.objects) if self.obj is None else [self.obj]

    def scalar(self):
        return self.scalar_value

    def unique(self):
        return self

    def __iter__(self):
        return iter(self.objects)


class _DB:
    def __init__(self, results=()):
        self.results = list(results)
        self.added = []
        self.executed = []
        self.flushed = 0
        self.refreshed = 0
        self.deleted = []

    async def execute(self, statement):
        self.executed.append(statement)
        return self.results.pop(0) if self.results else _Result()

    async def scalar(self, statement):
        self.executed.append(statement)
        return self.results.pop(0).scalar_value if self.results else None

    def add(self, obj):
        self.added.append(obj)

    async def flush(self):
        self.flushed += 1

    async def refresh(self, obj, **kwargs):
        self.refreshed += 1

    async def delete(self, obj):
        self.deleted.append(obj)


def _user(user_id=None):
    user_id = user_id or uuid.uuid4()
    return User(
        id=user_id,
        email="repo@example.com",
        hashed_password="hash",  # pragma: allowlist secret
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
        mfa_required=False,
        mfa_default_method=None,
        mfa_last_verified_at=None,
        mfa_epoch=0,
        created_at=datetime.now(UTC),
        profile=UserProfile(user_id=user_id, full_name="Repo User"),
        preferences=UserPreferences(user_id=user_id, dnd_enabled=False),
        education_path=EducationPath(user_id=user_id, program="Program"),
    )


def test_repository_properties_and_private_helpers():
    repo = UserRepository(_DB())
    assert repo.model is User
    assert repo.dto_class.__name__ == "UserDTO"
    assert repo._escape_like(r"a%_\b") == r"a\%\_\\b"
    assert repo._cast_id(42) == 42
    value = uuid.uuid4()
    assert repo._cast_id(value) is value
    assert repo._cast_id(value.hex) == value
    with pytest.raises(ValueError):
        repo._cast_id("not-a-uuid")


@pytest.mark.asyncio
async def test_get_variants_and_auth_queries():
    user = _user()
    db = _DB(
        [
            _Result(obj=user),
            _Result(obj=user),
            _Result(obj=user),
            _Result(obj=user),
            _Result(obj=user),
        ]
    )
    repo = UserRepository(db)
    assert (await repo.get(user.id)).id == user.id
    assert (await repo.get(str(user.id), with_for_update=True)).id == user.id
    assert (await repo.get_by_email(" REPO@EXAMPLE.COM ")).id == user.id
    assert (await repo.get_auth_by_email(user.email)).id == user.id
    assert (await repo.get_auth_by_id(str(user.id))).id == user.id
    db.results.append(_Result(obj=user))
    assert (await repo.get_auth_by_id(user.id)).id == user.id
    assert await repo.get("invalid") is None
    assert await repo.get_auth_by_id("invalid") is None


@pytest.mark.asyncio
async def test_get_users_by_ids_handles_empty_and_bulk_lookup():
    user = _user()
    db = _DB([_Result(objects=[user])])
    repo = UserRepository(db)

    assert await repo.get_users_by_ids([]) == []
    assert db.executed == []

    result = await repo.get_users_by_ids([user.id])
    assert result == [user]
    assert len(db.executed) == 1


@pytest.mark.asyncio
async def test_invite_and_access_log_queries():
    user_id = uuid.uuid4()
    invite = InviteCode(code="CODE", role="student")
    logs = [DataAccessLog(actor_user_id=user_id)]
    db = _DB(
        [
            _Result(obj=invite),
            _Result(obj=invite),
            _Result(objects=logs),
            _Result(objects=logs),
            _Result(objects=logs),
        ]
    )
    repo = UserRepository(db)
    assert await repo.get_invite_code("CODE") is invite
    assert await repo.get_invite_code("CODE", with_for_update=False) is invite
    assert await repo.get_user_access_logs(str(user_id)) == logs
    assert await repo.get_user_access_logs(user_id, before_dt=datetime.now(UTC)) == logs
    assert (
        await repo.get_user_access_logs(
            user_id, before_dt=datetime.now(UTC), after_id=uuid.uuid4()
        )
        == logs
    )
    assert await repo.get_user_access_logs("bad") == []


def test_extract_and_build_user_aggregate():
    repo = UserRepository(_DB())
    core, profile, preferences, education = repo._extract_cqrs_data(
        {
            "email": "new@example.com",
            "hashed_password": "hash",  # pragma: allowlist secret
            "profile_status": "active",
            "profile_department": "CS",
            "full_name": "Full Name",
            "timezone": "UTC",
            "program": "Program",
        }
    )
    assert core["email"] == "new@example.com"
    assert profile == {"status": "active", "department": "CS", "full_name": "Full Name"}
    assert preferences == {"timezone": "UTC"}
    assert education == {"program": "Program"}
    user = repo._build_user_aggregate(core, profile, preferences, education)
    assert user.profile.status == "active"
    assert user.preferences.timezone == "UTC"
    assert user.education_path.program == "Program"


@pytest.mark.asyncio
async def test_create_update_and_child_upsert_paths():
    user = _user()
    db = _DB([_Result(obj=user), _Result(obj=None), _Result(obj=None)])
    repo = UserRepository(db)
    repo._to_dto = lambda obj: obj
    created = await repo.create(
        {
            "email": "created@example.com",
            "hashed_password": "hash",  # pragma: allowlist secret
        }
    )
    assert created.email == "created@example.com"
    assert db.flushed == 1

    class _CreateInput:
        def model_dump(self):
            return {
                "email": "model@example.com",
                "hashed_password": "hash",  # pragma: allowlist secret
            }

    model_created = await repo.create(_CreateInput())
    assert model_created.email == "model@example.com"

    db.results = [_Result()]
    assert await repo.update(str(uuid.uuid4()), {}) is None
    db.results = [_Result(obj=user), _Result(obj=None), _Result(obj=None)]
    updated = await repo.update(
        user.id, {"profile_status": "updated", "timezone": "UTC"}
    )
    assert updated is not None
    assert user.profile.status == "updated"
    assert user.preferences.timezone == "UTC"

    class _UpdateInput:
        def model_dump(self, **kwargs):
            return {"email": "updated@example.com"}

    db.results = [_Result(obj=user)]
    updated = await repo.update(user.id, _UpdateInput())
    assert updated.email == "updated@example.com"

    db.results = [_Result(obj=UserProfile(user_id=user.id))]
    await repo._upsert_child(user, "profile", UserProfile, {"full_name": "New"})
    assert user.profile.full_name == "New"
    db.results = [_Result(obj=None)]
    await repo._upsert_child(user, "education_path", EducationPath, {"program": "New"})
    assert user.education_path.program == "New"
    await repo._upsert_child(user, "profile", UserProfile, {})


@pytest.mark.asyncio
async def test_create_with_invite_and_sensitive_delete():
    db = _DB()
    repo = UserRepository(db)
    repo._to_dto = lambda obj: obj
    invite = InviteCode(code="INV", role="student")
    result = await repo.create_with_invite(
        {
            "email": "invited@example.com",
            "hashed_password": "hash",  # pragma: allowlist secret
        },
        invite,
    )
    assert result.email == "invited@example.com"
    assert invite.is_used is True
    assert invite.is_active is False
    await repo.create_with_invite(
        {
            "email": "plain@example.com",
            "hashed_password": "hash",  # pragma: allowlist secret
        },
        None,
    )

    await repo.delete_sensitive_data(uuid.uuid4())
    await repo.delete_sensitive_data(str(uuid.uuid4()))
    before = len(db.executed)
    await repo.delete_sensitive_data("invalid")
    assert len(db.executed) == before

    assert isinstance(
        __import__(
            "app.repositories.user_repository", fromlist=["get_user_repository"]
        ).get_user_repository(db),
        UserRepository,
    )


@pytest.mark.asyncio
async def test_get_user_sessions_before_dt_boundaries_and_keyset_order(
    db_session, user_factory
):
    owner = await user_factory()
    other = await user_factory()
    cutoff = datetime(2026, 10, 17, 12, 0, tzinfo=UTC)

    def session(session_id, created_at, *, user_id=owner.id, revoked_at=None):
        return ActiveSession(
            id=_repository_test_uuid(session_id),
            user_id=user_id,
            jti=f"repo-session-{session_id}",
            created_at=created_at,
            expires_at=cutoff + timedelta(days=1),
            revoked_at=revoked_at,
            last_seen_at=created_at,
            ip_address="127.0.0.1",
            user_agent="pytest",
        )

    rows = [
        session(1, cutoff - timedelta(minutes=2)),
        # Rows of one instant are inserted out of id order, so only the id sorts them.
        session(3, cutoff - timedelta(minutes=1)),
        session(2, cutoff - timedelta(minutes=1)),
        session(4, cutoff - timedelta(minutes=1), revoked_at=cutoff),
        session(10, cutoff),
        session(20, cutoff),
        session(30, cutoff),
        session(40, cutoff + timedelta(minutes=1)),
        session(50, cutoff - timedelta(minutes=1), user_id=other.id),
    ]
    db_session.add_all(rows)
    await db_session.flush()
    repo = UserRepository(db_session)

    before_page = await repo.get_user_sessions(owner.id, before_dt=cutoff)
    assert [row.id for row in before_page] == [
        _repository_test_uuid(3),
        _repository_test_uuid(2),
        _repository_test_uuid(1),
    ]
    assert all(
        row.user_id == owner.id and row.revoked_at is None for row in before_page
    )

    tied_page = await repo.get_user_sessions(
        owner.id, before_dt=cutoff, after_id=_repository_test_uuid(20)
    )
    assert [row.id for row in tied_page] == [
        _repository_test_uuid(10),
        _repository_test_uuid(3),
        _repository_test_uuid(2),
        _repository_test_uuid(1),
    ]
    assert all(row.user_id == owner.id and row.revoked_at is None for row in tied_page)


@pytest.mark.asyncio
async def test_get_user_notifications_before_dt_boundaries_and_keyset_order(
    db_session, user_factory
):
    owner = await user_factory()
    other = await user_factory()
    cutoff = datetime(2026, 10, 17, 12, 0, tzinfo=UTC)

    def notification(notification_id, created_at, *, user_id=owner.id):
        return Notification(
            id=_repository_test_uuid(notification_id),
            user_id=user_id,
            title=f"Repository notice {notification_id}",
            created_at=created_at,
        )

    rows = [
        notification(101, cutoff - timedelta(minutes=2)),
        # Rows of one instant are inserted out of id order, so only the id sorts them.
        notification(103, cutoff - timedelta(minutes=1)),
        notification(102, cutoff - timedelta(minutes=1)),
        notification(110, cutoff),
        notification(120, cutoff),
        notification(130, cutoff),
        notification(140, cutoff + timedelta(minutes=1)),
        notification(150, cutoff - timedelta(minutes=1), user_id=other.id),
    ]
    db_session.add_all(rows)
    await db_session.flush()
    repo = UserRepository(db_session)

    before_page = await repo.get_user_notifications(owner.id, before_dt=cutoff)
    assert [row.id for row in before_page] == [
        _repository_test_uuid(103),
        _repository_test_uuid(102),
        _repository_test_uuid(101),
    ]
    assert all(row.user_id == owner.id for row in before_page)

    tied_page = await repo.get_user_notifications(
        owner.id, before_dt=cutoff, after_id=_repository_test_uuid(120)
    )
    assert [row.id for row in tied_page] == [
        _repository_test_uuid(110),
        _repository_test_uuid(103),
        _repository_test_uuid(102),
        _repository_test_uuid(101),
    ]
    assert all(row.user_id == owner.id for row in tied_page)


@pytest.mark.asyncio
async def test_mfa_export_summary_orders_by_created_at_before_id(
    user_factory: Callable[[], Awaitable[models.User]],
    db_session: AsyncSession,
) -> None:
    user = await user_factory()
    user_id = user.id
    earlier_time = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    later_time = earlier_time + timedelta(days=2)
    smaller_id, larger_id = sorted((uuid4(), uuid4()))

    db_session.add_all(
        [
            models.MfaTotpEnrollment(
                id=smaller_id,
                user_id=user_id,
                secret=secrets.token_urlsafe(24),
                label="newer-smaller-id",
                is_active=True,
                confirmed_at=later_time,
                created_at=later_time,
            ),
            models.MfaTotpEnrollment(
                id=larger_id,
                user_id=user_id,
                secret=secrets.token_urlsafe(24),
                label="older-larger-id",
                is_active=True,
                confirmed_at=earlier_time,
                created_at=earlier_time,
            ),
        ]
    )
    await db_session.commit()
    db_session.expunge_all()

    challenge_count, enrollments = await UserRepository(
        db_session
    ).get_user_mfa_export_summary(user_id)

    assert challenge_count == 0
    assert [row["id"] for row in enrollments] == [larger_id, smaller_id]
    assert [row["label"] for row in enrollments] == [
        "older-larger-id",
        "newer-smaller-id",
    ]
    older = {
        key: value.replace(tzinfo=None) if isinstance(value, datetime) else value
        for key, value in enrollments[0].items()
    }
    assert older == {
        "id": larger_id,
        "label": "older-larger-id",
        "is_active": True,
        "confirmed_at": earlier_time.replace(tzinfo=None),
        "revoked_at": None,
        "created_at": earlier_time.replace(tzinfo=None),
    }


def test_factory_binds_the_repository_to_the_given_session():
    session = _DB()

    assert get_user_repository(session).db is session


@pytest.mark.asyncio
async def test_lookups_by_identifier_accept_text_and_miss_unknown_accounts(
    db_session, user_factory
):
    user = await user_factory()
    repo = UserRepository(db_session)

    assert (await repo.get(str(user.id))).id == user.id
    assert (await repo.get_auth_by_id(str(user.id))).id == user.id
    assert await repo.get(uuid4()) is None
    assert await repo.get_auth_by_id(uuid4()) is None
    assert await repo.get_by_email("nobody@example.com") is None
    assert await repo.get_auth_by_email("nobody@example.com") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("with_invite", [False, True], ids=["plain", "invited"])
async def test_new_account_stores_each_field_in_its_own_record(db_session, with_invite):
    repo = UserRepository(db_session)
    data = {
        "email": "aggregate@example.com",
        "hashed_password": _DIGEST,
        "role": UserRole.STUDENT,
        "full_name": "Aggregate Person",
        "timezone": "Europe/Samara",
        "institute": "Institute of Management",
    }

    if with_invite:
        created = await repo.create_with_invite(data, None)
    else:
        created = await repo.create(data)
    await db_session.commit()
    db_session.expunge_all()

    stored = await repo.get_orm_for_update_with_relations(created.id)
    assert stored.email == "aggregate@example.com"
    assert stored.profile.full_name == "Aggregate Person"
    assert stored.preferences.timezone == "Europe/Samara"
    assert stored.education_path.institute == "Institute of Management"


@pytest.mark.asyncio
async def test_account_without_details_still_gets_every_record(db_session):
    repo = UserRepository(db_session)

    created = await repo.create(
        {"email": "bare@example.com", "hashed_password": _DIGEST}
    )
    await db_session.commit()
    db_session.expunge_all()

    stored = await repo.get_orm_for_update_with_relations(created.id)
    assert stored.profile is not None
    assert stored.preferences is not None
    assert stored.education_path is not None


@pytest.mark.asyncio
async def test_locked_fetch_loads_education_and_factors(db_session, user_factory):
    user = await user_factory()
    user_id = user.id
    db_session.add_all(
        [
            EducationPath(user_id=user_id, program="Public administration"),
            models.MfaTotpEnrollment(
                user_id=user_id, secret=secrets.token_urlsafe(24), label="phone"
            ),
        ]
    )
    await db_session.commit()
    db_session.expunge_all()

    stored = await UserRepository(db_session).get_orm_for_update_with_relations(
        str(user_id)
    )

    assert stored.education_path.program == "Public administration"
    assert [factor.label for factor in stored.totp_enrollments] == ["phone"]


@pytest.mark.asyncio
async def test_password_change_needs_the_verified_hash_and_advances_the_epoch(
    db_session, user_factory
):
    first, second, unrelated = (secrets.token_hex(16) for _ in range(3))
    user = await user_factory(hashed_password=first, mfa_epoch=4)
    repo = UserRepository(db_session)

    assert (
        await repo.change_password_if_current(
            user.id, expected_hash=unrelated, new_hash=second
        )
        is None
    )
    assert (
        await repo.change_password_if_current(
            user.id, expected_hash=first, new_hash=second
        )
        == 5
    )
    await db_session.commit()
    db_session.expunge_all()

    stored = await repo.get_auth_by_id(user.id)
    assert stored.hashed_password == second
    assert stored.mfa_epoch == 5


class _ProfileChange(BaseModel):
    full_name: str | None = None
    about: str | None = None
    timezone: str | None = None


@pytest.mark.asyncio
async def test_update_from_a_model_keeps_the_fields_the_caller_left_out(
    db_session, user_factory
):
    user = await user_factory(full_name="Before", about="Kept", timezone="UTC")
    user_id = user.id
    repo = UserRepository(db_session)
    db_session.expunge_all()

    await repo.update(user_id, _ProfileChange(full_name="After"))
    await db_session.commit()
    db_session.expunge_all()

    stored = await repo.get_orm_for_update_with_relations(user_id)
    assert stored.profile.full_name == "After"
    assert stored.profile.about == "Kept"
    assert stored.preferences.timezone == "UTC"


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["50%_done", "back\\slash"])
async def test_name_filter_matches_wildcard_characters_literally(
    db_session, user_factory, name
):
    wanted = await user_factory(full_name=f"Person {name}")
    await user_factory(full_name="Person 50 percent done backslash")

    found = await UserRepository(db_session).list_users(
        schemas.UserSearchFilter(full_name=name)
    )

    assert [user.id for user in found] == [wanted.id]


@pytest.mark.asyncio
async def test_listing_is_ordered_by_identifier_and_capped_at_two_hundred(db_session):
    # Inserted from the highest identifier down, so storage order is not the answer.
    ids = [_repository_test_uuid(number) for number in range(201, 0, -1)]
    db_session.add_all(
        [
            User(
                id=user_id,
                email=f"cap-{user_id.hex}@example.com",
                hashed_password=_DIGEST,
                is_active=True,
                role=UserRole.STUDENT,
            )
            for user_id in ids
        ]
    )
    await db_session.commit()
    repo = UserRepository(db_session)
    unchecked = schemas.UserSearchFilter.model_construct(limit=1000)

    listed = await repo.list_users(unchecked)

    assert [user.id for user in listed] == sorted(ids)[:200]
    assert await repo.count_active() == 201


@pytest.mark.asyncio
async def test_name_search_returns_the_matched_profile(db_session, user_factory):
    wanted = await user_factory(full_name="Searchable Person")
    await user_factory(full_name="Searchable Sleeper", is_active=False)
    db_session.expunge_all()

    found = await UserRepository(db_session).search_by_name("  SEARCHABLE ")

    assert [user.id for user in found] == [wanted.id]
    assert found[0].profile.full_name == "Searchable Person"


@pytest.mark.asyncio
async def test_sessions_return_fifty_by_default_with_ties_broken_by_identifier(
    db_session, user_factory
):
    owner = await user_factory()
    moment = datetime(2026, 3, 1, 9, 0, tzinfo=UTC)
    db_session.add_all(
        [
            ActiveSession(
                id=_repository_test_uuid(number),
                user_id=owner.id,
                jti=f"tied-session-{number}",
                created_at=moment,
                expires_at=moment + timedelta(days=1),
            )
            for number in range(1, 52)
        ]
    )
    await db_session.commit()

    page = await UserRepository(db_session).get_user_sessions(owner.id)

    assert [row.id for row in page] == [
        _repository_test_uuid(number) for number in range(51, 1, -1)
    ]


@pytest.mark.asyncio
async def test_access_logs_cover_both_roles_newest_first_with_keyset_pages(
    db_session, user_factory
):
    person = await user_factory()
    other = await user_factory()
    moment = datetime.now(UTC).replace(microsecond=0)

    def entry(number, created_at, *, actor=None, subject=None):
        return DataAccessLog(
            id=_repository_test_uuid(number),
            actor_user_id=actor,
            subject_user_id=subject,
            resource_type="user",
            action="view",
            created_at=created_at,
        )

    earlier = moment - timedelta(minutes=1)
    db_session.add_all(
        [
            entry(1, moment - timedelta(minutes=2), actor=person.id),
            entry(3, earlier, subject=person.id),
            entry(2, earlier, actor=person.id),
            entry(4, moment, actor=other.id, subject=person.id),
            entry(6, moment, actor=person.id),
            entry(5, moment, subject=person.id),
            # The newest row has the smallest id: time decides before the id does.
            entry(0, moment + timedelta(minutes=1), subject=person.id),
            entry(8, moment, actor=other.id, subject=other.id),
        ]
    )
    await db_session.commit()
    repo = UserRepository(db_session)

    async def page(**kwargs):
        rows = await repo.get_user_access_logs(person.id, **kwargs)
        return [row.id for row in rows]

    def ids(*numbers):
        return [_repository_test_uuid(number) for number in numbers]

    assert await page() == ids(0, 6, 5, 4, 3, 2, 1)
    assert await page(limit=2) == ids(0, 6)
    assert await page(before_dt=moment) == ids(3, 2, 1)
    assert await page(before_dt=moment, after_id=ids(5)[0]) == ids(4, 3, 2, 1)
    assert await page(after_id=ids(5)[0]) == ids(0, 6, 5, 4, 3, 2, 1)


@pytest.mark.asyncio
async def test_access_logs_strip_other_actor_traces_without_changing_stored_rows(
    db_session, user_factory
):
    person = await user_factory()
    other = await user_factory()
    moment = datetime.now(UTC).replace(microsecond=0)

    own_self = DataAccessLog(
        id=_repository_test_uuid(4),
        created_at=moment + timedelta(seconds=3),
        actor_user_id=person.id,
        subject_user_id=person.id,
        resource_type="profile",
        resource_id=str(person.id),
        action="read",
        ip_address="198.51.100.10",
        user_agent="OwnBrowser/1.0",
        context={"source": "self"},
        signature="sig-own-self",
    )
    other_actor = DataAccessLog(
        id=_repository_test_uuid(3),
        created_at=moment + timedelta(seconds=2),
        actor_user_id=other.id,
        subject_user_id=person.id,
        resource_type="profile",
        resource_id=str(person.id),
        action="read",
        ip_address="198.51.100.20",
        user_agent="OtherBrowser/9.0",
        context={"operator": "other"},
        signature="sig-other",
    )
    own_other = DataAccessLog(
        id=_repository_test_uuid(2),
        created_at=moment + timedelta(seconds=1),
        actor_user_id=person.id,
        subject_user_id=other.id,
        resource_type="profile",
        resource_id=str(other.id),
        action="read",
        ip_address="198.51.100.11",
        user_agent="OwnBrowser/2.0",
        context={"source": "search"},
        signature="sig-own-other",
    )
    removed_actor = DataAccessLog(
        id=_repository_test_uuid(1),
        created_at=moment,
        actor_user_id=None,
        subject_user_id=person.id,
        resource_type="profile",
        resource_id=str(person.id),
        action="export",
        ip_address="198.51.100.30",
        user_agent="GoneBrowser/1.0",
        context={"operator": "gone"},
        signature="sig-gone",
    )
    db_session.add_all([own_self, other_actor, own_other, removed_actor])
    await db_session.commit()
    expected_ids = [_repository_test_uuid(number) for number in (4, 3, 2, 1)]
    repo = UserRepository(db_session)

    for caller_id in (person.id, str(person.id)):
        rows = await repo.get_user_access_logs(caller_id)
        assert [row.id for row in rows] == expected_ids

        row_self, row_other, row_own_other, row_removed = rows

        assert row_self.actor_user_id == person.id
        assert row_self.subject_user_id == person.id
        assert row_self.ip_address == "198.51.100.10"
        assert row_self.user_agent == "OwnBrowser/1.0"
        assert row_self.context == {"source": "self"}
        assert row_self.signature == "sig-own-self"

        assert row_other.actor_user_id is None
        assert row_other.subject_user_id == person.id
        assert row_other.resource_type == "profile"
        assert row_other.resource_id == str(person.id)
        assert row_other.action == "read"
        assert row_other.ip_address is None
        assert row_other.user_agent is None
        assert row_other.context is None
        assert row_other.signature is None

        assert row_own_other.actor_user_id == person.id
        assert row_own_other.subject_user_id == other.id
        assert row_own_other.ip_address == "198.51.100.11"
        assert row_own_other.user_agent == "OwnBrowser/2.0"
        assert row_own_other.context == {"source": "search"}
        assert row_own_other.signature == "sig-own-other"

        assert row_removed.actor_user_id is None
        assert row_removed.subject_user_id == person.id
        assert row_removed.resource_type == "profile"
        assert row_removed.resource_id == str(person.id)
        assert row_removed.action == "export"
        assert row_removed.ip_address is None
        assert row_removed.user_agent is None
        assert row_removed.context is None
        assert row_removed.signature is None

    first_page = await repo.get_user_access_logs(person.id, limit=2)
    assert [row.id for row in first_page] == expected_ids[:2]
    assert first_page[-1].actor_user_id is None
    assert first_page[-1].ip_address is None

    second_page = await repo.get_user_access_logs(
        person.id,
        limit=2,
        before_dt=first_page[-1].created_at,
        after_id=first_page[-1].id,
    )
    assert [row.id for row in second_page] == expected_ids[2:]
    assert second_page[0].actor_user_id == person.id
    assert second_page[0].context == {"source": "search"}
    assert second_page[1].actor_user_id is None
    assert second_page[1].context is None

    third_page = await repo.get_user_access_logs(
        person.id,
        limit=2,
        before_dt=second_page[-1].created_at,
        after_id=second_page[-1].id,
    )
    assert third_page == []

    assert not db_session.dirty
    await db_session.commit()
    db_session.expunge_all()

    stored = (
        (
            await db_session.execute(
                select(DataAccessLog).order_by(
                    DataAccessLog.created_at.desc(), DataAccessLog.id.desc()
                )
            )
        )
        .scalars()
        .all()
    )
    assert [
        (
            row.actor_user_id,
            row.subject_user_id,
            row.ip_address,
            row.user_agent,
            row.context,
            row.signature,
        )
        for row in stored
    ] == [
        (
            person.id,
            person.id,
            "198.51.100.10",
            "OwnBrowser/1.0",
            {"source": "self"},
            "sig-own-self",
        ),
        (
            other.id,
            person.id,
            "198.51.100.20",
            "OtherBrowser/9.0",
            {"operator": "other"},
            "sig-other",
        ),
        (
            person.id,
            other.id,
            "198.51.100.11",
            "OwnBrowser/2.0",
            {"source": "search"},
            "sig-own-other",
        ),
        (
            None,
            person.id,
            "198.51.100.30",
            "GoneBrowser/1.0",
            {"operator": "gone"},
            "sig-gone",
        ),
    ]


@pytest.mark.asyncio
async def test_access_logs_never_exceed_two_hundred(db_session, user_factory):
    person = await user_factory()
    db_session.add_all(
        [
            DataAccessLog(actor_user_id=person.id, resource_type="user", action="view")
            for _ in range(201)
        ]
    )
    await db_session.commit()
    repo = UserRepository(db_session)

    assert len(await repo.get_user_access_logs(person.id)) == 200
    assert len(await repo.get_user_access_logs(person.id, limit=1000)) == 200


def _private_records(owner_id, tag):
    """One of every record an account deletion erases."""
    moment = datetime.now(UTC)
    later = moment + timedelta(days=1)
    return [
        ActiveSession(user_id=owner_id, jti=f"erase-{tag}", expires_at=later),
        models.MfaChallenge(
            user_id=owner_id,
            challenge_type="totp",
            flow="login",
            session_identifier=f"binding-{tag}",
            client_fingerprint="fingerprint",
            method="totp",
            token_digest=f"challenge-{tag}",
            token_key_id="key",
            expires_at=later,
        ),
        models.MfaTotpEnrollment(user_id=owner_id, secret=secrets.token_urlsafe(24)),
        Notification(user_id=owner_id, title=f"Notice {tag}"),
        DataAccessLog(actor_user_id=owner_id, resource_type="user", action="view"),
        DataAccessLog(subject_user_id=owner_id, resource_type="user", action="view"),
        models.EmailChangeToken(
            user_id=owner_id,
            new_email=f"new-{tag}@example.com",
            token_hash=f"email-{tag}",
            expires_at=later,
        ),
        models.LoginHistory(user_id=owner_id, ip_address="127.0.0.1", status="success"),
        models.TrustedDevice(
            user_id=owner_id,
            token_hash=f"trusted-{tag}",
            token_key_id="key",
            binding_digest="binding",
            expires_at=later,
        ),
        models.KnownLoginDevice(
            user_id=owner_id, token_hash=f"known-{tag}", expires_at=later
        ),
        models.PushSubscription(
            user_id=owner_id,
            endpoint=f"https://push.example.com/{tag}",
            p256dh="public-part",
            auth="auth-part",
        ),
        models.UserPushTopic(user_id=owner_id, topics=["news"]),
        models.PasswordResetToken(
            user_id=owner_id, token_hash=f"reset-{tag}", expires_at=later
        ),
        models.RecoveryCode(user_id=owner_id, code_hash=f"recovery-{tag}"),
    ]


_ERASED_MODELS = (
    ActiveSession,
    models.MfaChallenge,
    models.MfaTotpEnrollment,
    Notification,
    models.EmailChangeToken,
    models.LoginHistory,
    models.TrustedDevice,
    models.KnownLoginDevice,
    models.PushSubscription,
    models.UserPushTopic,
    models.PasswordResetToken,
    models.RecoveryCode,
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("original_email", "erased_attempts"),
    [
        (None, {"by-account"}),
        ("", {"by-account"}),
        ("   ", {"by-account"}),
        ("  Leaver@Example.COM ", {"by-account", "by-address"}),
    ],
    ids=["no-address", "empty", "blank", "with-address"],
)
async def test_account_erasure_removes_only_that_persons_records(
    db_session, user_factory, original_email, erased_attempts
):
    leaver = await user_factory()
    other = await user_factory()
    attempts = [
        models.FailedLoginAttempt(user_id=leaver.id, email="alias@example.com"),
        models.FailedLoginAttempt(user_id=None, email="LEAVER@example.com"),
        models.FailedLoginAttempt(user_id=None, email=""),
        models.FailedLoginAttempt(user_id=other.id, email="other@example.com"),
    ]
    db_session.add_all(
        [
            *_private_records(leaver.id, "leaver"),
            *_private_records(other.id, "other"),
            *attempts,
        ]
    )
    await db_session.commit()

    await UserRepository(db_session).delete_sensitive_data(
        str(leaver.id), original_email=original_email
    )
    await db_session.commit()

    for model in _ERASED_MODELS:
        owners = (await db_session.execute(select(model.user_id))).scalars().all()
        assert owners == [other.id], model.__name__
    logs = (
        await db_session.execute(
            select(DataAccessLog.actor_user_id, DataAccessLog.subject_user_id)
        )
    ).all()
    assert len(logs) == 2
    assert {tuple(row) for row in logs} == {(other.id, None), (None, other.id)}
    names = {
        "alias@example.com": "by-account",
        "LEAVER@example.com": "by-address",
        "": "blank-address",
        "other@example.com": "someone-else",
    }
    left = (
        (await db_session.execute(select(models.FailedLoginAttempt.email)))
        .scalars()
        .all()
    )
    assert {names[email] for email in left} == set(names.values()) - erased_attempts


@pytest.mark.asyncio
async def test_search_by_name_pages_twenty_active_matches_with_their_factors(
    db_session, user_factory
):
    people = [
        await user_factory(full_name=f"Searchable Person {number:02d}")
        for number in range(22)
    ]
    await user_factory(full_name="Searchable Person gone", is_active=False)
    await user_factory(full_name="Unrelated")
    db_session.add_all(
        models.MfaTotpEnrollment(
            user_id=person.id,
            secret=secrets.token_hex(16),
            confirmed_at=datetime.now(UTC),
            is_active=True,
        )
        for person in people
    )
    await db_session.commit()
    db_session.expunge_all()
    repo = UserRepository(db_session)
    # PostgreSQL compares LIKE with case; make the SQLite database do the same.
    sqlite = db_session.get_bind().dialect.name == "sqlite"
    if sqlite:
        await db_session.execute(text("PRAGMA case_sensitive_like = ON"))
    try:
        first_page = await repo.search_by_name("  SEARCHABLE person ")
        rest = await repo.search_by_name("searchable person", skip=20)
        two = await repo.search_by_name("searchable person", limit=2)
    finally:
        if sqlite:
            await db_session.execute(text("PRAGMA case_sensitive_like = OFF"))

    assert len(first_page) == 20
    assert len(rest) == 2
    assert len(two) == 2
    assert {found.id for found in first_page + rest} == {person.id for person in people}
    assert all(len(found.totp_enrollments) == 1 for found in first_page)


@pytest.mark.asyncio
async def test_notifications_of_one_moment_come_newest_identifier_first(
    db_session, user_factory
):
    owner = await user_factory()
    moment = datetime(2026, 10, 17, 12, 0, tzinfo=UTC)
    for number in (202, 203, 201):
        db_session.add(
            Notification(
                id=_repository_test_uuid(number),
                user_id=owner.id,
                title=f"Repository notice {number}",
                created_at=moment,
            )
        )
        await db_session.flush()

    page = await UserRepository(db_session).get_user_notifications(owner.id)

    assert [row.id for row in page] == [
        _repository_test_uuid(203),
        _repository_test_uuid(202),
        _repository_test_uuid(201),
    ]


@pytest.mark.asyncio
async def test_email_lookups_ignore_case_and_return_only_that_account(
    db_session, user_factory
):
    owner = await user_factory(email="Owner.Mixed@Example.com")
    other = await user_factory(email="other.account@example.com")
    repo = UserRepository(db_session)

    typed = "  owner.MIXED@example.COM "
    assert (await repo.get_by_email(typed)).id == owner.id
    assert (await repo.get_auth_by_email(typed)).id == owner.id
    assert await repo.get_by_email("nobody@example.com") is None
    assert await repo.get_auth_by_email("nobody@example.com") is None
    assert [u.id for u in await repo.get_users_by_ids([other.id])] == [other.id]


@pytest.mark.asyncio
async def test_email_is_taken_only_by_another_account(db_session, user_factory):
    owner = await user_factory(email="Taken.Address@Example.com")
    other = await user_factory(email="second.address@example.com")
    repo = UserRepository(db_session)
    typed = "taken.ADDRESS@example.COM"

    assert await repo.check_email_exists(typed) is True
    assert await repo.check_email_exists("free@example.com") is False
    assert await repo.check_email_exists(typed, exclude_user_id=owner.id) is False
    assert await repo.check_email_exists(typed, exclude_user_id=str(owner.id)) is False
    assert await repo.check_email_exists(typed, exclude_user_id=other.id) is True
    assert await repo.check_email_exists(typed, exclude_user_id=str(other.id)) is True
    assert await repo.check_email_exists(typed, exclude_user_id="not-an-id") is False


@pytest.mark.asyncio
async def test_profile_update_still_reports_the_authenticator(
    async_client, user_factory, db_session
):
    """Authentication loads the account without its factors; the row read for the
    update must not keep that empty list, or Settings shows MFA as switched off."""
    user = await user_factory()
    enrollment = models.MfaTotpEnrollment(
        user_id=user.id,
        secret=pyotp.random_base32(),
        label="authenticator",
        is_active=True,
        confirmed_at=datetime.now(UTC),
    )
    db_session.add(enrollment)
    await db_session.commit()
    enrollment_id = enrollment.id
    token, _session = await create_access_token(str(user.id), db_session)

    response = await async_client.put(
        "/users/me",
        json={"about": "Changed"},
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 200
    assert [item["id"] for item in response.json()["totp_enrollments"]] == [
        str(enrollment_id)
    ]
    async with database.async_session() as other:
        kept = await other.get(models.MfaTotpEnrollment, enrollment_id)
        assert kept is not None
        assert kept.is_active


@pytest.mark.asyncio
async def test_avatar_removal_sees_an_avatar_saved_after_authentication(
    async_client, user_factory, db_session, monkeypatch
):
    """A second request of the same user saves an avatar while this one waits for
    the row lock: the locked read must work on that value, not on the old one."""
    user = await user_factory()
    user_id = user.id
    token, _session = await create_access_token(str(user_id), db_session)
    lock = UserRepository.get_orm_for_update_with_relations

    async def lock_after_the_other_request(repository, identity):
        async with database.async_session() as other:
            await other.execute(
                update(models.UserProfile)
                .where(models.UserProfile.user_id == user_id)
                .values(avatar_url="/static/avatars/saved-meanwhile.png")
            )
            await other.commit()
        return await lock(repository, identity)

    monkeypatch.setattr(
        UserRepository,
        "get_orm_for_update_with_relations",
        lock_after_the_other_request,
    )

    response = await async_client.delete(
        "/users/me/avatar", headers={"Authorization": f"Bearer {token}"}
    )

    assert response.status_code == 200
    assert response.json()["avatar_url"] is None
    async with database.async_session() as other:
        stored = await other.scalar(
            select(models.UserProfile.avatar_url).where(
                models.UserProfile.user_id == user_id
            )
        )
    assert stored is None
