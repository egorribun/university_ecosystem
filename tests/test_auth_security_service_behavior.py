"""Behavioral tests for auth security decisions.

AuthSecurityService(db, locale) is tested with an AsyncMock db (the AsyncMock-db
idiom from tests/test_services_mock.py). ActiveSession instances are built as
plain un-flushed objects with only the attributes the methods read (expires_at,
mfa_verified_at, last_seen_at, id) — SQLAlchemy declarative __init__ accepts
arbitrary kwargs and unset Mapped columns read as None on a transient instance.

settings.mfa_step_up_ttl_seconds (default 300) is monkeypatched per test via the
imported singleton (same object as app.services.auth.security_service.settings).

These direct unit tests pin expiry, MFA-TTL, and last-seen behavior on the hot
path used by authenticated requests.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, status
from sqlalchemy import select

from app.core.config import settings
from app.core.localization import translate
from app.models import ActiveSession
from app.services.auth import security_service
from app.services.auth.security_service import AuthSecurityService


def _make_session(
    *,
    expires_at: datetime | None = None,
    mfa_verified_at: datetime | None = None,
    last_seen_at: datetime | None = None,
) -> ActiveSession:
    """Un-flushed ActiveSession with only the time fields the service reads.
    id is a real UUID so the sync_last_seen UPDATE .where(id == ...) compiles
    (never executed — db.execute is an AsyncMock)."""
    s = ActiveSession()
    s.id = uuid.uuid4()
    if expires_at is not None:
        s.expires_at = expires_at
    s.mfa_verified_at = mfa_verified_at
    s.last_seen_at = last_seen_at
    return s


@pytest.fixture
def db() -> AsyncMock:
    return AsyncMock()


@pytest.fixture
def svc(db: AsyncMock) -> AuthSecurityService:
    return AuthSecurityService(db=db, locale="en")


# ── validate_session_expiry ───────────────────────────────────────────────────
def test_validate_session_expiry_expired_raises(svc: AuthSecurityService) -> None:
    past = datetime.now(UTC) - timedelta(hours=1)
    session = _make_session(expires_at=past)
    with pytest.raises(HTTPException) as exc_info:
        svc.validate_session_expiry(session)
    assert exc_info.value.status_code == status.HTTP_401_UNAUTHORIZED
    assert exc_info.value.headers == {"WWW-Authenticate": "Bearer"}


def test_validate_session_expiry_future_passes(svc: AuthSecurityService) -> None:
    future = datetime.now(UTC) + timedelta(hours=1)
    session = _make_session(expires_at=future)
    assert svc.validate_session_expiry(session) is None


def test_validate_session_expiry_naive_expires_at_coerced(
    svc: AuthSecurityService,
) -> None:
    naive_future = (datetime.now(UTC) + timedelta(hours=1)).replace(tzinfo=None)
    session = _make_session(expires_at=naive_future)
    assert svc.validate_session_expiry(session) is None


def test_validate_session_expiry_naive_past_still_raises(
    svc: AuthSecurityService,
) -> None:
    naive_past = (datetime.now(UTC) - timedelta(hours=1)).replace(tzinfo=None)
    session = _make_session(expires_at=naive_past)
    with pytest.raises(HTTPException) as exc_info:
        svc.validate_session_expiry(session)
    assert exc_info.value.status_code == 401


# ── handle_mfa_ttl ─────────────────────────────────────────────────────────────
async def test_handle_mfa_ttl_zero_is_noop(
    svc: AuthSecurityService, db: AsyncMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "mfa_step_up_ttl_seconds", 0)
    old = datetime.now(UTC) - timedelta(days=7)
    session = _make_session(mfa_verified_at=old)
    await svc.handle_mfa_ttl(session)
    assert session.mfa_verified_at == old
    db.commit.assert_not_awaited()


async def test_handle_mfa_ttl_expired_clears_and_commits(
    svc: AuthSecurityService, db: AsyncMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "mfa_step_up_ttl_seconds", 300)
    session = _make_session(mfa_verified_at=datetime.now(UTC) - timedelta(seconds=600))
    await svc.handle_mfa_ttl(session)
    assert session.mfa_verified_at is None
    db.commit.assert_awaited_once()


async def test_handle_mfa_ttl_within_window_no_clear(
    svc: AuthSecurityService, db: AsyncMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "mfa_step_up_ttl_seconds", 300)
    recent = datetime.now(UTC) - timedelta(seconds=60)
    session = _make_session(mfa_verified_at=recent)
    await svc.handle_mfa_ttl(session)
    assert session.mfa_verified_at == recent
    db.commit.assert_not_awaited()


async def test_handle_mfa_ttl_none_verified_is_noop(
    svc: AuthSecurityService, db: AsyncMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "mfa_step_up_ttl_seconds", 300)
    session = _make_session(mfa_verified_at=None)
    await svc.handle_mfa_ttl(session)
    db.commit.assert_not_awaited()


async def test_handle_mfa_ttl_naive_verified_coerced_and_cleared(
    svc: AuthSecurityService, db: AsyncMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "mfa_step_up_ttl_seconds", 300)
    naive_old = (datetime.now(UTC) - timedelta(seconds=600)).replace(tzinfo=None)
    session = _make_session(mfa_verified_at=naive_old)
    await svc.handle_mfa_ttl(session)  # coercion prevents TypeError
    assert session.mfa_verified_at is None
    db.commit.assert_awaited_once()


# ── sync_last_seen ─────────────────────────────────────────────────────────────
async def test_sync_last_seen_none_writes(
    svc: AuthSecurityService, db: AsyncMock
) -> None:
    session = _make_session(last_seen_at=None)
    await svc.sync_last_seen(session)
    db.execute.assert_awaited_once()
    db.commit.assert_awaited_once()
    assert session.last_seen_at is not None


async def test_sync_last_seen_recent_no_write(
    svc: AuthSecurityService, db: AsyncMock
) -> None:
    recent = datetime.now(UTC) - timedelta(seconds=60)
    session = _make_session(last_seen_at=recent)
    await svc.sync_last_seen(session)  # cached_session defaults False (300s window)
    db.execute.assert_not_awaited()
    db.commit.assert_not_awaited()
    assert session.last_seen_at == recent


async def test_sync_last_seen_old_writes(
    svc: AuthSecurityService, db: AsyncMock
) -> None:
    old = datetime.now(UTC) - timedelta(seconds=400)  # 400s >= 300s
    session = _make_session(last_seen_at=old)
    await svc.sync_last_seen(session)
    db.execute.assert_awaited_once()
    db.commit.assert_awaited_once()
    assert session.last_seen_at > old


async def test_sync_last_seen_cached_uses_600s_window(
    svc: AuthSecurityService, db: AsyncMock
) -> None:
    # 400s ago: >= 300s (would write) but < 600s (cached => no write)
    age_400 = datetime.now(UTC) - timedelta(seconds=400)
    session = _make_session(last_seen_at=age_400)
    await svc.sync_last_seen(session, cached_session=True)
    db.execute.assert_not_awaited()
    db.commit.assert_not_awaited()
    assert session.last_seen_at == age_400


async def test_sync_last_seen_cached_writes_past_600s(
    svc: AuthSecurityService, db: AsyncMock
) -> None:
    age_700 = datetime.now(UTC) - timedelta(seconds=700)  # >= 600s
    session = _make_session(last_seen_at=age_700)
    await svc.sync_last_seen(session, cached_session=True)
    db.execute.assert_awaited_once()
    db.commit.assert_awaited_once()


async def test_sync_last_seen_naive_last_seen_coerced(
    svc: AuthSecurityService, db: AsyncMock
) -> None:
    naive_old = (datetime.now(UTC) - timedelta(seconds=400)).replace(tzinfo=None)
    session = _make_session(last_seen_at=naive_old)
    await svc.sync_last_seen(session)  # coercion prevents TypeError
    db.execute.assert_awaited_once()


# ── boundaries, on a fixed clock and a real database ──────────────────────────
_NOW = datetime(2026, 8, 1, 12, tzinfo=UTC)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> None:
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 8, 1, 12, tzinfo=UTC)

    monkeypatch.setattr(security_service, "datetime", Clock)


def test_a_session_expiring_now_is_refused_in_the_request_language(clock) -> None:
    service = AuthSecurityService(db=AsyncMock(), locale="ru")

    with pytest.raises(HTTPException) as refused:
        service.validate_session_expiry(_make_session(expires_at=_NOW))

    assert refused.value.status_code == status.HTTP_401_UNAUTHORIZED
    assert refused.value.detail == translate(
        "errors.auth.credentials_invalid", locale="ru"
    )
    assert refused.value.headers == {"WWW-Authenticate": "Bearer"}


@pytest.mark.parametrize(
    ("ttl", "age_seconds", "expired"),
    [(1, 2, True), (300, 300, False), (300, 301, True)],
    ids=["shortest-window", "last-second", "past-it"],
)
async def test_the_step_up_verification_lasts_through_its_last_second(
    clock,
    db: AsyncMock,
    svc: AuthSecurityService,
    monkeypatch: pytest.MonkeyPatch,
    ttl: int,
    age_seconds: int,
    expired: bool,
) -> None:
    monkeypatch.setattr(settings, "mfa_step_up_ttl_seconds", ttl)
    verified_at = _NOW - timedelta(seconds=age_seconds)
    session = _make_session(mfa_verified_at=verified_at)

    assert await svc.handle_mfa_ttl(session) is expired

    assert session.mfa_verified_at == (None if expired else verified_at)
    assert db.commit.await_count == int(expired)


@pytest.mark.parametrize(
    ("cached", "age_seconds", "stored_age_seconds"),
    [
        (False, None, 0),
        (False, 299, 299),
        (False, 301, 0),
        (True, 599, 599),
        (True, 601, 0),
    ],
    ids=["never-seen", "inside", "past-the-window", "cached-inside", "cached-past"],
)
async def test_activity_is_written_once_per_window(
    clock, db_session, user_factory, cached, age_seconds, stored_age_seconds
) -> None:
    user = await user_factory()
    seen_at = None if age_seconds is None else _NOW - timedelta(seconds=age_seconds)
    session = await _stored_session(db_session, user.id, seen_at)
    other = await _stored_session(db_session, user.id, _NOW - timedelta(days=1))

    service = AuthSecurityService(db=db_session, locale="en")
    await service.sync_last_seen(session, cached_session=cached)

    expected = _NOW - timedelta(seconds=stored_age_seconds)
    assert await _stored_last_seen(db_session, session.id) == expected
    assert await _stored_last_seen(db_session, other.id) == _NOW - timedelta(days=1)
    assert session.last_seen_at.replace(tzinfo=UTC) == expected


async def test_activity_another_request_just_wrote_is_not_overwritten(
    clock, db_session, user_factory
) -> None:
    user = await user_factory()
    recent = _NOW - timedelta(seconds=10)
    session = await _stored_session(db_session, user.id, recent)
    # This request still holds the value it read before the other one wrote.
    stale = _make_session(last_seen_at=_NOW - timedelta(hours=1))
    stale.id = session.id

    await AuthSecurityService(db=db_session, locale="en").sync_last_seen(stale)

    assert await _stored_last_seen(db_session, session.id) == recent


async def _stored_session(db_session, user_id, last_seen_at) -> ActiveSession:
    row = ActiveSession(
        user_id=user_id,
        jti=str(uuid.uuid4()),
        expires_at=_NOW + timedelta(days=1),
        last_seen_at=last_seen_at,
    )
    db_session.add(row)
    await db_session.commit()
    return row


async def _stored_last_seen(db_session, session_id) -> datetime | None:
    value = await db_session.scalar(
        select(ActiveSession.last_seen_at).where(ActiveSession.id == session_id)
    )
    return value.replace(tzinfo=UTC) if value else value
