"""Behavioural tests for LoginSessionManager response handoff."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks, Request, Response

from app.models.enums import UserRole
from app.schemas import schemas
from app.schemas.identity import SessionSigningKeyOut
from app.services.auth.login_session_manager import LoginSessionManager


def _build_request() -> Request:
    scope: dict[str, Any] = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/auth/login",
        "headers": [(b"user-agent", b"pytest")],
        "query_string": b"",
        "scheme": "http",
        "server": ("testserver", 80),
        "client": ("192.0.2.1", 8080),
        "root_path": "",
    }
    return Request(scope)


def _make_user(
    *,
    user_id: Any,
    email: str = "student@example.com",
    mfa_required: bool = False,
    mfa_default_method: str | None = None,
    mfa_epoch: int = 2,
) -> Any:
    return SimpleNamespace(
        id=user_id,
        email=email,
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
        mfa_required=mfa_required,
        mfa_default_method=mfa_default_method,
        mfa_last_verified_at=None,
        mfa_epoch=mfa_epoch,
    )


@pytest.mark.asyncio
async def test_finalize_login_returns_session_signing_key_and_no_body_token() -> None:
    user_id = uuid4()
    session_id = uuid4()
    jti = uuid4()
    signing_ref = "channel-label"
    user = _make_user(user_id=user_id, mfa_epoch=2)
    session = SimpleNamespace(
        id=session_id,
        jti=jti,
        mfa_verified_at=None,
        signing_key=signing_ref,
    )
    session_service = MagicMock(
        create_access_token=AsyncMock(return_value=("stub-jwt", session))
    )
    redis_session = MagicMock(create_session=AsyncMock())
    manager = LoginSessionManager(session_service, redis_session, MagicMock())
    db_session = MagicMock(scalar=AsyncMock(return_value=3))
    request = _build_request()
    response = Response()
    bg_tasks = BackgroundTasks()

    with (
        patch(
            "app.services.auth_service.attach_pending_email",
            new=AsyncMock(return_value=None),
        ),
        patch(
            "app.services.auth.login_session_manager.metrics.record_login_success",
        ),
    ):
        result = await manager.finalize_login(
            user=user,
            request=request,
            response=response,
            bg_tasks=bg_tasks,
            db_session=db_session,
        )

    assert isinstance(result, schemas.TokenWithProfile)
    assert result.access_token is None
    assert result.user.id == user_id
    assert result.user.email == "student@example.com"
    assert result.user.recovery_codes_left == 3
    assert result.session == SessionSigningKeyOut(signing_key=signing_ref)
    assert bg_tasks.tasks == []
    assert "bg_tasks" not in session_service.create_access_token.await_args.kwargs
    assert request.state.rotate_csrf is True
    db_session.scalar.assert_awaited_once()


@pytest.mark.asyncio
async def test_complete_step_up_returns_session_signing_key_and_profile() -> None:
    user_id = uuid4()
    session_id = uuid4()
    signing_ref = "step-up-channel"
    user = _make_user(
        user_id=user_id,
        mfa_required=True,
        mfa_default_method="totp",
        mfa_epoch=5,
    )
    session: Any = SimpleNamespace(
        id=session_id,
        signing_key=signing_ref,
        mfa_epoch=4,
    )
    db_session = MagicMock(scalar=AsyncMock(return_value=2))
    manager = LoginSessionManager(MagicMock(), MagicMock(), MagicMock())
    record_success = AsyncMock()

    with (
        patch("app.auth.mfa.record_mfa_success", new=record_success),
        patch(
            "app.services.auth_service.attach_pending_email",
            new=AsyncMock(return_value=None),
        ),
    ):
        result = await manager.complete_step_up(
            user=user,
            session=session,
            db_session=db_session,
            method="totp",
        )

    record_success.assert_awaited_once_with(
        db_session,
        user=user,
        session=session,
        method="totp",
    )
    assert session.mfa_epoch == 5
    assert isinstance(result, schemas.TokenWithProfile)
    assert result.access_token is None
    assert result.user.id == user_id
    assert result.user.email == "student@example.com"
    assert result.user.recovery_codes_left == 2
    assert result.session == SessionSigningKeyOut(signing_key=signing_ref)
    db_session.scalar.assert_awaited_once()
