"""State changes and guards of the account-level second-factor helpers."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select
from sqlalchemy.orm import (
    immediateload,
    joinedload,
    lazyload,
    selectinload,
    subqueryload,
)

from app.auth.mfa import lifecycle
from app.models import (
    ActiveSession,
    EmailChangeToken,
    MfaChallenge,
    MfaTotpEnrollment,
    PasswordResetToken,
    RecoveryCode,
    TrustedDevice,
    User,
)
from app.models.user_loaders import ensure_mfa_relationships_loaded
from app.schemas.dtos import UserDTO
from tests.helpers.synthetic_credentials import make_test_totp_secret

pytestmark = pytest.mark.anyio


@pytest.fixture(autouse=True)
def revocation_store(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    revoke = AsyncMock()
    monkeypatch.setattr(
        "app.services.auth.redis_session.RedisSessionService.revoke_session", revoke
    )
    return revoke


def _unique() -> str:
    return uuid.uuid4().hex


def _later() -> datetime:
    return datetime.now(UTC) + timedelta(hours=1)


async def _add(db: Any, row: Any) -> Any:
    db.add(row)
    await db.flush()
    return row


async def _account(db: Any, **values: Any) -> User:
    return await _add(
        db, User(email=f"{_unique()}@example.com", hashed_password=_unique(), **values)
    )


async def _factor(db: Any, user: User, **values: Any) -> MfaTotpEnrollment:
    fields: dict[str, Any] = {
        "is_active": True,
        "confirmed_at": datetime.now(UTC),
        "revoked_at": None,
    }
    fields.update(values)
    row = MfaTotpEnrollment(user_id=user.id, secret=make_test_totp_secret(), **fields)
    return await _add(db, row)


async def _session(db: Any, user: User, **values: Any) -> ActiveSession:
    row = ActiveSession(
        user_id=user.id,
        jti=_unique(),
        signing_key=_unique(),
        expires_at=_later(),
        **values,
    )
    return await _add(db, row)


async def _device(db: Any, user: User) -> None:
    await _add(
        db,
        TrustedDevice(
            user_id=user.id,
            token_hash=_unique(),
            token_key_id="test",
            binding_digest=_unique(),
            expires_at=_later(),
        ),
    )


async def _challenge(db: Any, user: User) -> None:
    await _add(
        db,
        MfaChallenge(
            user_id=user.id,
            challenge_type="totp",
            flow="login",
            session_identifier=_unique(),
            client_fingerprint=_unique(),
            method="totp",
            token_digest=_unique(),
            token_key_id="test",
            expires_at=_later(),
        ),
    )


async def _recovery_code(db: Any, user: User) -> None:
    await _add(db, RecoveryCode(user_id=user.id, code_hash=_unique()))


async def _links(db: Any, user: User) -> tuple[uuid.UUID, uuid.UUID]:
    reset = await _add(
        db,
        PasswordResetToken(user_id=user.id, token_hash=_unique(), expires_at=_later()),
    )
    change = await _add(
        db,
        EmailChangeToken(
            user_id=user.id,
            new_email=f"{_unique()}@example.com",
            token_hash=_unique(),
            expires_at=_later(),
        ),
    )
    return reset.id, change.id


async def _column(db: Any, column: Any, *where: Any) -> list[Any]:
    return list((await db.execute(select(column).where(*where))).scalars())


async def _count(db: Any, model: Any, user: User) -> int:
    return len(await _column(db, model.id, model.user_id == user.id))


async def _reload(db: Any, user_id: uuid.UUID, *options: Any) -> User:
    db.expunge_all()
    statement = select(User).where(User.id == user_id).options(*options)
    return (await db.execute(statement)).unique().scalar_one()


# Guard of the synchronous factor check


@pytest.mark.parametrize(
    "loader",
    [selectinload, joinedload, subqueryload, immediateload],
    ids=["selectin", "joined", "subquery", "immediate"],
)
async def test_empty_factor_list_counts_when_it_was_loaded_on_purpose(
    db_session, loader
) -> None:
    user_id = (await _account(db_session)).id

    user = await _reload(db_session, user_id, loader(User.totp_enrollments))

    assert lifecycle.user_has_confirmed_interactive_factor(user) is False


@pytest.mark.parametrize(
    "options",
    [
        (),
        (lazyload(User.totp_enrollments),),
        (selectinload(User.mfa_challenges),),
    ],
    ids=["no-option", "lazy-option", "other-relationship"],
)
async def test_empty_factor_list_that_was_never_loaded_is_refused(
    db_session, options
) -> None:
    user_id = (await _account(db_session)).id
    user = await _reload(db_session, user_id, *options)

    with pytest.raises(
        RuntimeError, match=rf"totp_enrollments.* on User\(id={user_id}\)"
    ):
        lifecycle.user_has_confirmed_interactive_factor(user)


def test_account_without_any_factor_state_is_refused() -> None:
    user = User(id=uuid.uuid4(), email="owner@example.com")

    with pytest.raises(
        RuntimeError, match=rf"totp_enrollments not loaded on User\(id={user.id}\)"
    ):
        lifecycle.user_has_confirmed_interactive_factor(user)


async def test_factor_list_written_or_loaded_by_the_helper_counts(db_session) -> None:
    user_id = (await _account(db_session)).id

    written = await _reload(db_session, user_id)
    written.totp_enrollments = []
    assert lifecycle.user_has_confirmed_interactive_factor(written) is False

    plain = await _reload(db_session, user_id)
    loaded = await ensure_mfa_relationships_loaded(db_session, plain)
    assert lifecycle.user_has_confirmed_interactive_factor(loaded) is False


def test_factor_without_confirmation_or_revocation_fields() -> None:
    unconfirmed = SimpleNamespace(totp_enrollments=[SimpleNamespace()])
    confirmed = SimpleNamespace(
        totp_enrollments=[SimpleNamespace(confirmed_at=datetime.now(UTC))]
    )

    assert lifecycle.user_has_confirmed_interactive_factor(unconfirmed) is False
    assert lifecycle.user_has_confirmed_interactive_factor(confirmed) is True


# Which factors an account has


async def test_factors_are_looked_up_when_the_account_carries_none(db_session) -> None:
    owner = await _account(db_session)
    await _factor(db_session, owner)
    bare = SimpleNamespace(id=owner.id, email_mfa_enabled_at=None)
    stranger = SimpleNamespace(id=uuid.uuid4(), email_mfa_enabled_at=None)

    assert await lifecycle.has_totp_enabled(db_session, bare) is True
    assert await lifecycle.user_has_active_factor(db_session, bare) is True
    assert await lifecycle.has_totp_enabled(db_session, stranger) is False
    assert await lifecycle.user_has_active_factor(db_session, stranger) is False


@pytest.mark.parametrize(
    "values",
    [{"confirmed_at": None, "is_active": False}, {"revoked_at": datetime.now(UTC)}],
    ids=["unconfirmed", "revoked"],
)
async def test_stored_factor_that_is_not_usable_does_not_count(
    db_session, values
) -> None:
    owner = await _account(db_session)
    await _factor(db_session, owner, **values)
    bare = SimpleNamespace(id=owner.id, email_mfa_enabled_at=None)

    assert await lifecycle.has_totp_enabled(db_session, bare) is False
    assert await lifecycle.user_has_active_factor(db_session, bare) is False


async def test_factors_carried_by_the_account_are_used_as_they_are(db_session) -> None:
    factor = SimpleNamespace(
        confirmed_at=datetime.now(UTC), revoked_at=None, is_active=True
    )
    user = SimpleNamespace(
        id=uuid.uuid4(), totp_enrollments=[factor], email_mfa_enabled_at=None
    )

    assert await lifecycle.has_totp_enabled(db_session, user) is True
    assert await lifecycle.user_has_active_factor(db_session, user) is True


# Preferred method


@pytest.mark.parametrize(
    ("totp", "email", "before", "method"),
    [
        (True, False, (None, False), "totp"),
        (True, True, ("email_otp", True), "totp"),
        (False, True, (None, False), "email_otp"),
        (False, False, ("totp", True), None),
        (True, False, ("totp", False), "totp"),
        (False, False, (None, True), None),
    ],
    ids=["first-totp", "totp-wins", "email", "none", "flag-only", "stale-flag"],
)
async def test_preferred_method_follows_the_available_factors(
    db_session, totp, email, before, method
) -> None:
    user = await _account(
        db_session,
        mfa_default_method=before[0],
        mfa_required=before[1],
        email_mfa_enabled_at=datetime.now(UTC) if email else None,
    )
    other = await _account(db_session, mfa_default_method="kept", mfa_required=True)
    if totp:
        await _factor(db_session, user)
        await _factor(db_session, user)

    result = await lifecycle.refresh_user_mfa_preferences(db_session, user=user)

    assert result == method
    assert (user.mfa_default_method, user.mfa_required) == (method, method is not None)
    stored = await _reload(db_session, user.id)
    assert (stored.mfa_default_method, stored.mfa_required) == (
        method,
        method is not None,
    )
    untouched = await _reload(db_session, other.id)
    assert (untouched.mfa_default_method, untouched.mfa_required) == ("kept", True)


# Revocation of sessions and mailed links


async def test_factor_change_revokes_every_other_session_of_that_account(
    db_session,
) -> None:
    user = await _account(db_session)
    other = await _account(db_session)
    current = await _session(db_session, user)
    sibling = await _session(db_session, user)
    foreign = await _session(db_session, other)
    old_key = sibling.signing_key
    reset_id, change_id = await _links(db_session, user)
    foreign_reset, foreign_change = await _links(db_session, other)

    pending = await lifecycle.revoke_sibling_sessions_for_factor_change(
        db_session, user_id=user.id, current_session_id=current.id
    )

    assert [item.jti for item in pending] == [sibling.jti]
    assert sibling.revoked_at is not None
    assert sibling.signing_key != old_key
    # 32 random bytes in URL-safe base64.
    assert len(sibling.signing_key) == 43
    assert current.revoked_at is None
    assert foreign.revoked_at is None
    used = PasswordResetToken.used
    assert await _column(db_session, used, PasswordResetToken.id == reset_id) == [True]
    assert await _column(db_session, used, PasswordResetToken.id == foreign_reset) == [
        False
    ]
    used = EmailChangeToken.used
    assert await _column(db_session, used, EmailChangeToken.id == change_id) == [True]
    assert await _column(db_session, used, EmailChangeToken.id == foreign_change) == [
        False
    ]


async def test_disabling_email_factor_affects_only_that_account(db_session) -> None:
    enabled = datetime.now(UTC)
    user = await _account(
        db_session,
        email_mfa_enabled_at=enabled,
        mfa_default_method="email_otp",
        mfa_required=True,
        mfa_epoch=4,
    )
    other = await _account(db_session, email_mfa_enabled_at=enabled, mfa_epoch=4)
    session = await _session(db_session, user)
    await _device(db_session, user)
    await _device(db_session, other)

    pending = await lifecycle.disable_email_mfa(db_session, user=user)

    assert [item.jti for item in pending] == [session.jti]
    assert user.email_mfa_enabled_at is None
    assert (user.mfa_default_method, user.mfa_required, user.mfa_epoch) == (
        None,
        False,
        5,
    )
    assert await _count(db_session, TrustedDevice, user) == 0
    assert await _count(db_session, TrustedDevice, other) == 1
    stored = await _reload(db_session, user.id)
    assert (stored.email_mfa_enabled_at, stored.mfa_epoch) == (None, 5)
    untouched = await _reload(db_session, other.id)
    assert untouched.email_mfa_enabled_at is not None
    assert untouched.mfa_epoch == 4


# Reset of all factors

_OWNED = (MfaTotpEnrollment, TrustedDevice, MfaChallenge, RecoveryCode)


async def _fill(db: Any, user: User, counts: tuple[int, int, int, int]) -> None:
    makers = (_factor, _device, _challenge, _recovery_code)
    for maker, count in zip(makers, counts, strict=True):
        for _ in range(count):
            await maker(db, user)


@pytest.mark.parametrize("by_id", [False, True], ids=["by-account", "by-id"])
async def test_reset_removes_the_factors_of_one_account(db_session, by_id) -> None:
    now = datetime.now(UTC)
    user = await _account(
        db_session,
        mfa_required=True,
        mfa_default_method="totp",
        mfa_last_verified_at=now,
        email_mfa_enabled_at=now,
        mfa_epoch=7,
    )
    other = await _account(db_session, mfa_epoch=7, mfa_required=True)
    await _fill(db_session, user, (2, 3, 4, 5))
    await _fill(db_session, other, (1, 1, 1, 1))
    session = await _session(db_session, user)
    target = {"user_id": user.id} if by_id else {"user": user}

    stats = await lifecycle.reset_user_mfa(db_session, **target)

    assert (
        stats.totp_deleted,
        stats.trusted_devices_revoked,
        stats.challenges_revoked,
        stats.recovery_codes_deleted,
    ) == (2, 3, 4, 5)
    assert stats.fields_cleared is True
    assert [item.jti for item in stats.session_revocations] == [session.jti]
    if not by_id:
        assert (user.mfa_required, user.mfa_default_method) == (False, None)
        assert (user.mfa_last_verified_at, user.email_mfa_enabled_at) == (None, None)
        assert user.mfa_epoch == 8
        assert user.trusted_devices == []
    assert [await _count(db_session, model, user) for model in _OWNED] == [0] * 4
    assert [await _count(db_session, model, other) for model in _OWNED] == [1] * 4
    stored = await _reload(db_session, user.id)
    assert (stored.mfa_required, stored.mfa_default_method) == (False, None)
    assert (stored.mfa_last_verified_at, stored.email_mfa_enabled_at) == (None, None)
    assert stored.mfa_epoch == 8
    untouched = await _reload(db_session, other.id)
    assert (untouched.mfa_required, untouched.mfa_epoch) == (True, 7)


async def test_reset_of_a_fresh_account_counts_from_zero(db_session) -> None:
    user = await _account(db_session, mfa_epoch=0)

    stats = await lifecycle.reset_user_mfa(db_session, user=user)

    assert (stats.totp_deleted, stats.recovery_codes_deleted) == (0, 0)
    assert stats.fields_cleared is True
    assert user.mfa_epoch == 1


async def test_reset_of_a_missing_account_changes_nothing(db_session) -> None:
    gone = SimpleNamespace(id=uuid.uuid4())

    stats = await lifecycle.reset_user_mfa(db_session, user=gone)

    assert stats.changed is False
    assert gone.mfa_epoch == 1


async def test_reset_needs_an_account(db_session) -> None:
    with pytest.raises(ValueError, match=r"^Either user or user_id must be provided$"):
        await lifecycle.reset_user_mfa(db_session)


# Recording a completed second step


async def test_success_is_stored_on_the_account_and_the_session(db_session) -> None:
    user = await _account(db_session, mfa_epoch=3)
    other = await _account(db_session, mfa_epoch=9)
    session = await _session(db_session, user, mfa_required=True)
    session_id = session.id
    # The request may hold a detached session row: the statement itself has to
    # write every column, not a later flush of this instance.
    db_session.expunge(session)
    method = "m" * 70
    started = datetime.now(UTC)

    result = await lifecycle.record_mfa_success(
        db_session, user=user, session=session, method=method
    )

    assert result is user
    assert user.mfa_epoch == 3
    assert user.mfa_last_verified_at >= started
    assert session.mfa_completed_at == user.mfa_last_verified_at
    assert session.mfa_verified_at == user.mfa_last_verified_at
    assert (session.mfa_required, session.mfa_method, session.mfa_epoch) == (
        False,
        "m" * 64,
        3,
    )
    db_session.expunge_all()
    row = (
        await db_session.execute(
            select(ActiveSession).where(ActiveSession.id == session_id)
        )
    ).scalar_one()
    assert row.mfa_completed_at is not None
    assert row.mfa_verified_at is not None
    assert (row.mfa_required, row.mfa_method, row.mfa_epoch) == (False, "m" * 64, 3)
    assert (await _reload(db_session, user.id)).mfa_last_verified_at is not None
    assert (await _reload(db_session, other.id)).mfa_last_verified_at is None


@pytest.mark.parametrize("with_session", [False, True], ids=["alone", "session"])
async def test_success_for_a_transfer_object_returns_an_updated_copy(
    db_session, with_session
) -> None:
    user = await _account(db_session, mfa_epoch=3)
    session = await _session(db_session, user) if with_session else None
    dto = UserDTO.model_validate(user).model_copy(update={"mfa_epoch": 1})
    started = datetime.now(UTC)

    result = await lifecycle.record_mfa_success(
        db_session, user=dto, session=session, method="totp"
    )

    assert result is not dto
    assert result.mfa_last_verified_at >= started
    assert result.mfa_epoch == (3 if with_session else 1)


async def test_success_needs_an_existing_account_and_a_live_session(
    db_session,
) -> None:
    missing = User(id=uuid.uuid4(), email="gone@example.com")
    with pytest.raises(
        RuntimeError, match=r"^Cannot record MFA success for a missing user$"
    ):
        await lifecycle.record_mfa_success(
            db_session, user=missing, session=None, method="totp"
        )

    user = await _account(db_session)
    revoked = await _session(db_session, user, revoked_at=datetime.now(UTC))
    with pytest.raises(
        RuntimeError, match=r"^Cannot record MFA success for an inactive session$"
    ):
        await lifecycle.record_mfa_success(
            db_session, user=user, session=revoked, method="totp"
        )
