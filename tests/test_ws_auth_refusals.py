"""Why the WebSocket credential checks refuse, and what operators see."""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api.ws import auth
from app.core.config import settings
from app.models import ActiveSession
from tests.helpers.log_events import captured_log_events


def _revocation_store(monkeypatch, *, revoked: bool = False, error=None):
    redis = SimpleNamespace(
        exists=AsyncMock(return_value=revoked, side_effect=error),
        getdel=AsyncMock(return_value=None),
    )
    monkeypatch.setattr(
        auth, "get_revocation_redis_client", AsyncMock(return_value=redis)
    )
    return redis


def _claims(monkeypatch, **claims) -> None:
    monkeypatch.setattr("app.auth.security.decode_token", lambda _token: claims)


@pytest.mark.asyncio
async def test_a_token_of_another_tenant_is_refused(monkeypatch) -> None:
    monkeypatch.setattr(settings, "mvp_tenant_id", uuid.uuid4())
    _claims(monkeypatch, sub=str(uuid.uuid4()), jti="j", tenant_id="other")

    with captured_log_events(auth) as events:
        assert await auth.get_user_from_token("token") == (None, None)

    assert events == [
        {
            "event": "WebSocket JWT rejected by tenant_id claim mismatch",
            "log_level": "debug",
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("credential", "revoked", "error", "event", "level"),
    [
        (
            "token",
            True,
            None,
            "WebSocket session rejected by durable revocation state",
            "debug",
        ),
        (
            "token",
            False,
            OSError("down"),
            "WebSocket session revocation verification unavailable",
            "warning",
        ),
        (
            "ticket",
            True,
            None,
            "WebSocket ticket session rejected by durable revocation state",
            "debug",
        ),
        (
            "ticket",
            False,
            OSError("down"),
            "WebSocket ticket revocation verification unavailable",
            "warning",
        ),
    ],
)
async def test_a_tombstoned_or_unverifiable_session_is_refused(
    monkeypatch, credential, revoked, error, event, level
) -> None:
    redis = _revocation_store(monkeypatch, revoked=revoked, error=error)
    monkeypatch.setattr(settings, "mvp_tenant_id", None)
    user_id = str(uuid.uuid4())
    _claims(monkeypatch, sub=user_id, jti="session")

    with captured_log_events(auth) as events:
        if credential == "token":
            outcome = await auth.get_user_from_token("token")
        else:
            redis.getdel.return_value = (
                f"{user_id}:session:{int(datetime.now(UTC).timestamp()) + 60}"
            )
            outcome = await auth.get_user_from_ticket("a" * 64)

    assert outcome == (None, None)
    redis.exists.assert_awaited_once_with("revoked:jti:session")
    assert events == [{"event": event, "log_level": level}]


@pytest.mark.asyncio
async def test_a_ticket_of_the_wrong_length_is_reported_with_its_length(
    monkeypatch,
) -> None:
    redis = _revocation_store(monkeypatch)

    with captured_log_events(auth) as events:
        assert await auth.get_user_from_ticket("a" * 63) == (None, None)

    redis.getdel.assert_not_awaited()
    assert events == [
        {
            "event": "WS ticket rejected: invalid format (len=%d)",
            "log_level": "warning",
            "positional_args": (63,),
        }
    ]


@pytest.mark.asyncio
async def test_last_seen_is_an_aware_utc_time() -> None:
    before = datetime.now(UTC)

    seen = await auth.update_last_seen(None)

    assert seen.utcoffset() == timedelta(0)
    assert before <= seen <= datetime.now(UTC)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("owner", "epoch", "usable"),
    [("own", 2, True), ("own", 1, False), ("someone else", 2, False)],
)
async def test_a_borrowed_session_must_belong_to_the_socket_user_and_epoch(
    db_session, user_factory, monkeypatch, owner: str, epoch: int, usable: bool
) -> None:
    redis = _revocation_store(monkeypatch)
    user = await user_factory()
    other = await user_factory()
    user.mfa_epoch = other.mfa_epoch = 2
    jti = uuid.uuid4().hex
    db_session.add(
        ActiveSession(
            user_id=user.id if owner == "own" else other.id,
            jti=jti,
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            mfa_epoch=epoch,
        )
    )
    await db_session.commit()

    with captured_log_events(auth) as events:
        result = await auth.validate_borrowed_ws_session(
            user.id, jti, db_session, asyncio.Lock()
        )

    assert result is usable
    assert events == []
    redis.exists.assert_awaited_once_with(f"revoked:jti:{jti}")
