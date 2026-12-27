import datetime as dt
import logging
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import func, select

from app.core.config import settings
from app.models import PasswordResetToken, User
from app.services import password_reset_cleanup as cleanup_module
from app.services.password_reset_cleanup import (
    cleanup_stale_password_reset_tokens,
)
from app.utils.email import RESET_TOKEN_EXPIRY_MINUTES


@pytest.mark.asyncio
async def test_cleanup_stale_password_reset_tokens_respects_retention(db_session):
    now = dt.datetime.now(dt.UTC)

    user = User(email="reset-cleanup@example.com", hashed_password="x")
    db_session.add(user)
    await db_session.flush()

    expired = PasswordResetToken(
        user_id=user.id,
        token_hash="expired",
        expires_at=now - dt.timedelta(minutes=1),
        used=False,
        created_at=now - dt.timedelta(minutes=RESET_TOKEN_EXPIRY_MINUTES + 5),
    )
    used_old = PasswordResetToken(
        user_id=user.id,
        token_hash="used-old",
        expires_at=now + dt.timedelta(minutes=10),
        used=True,
        created_at=now - dt.timedelta(minutes=60),
    )
    used_recent = PasswordResetToken(
        user_id=user.id,
        token_hash="used-recent",
        expires_at=now + dt.timedelta(minutes=10),
        used=True,
        created_at=now - dt.timedelta(minutes=10),
    )
    active = PasswordResetToken(
        user_id=user.id,
        token_hash="active",
        expires_at=now + dt.timedelta(minutes=30),
        used=False,
    )

    db_session.add_all([expired, used_old, used_recent, active])
    await db_session.commit()

    removed = await cleanup_stale_password_reset_tokens(now=now, retention_minutes=30)
    assert removed == 2

    remaining_tokens = await db_session.execute(select(PasswordResetToken.token_hash))
    remaining = {row[0] for row in remaining_tokens}
    assert remaining == {"used-recent", "active"}


@pytest.mark.asyncio
async def test_cleanup_stale_password_reset_tokens_default_retention(db_session):
    now = dt.datetime.now(dt.UTC)

    user = User(email="reset-default@example.com", hashed_password="x")
    db_session.add(user)
    await db_session.flush()

    expired = PasswordResetToken(
        user_id=user.id,
        token_hash="expired-default",
        expires_at=now - dt.timedelta(minutes=RESET_TOKEN_EXPIRY_MINUTES + 1),
        used=False,
        created_at=now - dt.timedelta(minutes=RESET_TOKEN_EXPIRY_MINUTES + 1),
    )
    db_session.add(expired)
    await db_session.commit()

    removed = await cleanup_stale_password_reset_tokens(now=now)
    assert removed == 1

    remaining_tokens = await db_session.execute(select(PasswordResetToken.token_hash))
    assert list(remaining_tokens) == []


@pytest.mark.asyncio
async def test_forgot_password_limits_active_tokens(
    async_client, user_factory, db_session
):
    user = await user_factory(email="limit-reset@example.com")

    iterations = settings.password_reset_max_active_tokens + 2
    for _ in range(iterations):
        response = await async_client.post(
            "/password/forgot", json={"email": user.email}
        )
        assert response.status_code == 200

    active = await db_session.execute(
        select(func.count())
        .select_from(PasswordResetToken)
        .where(
            PasswordResetToken.user_id == user.id,
            PasswordResetToken.used.is_(False),
        )
    )
    active_count = active.scalar_one()

    assert active_count <= max(1, settings.password_reset_max_active_tokens)


@pytest.mark.asyncio
async def test_cleanup_stale_password_reset_tokens_no_args_and_zero_deleted(db_session):
    mock_factory = MagicMock()
    mock_factory.return_value.__aenter__.return_value = db_session
    mock_factory.return_value.__aexit__ = AsyncMock()

    with patch("app.services.password_reset_cleanup.async_session", mock_factory):
        deleted = await cleanup_stale_password_reset_tokens()
        assert deleted == 0


_NOW = datetime(2026, 5, 1, 12, 0, tzinfo=UTC)


class _RecordingSession:
    def __init__(self) -> None:
        self.commits = 0
        self.rollbacks = 0

    async def commit(self) -> None:
        self.commits += 1

    async def rollback(self) -> None:
        self.rollbacks += 1


class _FailingDlq:
    def __init__(self, db: object) -> None:
        self.db = db

    async def quarantine_expired_auth_payloads(self, *, now: datetime) -> None:
        raise RuntimeError(f"boom at {now.isoformat()}")


def _logged(caplog: pytest.LogCaptureFixture, level: int) -> list[str]:
    return [
        record.msg["message"] if isinstance(record.msg, dict) else record.getMessage()
        for record in caplog.records
        if record.name == cleanup_module.logger.name and record.levelno == level
    ]


def test_current_time_is_taken_in_utc() -> None:
    assert cleanup_module._now().tzinfo is UTC


@pytest.mark.asyncio
@pytest.mark.parametrize("retention_minutes", [0, -5])
async def test_cleanup_deletes_tokens_exactly_at_the_expiry_and_retention_limits(
    db_session,
    caplog: pytest.LogCaptureFixture,
    retention_minutes: int,
) -> None:
    user = User(email="cleanup-limits@example.com", hashed_password="x")
    db_session.add(user)
    await db_session.flush()
    later = _NOW + timedelta(minutes=10)
    just_after = _NOW + timedelta(seconds=1)
    db_session.add_all(
        PasswordResetToken(
            user_id=user.id,
            token_hash=name,
            expires_at=expires_at,
            used=used,
            created_at=created_at,
        )
        for name, expires_at, used, created_at in (
            ("expires-now", _NOW, False, _NOW),
            ("used-at-cutoff", later, True, _NOW),
            ("used-after-cutoff", later, True, just_after),
            ("expires-next", just_after, False, _NOW),
        )
    )
    await db_session.commit()

    with caplog.at_level(logging.INFO, logger=cleanup_module.logger.name):
        deleted = await cleanup_module.cleanup_stale_password_reset_tokens(
            db=db_session, now=_NOW, retention_minutes=retention_minutes
        )

    remaining = await db_session.scalars(select(PasswordResetToken.token_hash))
    assert deleted == 2
    assert set(remaining) == {"used-after-cutoff", "expires-next"}
    assert "Removed 2 stale password reset tokens" in _logged(caplog, logging.INFO)


@pytest.mark.asyncio
async def test_quarantine_failure_rolls_back_and_names_only_the_error_type(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    session = _RecordingSession()
    monkeypatch.setattr(cleanup_module, "DeadLetterQueue", _FailingDlq)

    with caplog.at_level(logging.WARNING, logger=cleanup_module.logger.name):
        await cleanup_module._quarantine_expired_dlq_auth_payloads(session, now=_NOW)

    assert (session.commits, session.rollbacks) == (0, 1)
    assert _logged(caplog, logging.WARNING) == [
        "Expired DLQ auth payload quarantine failed: error_type=RuntimeError"
    ]


@pytest.mark.asyncio
async def test_cleanup_with_its_own_session_keeps_the_given_time_and_retention(
    db_session,
) -> None:
    user = User(email="cleanup-own-session@example.com", hashed_password="x")
    db_session.add(user)
    await db_session.flush()
    retention = RESET_TOKEN_EXPIRY_MINUTES + 30
    later = _NOW + timedelta(minutes=10)
    db_session.add_all(
        PasswordResetToken(
            user_id=user.id,
            token_hash=name,
            expires_at=later,
            used=True,
            created_at=_NOW - timedelta(minutes=age),
        )
        for name, age in (("past", retention + 1), ("within", retention - 1))
    )
    await db_session.commit()
    factory = MagicMock()
    factory.return_value.__aenter__.return_value = db_session
    factory.return_value.__aexit__ = AsyncMock(return_value=False)

    with patch.object(cleanup_module, "async_session", factory):
        deleted = await cleanup_stale_password_reset_tokens(
            now=_NOW, retention_minutes=retention
        )

    remaining = await db_session.scalars(select(PasswordResetToken.token_hash))
    assert deleted == 1
    assert list(remaining) == ["within"]
