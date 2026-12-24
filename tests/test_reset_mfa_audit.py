from __future__ import annotations

import json
import uuid
from collections.abc import Awaitable, Callable
from types import TracebackType
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.mfa.lifecycle import MfaResetStats
from app.management import reset_mfa
from app.management.reset_mfa import (
    _reset_user_mfa,
)
from app.models import Tenant, User


class _SessionContext:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def __aenter__(self) -> AsyncSession:
        return self._session

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


@pytest.mark.asyncio
async def test_reset_user_mfa_email_lookup_missing_and_audit_payloads(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant = Tenant(
        id=uuid.uuid4(),
        name="Campus",
        slug=f"campus-{uuid.uuid4().hex[:8]}",
        is_active=True,
    )
    db_session.add(tenant)
    await db_session.flush()
    target = await user_factory(
        email="ResetTarget@Example.EDU",
        tenant_id=tenant.id,
    )
    log_info = MagicMock()
    publish = AsyncMock()
    create_notifications = AsyncMock()
    monkeypatch.setattr(reset_mfa, "async_session", lambda: _SessionContext(db_session))
    monkeypatch.setattr(reset_mfa.audit_logger, "info", log_info)
    monkeypatch.setattr(reset_mfa.mfa, "publish_mfa_session_revocations", publish)
    monkeypatch.setattr(
        reset_mfa, "create_notifications_for_users", create_notifications
    )

    with pytest.raises(ValueError) as missing:
        await _reset_user_mfa(
            user_id=None,
            email="missing@example.edu",
            notify=False,
        )
    assert str(missing.value) == "User not found"

    changed_stats = MfaResetStats(
        totp_deleted=2,
        challenges_revoked=5,
        fields_cleared=True,
        session_revocations=[],
    )
    monkeypatch.setattr(
        reset_mfa.mfa,
        "reset_user_mfa",
        AsyncMock(return_value=changed_stats),
    )

    user, stats = await _reset_user_mfa(
        user_id=None,
        email="  resettarget@EXAMPLE.edu  ",
        notify=True,
    )
    assert user.id == target.id
    assert stats is changed_stats
    create_notifications.assert_awaited_once()
    assert json.loads(log_info.call_args.args[0]) == {
        "event": "users.mfa.reset",
        "user_id": str(target.id),
        "reason": "admin_reset",
        "source": "management",
        "notify": "true",
        "totp_deleted": "2",
        "challenges_revoked": "5",
    }

    log_info.reset_mock()
    noop_stats = MfaResetStats(
        totp_deleted=0,
        challenges_revoked=0,
        fields_cleared=False,
        session_revocations=[],
    )
    monkeypatch.setattr(
        reset_mfa.mfa,
        "reset_user_mfa",
        AsyncMock(return_value=noop_stats),
    )
    await _reset_user_mfa(user_id=target.id, email=None, notify=False)
    assert json.loads(log_info.call_args.args[0]) == {
        "event": "users.mfa.reset",
        "user_id": str(target.id),
        "reason": "admin_reset_noop",
        "source": "management",
        "notify": "false",
        "totp_deleted": "0",
        "challenges_revoked": "0",
    }
