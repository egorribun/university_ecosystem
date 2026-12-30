"""What a client and the session stores get when a session is issued or revoked."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import jwt
import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ActiveSession
from app.repositories.unit_of_work import UnitOfWork
from app.services import session_service
from app.services.session_service import SessionService
from tests.helpers.log_events import captured_log_events


def _service(db_session: AsyncSession) -> SessionService:
    uow = UnitOfWork(lambda: db_session)
    uow._session = db_session
    uow._bind_repositories(db_session)
    return SessionService(uow)


async def _add_active_session(db: AsyncSession, user_id: uuid.UUID) -> None:
    now = datetime.now(UTC)
    db.add(
        ActiveSession(
            user_id=user_id,
            jti=str(uuid.uuid4()),
            created_at=now,
            expires_at=now + timedelta(hours=1),
            last_seen_at=now,
        )
    )
    await db.flush()


class _Backend:
    def __init__(self) -> None:
        self.revoked: list[str] = []

    async def revoke_session(
        self, jti: str, expires_at: datetime | None = None
    ) -> None:
        self.revoked.append(jti)


@pytest.fixture
def backend(monkeypatch: pytest.MonkeyPatch) -> _Backend:
    fake = _Backend()
    factory = AsyncMock(return_value=fake)
    monkeypatch.setattr("app.auth.redis_session.get_session_backend", factory)
    return fake


@pytest.mark.asyncio
async def test_issued_session_persists_owner_client_and_utc_expiry(
    db_session: AsyncSession, user_factory, backend: _Backend
) -> None:
    user = await user_factory(is_active=True)

    _, session = await _service(db_session).create_access_token(
        user.id,
        metadata={"ip_address": "192.0.2.7", "user_agent": "Browser/1"},
    )

    assert session.user_id == user.id
    assert session.ip_address == "192.0.2.7"
    assert session.user_agent == "Browser/1"
    # An explicit UTC instant: a local clock would move the expiry by the offset.
    assert session.expires_at.utcoffset() == timedelta(0)
    row = await db_session.get(ActiveSession, session.id)
    assert row is not None
    assert row.user_id == user.id
    assert row.jti == session.jti
    assert row.ip_address == "192.0.2.7"
    assert row.user_agent == "Browser/1"


@pytest.mark.asyncio
async def test_token_is_signed_with_the_configured_key_and_algorithm(
    db_session: AsyncSession,
    user_factory,
    backend: _Backend,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    signing_value = "k" * 64
    monkeypatch.setattr(
        session_service,
        "settings",
        SimpleNamespace(
            access_token_expire_minutes=30,
            max_sessions_per_user=5,
            algorithm="HS384",
            jwt_audience="audience-under-test",
            jwt_issuer="issuer-under-test",
            jwt_signing_active_secret=signing_value,
            jwt_signing_active_kid="kid-under-test",
        ),
    )
    user = await user_factory(is_active=True)

    token, session = await _service(db_session).create_access_token(user.id)

    header = jwt.get_unverified_header(token)
    assert (header["alg"], header["kid"]) == ("HS384", "kid-under-test")
    claims = jwt.decode(
        token,
        signing_value,
        algorithms=["HS384"],
        audience="audience-under-test",
    )
    assert claims == {
        "sub": str(user.id),
        "aud": "audience-under-test",
        "iss": "issuer-under-test",
        "is_active": True,
        "iat": claims["iat"],
        "nbf": claims["iat"],
        "exp": claims["iat"] + 1800,
        "jti": session.jti,
    }


@pytest.mark.asyncio
async def test_signing_keys_keep_256_bits_whatever_the_library_default_is(
    db_session: AsyncSession,
    user_factory,
    backend: _Backend,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 16)
    user = await user_factory(is_active=True)
    service = _service(db_session)

    _, issued = await service.create_access_token(user.id)
    issued_key = issued.signing_key
    before = datetime.now(UTC)
    revoked = await service.revoke_session_by_id(issued.id)
    after = datetime.now(UTC)

    # 32 random bytes are 43 characters of URL-safe base64.
    assert revoked is not None
    assert (len(issued_key), len(revoked.signing_key)) == (43, 43)
    assert revoked.signing_key != issued_key
    assert revoked.revoked_at is not None
    assert revoked.revoked_at.utcoffset() == timedelta(0)
    assert before <= revoked.revoked_at <= after
    assert backend.revoked == [issued.jti]


@pytest.mark.asyncio
async def test_the_configured_cap_holds_in_the_testing_environment(
    db_session: AsyncSession,
    user_factory,
    backend: _Backend,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "testing")
    monkeypatch.setattr(session_service.settings, "max_sessions_per_user", 2)
    user = await user_factory(is_active=True)
    await _add_active_session(db_session, user.id)
    service = _service(db_session)

    await service.create_access_token(user.id)
    with (
        captured_log_events(session_service) as events,
        pytest.raises(HTTPException) as refused,
    ):
        await service.create_access_token(user.id)

    assert (refused.value.status_code, refused.value.detail) == (
        403,
        "too_many_sessions",
    )
    assert events == [
        {
            "event": "Concurrent session limit reached (%d/%d)",
            "log_level": "warning",
            "positional_args": (2, 2),
        }
    ]
    rows = (
        await db_session.scalars(
            select(ActiveSession).where(ActiveSession.user_id == user.id)
        )
    ).all()
    assert len(rows) == 2


@pytest.mark.asyncio
async def test_a_subject_that_is_no_uuid_gets_no_session(
    db_session: AsyncSession, backend: _Backend
) -> None:
    with pytest.raises(ValueError) as refused:
        await _service(db_session).create_access_token("not-a-uuid")

    assert str(refused.value) == (
        "Subject (sub) must be a valid UUID for session persistence"
    )
    rows = (await db_session.scalars(select(ActiveSession))).all()
    assert rows == []


@pytest.mark.asyncio
async def test_an_issued_session_records_when_the_second_factor_passed(
    db_session: AsyncSession, user_factory, backend: _Backend
) -> None:
    completed_at = datetime(2026, 6, 1, 10, 0, tzinfo=UTC)
    verified_at = datetime(2026, 6, 1, 10, 5, tzinfo=UTC)
    user = await user_factory(is_active=True)

    _, session = await _service(db_session).create_access_token(
        user.id,
        metadata={
            "mfa_completed_at": completed_at,
            "mfa_verified_at": verified_at,
        },
    )

    assert (session.mfa_completed_at, session.mfa_verified_at) == (
        completed_at,
        verified_at,
    )
