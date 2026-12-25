from __future__ import annotations

import secrets
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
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
from app.repositories.user_repository import UserRepository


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
        session(2, cutoff - timedelta(minutes=1)),
        session(3, cutoff - timedelta(minutes=1)),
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
        notification(102, cutoff - timedelta(minutes=1)),
        notification(103, cutoff - timedelta(minutes=1)),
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
