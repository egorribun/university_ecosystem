"""Behavioral Tier0 tests for login-session finalization safeguards."""

from __future__ import annotations

import sys
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks, Request, Response

import app.models as models
from app.schemas.dtos.user import UserAuthDTO


def _recovery_count_db(count: int | None) -> MagicMock:
    """A session whose only query is the unused recovery-code COUNT."""
    return MagicMock(scalar=AsyncMock(return_value=count))


@pytest.mark.asyncio
async def test_finalize_login_updates_plain_user_after_mfa_completion() -> None:
    """MFA completion updates plain ORM-like objects without model_copy()."""
    from app.services.auth.login_session_manager import LoginSessionManager

    user = SimpleNamespace(
        id=uuid4(),
        is_active=True,
        role=SimpleNamespace(value="student"),
    )
    session = SimpleNamespace(jti=uuid4(), mfa_verified_at=datetime.now(UTC))
    session_service = AsyncMock()
    session_service.create_access_token.return_value = ("token", session)
    redis_session = AsyncMock()
    audit = MagicMock()
    manager = LoginSessionManager(
        session_service=session_service,
        redis_session_service=redis_session,
        geolocation_service=MagicMock(),
        audit=audit,
    )
    manager.extract_client_info = MagicMock(return_value=("127.0.0.1", "pytest"))
    manager.build_token_response = AsyncMock(return_value=MagicMock())
    fingerprint = SimpleNamespace(
        accept_language="en",
        fingerprint_hash="fingerprint",
    )
    csrf_rotation = MagicMock()
    request = MagicMock()
    response = MagicMock()
    bg_tasks = MagicMock()

    with (
        patch(
            "app.services.auth.login_session_manager.extract_fingerprint",
            return_value=fingerprint,
        ),
        patch(
            "app.services.auth.login_session_manager.metrics.record_login_success"
        ) as record_login_success,
        patch.dict(
            sys.modules,
            {"app.core.csrf": SimpleNamespace(signal_csrf_rotation=csrf_rotation)},
        ),
    ):
        await manager.finalize_login(
            user=user,
            request=request,
            response=response,
            bg_tasks=bg_tasks,
            db_session=MagicMock(),
            mfa_completed=True,
            method="totp",
        )

    assert isinstance(user.mfa_last_verified_at, datetime)
    metadata = session_service.create_access_token.await_args.kwargs["metadata"]
    assert metadata["mfa_method"] == "totp"
    assert metadata["mfa_completed_at"] == user.mfa_last_verified_at
    csrf_rotation.assert_called_once_with(request, session_id=str(session.jti))
    redis_session.create_session.assert_awaited_once()
    record_login_success.assert_called_once_with(method="totp")


@pytest.mark.asyncio
async def test_finalize_login_uses_model_copy_and_supports_password_login() -> None:
    from app.services.auth.login_session_manager import LoginSessionManager

    session_service = AsyncMock()
    session_service.create_access_token.return_value = (
        "token",
        SimpleNamespace(jti=uuid4(), mfa_verified_at=None),
    )
    redis_session = AsyncMock()
    audit = MagicMock()
    manager = LoginSessionManager(session_service, redis_session, MagicMock(), audit)
    manager.extract_client_info = MagicMock(return_value=("127.0.0.1", "pytest"))
    manager.build_token_response = AsyncMock(return_value=MagicMock())
    user = SimpleNamespace(
        id=uuid4(),
        is_active=True,
        role=SimpleNamespace(value="student"),
    )
    user.model_copy = MagicMock(return_value=user)

    with (
        patch(
            "app.services.auth.login_session_manager.extract_fingerprint",
            return_value=SimpleNamespace(
                accept_language="en", fingerprint_hash="fingerprint"
            ),
        ),
        patch("app.services.auth.login_session_manager.metrics.record_login_success"),
        patch.dict(
            sys.modules,
            {"app.core.csrf": SimpleNamespace(signal_csrf_rotation=MagicMock())},
        ),
    ):
        await manager.finalize_login(
            user=user,
            request=MagicMock(),
            response=MagicMock(),
            bg_tasks=MagicMock(),
            db_session=MagicMock(),
            mfa_completed=True,
            method="email_otp",
        )

    user.model_copy.assert_called_once()
    metadata = session_service.create_access_token.await_args.kwargs["metadata"]
    assert metadata["mfa_method"] == "email_otp"

    session_service.create_access_token.reset_mock()
    user.model_copy.reset_mock()
    with (
        patch(
            "app.services.auth.login_session_manager.extract_fingerprint",
            return_value=SimpleNamespace(
                accept_language="en", fingerprint_hash="fingerprint"
            ),
        ),
        patch("app.services.auth.login_session_manager.metrics.record_login_success"),
        patch.dict(
            sys.modules,
            {"app.core.csrf": SimpleNamespace(signal_csrf_rotation=MagicMock())},
        ),
    ):
        await manager.finalize_login(
            user=user,
            request=MagicMock(),
            response=MagicMock(),
            bg_tasks=MagicMock(),
            db_session=MagicMock(),
            mfa_completed=False,
            method="password",
        )

    user.model_copy.assert_not_called()
    metadata = session_service.create_access_token.await_args.kwargs["metadata"]
    assert metadata["mfa_method"] is None
    assert "mfa_completed_at" not in metadata


@pytest.mark.asyncio
async def test_build_token_response_handles_pending_email_and_signing_key() -> None:
    from app.models.enums import UserRole
    from app.schemas.dtos import UserDTO
    from app.services.auth.login_session_manager import LoginSessionManager

    user = UserDTO(
        id=uuid4(),
        email="student@example.com",
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
        mfa_required=False,
        mfa_default_method=None,
        mfa_last_verified_at=None,
        created_at=None,
    )
    pending_user = user.model_copy(update={"pending_email": "new@example.com"})
    manager = LoginSessionManager(MagicMock(), MagicMock(), MagicMock(), MagicMock())
    session = SimpleNamespace(signing_key="key-1")

    with (
        patch(
            "app.services.auth.login_session_manager.ensure_mfa_relationships_loaded",
            AsyncMock(side_effect=[user, user]),
        ),
        patch(
            "app.services.auth_service.attach_pending_email",
            AsyncMock(side_effect=[pending_user, None]),
        ),
    ):
        with_pending = await manager.build_token_response(
            user, "token", session, _recovery_count_db(7), include_token=False
        )
        # An empty scalar result still reports zero codes.
        without_pending = await manager.build_token_response(
            user, "token", None, _recovery_count_db(None), include_token=True
        )

    assert with_pending.access_token is None
    assert with_pending.user.pending_email == "new@example.com"
    assert with_pending.user.recovery_codes_left == 7
    assert with_pending.session.signing_key == "key-1"
    assert without_pending.access_token == "token"
    assert without_pending.user.recovery_codes_left == 0
    assert without_pending.session is None


@pytest.mark.asyncio
async def test_build_token_response_accepts_bounded_education_dto() -> None:
    """Login serialization accepts the education fields exposed by UserOut."""
    from app.core.constants import ANONYMIZED_USER_CREDENTIAL
    from app.models.enums import UserRole
    from app.models.users import EducationPath
    from app.schemas.dtos import UserAuthDTO, UserEducationDTO
    from app.services.auth.login_session_manager import LoginSessionManager

    user_id = uuid4()
    education_path = EducationPath(
        user_id=user_id,
        institute="Example University",
        course="Computer Science",
        education_level="bachelor",
        track=None,
        program=None,
        record_book_number=None,
    )
    user = UserAuthDTO(
        id=user_id,
        email="student@example.com",
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
        mfa_required=False,
        mfa_default_method=None,
        mfa_last_verified_at=None,
        created_at=None,
        hashed_password=ANONYMIZED_USER_CREDENTIAL,
        education_path=UserEducationDTO.model_validate(education_path),
    )
    manager = LoginSessionManager(MagicMock(), MagicMock(), MagicMock(), MagicMock())

    with patch(
        "app.services.auth_service.attach_pending_email",
        AsyncMock(return_value=None),
    ):
        response = await manager.build_token_response(
            user, "token", None, _recovery_count_db(0)
        )

    assert response.user.id == user_id
    assert response.user.recovery_codes_left == 0
    assert response.user.education_path is not None
    assert response.user.education_path.model_dump() == {
        "institute": "Example University",
        "course": "Computer Science",
        "education_level": "bachelor",
        "track": None,
        "program": None,
        "record_book_number": None,
    }


def test_extract_client_info_resolves_ip_and_user_agent() -> None:
    from app.services.auth.login_session_manager import LoginSessionManager

    manager = LoginSessionManager(MagicMock(), MagicMock(), MagicMock(), MagicMock())
    request = MagicMock()
    request.headers.get.return_value = "pytest-agent"

    with patch("app.core.ratelimit.resolve_client_ip", return_value="192.0.2.10"):
        assert manager.extract_client_info(request) == (
            "192.0.2.10",
            "pytest-agent",
        )


def test_set_access_token_cookie_uses_safe_ttl_fallback(monkeypatch) -> None:
    """Malformed TTL configuration must fall back to a one-hour cookie."""
    from app.core.config import settings
    from app.services.auth.login_session_manager import LoginSessionManager

    manager = LoginSessionManager(MagicMock(), MagicMock(), MagicMock(), MagicMock())
    response = MagicMock()
    monkeypatch.setattr(
        settings.security, "access_token_expire_minutes", "not-an-integer"
    )

    manager._set_access_token_cookie(response, "token")

    assert response.set_cookie.call_args.kwargs["max_age"] == 3600


@pytest.mark.asyncio
async def test_record_login_history_bg_skips_missing_user_id() -> None:
    from app.services.auth.login_session_manager import LoginSessionManager

    manager = LoginSessionManager(MagicMock(), MagicMock(), MagicMock(), MagicMock())
    with patch("app.services.auth.login_session_manager.async_session") as session_fn:
        await manager.record_login_history_bg(None, "127.0.0.1", "pytest", "failure")

    session_fn.assert_not_called()


@pytest.mark.asyncio
async def test_record_login_history_bg_persists_bounded_metadata() -> None:
    from app.services.auth.login_session_manager import LoginSessionManager

    db = MagicMock()
    db.commit = AsyncMock()
    db_context = MagicMock()
    db_context.__aenter__ = AsyncMock(return_value=db)
    db_context.__aexit__ = AsyncMock(return_value=None)
    location = SimpleNamespace(
        country="RU", city="Moscow", latitude=55.75, longitude=37.62
    )
    repository = MagicMock()
    repository.record_login_history = AsyncMock()
    user_id = uuid4()
    manager = LoginSessionManager(
        MagicMock(),
        MagicMock(),
        MagicMock(),
        MagicMock(),
    )

    with (
        patch(
            "app.services.auth.login_session_manager.async_session",
            MagicMock(return_value=db_context),
        ),
        patch("asyncio.to_thread", AsyncMock(return_value=location)),
        patch(
            "app.repositories.auth_repository.AuthRepository",
            MagicMock(return_value=repository),
        ) as repository_cls,
    ):
        await manager.record_login_history_bg(
            user_id,
            "127.0.0.1",
            "u" * 600,
            "success",
            is_suspicious=True,
        )

    repository_cls.assert_called_once_with(db)
    repository.record_login_history.assert_awaited_once_with(
        user_id=user_id,
        ip_address="127.0.0.1",
        user_agent="u" * 512,
        country="RU",
        city="Moscow",
        latitude=55.75,
        longitude=37.62,
        status="success",
        is_suspicious=True,
    )
    db.commit.assert_awaited_once()


_SIGNED_IN_AT = datetime(2030, 1, 1, 12, tzinfo=UTC)


def _browser_request():
    from starlette.requests import Request

    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/auth/login",
            "query_string": b"",
            "headers": [(b"user-agent", b"agent/1"), (b"accept-language", b"ru")],
            "client": ("192.0.2.7", 40000),
        }
    )


@pytest.fixture
def signing_in(monkeypatch):
    """A manager with recording collaborators, a fixed clock and cookie policy."""
    from app.core.config import settings
    from app.services.auth import login_session_manager as module

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2030, 1, 1, 12, tzinfo=UTC)

    monkeypatch.setattr(module, "datetime", Clock)
    monkeypatch.setattr(module, "metrics", MagicMock())
    rotation = MagicMock()
    monkeypatch.setattr("app.core.csrf.signal_csrf_rotation", rotation)
    for name, value in (("cookie_secure", True), ("cookie_samesite", "strict")):
        monkeypatch.setattr(type(settings), name, property(lambda _, v=value: v))
    monkeypatch.setattr(settings.security, "access_token_expire_minutes", 15)

    session = SimpleNamespace(id=uuid4(), jti=uuid4(), mfa_verified_at=None)
    sessions = AsyncMock()
    sessions.create_access_token.return_value = ("signed-token", session)
    manager = module.LoginSessionManager(
        sessions, AsyncMock(), MagicMock(), MagicMock()
    )
    manager.build_token_response = AsyncMock()
    return SimpleNamespace(
        manager=manager,
        sessions=sessions,
        session=session,
        rotation=rotation,
        metrics=module.metrics,
        user=SimpleNamespace(
            id=uuid4(),
            is_active=True,
            role=SimpleNamespace(value="teacher"),
            mfa_epoch=4,
        ),
    )


@pytest.mark.parametrize("mfa_completed", [False, True], ids=["password", "mfa"])
async def test_a_login_opens_a_session_bound_to_the_request_and_reports_it(
    signing_in, mfa_completed
) -> None:
    from fastapi import Response

    from app.auth.fingerprint import SessionFingerprint, extract_fingerprint

    request, response = _browser_request(), Response()
    background, db = MagicMock(), MagicMock()
    manager, user, session = signing_in.manager, signing_in.user, signing_in.session
    seen = extract_fingerprint(request)

    result = await manager.finalize_login(
        user,
        request,
        response,
        background,
        db,
        mfa_completed=mfa_completed,
        method="totp",
    )

    assert result is manager.build_token_response.return_value
    metadata = {
        "ip_address": "192.0.2.7",
        "user_agent": "agent/1",
        "accept_language": seen.accept_language,
        "fingerprint_hash": seen.fingerprint_hash,
        "mfa_method": "totp" if mfa_completed else None,
        "mfa_epoch": 4,
    }
    if mfa_completed:
        metadata["mfa_completed_at"] = _SIGNED_IN_AT
        metadata["mfa_verified_at"] = _SIGNED_IN_AT
        assert user.mfa_last_verified_at == _SIGNED_IN_AT
    signing_in.sessions.create_access_token.assert_awaited_once_with(
        sub=user.id,
        metadata=metadata,
        bg_tasks=background,
        extra_claims={"is_active": True, "role": "teacher", "mfa_epoch": 4},
    )
    assert set(response.headers["set-cookie"].split("; ")) == {
        "access_token_v2=signed-token",
        "expires=Tue, 01 Jan 2030 12:15:00 GMT",
        "HttpOnly",
        "Max-Age=900",
        "Path=/",
        "SameSite=strict",
        "Secure",
    }
    background.add_task.assert_called_once_with(
        manager.record_login_history_bg, user.id, "192.0.2.7", "agent/1", "success"
    )
    manager.redis_session.create_session.assert_awaited_once_with(
        jti=str(session.jti),
        user_id=user.id,
        fingerprint=SessionFingerprint(
            user_agent="agent/1",
            ip_address="192.0.2.7",
            accept_language=seen.accept_language,
            fingerprint_hash=seen.fingerprint_hash,
        ),
        mfa_verified_at=None,
        mfa_epoch=4,
        session_id=session.id,
    )
    manager.audit.log.assert_called_once_with(
        "auth.login.success", request, user_id=user.id, reason="authenticated"
    )
    signing_in.metrics.record_login_success.assert_called_once_with(method="totp")
    manager.build_token_response.assert_awaited_once_with(
        user, "signed-token", session, db, include_token=False
    )
    signing_in.rotation.assert_called_once_with(request, session_id=str(session.jti))


async def test_a_completed_step_up_refreshes_the_cached_session(signing_in) -> None:
    from app.auth.fingerprint import SessionFingerprint, extract_fingerprint

    request = _browser_request()
    manager, user, session = signing_in.manager, signing_in.user, signing_in.session
    session.mfa_verified_at = _SIGNED_IN_AT
    seen = extract_fingerprint(request)

    await manager.publish_completed_step_up(user=user, session=session, request=request)

    manager.redis_session.create_session.assert_awaited_once_with(
        jti=str(session.jti),
        user_id=user.id,
        fingerprint=SessionFingerprint(
            user_agent="agent/1",
            ip_address="192.0.2.7",
            accept_language=seen.accept_language,
            fingerprint_hash=seen.fingerprint_hash,
        ),
        mfa_verified_at=_SIGNED_IN_AT,
        mfa_epoch=4,
        session_id=session.id,
    )
    signing_in.rotation.assert_called_once_with(request)


async def test_a_step_up_elevates_the_current_session(signing_in, monkeypatch) -> None:
    record = AsyncMock()
    monkeypatch.setattr("app.auth.mfa.record_mfa_success", record)
    manager, user, session = signing_in.manager, signing_in.user, signing_in.session
    user.mfa_epoch, db = 9, MagicMock()

    result = await manager.complete_step_up(
        user=user,
        session=session,
        request=_browser_request(),
        db_session=db,
        method="totp",
    )

    assert result is manager.build_token_response.return_value
    record.assert_awaited_once_with(db, user=user, session=session, method="totp")
    assert session.mfa_epoch == 9
    manager.build_token_response.assert_awaited_once_with(
        user, "", session, db, include_token=False
    )


async def test_login_history_without_client_details_is_recorded_as_unknown(
    db_session, user_factory, monkeypatch
) -> None:
    from sqlalchemy import select

    from app.models import LoginHistory
    from app.services.auth.login_session_manager import LoginSessionManager

    user = await user_factory()
    geolocation = MagicMock()
    geolocation.resolve.return_value = SimpleNamespace(
        country=None, city=None, latitude=None, longitude=None
    )
    manager = LoginSessionManager(MagicMock(), MagicMock(), geolocation, MagicMock())

    await manager.record_login_history_bg(user.id, None, None, "failure")

    geolocation.resolve.assert_called_once_with("")
    entry = await db_session.scalar(
        select(LoginHistory).where(LoginHistory.user_id == user.id)
    )
    assert (entry.ip_address, entry.user_agent, entry.status, entry.is_suspicious) == (
        "unknown",
        None,
        "failure",
        False,
    )


def _login_manager(session: object) -> tuple:
    from app.services.auth.login_session_manager import LoginSessionManager

    session_service = AsyncMock()
    session_service.create_access_token.return_value = ("signed-token", session)
    manager = LoginSessionManager(
        session_service=session_service,
        redis_session_service=AsyncMock(),
        geolocation_service=MagicMock(),
        audit=MagicMock(),
    )
    return manager, session_service


def _bare_request() -> Request:
    return Request({"type": "http", "method": "POST", "path": "/", "headers": []})


@pytest.mark.asyncio
async def test_a_password_login_is_recorded_without_a_second_factor(
    db_session, user_factory
):
    user = await user_factory()
    # A stored session without an id and without a signing key.
    session = SimpleNamespace(jti=uuid4(), mfa_verified_at=None)
    manager, session_service = _login_manager(session)
    request, response, background = _bare_request(), Response(), BackgroundTasks()

    with (
        patch(
            "app.services.auth.login_session_manager.metrics.record_login_success"
        ) as counted,
        # No address can be resolved for this request.
        patch("app.core.ratelimit.resolve_client_ip", return_value=""),
    ):
        result = await manager.finalize_login(
            user, request, response, background, db_session
        )

    metadata = session_service.create_access_token.await_args.kwargs["metadata"]
    assert (metadata["mfa_method"], metadata["mfa_epoch"]) == (None, 0)
    assert "mfa_verified_at" not in metadata
    created = manager.redis_session.create_session.await_args.kwargs
    assert (created["session_id"], created["mfa_verified_at"]) == (None, None)
    assert created["fingerprint"].to_dict() == {
        "user_agent": "",
        "accept_language": "",
        "ip_address": "",
        "fingerprint_hash": metadata["fingerprint_hash"],
    }
    counted.assert_called_once_with(method="password")
    assert result.access_token is None
    assert result.session is None
    assert result.user.id == user.id


@pytest.mark.asyncio
async def test_a_second_factor_login_stamps_the_account_and_the_session(
    db_session, user_factory
):
    user = await user_factory()
    stamp = datetime.now(UTC)
    session = SimpleNamespace(
        jti=uuid4(), id=uuid4(), mfa_verified_at=stamp, signing_key="sign-here"
    )
    manager, session_service = _login_manager(session)

    result = await manager.finalize_login(
        user,
        _bare_request(),
        Response(),
        BackgroundTasks(),
        db_session,
        mfa_completed=True,
    )

    metadata = session_service.create_access_token.await_args.kwargs["metadata"]
    assert metadata["mfa_method"] == "password"
    assert metadata["mfa_completed_at"] == metadata["mfa_verified_at"]
    assert metadata["mfa_verified_at"].utcoffset() == timedelta(0)
    assert user.mfa_last_verified_at == metadata["mfa_verified_at"]
    created = manager.redis_session.create_session.await_args.kwargs
    assert (created["session_id"], created["mfa_verified_at"]) == (session.id, stamp)
    assert result.session.signing_key == "sign-here"


@pytest.mark.asyncio
async def test_a_token_response_carries_the_token_unless_told_otherwise(
    db_session, user_factory
):
    from app.schemas.schemas import UserOut

    user = await user_factory()
    manager, _ = _login_manager(None)
    first = await manager.build_token_response(user, "signed-token", None, db_session)
    assert first.access_token == "signed-token"

    # A transfer object is accepted like the stored account.
    copied = UserOut.model_validate(user)
    again = await manager.build_token_response(copied, "t", None, db_session)
    assert (again.access_token, again.user.email) == ("t", user.email)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("client_ip", "located", "stored"),
    [("192.0.2.5", "192.0.2.5", "192.0.2.5"), (None, "", "unknown")],
)
async def test_login_history_records_the_address_or_says_it_is_unknown(
    client_ip, located, stored
):
    manager, _ = _login_manager(None)
    manager.geolocation.resolve.return_value = SimpleNamespace(
        country="c", city="d", latitude=1.0, longitude=2.0
    )
    repository = AsyncMock()
    database = AsyncMock()
    database.__aenter__.return_value = database

    with (
        patch(
            "app.services.auth.login_session_manager.async_session",
            return_value=database,
        ),
        patch(
            "app.repositories.auth_repository.AuthRepository",
            return_value=repository,
        ),
    ):
        await manager.record_login_history_bg(uuid4(), client_ip, None, "success")

    manager.geolocation.resolve.assert_called_once_with(located)
    assert repository.record_login_history.await_args.kwargs["ip_address"] == stored


@pytest.mark.asyncio
async def test_a_transfer_object_keeps_its_name_and_shows_the_awaited_address(
    db_session, user_factory
):
    """Password sign-in answers from a transfer object, not from the stored row."""
    user = await user_factory(full_name="Kept Name")
    new_address = f"{uuid4().hex}@example.com"
    db_session.add(
        models.EmailChangeToken(
            user_id=user.id,
            new_email=new_address,
            token_hash=uuid4().hex,
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )
    )
    await db_session.commit()
    # The name travels on the object itself; no nested profile has to come with it.
    account = UserAuthDTO.model_validate(user).model_copy(update={"profile": None})
    manager, _ = _login_manager(None)

    result = await manager.build_token_response(account, "t", None, db_session)

    assert result.user.full_name == "Kept Name"
    assert result.user.pending_email == new_address
