"""Behavioral contracts for loading user relationships on demand."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import event, select, update

from app.models import (
    EducationPath,
    EmailChangeToken,
    MfaChallenge,
    MfaTotpEnrollment,
    RecoveryCode,
    User,
    UserPreferences,
    UserProfile,
)
from app.models.enums import UserRole
from app.models.user_loaders import (
    USER_AUTH_LOAD_OPTIONS,
    USER_AUTH_WITH_MFA_OPTIONS,
    USER_LIST_LOAD_OPTIONS,
    ensure_mfa_relationships_loaded,
)
from app.schemas.dtos import UserDTO

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


class _FixedRowResult:
    def __init__(self, row: tuple[object, ...]) -> None:
        self._row = row

    def one(self) -> tuple[object, ...]:
        return self._row


class _FixedRowSession:
    def __init__(self, row: tuple[object, ...]) -> None:
        self._row = row
        self.calls = 0

    async def execute(self, statement: object) -> _FixedRowResult:
        del statement
        self.calls += 1
        return _FixedRowResult(self._row)


@contextmanager
def _recorded_statements(db_session: AsyncSession) -> Iterator[list[str]]:
    engine = db_session.bind.sync_engine
    seen: list[str] = []

    def _record(
        conn: object,
        cursor: object,
        statement: str,
        parameters: object,
        context: object,
        executemany: bool,
    ) -> None:
        del conn, cursor, parameters, context, executemany
        seen.append(statement)

    event.listen(engine, "before_cursor_execute", _record)
    try:
        yield seen
    finally:
        event.remove(engine, "before_cursor_execute", _record)


async def _reload_user(
    db_session: AsyncSession, user_id: UUID, *options: object
) -> User:
    db_session.expunge_all()
    statement = select(User).where(User.id == user_id)
    if options:
        statement = statement.options(*options)
    return (await db_session.execute(statement)).scalar_one()


def _make_challenge(user_id: UUID) -> MfaChallenge:
    digest = uuid4().hex
    key_id = "primary"
    return MfaChallenge(
        user_id=user_id,
        challenge_type="totp_verify",
        flow="login",
        session_identifier=uuid4().hex,
        client_fingerprint=uuid4().hex,
        method="totp",
        token_digest=digest,
        token_key_id=key_id,
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )


def _make_email_change(user_id: UUID) -> EmailChangeToken:
    digest = uuid4().hex
    return EmailChangeToken(
        user_id=user_id,
        new_email=f"change-{uuid4().hex[:8]}@example.com",
        token_hash=digest,
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )


def _make_recovery_code(user_id: UUID) -> RecoveryCode:
    digest = uuid4().hex
    return RecoveryCode(user_id=user_id, code_hash=digest)


@pytest.mark.asyncio
async def test_ensure_mfa_relationships_loads_all_children_and_collections_cleanly(
    db_session: AsyncSession,
    user_factory,
    mfa_totp_enrollment_factory,
) -> None:
    owner = await user_factory(full_name="Loader Owner", timezone="Europe/Moscow")
    enrollment, _ = await mfa_totp_enrollment_factory(owner)
    challenge = _make_challenge(owner.id)
    email_change = _make_email_change(owner.id)
    recovery_code = _make_recovery_code(owner.id)
    db_session.add_all(
        [
            EducationPath(user_id=owner.id, institute="Engineering Faculty"),
            challenge,
            email_change,
            recovery_code,
        ]
    )
    await db_session.commit()

    owner_id = owner.id
    enrollment_id = enrollment.id
    challenge_id = challenge.id
    email_change_id = email_change.id
    recovery_code_id = recovery_code.id

    user = await _reload_user(db_session, owner_id)
    assert user.profile is None
    assert user.preferences is None
    assert user.education_path is None
    assert list(user.totp_enrollments) == []
    assert list(user.mfa_challenges) == []
    assert list(user.email_change_tokens) == []
    assert list(user.recovery_codes) == []

    with _recorded_statements(db_session) as statements:
        loaded = await ensure_mfa_relationships_loaded(db_session, user)

    assert loaded is user
    assert len(statements) == 5
    assert user.profile is not None
    assert user.profile.full_name == "Loader Owner"
    assert user.preferences is not None
    assert user.preferences.timezone == "Europe/Moscow"
    assert user.education_path is not None
    assert user.education_path.institute == "Engineering Faculty"
    assert [item.id for item in user.totp_enrollments] == [enrollment_id]
    assert [item.id for item in user.mfa_challenges] == [challenge_id]
    assert [item.id for item in user.email_change_tokens] == [email_change_id]
    assert [item.id for item in user.recovery_codes] == [recovery_code_id]
    assert not db_session.dirty


@pytest.mark.asyncio
async def test_ensure_mfa_relationships_handles_absent_optional_children(
    db_session: AsyncSession,
) -> None:
    user_marker = uuid4().hex
    owner = User(
        email=f"bare-{user_marker}@example.com",
        hashed_password=user_marker,
    )
    db_session.add(owner)
    await db_session.commit()
    owner_id = owner.id

    user = await _reload_user(db_session, owner_id)
    with _recorded_statements(db_session) as statements:
        loaded = await ensure_mfa_relationships_loaded(
            db_session, user, ("preferences", "profile", "education_path")
        )

    assert loaded is user
    assert len(statements) == 1
    assert user.preferences is None
    assert user.profile is None
    assert user.education_path is None
    assert not db_session.dirty


@pytest.mark.asyncio
async def test_ensure_mfa_relationships_refreshes_stale_rows_despite_loaded_flag(
    db_session: AsyncSession,
    user_factory,
    mfa_totp_enrollment_factory,
) -> None:
    owner = await user_factory(full_name="Before Update", timezone="UTC")
    enrollment, _ = await mfa_totp_enrollment_factory(owner)
    db_session.add(EducationPath(user_id=owner.id, institute="Old Institute"))
    await db_session.commit()
    owner_id = owner.id
    enrollment_id = enrollment.id

    user = await _reload_user(db_session, owner_id, *USER_AUTH_WITH_MFA_OPTIONS)
    profile = user.profile
    preferences = user.preferences
    education_path = user.education_path
    factor = user.totp_enrollments[0]
    assert profile is not None
    assert preferences is not None
    assert education_path is not None

    # Simulate an older cached flag while the underlying rows change.
    user._mfa_loaded = True
    await db_session.execute(
        update(UserProfile)
        .where(UserProfile.user_id == owner_id)
        .values(full_name="After Update")
        .execution_options(synchronize_session=False)
    )
    await db_session.execute(
        update(UserPreferences)
        .where(UserPreferences.user_id == owner_id)
        .values(timezone="Asia/Tokyo")
        .execution_options(synchronize_session=False)
    )
    await db_session.execute(
        update(EducationPath)
        .where(EducationPath.user_id == owner_id)
        .values(institute="New Institute")
        .execution_options(synchronize_session=False)
    )
    await db_session.execute(
        update(MfaTotpEnrollment)
        .where(MfaTotpEnrollment.id == enrollment_id)
        .values(revoked_at=datetime.now(UTC))
        .execution_options(synchronize_session=False)
    )

    loaded = await ensure_mfa_relationships_loaded(db_session, user)

    assert loaded is user
    assert user.profile is profile
    assert profile.full_name == "After Update"
    assert user.preferences is preferences
    assert preferences.timezone == "Asia/Tokyo"
    assert user.education_path is education_path
    assert education_path.institute == "New Institute"
    assert user.totp_enrollments == [factor]
    assert factor.revoked_at is not None
    assert not db_session.dirty


@pytest.mark.asyncio
async def test_ensure_mfa_relationships_respects_empty_and_subset_requests(
    db_session: AsyncSession,
    user_factory,
) -> None:
    owner = await user_factory(full_name="Subset Owner", timezone="Europe/London")
    recovery_code = _make_recovery_code(owner.id)
    db_session.add_all(
        [
            EducationPath(user_id=owner.id, institute="Math Institute"),
            recovery_code,
        ]
    )
    await db_session.commit()
    owner_id = owner.id
    recovery_code_id = recovery_code.id

    user = await _reload_user(db_session, owner_id, *USER_LIST_LOAD_OPTIONS)
    with _recorded_statements(db_session) as empty_statements:
        same = await ensure_mfa_relationships_loaded(db_session, user, ())

    assert same is user
    assert empty_statements == []

    with _recorded_statements(db_session) as subset_statements:
        loaded = await ensure_mfa_relationships_loaded(
            db_session, user, ("education_path", "recovery_codes")
        )

    assert loaded is user
    assert len(subset_statements) == 2
    assert user.profile is not None
    assert user.profile.full_name == "Subset Owner"
    assert user.preferences is None
    assert user.education_path is not None
    assert user.education_path.institute == "Math Institute"
    assert [item.id for item in user.recovery_codes] == [recovery_code_id]
    assert not db_session.dirty


@pytest.mark.asyncio
async def test_ensure_mfa_relationships_handles_collections_only_request(
    db_session: AsyncSession,
    user_factory,
) -> None:
    owner = await user_factory(full_name="Collection Owner")
    challenge = _make_challenge(owner.id)
    recovery_code = _make_recovery_code(owner.id)
    db_session.add_all([challenge, recovery_code])
    await db_session.commit()
    owner_id = owner.id
    challenge_id = challenge.id
    recovery_code_id = recovery_code.id

    user = await _reload_user(db_session, owner_id)
    with _recorded_statements(db_session) as statements:
        loaded = await ensure_mfa_relationships_loaded(
            db_session, user, ("mfa_challenges", "recovery_codes")
        )

    assert loaded is user
    assert len(statements) == 2
    assert user.profile is None
    assert [item.id for item in user.mfa_challenges] == [challenge_id]
    assert [item.id for item in user.recovery_codes] == [recovery_code_id]
    assert not db_session.dirty


@pytest.mark.asyncio
async def test_ensure_mfa_relationships_returns_none_dto_and_non_orm_unchanged(
    db_session: AsyncSession,
) -> None:
    dto = UserDTO(
        id=uuid4(),
        email="dto-owner@example.com",
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
        mfa_required=False,
        mfa_default_method=None,
        mfa_last_verified_at=None,
        created_at=None,
    )
    plain_object = SimpleNamespace(id=uuid4())
    mapping_object = {"id": 1}

    with _recorded_statements(db_session) as statements:
        assert await ensure_mfa_relationships_loaded(db_session, None) is None
        assert await ensure_mfa_relationships_loaded(db_session, dto) is dto
        assert (
            await ensure_mfa_relationships_loaded(db_session, plain_object)
            is plain_object
        )
        assert (
            await ensure_mfa_relationships_loaded(db_session, mapping_object)
            is mapping_object
        )

    assert statements == []


@pytest.mark.asyncio
async def test_ensure_mfa_relationships_rejects_unknown_names_without_querying(
    db_session: AsyncSession,
    user_factory,
) -> None:
    owner = await user_factory(full_name="Guard Owner")
    owner_id = owner.id
    user = await _reload_user(db_session, owner_id)

    with (
        _recorded_statements(db_session) as statements,
        pytest.raises(
            ValueError,
            match=r"^Unsupported user relationships: \['login_history', 'sessions'\]$",
        ),
    ):
        await ensure_mfa_relationships_loaded(
            db_session, user, ("profile", "sessions", "login_history")
        )

    assert statements == []
    assert user.profile is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("row", "expected_match"),
    [
        ((None,), "shorter"),
        ((None, None, None), "longer"),
    ],
    ids=["shorter-row", "longer-row"],
)
async def test_ensure_mfa_relationships_rejects_mismatched_child_row_arity(
    db_session: AsyncSession,
    user_factory,
    row: tuple[object, ...],
    expected_match: str,
) -> None:
    owner = await user_factory(full_name="Arity Owner")
    owner_id = owner.id
    user = await _reload_user(db_session, owner_id, *USER_AUTH_LOAD_OPTIONS)
    stub_db = _FixedRowSession(row)

    with pytest.raises(ValueError, match=expected_match):
        await ensure_mfa_relationships_loaded(stub_db, user, ("preferences", "profile"))

    assert stub_db.calls == 1
    if expected_match == "shorter":
        assert user.profile is not None
        assert user.profile.full_name == "Arity Owner"
