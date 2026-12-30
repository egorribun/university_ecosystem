from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

from fastapi import BackgroundTasks, Response
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request

from app.models.auth import MfaChallenge, RecoveryCode
from app.models.users import User
from app.schemas.dtos.user import UserAuthDTO, UserProfileDTO
from app.services.auth.login_session_manager import LoginSessionManager


def _make_request() -> Request:
    return Request(
        scope={
            "type": "http",
            "method": "POST",
            "scheme": "https",
            "server": ("example.test", 443),
            "client": ("198.51.100.10", 54321),
            "path": "/api/v1/auth/login",
            "query_string": b"",
            "headers": [
                (b"user-agent", b"browser-test/1.0"),
                (b"accept-language", b"en-US,en;q=0.9"),
            ],
        }
    )


class _RecordingSessionService:
    def __init__(self, session_record: SimpleNamespace) -> None:
        self.session_record = session_record
        self.calls: list[dict[str, object]] = []

    async def create_access_token(
        self,
        *,
        sub: object,
        metadata: dict[str, object],
        extra_claims: dict[str, object],
    ) -> tuple[str, SimpleNamespace]:
        self.calls.append(
            {
                "sub": sub,
                "metadata": dict(metadata),
                "extra_claims": dict(extra_claims),
            }
        )
        return "signed-token", self.session_record


def _make_manager(
    session_record: SimpleNamespace | None = None,
) -> tuple[LoginSessionManager, _RecordingSessionService, AsyncMock, MagicMock]:
    record = session_record or SimpleNamespace(
        id=uuid4(),
        jti=uuid4(),
        mfa_verified_at=None,
        signing_key="",
    )
    session_service = _RecordingSessionService(record)
    redis_session_service = AsyncMock()
    audit = MagicMock()
    manager = LoginSessionManager(
        session_service=session_service,
        redis_session_service=redis_session_service,
        audit=audit,
    )
    return manager, session_service, redis_session_service, audit


async def test_finalize_login_with_dto_and_mfa_sets_last_verified_timestamp(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user = await user_factory()
    dto = UserAuthDTO.model_validate(user).model_copy(
        update={"mfa_last_verified_at": None}
    )
    stamp = datetime.now(UTC)
    session_record = SimpleNamespace(
        id=uuid4(),
        jti=uuid4(),
        mfa_verified_at=stamp,
        signing_key="channel-key",
    )
    manager, session_service, redis_session_service, audit = _make_manager(
        session_record
    )
    request = _make_request()
    response = Response()

    before = datetime.now(UTC)
    result = await manager.finalize_login(
        dto,
        request,
        response,
        BackgroundTasks(),
        db_session,
        mfa_completed=True,
        method="totp",
    )
    after = datetime.now(UTC)

    assert len(session_service.calls) == 1
    call = session_service.calls[0]
    assert call["sub"] == user.id
    metadata = call["metadata"]
    assert isinstance(metadata, dict)
    assert metadata["mfa_method"] == "totp"
    assert metadata["mfa_verified_at"] == metadata["mfa_completed_at"]

    assert result.user.mfa_last_verified_at is not None
    assert before <= result.user.mfa_last_verified_at <= after
    assert result.user.mfa_last_verified_at == metadata["mfa_completed_at"]
    assert dto.mfa_last_verified_at is None
    assert result.session is not None
    assert result.session.signing_key == "channel-key"
    assert "access_token_v2=signed-token" in response.headers.get("set-cookie", "")

    redis_session_service.create_session.assert_awaited_once()
    assert redis_session_service.create_session.await_args is not None
    redis_kwargs = redis_session_service.create_session.await_args.kwargs
    assert redis_kwargs["jti"] == str(session_record.jti)
    assert redis_kwargs["user_id"] == user.id
    assert redis_kwargs["mfa_verified_at"] == stamp
    assert redis_kwargs["session_id"] == session_record.id
    audit.log.assert_called_once()


async def test_build_token_response_preserves_nested_profile_fields_on_dto(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user = await user_factory()
    profile_dto = UserProfileDTO(
        user_id=user.id,
        full_name="Profile Name",
        avatar_url="https://example.test/avatar.png",
        about="Bio text",
        telegram="@handle",
        status="Active",
        achievements="Awards",
        position="Lecturer",
        department="CS",
    )
    dto = UserAuthDTO.model_validate(user).model_copy(
        update={
            "profile": profile_dto,
            "full_name": None,
            "avatar_url": None,
        }
    )
    manager, _session_service, _redis_session_service, _audit = _make_manager()

    result = await manager.build_token_response(dto, None, db_session)

    assert result.session is None
    assert result.user.id == user.id
    assert result.user.full_name == "Profile Name"
    assert result.user.avatar_url == "https://example.test/avatar.png"
    assert result.user.about == "Bio text"
    assert result.user.telegram == "@handle"
    assert result.user.profile_status == "Active"
    assert result.user.achievements == "Awards"
    assert result.user.position == "Lecturer"
    assert result.user.profile_department == "CS"
    assert result.user.profile_detail is not None
    assert result.user.profile_detail.about == "Bio text"
    assert result.user.profile_detail.telegram == "@handle"
    assert result.user.profile_detail.status == "Active"
    assert result.user.profile_detail.achievements == "Awards"
    assert result.user.profile_detail.position == "Lecturer"
    assert result.user.profile_detail.department == "CS"
    assert result.user.recovery_codes_left == 0


async def test_build_token_response_counts_recovery_codes_without_loading_private_mfa_lists(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user = await user_factory()
    db_session.add(
        RecoveryCode(
            user_id=user.id,
            code_hash="digest-unused-1",
            is_used=False,
        )
    )
    db_session.add(
        RecoveryCode(
            user_id=user.id,
            code_hash="digest-used-1",
            is_used=True,
        )
    )
    db_session.add(
        MfaChallenge(
            user_id=user.id,
            session_id=None,
            challenge_type="totp_auth",
            flow="login",
            session_identifier="session-ref-1",
            client_fingerprint=f"{uuid4().hex}{uuid4().hex}",
            method="totp",
            token_digest=f"{uuid4().hex}{uuid4().hex}",
            token_key_id="test-key",
            expires_at=datetime.now(UTC) + timedelta(minutes=10),
        )
    )
    await db_session.commit()
    db_session.expunge_all()

    fresh_user = await db_session.get(User, user.id)
    assert fresh_user is not None
    assert fresh_user.recovery_codes == []
    assert fresh_user.mfa_challenges == []

    manager, _session_service, _redis_session_service, _audit = _make_manager()
    result = await manager.build_token_response(fresh_user, None, db_session)

    assert result.session is None
    assert result.user.id == user.id
    assert result.user.full_name == "Test User"
    assert result.user.recovery_codes_left == 1
    assert fresh_user.recovery_codes == []
    assert fresh_user.mfa_challenges == []
