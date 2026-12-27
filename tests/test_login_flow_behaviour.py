"""Behavioural tests for login orchestration, MFA delegation, and cookie clearing."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Message, Scope

from app.auth import schemas as auth_schemas
from app.core.config import settings
from app.models import KnownLoginDevice, User
from app.models.enums import UserRole
from app.schemas import schemas
from app.services.auth.login_service import LoginService


def _make_request(*, accept_language: str = "en") -> Request:
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "https",
        "path": "/api/v1/auth/login",
        "raw_path": b"/api/v1/auth/login",
        "query_string": b"",
        "headers": [(b"accept-language", accept_language.encode("ascii"))],
        "server": ("app.example.test", 443),
        "client": ("198.51.100.12", 54321),
    }

    async def _receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(scope, _receive)


def _token_response(user: User) -> schemas.TokenWithProfile:
    now = datetime.now(UTC)
    profile = schemas.UserOut(
        id=user.id,
        email=user.email,
        full_name="Test Student",
        role=user.role,
        group_id=user.group_id,
        avatar_url=None,
        is_active=user.is_active,
        mfa_required=user.mfa_required,
        created_at=now,
    )
    return schemas.TokenWithProfile(
        access_token="token-placeholder",
        token_type="bearer",
        user=profile,
    )


async def _create_user(
    db_session: AsyncSession, *, preferred_locale: str | None = None
) -> User:
    placeholder_hash = "placeholder-hash-value"
    user = User(
        id=uuid4(),
        email=f"login-{uuid4().hex[:8]}@example.edu",
        hashed_password=placeholder_hash,
        role=UserRole.STUDENT,
        is_active=True,
    )
    db_session.add(user)
    await db_session.commit()
    await db_session.refresh(user)
    user.preferred_locale = preferred_locale
    return user


@dataclass
class _StubValidator:
    user: User
    calls: list[dict[str, object]] = field(default_factory=list)

    async def validate_credentials(
        self,
        email: str,
        password: str,
        request: Request,
        locale: str,
        bg_tasks: BackgroundTasks,
    ) -> User:
        self.calls.append(
            {
                "email": email,
                "password": password,
                "request": request,
                "locale": locale,
                "bg_tasks": bg_tasks,
            }
        )
        return self.user


@dataclass
class _StubMfaCoordinator:
    challenge_result: auth_schemas.PendingMfaResponse | None = None
    repo: object = field(default_factory=object)
    challenge_calls: list[dict[str, object]] = field(default_factory=list)
    collect_calls: list[dict[str, object]] = field(default_factory=list)

    async def check_and_issue_challenges(
        self,
        user: User,
        request: Request,
        response: Response,
        locale: str,
        trust_device: bool = False,
    ) -> auth_schemas.PendingMfaResponse | None:
        self.challenge_calls.append(
            {
                "user": user,
                "request": request,
                "response": response,
                "locale": locale,
                "trust_device": trust_device,
            }
        )
        return self.challenge_result

    async def _collect_mfa_challenges(
        self,
        user: User,
        locale: str,
        capabilities: dict[str, bool],
        session: object | None = None,
        request: Request | None = None,
        flow: str = "login",
    ) -> list[auth_schemas.MfaMethodChallengeOut]:
        self.collect_calls.append(
            {
                "user": user,
                "locale": locale,
                "capabilities": capabilities,
                "session": session,
                "request": request,
                "flow": flow,
            }
        )
        return []


@dataclass
class _StubSessionManager:
    result: schemas.TokenWithProfile
    calls: list[dict[str, object]] = field(default_factory=list)

    async def finalize_login(
        self,
        user: User,
        request: Request,
        response: Response,
        bg_tasks: BackgroundTasks,
        db_session: object,
        mfa_completed: bool = False,
        method: str = "password",
    ) -> schemas.TokenWithProfile:
        self.calls.append(
            {
                "user": user,
                "request": request,
                "response": response,
                "bg_tasks": bg_tasks,
                "db_session": db_session,
                "mfa_completed": mfa_completed,
                "method": method,
            }
        )
        return self.result


@pytest.mark.asyncio
async def test_perform_login_propagates_locales_defaults_and_persists_known_device(
    db_session: AsyncSession,
) -> None:
    user = await _create_user(db_session, preferred_locale=None)
    validator = _StubValidator(user=user)
    mfa_coord = _StubMfaCoordinator(challenge_result=None)
    expected = _token_response(user)
    session_manager = _StubSessionManager(result=expected)
    service = LoginService(validator, mfa_coord, session_manager, db_session)

    request = _make_request(accept_language="ru")
    response = Response()
    bg_tasks = BackgroundTasks()

    input_phrase = "sample-input-phrase"
    result = await service.perform_login(
        user.email, input_phrase, request, response, bg_tasks
    )

    assert result == expected
    assert validator.calls == [
        {
            "email": user.email,
            "password": input_phrase,
            "request": request,
            "locale": "ru",
            "bg_tasks": bg_tasks,
        }
    ]
    assert mfa_coord.challenge_calls == [
        {
            "user": user,
            "request": request,
            "response": response,
            "locale": "ru",
            "trust_device": False,
        }
    ]
    assert session_manager.calls == [
        {
            "user": user,
            "request": request,
            "response": response,
            "bg_tasks": bg_tasks,
            "db_session": db_session,
            "mfa_completed": False,
            "method": "password",
        }
    ]
    rows = (
        (
            await db_session.execute(
                select(KnownLoginDevice).where(KnownLoginDevice.user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 1
    assert "known_device=" in response.headers.get("set-cookie", "")


@pytest.mark.asyncio
async def test_perform_login_prefers_user_locale_for_mfa_and_returns_challenge(
    db_session: AsyncSession,
) -> None:
    user = await _create_user(db_session, preferred_locale="ru")
    pending = auth_schemas.PendingMfaResponse(
        user_id=user.id,
        default_method="totp",
        methods=[],
    )
    validator = _StubValidator(user=user)
    mfa_coord = _StubMfaCoordinator(challenge_result=pending)
    session_manager = _StubSessionManager(result=_token_response(user))
    service = LoginService(validator, mfa_coord, session_manager, db_session)

    request = _make_request(accept_language="en")
    response = Response()
    bg_tasks = BackgroundTasks()

    input_phrase = "sample-input-phrase"
    result = await service.perform_login(
        user.email,
        input_phrase,
        request,
        response,
        bg_tasks,
        trust_device=True,
    )

    assert result == pending
    assert validator.calls[0]["locale"] == "en"
    assert mfa_coord.challenge_calls[0]["locale"] == "ru"
    assert mfa_coord.challenge_calls[0]["trust_device"] is True
    assert session_manager.calls == []


@pytest.mark.asyncio
async def test_finalize_login_forwards_explicit_mfa_completion_and_method(
    db_session: AsyncSession,
) -> None:
    user = await _create_user(db_session)
    validator = _StubValidator(user=user)
    mfa_coord = _StubMfaCoordinator()
    expected = _token_response(user)
    session_manager = _StubSessionManager(result=expected)
    service = LoginService(validator, mfa_coord, session_manager, db_session)

    request = _make_request(accept_language="en")
    response = Response()
    bg_tasks = BackgroundTasks()

    result = await service.finalize_login(
        user,
        request,
        response,
        bg_tasks,
        mfa_completed=True,
        method="totp",
    )

    assert result == expected
    assert session_manager.calls[0]["mfa_completed"] is True
    assert session_manager.calls[0]["method"] == "totp"
    assert session_manager.calls[0]["db_session"] is db_session


def test_clear_access_token_cookie_honours_security_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "enable_strict_security_headers", True)
    monkeypatch.setattr(settings, "strict_security_headers_enabled", True)
    monkeypatch.setattr(settings, "security_cookie_samesite_override", "strict")
    response = Response()

    LoginService.clear_access_token_cookie(response)

    cookie = response.headers["set-cookie"]
    assert cookie.startswith("access_token_v2=")
    assert "HttpOnly" in cookie
    assert "Secure" in cookie
    assert "Path=/" in cookie
    assert "SameSite=strict" in cookie
    assert "Max-Age=0" in cookie


@pytest.mark.asyncio
async def test_collect_mfa_challenges_forwards_default_and_explicit_flow(
    db_session: AsyncSession,
) -> None:
    user = await _create_user(db_session)
    mfa_coord = _StubMfaCoordinator()
    service = LoginService(
        _StubValidator(user=user),
        mfa_coord,
        _StubSessionManager(result=_token_response(user)),
        db_session,
    )
    request = _make_request(accept_language="ru")
    session_marker = {"expires_at": datetime.now(UTC) + timedelta(minutes=5)}
    capabilities = {"totp": True, "email_otp": False}

    await service._collect_mfa_challenges(
        user, "ru", capabilities, session_marker, request=request
    )
    await service._collect_mfa_challenges(
        user, "ru", capabilities, session_marker, request=request, flow="step_up"
    )

    assert mfa_coord.collect_calls == [
        {
            "user": user,
            "locale": "ru",
            "capabilities": capabilities,
            "session": session_marker,
            "request": request,
            "flow": "login",
        },
        {
            "user": user,
            "locale": "ru",
            "capabilities": capabilities,
            "session": session_marker,
            "request": request,
            "flow": "step_up",
        },
    ]
