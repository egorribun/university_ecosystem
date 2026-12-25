"""The MFA reset command: its options, lookup, audit record and summary."""

from __future__ import annotations

import argparse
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
    _async_main,
    _audit_cli,
    _build_arg_parser,
    _load_user,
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


def test_build_arg_parser_description_required_group_and_help_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # argparse colours and wraps the help by these.
    monkeypatch.setenv("PYTHON_COLORS", "0")
    monkeypatch.setenv("COLUMNS", "200")
    parser = _build_arg_parser()

    assert parser.description == "Reset all MFA methods for a specific user"
    with pytest.raises(SystemExit) as missing:
        parser.parse_args([])
    assert missing.value.code == 2

    normalized = " ".join(parser.format_help().split())
    assert (
        "--user-id USER_ID Reset MFA for the user with the given UUID --email"
        in normalized
    )
    assert (
        "--email EMAIL Reset MFA for the user with the given email address --no-notify"
        in normalized
    )
    assert normalized.endswith(
        "--no-notify Skip sending a notification to the affected user"
    )


def test_audit_cli_preserves_non_ascii_characters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    log_info = MagicMock()
    monkeypatch.setattr(reset_mfa.audit_logger, "info", log_info)

    _audit_cli(
        "users.mfa.reset",
        user_id="user-1",
        reason="причина",
        extra={"note": "тест"},
    )

    log_info.assert_called_once()
    raw = log_info.call_args.args[0]
    assert "причина" in raw
    assert "тест" in raw
    assert json.loads(raw) == {
        "event": "users.mfa.reset",
        "user_id": "user-1",
        "reason": "причина",
        "source": "management",
        "note": "тест",
    }


@pytest.mark.asyncio
async def test_load_user_matches_email_case_insensitively(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    target = await user_factory(email="MixedCase@Example.EDU")
    await user_factory(email="other@example.edu")

    found = await _load_user(
        db_session,
        user_id=None,
        email="  mixedcase@EXAMPLE.edu  ",
    )

    assert isinstance(found, User)
    assert found.id == target.id


@pytest.mark.asyncio
async def test_reset_user_mfa_audits_a_reset_and_a_reset_with_nothing_to_do(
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

    with pytest.raises(ValueError, match=r"^User not found$"):
        await _reset_user_mfa(user_id=None, email="missing@example.edu", notify=False)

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


@pytest.mark.asyncio
async def test_async_main_forwards_email_defaults_notify_and_prints_summary(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    tenant = Tenant(
        id=uuid.uuid4(),
        name="Campus",
        slug=f"campus-{uuid.uuid4().hex[:8]}",
        is_active=True,
    )
    db_session.add(tenant)
    await db_session.flush()
    target = await user_factory(email="cli@example.edu", tenant_id=tenant.id)
    stats = MfaResetStats(
        totp_deleted=2,
        challenges_revoked=5,
        fields_cleared=True,
        session_revocations=[],
    )
    create_notifications = AsyncMock()
    monkeypatch.setattr(reset_mfa, "async_session", lambda: _SessionContext(db_session))
    monkeypatch.setattr(
        reset_mfa.mfa,
        "reset_user_mfa",
        AsyncMock(return_value=stats),
    )
    monkeypatch.setattr(
        reset_mfa.mfa,
        "publish_mfa_session_revocations",
        AsyncMock(),
    )
    monkeypatch.setattr(
        reset_mfa, "create_notifications_for_users", create_notifications
    )

    await _async_main(argparse.Namespace(email="cli@example.edu"))

    create_notifications.assert_awaited_once()
    captured = capsys.readouterr()
    assert captured.out == (
        f"MFA reset completed for user {target.id} "
        "{'totp_deleted': 2, 'challenges_revoked': 5, 'fields_cleared': True}\n"
    )
