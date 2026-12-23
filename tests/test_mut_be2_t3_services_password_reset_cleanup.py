"""Boundaries and failure records of the password reset token cleanup."""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select

from app.models import PasswordResetToken, User
from app.services import password_reset_cleanup as cleanup_module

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
