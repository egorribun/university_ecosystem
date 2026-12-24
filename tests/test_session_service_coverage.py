"""Behavior and failure-path tests for the session service.

Targets the previously-uncovered service surface: session listing / lookup /
revocation methods (L237-296), the Redis-registration warn path (L41-52),
``_normalize_sub`` validation (L154-162) and the concurrent-session limit
branches (L164-192).

Harness mirrors tests/test_auth_jwt_rs256.py (``_make_session_service``) and
the real-DB recipe from tests/test_active_session_repository.py (explicit
``created_at``, real ``user_factory()`` ids through all FK columns).
"""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import jwt
import pytest
from fastapi import HTTPException
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.security import decode_token
from app.core.tenant import invalidate_mvp_tenant_cache, tenant_id_ctx
from app.models import ActiveSession, KnownLoginDevice, Tenant
from app.services import session_service as session_service_module
from app.services.session_service import SessionService, register_session_bg


def _make_session_service(db_session: AsyncSession) -> SessionService:
    """Mirror helper — bypasses async UnitOfWork pattern for unit tests."""
    from app.repositories.unit_of_work import UnitOfWork

    uow = UnitOfWork(lambda: db_session)
    uow._session = db_session  # type: ignore[assignment]
    uow._bind_repositories(db_session)
    return SessionService(uow)


async def _add_session(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    jti: str | None = None,
    revoked: bool = False,
    created_offset_minutes: int = 0,
) -> ActiveSession:
    now = datetime.now(UTC)
    session = ActiveSession(
        user_id=user_id,
        jti=jti or str(uuid.uuid4()),
        created_at=now + timedelta(minutes=created_offset_minutes),
        expires_at=now + timedelta(hours=1),
        revoked_at=now if revoked else None,
        last_seen_at=now,
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.add(session)
    await db.flush()
    return session


# ---------------------------------------------------------------------------
# register_session_bg — Redis failure warn path (L41-52)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_register_session_bg_swallows_connection_error(monkeypatch):
    """Redis registration is fire-and-forget: ConnectionError is logged, not raised."""

    async def _raise_backend():
        raise ConnectionError("redis down")

    monkeypatch.setattr(session_service_module, "get_session_backend", _raise_backend)
    # Must not raise.
    assert (
        await register_session_bg(
            uuid.uuid4(),
            "jti-bg",
            datetime.now(UTC) + timedelta(hours=1),
            "127.0.0.1",
            "pytest",
        )
    ) is None


@pytest.mark.asyncio
async def test_register_session_bg_happy_path(monkeypatch):
    """Successful path forwards metadata to the session backend."""
    calls: list[dict] = []

    class _Backend:
        async def register_session(self, **kwargs):
            calls.append(kwargs)

    async def _get_backend():
        return _Backend()

    monkeypatch.setattr(session_service_module, "get_session_backend", _get_backend)
    user_id = uuid.uuid4()
    await register_session_bg(
        user_id,
        "jti-ok",
        datetime.now(UTC) + timedelta(hours=1),
        "10.0.0.1",
        "agent",
    )
    assert len(calls) == 1
    assert calls[0]["user_id"] == str(user_id)
    assert calls[0]["jti"] == "jti-ok"
    assert calls[0]["metadata"]["ip_address"] == "10.0.0.1"


# ---------------------------------------------------------------------------
# _normalize_sub (L154-162)
# ---------------------------------------------------------------------------


def test_normalize_sub_uuid_passthrough(db_session):
    svc = _make_session_service(db_session)
    val = uuid.uuid4()
    assert svc._normalize_sub(val) is val


def test_normalize_sub_string_coerced(db_session):
    svc = _make_session_service(db_session)
    val = uuid.uuid4()
    assert svc._normalize_sub(str(val)) == val


def test_normalize_sub_invalid_raises(db_session):
    svc = _make_session_service(db_session)
    with pytest.raises(ValueError, match="must be a valid UUID"):
        svc._normalize_sub("not-a-uuid")


# ---------------------------------------------------------------------------
# _enforce_concurrent_limit (L164-192)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_enforce_limit_noop_when_limit_nonpositive(
    db_session, user_factory, monkeypatch
):
    """limit <= 0 short-circuits without querying active sessions."""
    user = await user_factory()
    svc = _make_session_service(db_session)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setattr(session_service_module.settings, "max_sessions_per_user", 0)
    count_active_sessions = AsyncMock()
    monkeypatch.setattr(svc.repo, "get_active_count_for_user", count_active_sessions)

    result = await svc._enforce_concurrent_limit(user.id, "jti-x", datetime.now(UTC))

    assert result is None
    count_active_sessions.assert_not_awaited()


@pytest.mark.asyncio
async def test_enforce_limit_raises_403_when_at_capacity(
    db_session, user_factory, caplog
):
    """ENVIRONMENT=testing caps at 2 sessions; the third login is rejected."""
    user = await user_factory()
    await _add_session(db_session, user.id)
    await _add_session(db_session, user.id)
    svc = _make_session_service(db_session)

    with (
        caplog.at_level(logging.WARNING, logger=session_service_module.__name__),
        pytest.raises(HTTPException) as exc_info,
    ):
        await svc.create_access_token(str(user.id))
    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == "too_many_sessions"

    warnings = [
        record.getMessage()
        for record in caplog.records
        if record.name == session_service_module.__name__
        and "Concurrent session limit reached" in record.getMessage()
    ]
    assert len(warnings) == 1
    assert str(user.id) not in warnings[0]
    assert "(2/2)" in warnings[0]


# ---------------------------------------------------------------------------
# create_access_token — full happy path with metadata merge (L69-152)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_create_access_token_persists_session_and_metadata(
    db_session, user_factory, monkeypatch
):
    captured: list[tuple] = []

    async def _fake_register(*args):
        captured.append(args)

    monkeypatch.setattr(session_service_module, "register_session_bg", _fake_register)

    user = await user_factory(is_active=True)
    svc = _make_session_service(db_session)
    now = datetime.now(UTC)
    token, session_dto = await svc.create_access_token(
        str(user.id),
        metadata={
            "ip_address": "192.0.2.1",
            "user_agent": "pytest-agent",
            "mfa_required": True,
            "mfa_completed_at": now,
            "mfa_verified_at": now,
        },
    )

    assert isinstance(token, str) and token.count(".") == 2
    assert session_dto.ip_address == "192.0.2.1"
    assert session_dto.user_agent == "pytest-agent"
    assert session_dto.mfa_required is True
    # Redis sync awaited with the freshly-minted jti
    assert len(captured) == 1
    assert captured[0][1] == session_dto.jti


# ---------------------------------------------------------------------------
# get_active_sessions_for_user / get_session_by_id (L237-255)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_active_sessions_excludes_revoked_and_orders_desc(
    db_session, user_factory
):
    user = await user_factory()
    older = await _add_session(db_session, user.id, created_offset_minutes=-10)
    newer = await _add_session(db_session, user.id, created_offset_minutes=-1)
    await _add_session(db_session, user.id, revoked=True)

    svc = _make_session_service(db_session)
    sessions = await svc.get_active_sessions_for_user(user.id)

    assert [s.jti for s in sessions] == [newer.jti, older.jti]


@pytest.mark.asyncio
async def test_get_session_by_id_found_and_missing(db_session, user_factory):
    user = await user_factory()
    row = await _add_session(db_session, user.id)
    svc = _make_session_service(db_session)

    found = await svc.get_session_by_id(row.id)
    assert found is not None
    assert found.jti == row.jti

    assert await svc.get_session_by_id(uuid.uuid4()) is None


# ---------------------------------------------------------------------------
# revoke_session_by_id / revoke_other_sessions (L257-296)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_revoke_session_by_id_revokes_and_rotates_key(
    db_session, user_factory, monkeypatch
):
    order: list[str] = []
    revoked_jtis: list[str] = []
    revoked_expiries: list[datetime] = []

    class _Backend:
        async def revoke_session(self, jti: str, expires_at: datetime | None = None):
            order.append("redis")
            revoked_jtis.append(jti)
            assert expires_at is not None
            revoked_expiries.append(expires_at)

    async def _get_backend():
        return _Backend()

    monkeypatch.setattr("app.auth.redis_session.get_session_backend", _get_backend)

    user = await user_factory()
    row = await _add_session(db_session, user.id)
    old_key = row.signing_key
    original_commit = db_session.commit

    async def _commit() -> None:
        order.append("database")
        await original_commit()

    monkeypatch.setattr(db_session, "commit", AsyncMock(side_effect=_commit))
    svc = _make_session_service(db_session)

    dto = await svc.revoke_session_by_id(row.id)
    assert dto is not None
    assert dto.revoked_at is not None
    assert dto.signing_key != old_key
    assert revoked_jtis == [row.jti]
    assert revoked_expiries == [row.expires_at]
    assert order == ["redis", "database"]


@pytest.mark.asyncio
async def test_revoke_session_by_id_missing_returns_none(db_session):
    svc = _make_session_service(db_session)
    assert await svc.revoke_session_by_id(uuid.uuid4()) is None


@pytest.mark.asyncio
async def test_revoke_session_by_id_backend_error_is_propagated(
    db_session, user_factory, monkeypatch
):
    class _Backend:
        async def revoke_session(self, jti: str, expires_at: datetime | None = None):
            raise RuntimeError("backend down")

    async def _get_backend():
        return _Backend()

    monkeypatch.setattr("app.auth.redis_session.get_session_backend", _get_backend)

    user = await user_factory()
    row = await _add_session(db_session, user.id)
    await db_session.commit()
    row_id = row.id
    row_type = type(row)
    old_key = row.signing_key
    svc = _make_session_service(db_session)

    with pytest.raises(RuntimeError, match="backend down"):
        await svc.revoke_session_by_id(row.id)

    assert not db_session.in_transaction()
    persisted = await db_session.get(row_type, row_id)
    assert persisted is not None
    assert persisted.revoked_at is None
    assert persisted.signing_key == old_key


@pytest.mark.asyncio
async def test_revoke_other_sessions_keeps_current_jti(db_session, user_factory):
    user = await user_factory()
    current = await _add_session(db_session, user.id, jti="current-jti")
    await _add_session(db_session, user.id)
    await _add_session(db_session, user.id)
    svc = _make_session_service(db_session)

    revoked = await svc.revoke_other_sessions(user.id, "current-jti")
    assert revoked == 2

    remaining = await svc.get_active_sessions_for_user(user.id)
    assert [s.jti for s in remaining] == [current.jti]


@pytest.mark.asyncio
async def test_revoke_other_sessions_without_current_revokes_all(
    db_session, user_factory
):
    user = await user_factory()
    await _add_session(db_session, user.id)
    await _add_session(db_session, user.id)
    svc = _make_session_service(db_session)

    revoked = await svc.revoke_other_sessions(user.id, None)
    assert revoked == 2
    assert await svc.get_active_sessions_for_user(user.id) == []


async def _add_known_device(
    db: AsyncSession, user_id: uuid.UUID, token_hash: str
) -> KnownLoginDevice:
    now = datetime.now(UTC)
    device = KnownLoginDevice(
        user_id=user_id,
        token_hash=token_hash,
        mfa_epoch=0,
        expires_at=now + timedelta(days=30),
        created_at=now,
    )
    db.add(device)
    await db.flush()
    return device


def _utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


@pytest.mark.asyncio
async def test_create_access_token_persists_all_metadata_and_signs_expected_claims(
    db_session: AsyncSession, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: list[tuple[object, ...]] = []

    async def _capture_register(*args: object) -> None:
        captured.append(args)

    monkeypatch.setattr(
        session_service_module, "register_session_bg", _capture_register
    )
    user = await user_factory(is_active=True)
    svc = _make_session_service(db_session)
    completed_at = datetime(2026, 6, 1, 10, 0, tzinfo=UTC)
    verified_at = datetime(2026, 6, 1, 10, 5, tzinfo=UTC)
    long_agent = "Browser/" + ("x" * 520)
    expected_agent = "Browser/" + ("x" * 504)
    fingerprint = "a" * 64

    token, session_dto = await svc.create_access_token(
        str(user.id),
        expires_delta_minutes=45,
        metadata={
            "ip_address": "198.51.100.7",
            "user_agent": long_agent,
            "accept_language": "en-US,en;q=0.9",
            "fingerprint_hash": fingerprint,
            "mfa_method": "totp",
            "mfa_required": True,
            "mfa_completed_at": completed_at,
            "mfa_verified_at": verified_at,
        },
        extra_claims={"role": "student", "scope": "read"},
    )

    assert session_dto.user_id == user.id
    assert uuid.UUID(session_dto.jti).version == 4
    assert session_dto.expires_at - session_dto.created_at == timedelta(minutes=45)
    assert session_dto.last_seen_at == session_dto.created_at
    assert (
        isinstance(session_dto.signing_key, str) and len(session_dto.signing_key) >= 32
    )
    assert session_dto.ip_address == "198.51.100.7"
    assert session_dto.user_agent == expected_agent
    assert session_dto.accept_language == "en-US,en;q=0.9"
    assert session_dto.fingerprint_hash == fingerprint
    assert session_dto.mfa_method == "totp"
    assert session_dto.mfa_required is True
    assert _utc(session_dto.mfa_completed_at) == completed_at
    assert _utc(session_dto.mfa_verified_at) == verified_at
    assert session_dto.mfa_epoch == 0

    row = await db_session.get(ActiveSession, session_dto.id)
    assert row is not None
    assert row.ip_address == "198.51.100.7"
    assert row.user_agent == expected_agent
    assert row.accept_language == "en-US,en;q=0.9"
    assert row.fingerprint_hash == fingerprint
    assert row.mfa_method == "totp"
    assert row.mfa_required is True
    assert _utc(row.mfa_completed_at) == completed_at
    assert _utc(row.mfa_verified_at) == verified_at
    assert row.mfa_epoch == 0

    header = jwt.get_unverified_header(token)
    assert header["alg"] == session_service_module.settings.algorithm
    assert header["kid"] == session_service_module.settings.jwt_signing_active_kid
    payload = decode_token(token)
    assert payload is not None
    assert payload["sub"] == str(user.id)
    assert payload["aud"] == session_service_module.settings.jwt_audience
    assert payload["iss"] == session_service_module.settings.jwt_issuer
    assert payload["is_active"] is True
    assert payload["jti"] == session_dto.jti
    assert payload["iat"] == payload["nbf"]
    assert payload["exp"] - payload["iat"] == 2700
    assert payload["role"] == "student"
    assert payload["scope"] == "read"

    assert captured == [
        (
            user.id,
            session_dto.jti,
            session_dto.expires_at,
            "198.51.100.7",
            expected_agent,
        )
    ]


@pytest.mark.asyncio
async def test_create_access_token_defaults_expiry_and_omits_blank_metadata(
    db_session: AsyncSession, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(session_service_module, "register_session_bg", AsyncMock())
    monkeypatch.setattr(
        session_service_module.settings, "access_token_expire_minutes", 19
    )
    user = await user_factory(is_active=True)
    svc = _make_session_service(db_session)

    token_blank, dto_blank = await svc.create_access_token(
        user.id,
        expires_delta_minutes=None,
        metadata={
            "ip_address": "",
            "user_agent": "",
            "accept_language": None,
            "fingerprint_hash": "",
            "mfa_method": "",
        },
        extra_claims=None,
    )
    _, dto_none = await svc.create_access_token(
        user.id,
        expires_delta_minutes=None,
        metadata=None,
        extra_claims=None,
    )

    assert dto_blank.expires_at - dto_blank.created_at == timedelta(minutes=19)
    assert dto_blank.ip_address is None
    assert dto_blank.user_agent is None
    assert dto_blank.accept_language is None
    assert dto_blank.fingerprint_hash is None
    assert dto_blank.mfa_method is None
    assert dto_blank.mfa_required is False
    assert dto_blank.mfa_completed_at is None
    assert dto_blank.mfa_verified_at is None
    assert dto_none.signing_key != dto_blank.signing_key

    payload = decode_token(token_blank)
    assert payload is not None
    assert payload["is_active"] is True
    assert payload["exp"] - payload["iat"] == 1140


@pytest.mark.asyncio
@pytest.mark.parametrize("scenario", ["unknown", "inactive"])
async def test_create_access_token_rejects_unknown_and_inactive_users(
    db_session: AsyncSession,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    scenario: str,
) -> None:
    register = AsyncMock()
    monkeypatch.setattr(session_service_module, "register_session_bg", register)
    subject = uuid.uuid4()
    if scenario == "inactive":
        user = await user_factory(is_active=False)
        subject = user.id
    svc = _make_session_service(db_session)

    with pytest.raises(HTTPException) as exc_info:
        await svc.create_access_token(subject)

    assert exc_info.value.status_code == 401
    assert exc_info.value.detail == "credentials_invalid"
    rows = (
        (
            await db_session.execute(
                select(ActiveSession).where(ActiveSession.user_id == subject)
            )
        )
        .scalars()
        .all()
    )
    assert rows == []
    register.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("user_epoch", "requested_epoch", "allowed"),
    [
        (2, "2", True),
        (2, 2, True),
        (2, None, True),
        (0, 0, True),
        (2, 0, False),
        (2, 1, False),
        (2, "bad", False),
        (2, [], False),
    ],
)
async def test_create_access_token_validates_mfa_epoch_against_locked_user(
    db_session: AsyncSession,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    user_epoch: int,
    requested_epoch: object,
    allowed: bool,
) -> None:
    register = AsyncMock()
    monkeypatch.setattr(session_service_module, "register_session_bg", register)
    user = await user_factory(is_active=True, mfa_epoch=user_epoch)
    svc = _make_session_service(db_session)

    if allowed:
        _, dto = await svc.create_access_token(
            user.id, metadata={"mfa_epoch": requested_epoch}
        )
        assert dto.mfa_epoch == user_epoch
        register.assert_awaited_once()
        return

    with pytest.raises(HTTPException) as exc_info:
        await svc.create_access_token(user.id, metadata={"mfa_epoch": requested_epoch})

    assert exc_info.value.status_code == 401
    assert exc_info.value.detail == "credentials_invalid"
    rows = (
        (
            await db_session.execute(
                select(ActiveSession).where(ActiveSession.user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert rows == []
    register.assert_not_awaited()


@pytest.mark.asyncio
async def test_create_access_token_binds_mvp_tenant_claim_and_rejects_mismatch(
    db_session: AsyncSession, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    register = AsyncMock()
    monkeypatch.setattr(session_service_module, "register_session_bg", register)
    primary_tenant = Tenant(
        name="Primary University",
        slug=f"primary-{uuid.uuid4().hex[:8]}",
        is_active=True,
    )
    other_tenant = Tenant(
        name="Other University",
        slug=f"other-{uuid.uuid4().hex[:8]}",
        is_active=True,
    )
    db_session.add_all([primary_tenant, other_tenant])
    await db_session.commit()

    matching_user = await user_factory(is_active=True, tenant_id=primary_tenant.id)
    foreign_user = await user_factory(is_active=True, tenant_id=other_tenant.id)
    monkeypatch.setattr(
        session_service_module.settings, "mvp_tenant_id", primary_tenant.id
    )
    token = tenant_id_ctx.set(str(primary_tenant.id))
    svc = _make_session_service(db_session)
    try:
        jwt_token, _ = await svc.create_access_token(
            matching_user.id,
            extra_claims={"tenant_id": str(other_tenant.id), "role": "student"},
        )
        payload = decode_token(jwt_token)
        assert payload is not None
        assert payload["tenant_id"] == str(primary_tenant.id)
        assert payload["role"] == "student"

        with pytest.raises(HTTPException) as exc_info:
            await svc.create_access_token(foreign_user.id)
        assert exc_info.value.status_code == 401
        assert exc_info.value.detail == "credentials_invalid"
        foreign_rows = (
            (
                await db_session.execute(
                    select(ActiveSession).where(
                        ActiveSession.user_id == foreign_user.id
                    )
                )
            )
            .scalars()
            .all()
        )
        assert foreign_rows == []
    finally:
        tenant_id_ctx.reset(token)
        invalidate_mvp_tenant_cache(primary_tenant.id)


@pytest.mark.asyncio
async def test_enforce_limit_uses_configured_cap_and_ignores_expired_or_revoked(
    db_session: AsyncSession, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(session_service_module, "register_session_bg", AsyncMock())
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setattr(session_service_module.settings, "max_sessions_per_user", 1)
    user = await user_factory(is_active=True)
    now = datetime.now(UTC)
    expired = ActiveSession(
        user_id=user.id,
        jti=str(uuid.uuid4()),
        created_at=now - timedelta(hours=2),
        expires_at=now - timedelta(hours=1),
        last_seen_at=now - timedelta(hours=2),
    )
    db_session.add(expired)
    await db_session.flush()
    await _add_session(db_session, user.id, revoked=True)
    await _add_session(db_session, user.id)
    svc = _make_session_service(db_session)

    with pytest.raises(HTTPException) as exc_info:
        await svc.create_access_token(user.id)
    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == "too_many_sessions"

    monkeypatch.setattr(session_service_module.settings, "max_sessions_per_user", 2)
    _, created = await svc.create_access_token(user.id)
    assert created.user_id == user.id


@pytest.mark.asyncio
async def test_get_active_sessions_isolates_users(
    db_session: AsyncSession, user_factory
) -> None:
    owner = await user_factory()
    other = await user_factory()
    owned = await _add_session(db_session, owner.id)
    await _add_session(db_session, other.id)
    svc = _make_session_service(db_session)

    sessions = await svc.get_active_sessions_for_user(owner.id)
    assert [s.jti for s in sessions] == [owned.jti]


@pytest.mark.asyncio
async def test_revoke_session_preserves_original_revoked_at_and_forgets_owner_devices(
    db_session: AsyncSession, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _Backend:
        async def revoke_session(
            self, _jti: str, expires_at: datetime | None = None
        ) -> None:
            assert expires_at is not None

    monkeypatch.setattr(
        "app.auth.redis_session.get_session_backend",
        AsyncMock(return_value=_Backend()),
    )
    owner = await user_factory()
    other = await user_factory()
    original_revoked_at = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)
    row = ActiveSession(
        user_id=owner.id,
        jti=str(uuid.uuid4()),
        created_at=original_revoked_at - timedelta(hours=1),
        expires_at=original_revoked_at + timedelta(hours=1),
        revoked_at=original_revoked_at,
        last_seen_at=original_revoked_at,
    )
    db_session.add(row)
    await db_session.flush()
    old_key = row.signing_key
    await _add_known_device(db_session, owner.id, "1" * 64)
    other_device = await _add_known_device(db_session, other.id, "2" * 64)
    svc = _make_session_service(db_session)

    dto = await svc.revoke_session_by_id(row.id)
    assert dto is not None
    assert _utc(dto.revoked_at) == original_revoked_at
    assert dto.signing_key != old_key
    owner_devices = (
        (
            await db_session.execute(
                select(KnownLoginDevice).where(KnownLoginDevice.user_id == owner.id)
            )
        )
        .scalars()
        .all()
    )
    other_devices = (
        (
            await db_session.execute(
                select(KnownLoginDevice).where(KnownLoginDevice.user_id == other.id)
            )
        )
        .scalars()
        .all()
    )
    assert owner_devices == []
    assert [d.id for d in other_devices] == [other_device.id]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [RedisConnectionError("redis down"), OSError("socket down")],
)
async def test_revoke_session_rolls_back_state_and_devices_on_transport_error(
    db_session: AsyncSession,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
) -> None:
    class _FailingBackend:
        async def revoke_session(
            self, _jti: str, expires_at: datetime | None = None
        ) -> None:
            raise error

    monkeypatch.setattr(
        "app.auth.redis_session.get_session_backend",
        AsyncMock(return_value=_FailingBackend()),
    )
    owner = await user_factory()
    row = await _add_session(db_session, owner.id)
    device = await _add_known_device(db_session, owner.id, "3" * 64)
    await db_session.commit()
    row_id = row.id
    device_id = device.id
    old_key = row.signing_key
    svc = _make_session_service(db_session)

    with pytest.raises(type(error)):
        await svc.revoke_session_by_id(row_id)

    assert not db_session.in_transaction()
    persisted = await db_session.get(ActiveSession, row_id)
    assert persisted is not None
    assert persisted.revoked_at is None
    assert persisted.signing_key == old_key
    persisted_device = await db_session.get(KnownLoginDevice, device_id)
    assert persisted_device is not None


@pytest.mark.asyncio
async def test_revoke_other_sessions_isolates_user_and_forgets_devices(
    db_session: AsyncSession, user_factory
) -> None:
    owner = await user_factory()
    other = await user_factory()
    current = await _add_session(db_session, owner.id, jti="keep-current-jti")
    await _add_session(db_session, owner.id, jti="drop-sibling-jti")
    other_session = await _add_session(db_session, other.id, jti="other-user-jti")
    await _add_known_device(db_session, owner.id, "4" * 64)
    other_device = await _add_known_device(db_session, other.id, "5" * 64)
    svc = _make_session_service(db_session)

    revoked = await svc.revoke_other_sessions(owner.id, "keep-current-jti")
    assert revoked == 1
    assert [s.jti for s in await svc.get_active_sessions_for_user(owner.id)] == [
        current.jti
    ]
    assert [s.jti for s in await svc.get_active_sessions_for_user(other.id)] == [
        other_session.jti
    ]
    owner_devices = (
        (
            await db_session.execute(
                select(KnownLoginDevice).where(KnownLoginDevice.user_id == owner.id)
            )
        )
        .scalars()
        .all()
    )
    other_devices = (
        (
            await db_session.execute(
                select(KnownLoginDevice).where(KnownLoginDevice.user_id == other.id)
            )
        )
        .scalars()
        .all()
    )
    assert owner_devices == []
    assert [d.id for d in other_devices] == [other_device.id]
