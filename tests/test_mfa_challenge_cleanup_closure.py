"""Closure test for the MFA cleanup scheduler's network-error branch."""

from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

from app.services import mfa_challenge_cleanup


async def test_mfa_cleanup_uses_default_clock_and_settings(monkeypatch):
    db = AsyncMock()
    purge = AsyncMock(return_value=4)
    monkeypatch.setattr(mfa_challenge_cleanup, "purge_expired_challenges", purge)

    deleted = await mfa_challenge_cleanup.cleanup_stale_mfa_challenges(db=db)

    assert deleted == 4
    purge.assert_awaited_once()
    assert purge.await_args.kwargs["grace_period_seconds"] >= 0
    assert isinstance(purge.await_args.kwargs["now"], datetime)
    assert purge.await_args.kwargs["now"].tzinfo is UTC
    db.commit.assert_awaited_once()


async def test_mfa_cleanup_opens_owned_session(monkeypatch):
    db = AsyncMock()
    purge = AsyncMock(return_value=1)
    monkeypatch.setattr(mfa_challenge_cleanup, "purge_expired_challenges", purge)
    now = datetime(2026, 5, 2, 8, 30, tzinfo=UTC)
    session_factory = MagicMock()
    session_factory.return_value.__aenter__ = AsyncMock(return_value=db)
    session_factory.return_value.__aexit__ = AsyncMock(return_value=None)

    with patch.object(mfa_challenge_cleanup, "async_session", session_factory):
        deleted = await mfa_challenge_cleanup.cleanup_stale_mfa_challenges(
            grace_period_seconds=10,
            now=now,
        )

    assert deleted == 1
    purge.assert_awaited_once_with(db, grace_period_seconds=10, now=now)
    db.commit.assert_awaited_once()


async def test_mfa_cleanup_clamps_a_negative_grace_period_to_zero(monkeypatch):
    db = AsyncMock()
    purge = AsyncMock(return_value=3)
    monkeypatch.setattr(mfa_challenge_cleanup, "purge_expired_challenges", purge)
    now = datetime(2026, 5, 1, 12, 0, tzinfo=UTC)

    deleted = await mfa_challenge_cleanup.cleanup_stale_mfa_challenges(
        db=db, grace_period_seconds=-5, now=now
    )

    assert deleted == 3
    purge.assert_awaited_once_with(db, grace_period_seconds=0, now=now)
    db.commit.assert_awaited_once_with()
