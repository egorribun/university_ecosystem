import re
import secrets
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest
from sqlalchemy import event, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import mfa
from app.auth.mfa import recovery
from app.auth.security import get_password_hash
from app.models import RecoveryCode, User
from app.services.audit_service import SecurityEvent


def _for_postgresql(statement) -> str:
    return str(statement.compile(dialect=postgresql.dialect()))


@contextmanager
def _recorded_statements(db_session: AsyncSession):
    statements: list = []

    def record(state):
        statements.append(state.statement)

    event.listen(db_session.sync_session, "do_orm_execute", record)
    try:
        yield statements
    finally:
        event.remove(db_session.sync_session, "do_orm_execute", record)


@pytest.fixture
async def unit_user_mfa(db_session: AsyncSession) -> User:
    """User with MFA setup."""
    email = f"user_{secrets.token_hex(4)}@example.com"
    user = User(
        email=email,
        hashed_password=await get_password_hash("Qw8!zXc4Vb7@"),
        is_active=True,
    )
    db_session.add(user)
    await db_session.commit()
    await db_session.refresh(user)

    # Enroll TOTP
    enrollment, _, _ = await mfa.start_totp_enrollment(
        db_session, user=user, locale="en"
    )
    enrollment.confirmed_at = datetime.now(UTC)
    enrollment.is_active = True
    user.mfa_required = True
    user.mfa_default_method = mfa.MFA_METHOD_TOTP
    await db_session.commit()
    await db_session.refresh(user)
    return user


async def test_generate_recovery_codes_unit(
    db_session: AsyncSession, unit_user_mfa: User
):
    """Unit test for generating recovery codes."""
    codes = await mfa.generate_recovery_codes(
        db_session,
        user=unit_user_mfa,
        fresh_mfa_verified_at=datetime.now(UTC),
    )

    assert len(codes) == 10

    # Verify DB
    user_codes = (
        (
            await db_session.execute(
                select(mfa.RecoveryCode).where(
                    mfa.RecoveryCode.user_id == unit_user_mfa.id
                )
            )
        )
        .scalars()
        .all()
    )

    assert len(user_codes) == 10
    assert not any(c.is_used for c in user_codes)

    # Verify hash — codes are hashed from dash-free canonical form

    from app.auth.security import verify_password

    # Check that at least one code matches using the normalized (dash-free) form
    canonical = codes[0].replace("-", "")
    match = None
    for c in user_codes:
        if await verify_password(canonical, c.code_hash):
            match = c
            break
    assert match is not None


async def test_verify_recovery_code_unit(db_session: AsyncSession, unit_user_mfa: User):
    """Unit test for verifying codes."""
    codes = await mfa.generate_recovery_codes(
        db_session,
        user=unit_user_mfa,
        fresh_mfa_verified_at=datetime.now(UTC),
    )
    valid_code = codes[0]

    # Verify success
    verified = await mfa.verify_recovery_code(
        db_session, user=unit_user_mfa, code=valid_code
    )
    assert verified is True

    # Verify DB marked used
    user_codes = (
        (
            await db_session.execute(
                select(mfa.RecoveryCode).where(
                    mfa.RecoveryCode.user_id == unit_user_mfa.id
                )
            )
        )
        .scalars()
        .all()
    )
    # Find the used one
    used = [c for c in user_codes if c.is_used]
    assert len(used) == 1

    # Verify reuse fails
    verified_reuse = await mfa.verify_recovery_code(
        db_session, user=unit_user_mfa, code=valid_code
    )
    assert verified_reuse is False

    # Verify invalid fails
    verified_invalid = await mfa.verify_recovery_code(
        db_session, user=unit_user_mfa, code="invalid"
    )
    assert verified_invalid is False


async def test_invalidation_unit(db_session: AsyncSession, unit_user_mfa: User):
    """Unit test: generating new codes invalidates old ones."""
    fresh = datetime.now(UTC)
    codes1 = await mfa.generate_recovery_codes(
        db_session, user=unit_user_mfa, fresh_mfa_verified_at=fresh
    )
    codes2 = await mfa.generate_recovery_codes(
        db_session, user=unit_user_mfa, fresh_mfa_verified_at=fresh
    )

    # Try verifying code from batch 1
    verified = await mfa.verify_recovery_code(
        db_session, user=unit_user_mfa, code=codes1[0]
    )
    assert verified is False

    # Try verifying code from batch 2
    verified2 = await mfa.verify_recovery_code(
        db_session, user=unit_user_mfa, code=codes2[0]
    )
    assert verified2 is True


_NOW = datetime(2026, 3, 1, 12, 0, tzinfo=UTC)


@pytest.fixture
def frozen_now(monkeypatch: pytest.MonkeyPatch) -> datetime:
    monkeypatch.setattr(recovery, "_utcnow", lambda: _NOW)
    return _NOW


@pytest.fixture
async def other_user(db_session: AsyncSession) -> User:
    user = User(
        email=f"user_{secrets.token_hex(4)}@example.com",
        hashed_password=await get_password_hash("Qw8!zXc4Vb7@"),
        is_active=True,
    )
    db_session.add(user)
    await db_session.commit()
    await db_session.refresh(user)
    return user


async def _stored(db: AsyncSession, user: User) -> list[RecoveryCode]:
    result = await db.execute(
        select(RecoveryCode).where(RecoveryCode.user_id == user.id)
    )
    return list(result.scalars().all())


@pytest.mark.parametrize(
    "verified_at",
    [
        None,
        _NOW - timedelta(minutes=5, seconds=1),
        (_NOW - timedelta(minutes=5, seconds=1)).replace(tzinfo=None),
    ],
    ids=["missing", "stale", "stale-naive-utc"],
)
async def test_regeneration_without_fresh_mfa_changes_nothing(
    db_session: AsyncSession,
    unit_user_mfa: User,
    frozen_now: datetime,
    verified_at: datetime | None,
):
    db_session.add(RecoveryCode(user_id=unit_user_mfa.id, code_hash="kept"))
    await db_session.commit()

    with pytest.raises(PermissionError) as rejected:
        await mfa.generate_recovery_codes(
            db_session, user=unit_user_mfa, fresh_mfa_verified_at=verified_at
        )

    assert str(rejected.value) == "fresh MFA verification required"
    rows = await _stored(db_session, unit_user_mfa)
    assert [row.code_hash for row in rows] == ["kept"]


async def test_codes_show_every_random_byte_in_four_hex_groups(
    db_session: AsyncSession,
    unit_user_mfa: User,
    frozen_now: datetime,
    monkeypatch: pytest.MonkeyPatch,
):
    drawn: list[str] = []
    real_token_hex = secrets.token_hex

    def record(nbytes: int | None = None) -> str:
        drawn.append(real_token_hex(nbytes))
        return drawn[-1]

    monkeypatch.setattr(recovery.secrets, "token_hex", record)

    # Exactly five minutes old is still fresh.
    codes = await mfa.generate_recovery_codes(
        db_session,
        user=unit_user_mfa,
        fresh_mfa_verified_at=_NOW - timedelta(minutes=5),
    )

    assert len(set(codes)) == 10
    for code in codes:
        assert re.fullmatch(r"[0-9A-F]{4}(-[0-9A-F]{4}){3}", code)
    assert [code.replace("-", "") for code in codes] == [t.upper() for t in drawn]
    rows = await _stored(db_session, unit_user_mfa)
    assert [row.is_used for row in rows] == [False] * 10
    assert [row.used_at for row in rows] == [None] * 10


async def test_regeneration_locks_the_owner_row_before_it_replaces_codes(
    db_session: AsyncSession, unit_user_mfa: User, other_user: User
):
    with _recorded_statements(db_session) as statements:
        await mfa.generate_recovery_codes(
            db_session,
            user=unit_user_mfa,
            fresh_mfa_verified_at=datetime.now(UTC),
        )

    # SQLite has no row locks, so the statement is compiled for PostgreSQL.
    assert _for_postgresql(statements[0]).endswith("FOR UPDATE")
    locked = (await db_session.execute(statements[0])).scalars().all()
    assert locked == [unit_user_mfa.id]
    assert statements[1].is_delete


async def test_a_code_is_checked_only_after_its_row_is_locked(
    db_session: AsyncSession,
    unit_user_mfa: User,
    monkeypatch: pytest.MonkeyPatch,
):
    codes = await mfa.generate_recovery_codes(
        db_session,
        user=unit_user_mfa,
        fresh_mfa_verified_at=datetime.now(UTC),
    )
    locks_at_each_check: list[bool] = []
    real_verify = recovery.verify_password

    with _recorded_statements(db_session) as statements:

        async def verify(plain: str, hashed: str) -> bool:
            locks_at_each_check.append(
                any(_for_postgresql(s).endswith("FOR UPDATE") for s in statements)
            )
            return await real_verify(plain, hashed)

        monkeypatch.setattr(recovery, "verify_password", verify)
        assert await mfa.verify_recovery_code(
            db_session, user=unit_user_mfa, code=codes[0]
        )

    assert locks_at_each_check == [True] * 10


async def test_using_a_code_stamps_it_and_audits_how_many_are_left(
    db_session: AsyncSession,
    unit_user_mfa: User,
    frozen_now: datetime,
    monkeypatch: pytest.MonkeyPatch,
):
    codes = await mfa.generate_recovery_codes(
        db_session, user=unit_user_mfa, fresh_mfa_verified_at=_NOW
    )
    audit = MagicMock()
    monkeypatch.setattr(recovery, "_audit", audit)

    assert await mfa.verify_recovery_code(
        db_session, user=unit_user_mfa, code=f"  {codes[0].lower()} "
    )

    rows = await _stored(db_session, unit_user_mfa)
    assert [row.used_at.replace(tzinfo=UTC) for row in rows if row.used_at] == [_NOW]
    audit.log.assert_called_once_with(
        SecurityEvent.MFA_RECOVERY_CODE_USED,
        user_id=unit_user_mfa.id,
        remaining=9,
    )


async def test_remaining_count_covers_only_the_owners_unused_codes(
    db_session: AsyncSession, unit_user_mfa: User, other_user: User
):
    for owner, used in (
        (unit_user_mfa, False),
        (unit_user_mfa, False),
        (unit_user_mfa, True),
        (other_user, False),
        (other_user, True),
        (other_user, True),
        (other_user, True),
    ):
        db_session.add(RecoveryCode(user_id=owner.id, code_hash="x", is_used=used))
    await db_session.commit()

    count = mfa.count_remaining_recovery_codes
    assert await count(db_session, user=unit_user_mfa) == 2
    assert await count(db_session, user=other_user) == 1
