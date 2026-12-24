from __future__ import annotations

from datetime import UTC, datetime
from types import TracebackType
from unittest.mock import AsyncMock

import pytest

from app.services import mfa_challenge_cleanup as cleanup_module
from app.services.mfa_challenge_cleanup import cleanup_stale_mfa_challenges


class _SessionContext:
    def __init__(self, session: AsyncMock) -> None:
        self._session = session

    async def __aenter__(self) -> AsyncMock:
        return self._session

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


@pytest.mark.asyncio
async def test_cleanup_clamps_negative_grace_period_to_zero_and_commits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = AsyncMock()
    fixed_now = datetime(2026, 5, 1, 12, 0, 0, tzinfo=UTC)
    purge = AsyncMock(return_value=3)
    monkeypatch.setattr(cleanup_module, "purge_expired_challenges", purge)

    deleted = await cleanup_stale_mfa_challenges(
        db=db,
        grace_period_seconds=-5,
        now=fixed_now,
    )

    assert deleted == 3
    purge.assert_awaited_once_with(
        db,
        grace_period_seconds=0,
        now=fixed_now,
    )
    db.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_cleanup_owned_session_forwards_explicit_grace_period_and_now(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = AsyncMock()
    fixed_now = datetime(2026, 5, 2, 8, 30, 0, tzinfo=UTC)
    purge = AsyncMock(return_value=2)
    monkeypatch.setattr(
        cleanup_module.settings,
        "mfa_challenge_cleanup_grace_period_seconds",
        999,
    )
    monkeypatch.setattr(cleanup_module, "async_session", lambda: _SessionContext(db))
    monkeypatch.setattr(cleanup_module, "purge_expired_challenges", purge)

    deleted = await cleanup_stale_mfa_challenges(
        grace_period_seconds=12,
        now=fixed_now,
    )

    assert deleted == 2
    purge.assert_awaited_once_with(
        db,
        grace_period_seconds=12,
        now=fixed_now,
    )
    db.commit.assert_awaited_once_with()
