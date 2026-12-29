"""Behavioral tests for fingerprint-mismatch push retirement and environment rules."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException, Request
from sqlalchemy import select

from app.auth.fingerprint import _compute_fingerprint_hash
from app.core.localization import translate
from app.models import ActiveSession, PushSubscription
from app.services.auth import fingerprint_service as fingerprint_module


def _mismatch_request() -> Request:
    return Request(
        {
            "type": "http",
            "headers": [
                (b"user-agent", b"other-agent"),
                (b"accept-language", b"en"),
            ],
            "client": ("127.0.0.1", 1234),
        }
    )


async def _seed_sessions_and_push_rows(
    db_session,
    user,
    other_user,
) -> tuple[ActiveSession, UUID, dict[str, UUID]]:
    now = datetime.now(UTC)
    stored_agent = "stored-agent"
    stored_hash = _compute_fingerprint_hash(stored_agent, "en", "127.0.0.1")
    current_session = ActiveSession(
        user_id=user.id,
        jti=f"cur-{uuid4().hex[:16]}",
        expires_at=now + timedelta(hours=1),
        user_agent=stored_agent,
        accept_language="en",
        ip_address="127.0.0.1",
        fingerprint_hash=stored_hash,
    )
    other_session = ActiveSession(
        user_id=user.id,
        jti=f"oth-{uuid4().hex[:16]}",
        expires_at=now + timedelta(hours=1),
        user_agent=stored_agent,
        accept_language="en",
        ip_address="127.0.0.1",
        fingerprint_hash=stored_hash,
    )
    db_session.add_all([current_session, other_session])
    await db_session.flush()

    subscriptions = {
        "current": PushSubscription(
            user_id=user.id,
            session_id=current_session.id,
            endpoint="https://push.example.test/fp-current",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "unbound": PushSubscription(
            user_id=user.id,
            session_id=None,
            endpoint="https://push.example.test/fp-unbound",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "other": PushSubscription(
            user_id=user.id,
            session_id=other_session.id,
            endpoint="https://push.example.test/fp-other",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "foreign_same": PushSubscription(
            user_id=other_user.id,
            session_id=current_session.id,
            endpoint="https://push.example.test/fp-foreign-same",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
        "foreign_unbound": PushSubscription(
            user_id=other_user.id,
            session_id=None,
            endpoint="https://push.example.test/fp-foreign-unbound",
            p256dh="demo-p256dh",
            auth="demo-auth",
        ),
    }
    db_session.add_all(subscriptions.values())
    await db_session.flush()
    session_id = current_session.id
    sub_ids = {name: row.id for name, row in subscriptions.items()}
    await db_session.commit()
    return current_session, session_id, sub_ids


@pytest.mark.asyncio
async def test_production_mismatch_retires_only_the_sessions_push_rows_before_redis(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    other_user = await user_factory()
    session, session_id, sub_ids = await _seed_sessions_and_push_rows(
        db_session, user, other_user
    )
    expected_remaining = {
        sub_ids["other"],
        sub_ids["foreign_same"],
        sub_ids["foreign_unbound"],
    }
    expected_jti = session.jti
    expected_expires_at = session.expires_at
    seen_before_redis: list[set[UUID]] = []

    async def revoke_session(jti: str, *, expires_at: datetime) -> None:
        assert jti == expected_jti
        assert expires_at == expected_expires_at
        rows = await db_session.scalars(
            select(PushSubscription.id).execution_options(autoflush=False)
        )
        seen_before_redis.append(set(rows))

    monkeypatch.setenv("ENVIRONMENT", "production")
    service = fingerprint_module.AuthFingerprintService(_mismatch_request(), "en")
    redis_service = SimpleNamespace(revoke_session=revoke_session)

    with pytest.raises(HTTPException) as caught:
        await service.validate_fingerprint(user, session, db_session, redis_service)

    assert caught.value.status_code == 403
    assert caught.value.detail == translate(
        "errors.auth.session_compromised", locale="en"
    )
    assert seen_before_redis == [expected_remaining]

    await db_session.rollback()
    remaining = set(await db_session.scalars(select(PushSubscription.id)))
    assert remaining == expected_remaining
    revoked_at = await db_session.scalar(
        select(ActiveSession.revoked_at).where(ActiveSession.id == session_id)
    )
    assert revoked_at is not None


@pytest.mark.asyncio
async def test_production_mismatch_redis_failure_rolls_back_push_retirement(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    other_user = await user_factory()
    session, session_id, sub_ids = await _seed_sessions_and_push_rows(
        db_session, user, other_user
    )
    monkeypatch.setenv("ENVIRONMENT", "production")
    service = fingerprint_module.AuthFingerprintService(_mismatch_request(), "en")
    redis_service = SimpleNamespace(
        revoke_session=AsyncMock(side_effect=OSError("redis offline"))
    )

    with pytest.raises(OSError, match=r"^redis offline$"):
        await service.validate_fingerprint(user, session, db_session, redis_service)

    remaining = set(await db_session.scalars(select(PushSubscription.id)))
    assert remaining == set(sub_ids.values())
    revoked_at = await db_session.scalar(
        select(ActiveSession.revoked_at).where(ActiveSession.id == session_id)
    )
    assert revoked_at is None


@pytest.mark.asyncio
@pytest.mark.parametrize("env", ["testing", "development"])
async def test_non_enforcing_environments_keep_push_rows_on_mismatch(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    env: str,
) -> None:
    user = await user_factory()
    other_user = await user_factory()
    session, session_id, sub_ids = await _seed_sessions_and_push_rows(
        db_session, user, other_user
    )
    monkeypatch.setenv("ENVIRONMENT", env)
    service = fingerprint_module.AuthFingerprintService(_mismatch_request(), "en")
    redis_service = SimpleNamespace(revoke_session=AsyncMock())

    await service.validate_fingerprint(user, session, db_session, redis_service)

    redis_service.revoke_session.assert_not_awaited()
    remaining = set(await db_session.scalars(select(PushSubscription.id)))
    assert remaining == set(sub_ids.values())
    revoked_at = await db_session.scalar(
        select(ActiveSession.revoked_at).where(ActiveSession.id == session_id)
    )
    assert revoked_at is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("configured", "revoked"),
    [
        ("development", False),
        ("testing", False),
        ("dev", False),
        ("local", False),
        ("test", False),
        ("production", True),
    ],
)
async def test_empty_environment_variable_falls_back_to_settings_environment(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    configured: str,
    revoked: bool,
) -> None:
    user = await user_factory()
    other_user = await user_factory()
    session, session_id, sub_ids = await _seed_sessions_and_push_rows(
        db_session, user, other_user
    )
    monkeypatch.setenv("ENVIRONMENT", "")
    monkeypatch.setattr(
        fingerprint_module,
        "settings",
        SimpleNamespace(environment=configured),
    )
    service = fingerprint_module.AuthFingerprintService(_mismatch_request(), "en")
    redis_service = SimpleNamespace(revoke_session=AsyncMock())

    if revoked:
        with pytest.raises(HTTPException) as caught:
            await service.validate_fingerprint(user, session, db_session, redis_service)
        assert caught.value.status_code == 403
        assert caught.value.detail == translate(
            "errors.auth.session_compromised", locale="en"
        )
        await db_session.rollback()
        expected_remaining = {
            sub_ids["other"],
            sub_ids["foreign_same"],
            sub_ids["foreign_unbound"],
        }
    else:
        await service.validate_fingerprint(user, session, db_session, redis_service)
        expected_remaining = set(sub_ids.values())

    assert redis_service.revoke_session.await_count == int(revoked)
    remaining = set(await db_session.scalars(select(PushSubscription.id)))
    assert remaining == expected_remaining
    revoked_at = await db_session.scalar(
        select(ActiveSession.revoked_at).where(ActiveSession.id == session_id)
    )
    assert (revoked_at is not None) is revoked
