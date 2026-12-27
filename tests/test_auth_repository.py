"""Unit tests for AuthRepository (app/repositories/auth_repository.py).

Hermetic against the SQLite test DB (``db_session`` fixture; password_reset_tokens,
email_change_tokens, failed_login_attempts, and mfa_totp_enrollments
are auto-created via create_all). Real users come from ``user_factory``. ``with_for_update``
is a no-op on SQLite (no error), so the lock paths are exercised structurally.
"""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
import app.repositories.auth_repository as auth_repository_module
from app.auth import mfa
from app.core.config import settings
from app.repositories.auth_repository import AuthRepository


@pytest.fixture
def repo(db_session: AsyncSession) -> AuthRepository:
    return AuthRepository(db_session)


def _h(value: str) -> str:
    """Deterministic, unique token-hash stand-in (the column is UNIQUE)."""
    return f"hash-{value}"


@pytest.mark.asyncio
async def test_auth_repository_binds_password_reset_token_model(db_session):
    built = AuthRepository(db_session)
    assert built.model is models.PasswordResetToken


# --- Password reset tokens ---------------------------------------------------


@pytest.mark.asyncio
async def test_create_and_get_valid_password_reset_token(repo, user_factory):
    user = await user_factory()
    now = datetime.now(UTC)
    dto = await repo.create_password_reset_token(
        user.id, _h("pr-new"), now + timedelta(hours=1)
    )
    assert dto.token_hash == _h("pr-new")
    assert dto.used is False

    fetched = await repo.get_valid_password_reset_token(_h("pr-new"))
    assert fetched is not None
    assert fetched.user_id == user.id
    # with_for_update path (no-op on SQLite) still resolves.
    locked = await repo.get_valid_password_reset_token(
        _h("pr-new"), with_for_update=True
    )
    assert locked is not None


@pytest.mark.asyncio
async def test_get_valid_password_reset_token_rejects_used_and_expired(
    repo, db_session, user_factory
):
    user = await user_factory()
    now = datetime.now(UTC)
    # Used token → not returned.
    db_session.add(
        models.PasswordResetToken(
            user_id=user.id,
            token_hash=_h("pr-used"),
            expires_at=now + timedelta(hours=1),
            used=True,
        )
    )
    # Expired token → not returned.
    db_session.add(
        models.PasswordResetToken(
            user_id=user.id,
            token_hash=_h("pr-expired"),
            expires_at=now - timedelta(hours=1),
            used=False,
        )
    )
    await db_session.flush()
    assert await repo.get_valid_password_reset_token(_h("pr-used")) is None
    assert await repo.get_valid_password_reset_token(_h("pr-expired")) is None
    assert await repo.get_valid_password_reset_token("never-issued") is None


@pytest.mark.asyncio
async def test_create_password_reset_token_recycles_when_at_limit(
    repo, db_session, user_factory, monkeypatch
):
    monkeypatch.setattr(settings, "password_reset_max_active_tokens", 1)
    user = await user_factory()
    now = datetime.now(UTC)
    # Two pre-existing active tokens → len(active) (2) > max_active (1) triggers
    # the bulk stale-UPDATE branch AND the recycle branch in one call.
    db_session.add(
        models.PasswordResetToken(
            user_id=user.id,
            token_hash=_h("pr-old-1"),
            expires_at=now + timedelta(hours=1),
            used=False,
            created_at=now - timedelta(minutes=2),
        )
    )
    db_session.add(
        models.PasswordResetToken(
            user_id=user.id,
            token_hash=_h("pr-old-2"),
            expires_at=now + timedelta(hours=1),
            used=False,
            created_at=now - timedelta(minutes=1),
        )
    )
    await db_session.flush()

    dto = await repo.create_password_reset_token(
        user.id, _h("pr-recycled"), now + timedelta(hours=2)
    )
    assert dto.token_hash == _h("pr-recycled")
    assert dto.used is False
    # The recycled token is the only remaining valid one.
    assert await repo.get_valid_password_reset_token(_h("pr-recycled")) is not None


@pytest.mark.asyncio
async def test_mark_and_invalidate_password_reset_tokens(
    repo, db_session, user_factory
):
    user = await user_factory()
    now = datetime.now(UTC)
    dto = await repo.create_password_reset_token(
        user.id, _h("pr-mark"), now + timedelta(hours=1)
    )
    await repo.mark_password_reset_token_used(dto.id)
    await db_session.flush()
    assert await repo.get_valid_password_reset_token(_h("pr-mark")) is None

    # invalidate_all marks every remaining unused token used.
    await repo.create_password_reset_token(
        user.id, _h("pr-inv"), now + timedelta(hours=1)
    )
    await repo.invalidate_all_user_password_reset_tokens(user.id)
    await db_session.flush()
    assert await repo.get_valid_password_reset_token(_h("pr-inv")) is None


# --- Email change tokens -----------------------------------------------------


@pytest.mark.asyncio
async def test_email_change_token_lifecycle(repo, db_session, user_factory):
    user = await user_factory()
    now = datetime.now(UTC)
    dto = await repo.create_email_change_token(
        user.id, "new@example.com", _h("ec-1"), now + timedelta(hours=1)
    )
    assert dto.new_email == "new@example.com"

    active = await repo.get_active_email_change_request(user.id)
    assert active is not None
    assert active.token_hash == _h("ec-1")

    valid = await repo.get_valid_email_change_token(_h("ec-1"))
    assert valid is not None

    # A second create invalidates the first (only one active at a time).
    dto2 = await repo.create_email_change_token(
        user.id, "newer@example.com", _h("ec-2"), now + timedelta(hours=1)
    )
    assert await repo.get_valid_email_change_token(_h("ec-1")) is None
    assert await repo.get_valid_email_change_token(_h("ec-2")) is not None

    await repo.mark_email_change_token_used(dto2.id)
    await db_session.flush()
    assert await repo.get_valid_email_change_token(_h("ec-2")) is None


@pytest.mark.asyncio
async def test_invalidate_other_email_change_tokens(repo, db_session, user_factory):
    user = await user_factory()
    now = datetime.now(UTC)
    keep = models.EmailChangeToken(
        user_id=user.id,
        new_email="keep@example.com",
        token_hash=_h("ec-keep"),
        expires_at=now + timedelta(hours=1),
        used=False,
    )
    drop = models.EmailChangeToken(
        user_id=user.id,
        new_email="drop@example.com",
        token_hash=_h("ec-drop"),
        expires_at=now + timedelta(hours=1),
        used=False,
    )
    db_session.add_all([keep, drop])
    await db_session.flush()

    await repo.invalidate_other_email_change_tokens(user.id, exclude_token_id=keep.id)
    await db_session.flush()
    assert await repo.get_valid_email_change_token(_h("ec-keep")) is not None
    assert await repo.get_valid_email_change_token(_h("ec-drop")) is None


# --- MFA capabilities --------------------------------------------------------


@pytest.mark.asyncio
async def test_has_active_mfa_false_for_user_without_factors(repo, user_factory):
    user = await user_factory()
    capabilities = await repo.get_user_mfa_capabilities(user.id)
    assert capabilities == {k: False for k in capabilities}
    assert await repo.has_active_mfa(user.id) is False


# --- Failed login attempts (lockout) -----------------------------------------


@pytest.mark.asyncio
async def test_failed_login_attempt_lifecycle(repo, user_factory):
    user = await user_factory()
    now = datetime.now(UTC)
    email = "lockout@example.com"

    await repo.create_failed_attempt(email=email, user_id=user.id, attempted_at=now)
    await repo.create_failed_attempt(
        email=email, user_id=user.id, attempted_at=now - timedelta(minutes=1)
    )

    recent = await repo.get_failed_attempts(email, limit=10)
    assert len(recent) == 2

    # clear_failed_attempts removes every row for the email and reports the rowcount.
    # NOTE: prune_stale_failed_attempts is intentionally NOT exercised here — its
    # bulk DELETE uses synchronize_session="evaluate", which compares SQLite's
    # naive datetimes against a tz-aware cutoff in Python and raises TypeError.
    # That is a SQLite test-harness artifact only; on the PostgreSQL integration
    # tier the predicate runs as native SQL. Covered there, not in the hermetic run.
    cleared = await repo.clear_failed_attempts(email)
    assert cleared == 2
    assert await repo.get_failed_attempts(email, limit=10) == []


# --- Fixed clock and explicit ids --------------------------------------------

_NOW = datetime(2026, 10, 17, 12, tzinfo=UTC)
_HOUR = timedelta(hours=1)


def _uid(number: int) -> uuid.UUID:
    return uuid.UUID(int=(0xE << 124) + number)


@pytest.fixture
def frozen_clock(monkeypatch: pytest.MonkeyPatch) -> datetime:
    """Freeze the repository clock on a host whose local time is ahead of UTC."""

    class FrozenClock(datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return (_NOW + timedelta(hours=3)).replace(tzinfo=None)
            return _NOW.astimezone(tz)

    monkeypatch.setattr(auth_repository_module, "datetime", FrozenClock)
    return _NOW


def _reset_token(number: int, user_id, **fields: Any) -> models.PasswordResetToken:
    fields.setdefault("expires_at", _NOW + _HOUR)
    fields.setdefault("used", False)
    fields.setdefault("created_at", _NOW)
    return models.PasswordResetToken(
        id=_uid(number), user_id=user_id, token_hash=_h(f"pr-{number}"), **fields
    )


def _change_token(number: int, user_id, **fields: Any) -> models.EmailChangeToken:
    fields.setdefault("expires_at", _NOW + _HOUR)
    fields.setdefault("used", False)
    fields.setdefault("created_at", _NOW)
    return models.EmailChangeToken(
        id=_uid(number),
        user_id=user_id,
        new_email=f"next-{number}@example.com",
        token_hash=_h(f"ec-{number}"),
        **fields,
    )


async def _store(db: AsyncSession, *rows: Any) -> None:
    for row in rows:
        db.add(row)
        await db.flush()


async def _reset_states(db: AsyncSession) -> dict[uuid.UUID, tuple[str, bool]]:
    model = models.PasswordResetToken
    rows = await db.execute(select(model.id, model.token_hash, model.used))
    return {token_id: (token_hash, used) for token_id, token_hash, used in rows}


async def test_reset_request_over_the_limit_retires_the_oldest_tokens(
    repo, db_session, user_factory, monkeypatch, frozen_clock
):
    monkeypatch.setattr(settings, "password_reset_max_active_tokens", 2)
    user, other = await user_factory(), await user_factory()
    newest = _reset_token(1, user.id, created_at=_NOW - _HOUR)
    oldest = _reset_token(2, user.id, created_at=_NOW - 3 * _HOUR)
    middle = _reset_token(3, user.id, created_at=_NOW - 2 * _HOUR)
    spent = _reset_token(4, user.id, created_at=_NOW, used=True)
    foreign = _reset_token(5, other.id, created_at=_NOW - 4 * _HOUR)
    await _store(db_session, oldest, spent, newest, foreign, middle)

    issued = await repo.create_password_reset_token(user.id, _h("fresh"), _NOW + _HOUR)

    assert (issued.id, issued.created_at.replace(tzinfo=None)) == (
        middle.id,
        _NOW.replace(tzinfo=None),
    )
    # The retired token is already spent for this transaction, without a reload.
    assert oldest.used is True
    assert await _reset_states(db_session) == {
        newest.id: (_h("pr-1"), False),
        oldest.id: (_h("pr-2"), True),
        middle.id: (_h("fresh"), False),
        spent.id: (_h("pr-4"), True),
        foreign.id: (_h("pr-5"), False),
    }


@pytest.mark.parametrize("limit", [1, 2])
async def test_reset_request_at_the_limit_reuses_a_slot_and_breaks_ties_by_id(
    repo, db_session, user_factory, monkeypatch, limit
):
    monkeypatch.setattr(settings, "password_reset_max_active_tokens", limit)
    user = await user_factory()
    numbers = [8, 7][-limit:] if limit == 2 else [7]
    await _store(db_session, *[_reset_token(n, user.id) for n in numbers])

    issued = await repo.create_password_reset_token(user.id, _h("fresh"), _NOW + _HOUR)

    assert issued.id == _uid(min(numbers))
    assert set(await _reset_states(db_session)) == {_uid(n) for n in numbers}


async def test_tokens_created_at_the_same_instant_retire_the_smaller_id(
    repo, db_session, user_factory, monkeypatch
):
    monkeypatch.setattr(settings, "password_reset_max_active_tokens", 1)
    user = await user_factory()
    await _store(db_session, *[_reset_token(n, user.id) for n in (6, 9, 7)])

    await repo.create_password_reset_token(user.id, _h("fresh"), _NOW + _HOUR)

    states = await _reset_states(db_session)
    assert states[_uid(9)] == (_h("fresh"), False)
    assert [states[_uid(n)][1] for n in (6, 7)] == [True, True]


async def test_reset_invalidation_stays_with_one_account(
    repo, db_session, user_factory
):
    user, other = await user_factory(), await user_factory()
    await _store(db_session, _reset_token(1, user.id), _reset_token(2, other.id))

    await repo.invalidate_all_user_password_reset_tokens(user.id)

    states = await _reset_states(db_session)
    assert [states[_uid(n)][1] for n in (1, 2)] == [True, False]


@pytest.mark.parametrize(
    ("build", "read"),
    [
        (_reset_token, "get_valid_password_reset_token"),
        (_change_token, "get_valid_email_change_token"),
    ],
    ids=["password-reset", "email-change"],
)
async def test_token_is_valid_only_before_it_expires(
    repo, db_session, user_factory, frozen_clock, build, read
):
    user = await user_factory()
    await _store(
        db_session,
        build(1, user.id, expires_at=_NOW + timedelta(microseconds=1)),
        build(2, user.id, expires_at=_NOW),
        build(3, user.id, expires_at=_NOW - _HOUR),
    )
    prefix = "pr" if build is _reset_token else "ec"

    found = [await getattr(repo, read)(_h(f"{prefix}-{n}")) for n in (1, 2, 3)]

    assert [token and token.id for token in found] == [_uid(1), None, None]


async def test_active_email_change_is_the_newest_usable_one_of_that_account(
    repo, db_session, user_factory, frozen_clock
):
    user, other = await user_factory(), await user_factory()
    await _store(
        db_session,
        _change_token(1, user.id, created_at=_NOW - 5 * _HOUR),
        _change_token(2, user.id, created_at=_NOW - _HOUR, used=True),
        _change_token(3, user.id, created_at=_NOW - 2 * _HOUR, expires_at=_NOW),
        _change_token(4, other.id, created_at=_NOW - 3 * _HOUR),
        _change_token(5, user.id, created_at=_NOW - 4 * _HOUR),
    )

    active = await repo.get_active_email_change_request(user.id)

    assert active is not None
    assert active.id == _uid(5)


class _FirstStatementRows:
    """The real session, keeping the rows that its first statement selected."""

    def __init__(self, session: AsyncSession):
        self._session = session
        self.first_rows: list[Any] | None = None
        self.add = session.add
        self.flush = session.flush

    async def execute(self, statement):
        result = await self._session.execute(statement)
        if self.first_rows is None:
            self.first_rows = list(result.all())
        return result


async def test_email_change_request_locks_and_retires_only_that_accounts_tokens(
    db_session, user_factory
):
    user, other = await user_factory(), await user_factory()
    mine = [_change_token(n, user.id) for n in (1, 2)]
    await _store(
        db_session,
        *mine,
        *[_change_token(n, user.id, used=True) for n in (3, 4, 5)],
        *[_change_token(n, other.id) for n in (6, 7, 8, 9)],
    )
    session = _FirstStatementRows(db_session)

    issued = await AuthRepository(session).create_email_change_token(
        user.id, "next@example.com", _h("fresh"), _NOW + _HOUR
    )

    # The first statement takes the row locks that serialise a second request.
    assert len(session.first_rows) == len(mine)
    assert [token.used for token in mine] == [True, True]
    model = models.EmailChangeToken
    unused = await db_session.scalars(select(model.id).where(model.used.is_(False)))
    assert set(unused) == {issued.id, *(_uid(n) for n in (6, 7, 8, 9))}


async def test_keeping_one_email_change_token_leaves_other_accounts_alone(
    repo, db_session, user_factory
):
    user, other = await user_factory(), await user_factory()
    await _store(
        db_session,
        _change_token(1, user.id),
        _change_token(2, user.id),
        _change_token(3, other.id),
    )

    await repo.invalidate_other_email_change_tokens(user.id, exclude_token_id=_uid(1))

    model = models.EmailChangeToken
    unused = await db_session.scalars(select(model.id).where(model.used.is_(False)))
    assert set(unused) == {_uid(1), _uid(3)}


@pytest.mark.parametrize(
    ("is_active", "revoked_at", "expected"),
    [(True, None, True), (False, None, False), (True, _NOW, False)],
    ids=["active", "unconfirmed", "revoked"],
)
async def test_only_an_active_unrevoked_authenticator_counts_as_mfa(
    repo, db_session, user_factory, is_active, revoked_at, expected
):
    user = await user_factory()
    await _store(
        db_session,
        mfa.MfaTotpEnrollment(
            user_id=user.id,
            secret=secrets.token_hex(20),
            is_active=is_active,
            revoked_at=revoked_at,
        ),
    )

    capabilities = await repo.get_user_mfa_capabilities(user.id)

    assert capabilities[mfa.MFA_METHOD_TOTP] is expected
    assert await repo.has_active_mfa(user.id) is expected


_SEEN = datetime(2026, 10, 17, 12, tzinfo=UTC)


def _utc(value: datetime) -> datetime:
    """SQLite answers without a zone; the stored times are UTC."""
    return value if value.tzinfo else value.replace(tzinfo=UTC)


async def _fail(repo: AuthRepository, email: str, source: str, minutes: int) -> None:
    await repo.create_failed_attempt(
        email=email,
        ip_address=source,
        attempted_at=_SEEN - timedelta(minutes=minutes),
    )


async def test_recent_failures_are_bounded_and_filtered_by_email_and_source(repo):
    for source, minutes in (("a", 3), ("b", 1), ("a", 2), ("a", 4)):
        await _fail(repo, "one@example.com", source, minutes)
    await _fail(repo, "two@example.com", "a", 0)

    async def ages(**options) -> list[int]:
        rows = await repo.get_failed_attempts("one@example.com", **options)
        return [
            int((_SEEN - _utc(row.attempted_at)).total_seconds() // 60) for row in rows
        ]

    assert await ages(limit=2) == [1, 2]
    assert await ages(limit=10, source="a") == [2, 3, 4]


@pytest.mark.parametrize(("cap", "counted"), [(2, 5), (3, 6), (10, 7)])
async def test_failure_summary_caps_each_source_and_skips_the_ignored_one(
    repo, cap, counted
):
    for source, minutes in (("a", 5), ("a", 6), ("a", 7), ("a", 8), ("b", 3)):
        await _fail(repo, "one@example.com", source, minutes)
    await _fail(repo, "one@example.com", "b", 4)
    await _fail(repo, "one@example.com", "c", 9)
    await _fail(repo, "one@example.com", "ignored", 1)
    await _fail(repo, "two@example.com", "a", 0)

    summary = await repo.summarize_failed_attempts(
        "one@example.com", source_cap=cap, ignored_source="ignored"
    )

    assert summary.newest_at is not None
    assert (summary[0], _utc(summary.newest_at)) == (
        counted,
        _SEEN - timedelta(minutes=3),
    )
    assert await repo.summarize_failed_attempts(
        "nobody@example.com", source_cap=cap, ignored_source="ignored"
    ) == (0, None)


async def test_pruning_and_clearing_failures_stay_within_their_scope(repo):
    for email, source, minutes in (
        ("one@example.com", "a", 30),
        ("one@example.com", "a", 10),
        ("one@example.com", "b", 5),
        ("two@example.com", "a", 30),
    ):
        await _fail(repo, email, source, minutes)

    async def left(email: str) -> int:
        return len(await repo.get_failed_attempts(email, limit=10))

    await repo.prune_stale_failed_attempts(
        "one@example.com", _SEEN - timedelta(minutes=10)
    )
    # The attempt made exactly at the cutoff is still inside the window.
    assert (await left("one@example.com"), await left("two@example.com")) == (2, 1)
    assert await repo.clear_failed_attempts("one@example.com", source="a") == 1
    assert await left("one@example.com") == 1
    assert await repo.clear_failed_attempts("one@example.com", source="a") == 0
    assert await repo.clear_failed_attempts("one@example.com") == 1
    assert await left("two@example.com") == 1
